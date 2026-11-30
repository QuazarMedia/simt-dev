// `simt slice finish`: run gates, commit or land the slice, record evidence, merge and clean up.

import { existsSync } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { relative } from 'node:path';

import { renderGateReport, runGates } from '../hooks/dispatcher.mjs';
import { GATES } from '../hooks/gates.mjs';
import { indexTreeId, passEntryForGate, readLedger } from '../ledger/index.mjs';
import { CLI, MANIFEST_FILE } from '../name.mjs';
import { EXIT, emit, emitJson, fail, isJson, note, writeMode } from '../output/index.mjs';
import { assertVersionPin } from '../package-version.mjs';
import { planDone } from '../plan/index.mjs';
import { readManifest } from '../projection/manifest.mjs';
import { git, gitPaths, gitText } from '../sys/git.mjs';
import {
  CO_AUTHOR,
  TYPE,
  emitSliceTransition,
  isMainCheckout,
  landSlice,
  loadSliceConfig,
  mainCheckout,
  places,
  readSliceRecord,
  recordPath,
  releaseSlice,
  resolveSlice,
  sliceSession,
  subjectFor,
  validateContainment,
  validateSliceId,
} from './slice-shared.mjs';

async function splitGates(root, declared, manifestDoc) {
  if (!Array.isArray(declared) || declared.length === 0) return { fresh: [], skipped: [], tree: null };
  if (assertVersionPin(manifestDoc)) return { fresh: [...declared], skipped: [], tree: null };
  const stagedTree = await indexTreeId(root).catch(() => null);
  if (stagedTree === null) return { fresh: [...declared], skipped: [], tree: null };
  const { entries } = await readLedger(root).catch(() => ({ entries: [] }));
  const fresh = [];
  const skipped = [];
  for (const name of declared) {
    if (GATES[name] === undefined) {
      fresh.push(name);
      continue;
    }
    const pass = passEntryForGate(entries, name, stagedTree);
    if (pass === null) fresh.push(name);
    else skipped.push({ name, at: pass.ts });
  }
  return { fresh, skipped, tree: stagedTree };
}

function cachedResult({ name, at }) {
  return {
    name,
    status: 'passed',
    detail: `already passed on this tree at ${at} (ledger); not re-run`,
    cached: true,
  };
}

async function committedSlice(work, main, { staged = false } = {}) {
  const status = String(await gitText(work, ['status', '--porcelain', '--untracked-files=no']).catch(() => ''))
    .split('\n')
    .filter(Boolean);
  const dirty = status.map((line) => line.slice(2).trim());
  const sha = await gitText(work, ['rev-parse', 'HEAD']).catch(() => null);
  const mainHead = await gitText(main, ['rev-parse', 'HEAD']).catch(() => null);
  if (sha === null || mainHead === null) {
    return { error: `could not read ${sha === null ? 'the worktree HEAD' : 'the main checkout HEAD'}` };
  }
  const ahead = Number(await gitText(work, ['rev-list', '--count', `${mainHead}..HEAD`]).catch(() => '0'));
  const dirtyError = dirty.length > 0
    ? { error: `${work} has uncommitted changes (${dirty.slice(0, 3).join(', ')})` }
    : null;
  if (ahead > 0) {
    if (dirtyError) return dirtyError;
    const subject = await gitText(work, ['log', '-1', '--format=%s']).catch(() => '');
    return { sha, subject };
  }
  if (staged) return null;
  return dirtyError ?? { error: `${work} has nothing staged and no commits ahead of ${main}` };
}

export async function finishSlice(root, id, flags) {
  const mode = writeMode(flags);
  const slugCheck = validateSliceId(id);
  if (slugCheck.error) return fail(slugCheck.error, EXIT.USAGE, slugCheck.remedy);

  const main = await mainCheckout(root);
  const sliceConfig = await loadSliceConfig(main);
  const contained = validateContainment(main, id, sliceConfig);
  if (contained.error) return fail(contained.error, EXIT.USAGE, contained.remedy);

  const docFilter = flags.doc ?? null;
  const resolved = await resolveSlice(main, id, docFilter);
  const record = resolved.error ? await readSliceRecord(main, id) : null;
  const promptMode = record !== null && record.kind !== 'tracked';
  if (resolved.error && !promptMode) {
    return fail(resolved.error, EXIT.USAGE, resolved.remedy);
  }
  const title = promptMode ? record.title : resolved.slice.title;
  const doc = promptMode ? record.title : resolved.slice.doc;
  const recRel = relative(main, recordPath(main, id));
  const { branch, worktree } = places(main, id, sliceConfig);
  const worktreeExists = existsSync(worktree);
  const work = worktreeExists ? worktree : root;
  const noWorktree = `no worktree for ${id} at ${relative(main, worktree)}`;

  const type = String(flags.type ?? 'feat');
  if (!TYPE.test(type)) {
    return fail(`${type} is not a Conventional Commits type`, EXIT.USAGE, `example: run: ${CLI} slice finish ${id} --type fix`);
  }
  const test = flags.test ?? null;

  const manifest = await readManifest(work);
  if (manifest.error) {
    return fail(`${MANIFEST_FILE}: ${manifest.error}`, EXIT.CONFIG, `fix ${MANIFEST_FILE}, or run: ${CLI} init`);
  }
  const declared = manifest.manifest?.gates?.preCommit ?? [];
  const docOpt = docFilter ? ` --doc ${JSON.stringify(docFilter)}` : '';
  const apply = `run: ${CLI} slice finish ${id}${docOpt}${test ? ` --test ${JSON.stringify(test)}` : ''} --yes`;

  const staged = await gitPaths(work, ['diff', '--cached', '--name-only']).catch(() => []);
  const split = await splitGates(work, declared, manifest.manifest);
  const committed = worktreeExists
    ? await committedSlice(work, main, { staged: staged.length > 0 })
    : null;
  const refusal = worktreeExists ? committed?.error ?? null : noWorktree;
  const subject = committed?.sha ? committed.subject : subjectFor(type, id, title);

  if (!mode.apply) {
    let row = null;
    if (!promptMode) {
      row = await planDone(main, id, { doc: resolved.slice.doc, sha: null, test, dryRun: true });
      if (row.error) return fail(row.error, EXIT.USAGE, row.remedy ?? `run: ${CLI} plan status`);
    }
    const stateLine = promptMode ? `state    (no tracker row; recorded at ${recRel})` : `state    ${row.from} -> ${row.to}`;
    const stateJson = promptMode ? { row: false, record: recRel } : { from: row.from, to: row.to, changed: row.wouldChange };
    const gateLine =
      declared.length === 0
        ? '(none declared)'
        : `${declared.join(', ')}${split.skipped.length > 0 ? `  (already passed on this tree: ${split.skipped.map((s) => s.name).join(', ')})` : ''}`;
    if (isJson(flags)) {
      emitJson({
        ok: true,
        command: 'slice finish',
        root,
        id,
        dryRun: true,
        subject,
        staged,
        refusal,
        gates: { event: 'pre-commit', declared, skipped: split.skipped.map((s) => s.name) },
        state: stateJson,
        land: existsSync(worktree) ? { from: main, branch, merge: true, remove: true } : null,
        remedy: apply,
      });
      return EXIT.OK;
    }
    const committedLine = committed?.sha
      ? `HEAD ${committed.sha} is already committed; finish lands it`
      : refusal !== null
        ? `finish refuses: ${refusal}`
        : null;
    const lines = [
      `repo     ${root}`,
      `slice    ${id}  ${doc}`,
      `worktree ${relative(main, work)}${existsSync(worktree) ? '' : '  (missing: finish will refuse)'}`,
      `gates    pre-commit  ${gateLine} (run on apply)`,
      `staged   ${staged.length} file(s)${committedLine ? `  (${committedLine})` : ''}`,
      `subject  ${subject}`,
      stateLine,
      `land     ${branch} -> ${main}, then remove the worktree (on apply from the main checkout)`,
      `apply    ${apply}`,
    ];
    emit(lines.join('\n'));
    return EXIT.OK;
  }

  if (!(await isMainCheckout(root, main))) {
    return fail(
      `run ${CLI} slice finish from the main checkout, not the slice worktree`,
      EXIT.USAGE,
      `run: cd ${main} && ${CLI} slice finish ${id} --yes`,
    );
  }
  if (!existsSync(worktree)) {
    return fail(noWorktree, EXIT.USAGE, `run: ${CLI} slice start ${id}`);
  }

  const rowRel = promptMode ? null : relative(main, resolved.slice.path);
  const porcelainPath = (line) => line.slice(2).trim();
  const mainDirty = String(await gitText(main, ['status', '--porcelain', '--untracked-files=no']).catch(() => ''))
    .split('\n')
    .filter(Boolean)
    .filter((line) => rowRel === null || porcelainPath(line) !== rowRel);
  if (mainDirty.length > 0) {
    return fail(
      `the main checkout has uncommitted changes (${mainDirty.slice(0, 3).map(porcelainPath).join(', ')}), so the slice cannot be merged into it`,
      EXIT.USAGE,
      `commit or stash them, then rerun: ${apply}`,
    );
  }

  const head = await gitText(work, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null);
  if (head !== branch) {
    return fail(
      `the slice worktree is not on ${branch}: HEAD is ${head ?? 'unknown'}`,
      EXIT.USAGE,
      `run: git -C ${work} switch ${branch}`,
    );
  }

  if (committed?.error) {
    return fail(committed.error, EXIT.USAGE, `commit the slice in ${relative(main, work)}, then rerun: ${apply}`);
  }

  const manifestForGates =
    split.fresh.length === declared.length
      ? manifest.manifest
      : { ...manifest.manifest, gates: { ...(manifest.manifest?.gates ?? {}), preCommit: split.fresh } };
  const freshGates =
    split.fresh.length === 0 && declared.length > 0
      ? { event: 'pre-commit', gates: [], failed: false, notes: [] }
      : await runGates('pre-commit', { root: work, manifest: manifestForGates });
  if (freshGates.error) return fail(freshGates.error, EXIT.USAGE);

  let skipped = split.skipped;
  if (skipped.length > 0 && split.tree !== null) {
    const afterTree = await indexTreeId(work).catch(() => null);
    if (afterTree !== null && afterTree !== split.tree) {
      const { entries } = await readLedger(work).catch(() => ({ entries: [] }));
      const stale = skipped.filter((s) => passEntryForGate(entries, s.name, afterTree) === null);
      if (stale.length > 0) {
        const rerun = await runGates('pre-commit', {
          root: work,
          manifest: { ...manifest.manifest, gates: { ...(manifest.manifest?.gates ?? {}), preCommit: stale.map((s) => s.name) } },
        });
        if (rerun.error) return fail(rerun.error, EXIT.USAGE);
        freshGates.gates.push(...rerun.gates);
        if (rerun.failed) freshGates.failed = true;
        for (const n of rerun.notes ?? []) freshGates.notes.push(n);
        skipped = skipped.filter((s) => !stale.some((t) => t.name === s.name));
      }
    }
  }

  const byName = new Map(freshGates.gates.map((g) => [g.name, g]));
  const combined = declared.map((name) => byName.get(name) ?? cachedResult(skipped.find((s) => s.name === name)));
  const gates = { ...freshGates, gates: combined };

  if (gates.failed) {
    const failed = gates.gates.filter((g) => g.status === 'failed').map((g) => g.name).join(', ');
    if (isJson(flags)) {
      emitJson({
        ok: false,
        command: 'slice finish',
        root,
        id,
        exitCode: EXIT.FAIL,
        error: `pre-commit gates failed: ${failed}`,
        remedy: `run: ${CLI} hooks run pre-commit --root ${work}`,
        gates: gates.gates,
      });
      return EXIT.FAIL;
    }
    for (const n of gates.notes ?? []) note(`note     ${n}`);
    emit(renderGateReport('pre-commit', declared, gates).join('\n'));
    return EXIT.FAIL;
  }

  let sha = committed?.sha ?? null;
  if (committed === null) {
    const message = `${subject}\n\n${CO_AUTHOR}`;
    try {
      await git(work, ['commit', '-m', message]);
      sha = await gitText(work, ['rev-parse', 'HEAD']);
    } catch (error) {
      const detail = String(error.stderr ?? error.message ?? error).trim().split('\n')[0];
      return fail(`the gates passed but the commit failed: ${detail}`, EXIT.FAIL, `run: git -C ${work} commit -m ${JSON.stringify(message)}`);
    }
  }

  let row = null;
  if (!promptMode) {
    try {
      row = await planDone(main, id, { doc: resolved.slice.doc, sha, test, dryRun: false });
    } catch (error) {
      row = { error: String(error?.message ?? error) };
    }
    if (row.error) {
      return fail(
        `${sha} is committed, but the tracker row could not record it: ${row.error}`,
        EXIT.FAIL,
        `run: ${CLI} plan done ${id} ${sha}`,
      );
    }
  }

  const land = await landSlice(main, { branch, worktree, row: promptMode ? null : row.file });
  if (land.error) {
    return fail(
      `${sha} is committed${promptMode ? '' : ' and the row recorded'}, but the merge into ${main} failed: ${land.error}`,
      EXIT.FAIL,
      `commit the tracker row if it is still uncommitted, then run: git -C ${main} merge --no-ff ${branch}`,
    );
  }

  if (!promptMode) {
    await unlink(recordPath(main, id)).catch(() => {});
  }

  const session = sliceSession(flags);
  const released = await releaseSlice(main, id, session);
  if (released.error) note(`note     the slice lease could not be released (${released.error}); the TTL reaps it`);

  await emitSliceTransition(main, {
    subject: promptMode ? id : resolved.slice.key,
    session,
    data: {
      action: 'slice.finish',
      id,
      doc: promptMode ? null : resolved.slice.doc,
      from: promptMode ? 'started' : row.from,
      to: promptMode ? 'complete' : row.to,
      sha,
      merge: land.mergeSha,
    },
  });

  for (const s of skipped) note(`note     ${s.name}: already passed on this tree; not re-run`);
  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'slice finish',
      root,
      id,
      title,
      commit: { sha, subject },
      gates: gates.gates,
      staged,
      land: {
        merge: land.mergeSha,
        head: land.head,
        worktree: land.worktreeRemoved ? 'removed' : 'kept',
        branch: land.branchDeleted ? 'deleted' : 'kept',
        ...(land.worktreeReason === null ? {} : { note: land.worktreeReason }),
      },
      ...(promptMode
        ? { state: { row: false, record: recRel } }
        : {
            evidence: { recorded: row.evidenceRecorded, sha: row.sha, test: row.test, note: row.evidenceNote },
            row: { file: relative(main, row.file), line: row.line, from: row.from, to: row.to, changed: row.changed },
          }),
    });
    return EXIT.OK;
  }

  for (const n of gates.notes ?? []) note(`note     ${n}`);
  const lines = [
    `repo     ${root}`,
    `slice    ${id}  ${doc}`,
    ...renderGateReport('pre-commit', declared, gates),
    `commit   ${sha}  ${subject}`,
  ];
  if (promptMode) {
    lines.push(`state    (no tracker row; recorded at ${recRel})`);
  } else {
    lines.push(`state    ${row.from} -> ${row.to}`);
    lines.push(`record   ${relative(main, row.file)} line ${row.line}  (committed with the merge)`);
    if (row.evidenceRecorded) lines.push(`evidence ${sha}${test ? `  test: ${test}` : ''}`);
    else if (row.evidenceNote) lines.push(`note     ${row.evidenceNote}`);
  }
  lines.push(`merge    ${land.mergeSha}  ${branch} -> ${land.head}`);
  lines.push(
    land.worktreeRemoved
      ? `removed  ${relative(main, worktree)}`
      : `kept     ${relative(main, worktree)} (${land.worktreeReason})`,
  );
  lines.push(land.branchDeleted ? `deleted  ${branch}` : `kept     ${branch} (${land.branchReason})`);
  emit(lines.join('\n'));
  return EXIT.OK;
}
