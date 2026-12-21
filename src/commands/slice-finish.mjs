// `simt slice finish`: run gates, commit or land the slice, record evidence, merge and clean up.

import { existsSync } from 'node:fs';
import { relative, sep } from 'node:path';

import { renderGateReport, runGates } from '../hooks/dispatcher.mjs';
import { declaredHooks, declaredLines } from '../hooks/lifecycle.mjs';
import { splitPreCommitGates } from '../hooks/precommit-skip.mjs';
import { indexTreeId, passEntryForGate, readLedgerTail, treeId } from '../ledger/index.mjs';
import { CLI, MANIFEST_FILE } from '../name.mjs';
import { EXIT, emit, emitJson, fail, isJson, note, writeMode } from '../output/index.mjs';
import { PLAN_LAND_STRATEGIES } from '../plan/config.mjs';
import { docStatusLines, planDone } from '../plan/index.mjs';
import { loadFormat } from '../plan/template.mjs';
import { readManifest } from '../projection/manifest.mjs';
import { git, gitPaths, gitText } from '../sys/git.mjs';
import {
  TYPE,
  briefPlace,
  buildSliceCommitMessage,
  emitSliceTransition,
  extractAcceptance,
  gitStatusZ,
  hooksJson,
  isMainCheckout,
  landSlice,
  loadHookManifest,
  loadSliceConfig,
  mainCheckout,
  places,
  postHookExit,
  readSliceRecord,
  recordPath,
  releaseSlice,
  removeIfPresent,
  resolveSlice,
  runSliceHook,
  sliceHookValues,
  sliceSession,
  subjectFor,
  validateContainment,
  validateSliceId,
} from './slice-shared.mjs';

function cachedResult({ name, at }) {
  return {
    name,
    status: 'passed',
    detail: `already passed on this tree at ${at} (ledger); not re-run`,
    cached: true,
  };
}

async function committedSlice(work, main, { staged = false } = {}) {
  const entries = await gitStatusZ(work, ['--untracked-files=no']);
  const dirty = entries.map((e) => e.path);
  const unstaged = entries.filter((e) => e.y !== ' ').map((e) => e.path);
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
    return { sha, subject, mainHead };
  }
  if (staged) {
    if (unstaged.length > 0) {
      return { error: `${work} has unstaged changes (${unstaged.slice(0, 3).join(', ')})` };
    }
    return null;
  }
  return dirtyError ?? { error: `${work} has nothing staged and no commits ahead of ${main}` };
}

function buildFinishApplyHint(id, { docFilter, strategy, type, flags, test }) {
  const parts = [`${CLI} slice finish ${id}`];
  if (docFilter) parts.push(`--doc ${JSON.stringify(docFilter)}`);
  if (flags.strategy) parts.push(`--strategy ${strategy}`);
  if (flags.type) parts.push(`--type ${type}`);
  if (flags.review) parts.push('--review');
  if (flags.state) parts.push(`--state ${JSON.stringify(String(flags.state))}`);
  if (flags.message) parts.push(`--message ${JSON.stringify(String(flags.message))}`);
  if (test) parts.push(`--test ${JSON.stringify(test)}`);
  parts.push('--yes');
  return `run: ${parts.join(' ')}`;
}

export async function finishSlice(root, id, flags) {
  const mode = writeMode(flags);
  const slugCheck = validateSliceId(id);
  if (slugCheck.error) return fail(slugCheck.error, EXIT.USAGE, slugCheck.remedy);

  const main = await mainCheckout(root);
  const sliceConfig = await loadSliceConfig(main);
  const contained = validateContainment(main, id, sliceConfig);
  if (contained.error) return fail(contained.error, EXIT.USAGE, contained.remedy);

  const strategy = String(flags.strategy ?? sliceConfig.landStrategy ?? 'merge');
  if (!PLAN_LAND_STRATEGIES.includes(strategy)) {
    return fail(
      `unknown landing strategy ${JSON.stringify(strategy)}`,
      EXIT.USAGE,
      `use one of: ${PLAN_LAND_STRATEGIES.join(', ')}`,
    );
  }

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

  let targetState = null;
  let isReview = flags.review === true;
  if (!promptMode) {
    const loadedFmt = await loadFormat(main);
    if (loadedFmt.error) return fail(loadedFmt.error, EXIT.USAGE, loadedFmt.remedy);
    const fmt = loadedFmt.format;
    const reviewRoleId = fmt.roleIds?.get('review');
    const reviewDisplay = (reviewRoleId ? fmt.canonical(reviewRoleId) : null) ?? fmt.canonical('review') ?? 'To review';
    if (flags.state) {
      const canonical = fmt.canonical(flags.state);
      if (!canonical) {
        return fail(`unknown state ${flags.state}`, EXIT.USAGE, `states: ${fmt.stateNames.join(', ')}`);
      }
      targetState = canonical;
      if (canonical === reviewDisplay) isReview = true;
    } else if (flags.review === true) {
      targetState = reviewDisplay;
    } else if (
      sliceConfig.reviewGate === true &&
      resolved.slice.reviewer &&
      !['none', '—', '-'].includes(String(resolved.slice.reviewer).toLowerCase())
    ) {
      targetState = reviewDisplay;
      isReview = true;
    }
  }

  const manifest = await readManifest(work);
  if (manifest.error) {
    return fail(`${MANIFEST_FILE}: ${manifest.error}`, EXIT.CONFIG, `fix ${MANIFEST_FILE}, or run: ${CLI} init`);
  }
  const declared = manifest.manifest?.gates?.preCommit ?? [];
  const apply = buildFinishApplyHint(id, { docFilter, strategy, type, flags, test });

  const hookManifest = await loadHookManifest(main);
  if (hookManifest.error) return fail(hookManifest.error, EXIT.CONFIG, hookManifest.remedy);
  const hooksDeclared = declaredHooks(hookManifest.manifest, 'slice.finish');

  const readWork = async () => {
    const stagedNow = await gitPaths(work, ['diff', '--cached', '--name-only']).catch(() => []);
    const splitNow = await splitPreCommitGates(work, declared, manifest.manifest);
    const committedNow = worktreeExists
      ? await committedSlice(work, main, { staged: stagedNow.length > 0 })
      : null;
    return {
      staged: stagedNow,
      split: splitNow,
      committed: committedNow,
      committedFiles: committedNow?.sha
        ? (await gitPaths(work, ['diff', '--name-only', '--diff-filter=ACMR', `${committedNow.mainHead}..HEAD`]).catch(() => []))
        : null,
      refusal: worktreeExists ? committedNow?.error ?? null : noWorktree,
      subject: committedNow?.sha ? committedNow.subject : subjectFor(type, id, title),
    };
  };
  let { staged, split, committed, committedFiles, refusal, subject } = await readWork();

  if (!mode.apply) {
    let row = null;
    if (!promptMode) {
      row = await planDone(main, id, { doc: resolved.slice.doc, state: targetState, sha: null, test, dryRun: true });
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
        strategy,
        review: isReview,
        subject,
        staged,
        committedFiles,
        refusal,
        gates: { event: 'pre-commit', declared, skipped: split.skipped.map((s) => s.name) },
        state: stateJson,
        land: existsSync(worktree) ? { from: main, branch, strategy, merge: strategy !== 'branch', remove: strategy !== 'branch' } : null,
        hooks: { declared: hooksDeclared },
        remedy: apply,
      });
      return EXIT.OK;
    }
    const committedLine = committed?.sha
      ? `HEAD ${committed.sha} is already committed; finish lands it`
      : refusal !== null
        ? `finish refuses: ${refusal}`
        : null;
    const landDesc =
      strategy === 'branch'
        ? `${branch} stays ready for PR (no merge into ${main})`
        : `${branch} -> ${main} (${strategy}), then remove the worktree (on apply from the main checkout)`;
    const lines = [
      `repo     ${root}`,
      `slice    ${id}  ${doc}`,
      `worktree ${relative(main, work)}${existsSync(worktree) ? '' : '  (missing: finish will refuse)'}`,
      `gates    pre-commit  ${gateLine} (run on apply)`,
      `staged   ${staged.length} file(s)${committedLine ? `  (${committedLine})` : ''}`,
      `subject  ${subject}`,
      stateLine,
      ...declaredLines(hooksDeclared),
      `land     ${landDesc}`,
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

  const rowRel = promptMode ? null : relative(main, resolved.slice.path).split(sep).join('/');
  const mainDirtyEntries = await gitStatusZ(main, ['--untracked-files=no']);
  const mainDirty = mainDirtyEntries
    .map((e) => e.path)
    .filter((p) => rowRel === null || p !== rowRel);
  if (mainDirty.length > 0) {
    return fail(
      `the main checkout has uncommitted changes (${mainDirty.slice(0, 3).join(', ')}), so the slice cannot be merged into it`,
      EXIT.USAGE,
      `commit or stash them, then rerun: ${apply}`,
    );
  }

  const hookValues = (from, to, extra = {}) => sliceHookValues({
    main,
    manifest: hookManifest.manifest,
    id,
    slice: promptMode ? null : resolved.slice,
    title,
    branch,
    worktree,
    session: sliceSession(flags),
    from,
    to,
    extra: { 'slice.strategy': strategy, 'slice.type': type, ...extra },
  });
  const hookContext = { root, main, manifest: hookManifest.manifest, flags, command: 'slice finish', id };
  let preRow = null;
  if (!promptMode) {
    preRow = await planDone(main, id, { doc: resolved.slice.doc, state: targetState, sha: null, test, dryRun: true });
    if (preRow.error) return fail(preRow.error, EXIT.USAGE, preRow.remedy ?? `run: ${CLI} plan status`);
  }
  const pre = await runSliceHook('pre-slice-finish', {
    ...hookContext,
    base: worktree,
    values: hookValues(promptMode ? 'started' : preRow.from, promptMode ? 'complete' : preRow.to),
  });
  if (pre.exit !== null) return pre.exit;
  // A hook may stage or commit in the worktree, so what the commit and the gates see is
  // read after it, not before.
  if (pre.outcome.ran) ({ staged, split, committed, committedFiles, refusal, subject } = await readWork());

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
  const diffRange = committed?.sha ? `${committed.mainHead}..HEAD` : null;
  const freshGates =
    split.fresh.length === 0 && declared.length > 0
      ? { event: 'pre-commit', gates: [], failed: false, notes: [] }
      : await runGates('pre-commit', {
          root: work,
          manifest: manifestForGates,
          files: committedFiles,
          diffRange,
        });
  if (freshGates.error) return fail(freshGates.error, EXIT.USAGE);

  let skipped = split.skipped;
  if (skipped.length > 0 && split.tree !== null) {
    const afterTree = await indexTreeId(work).catch(() => null);
    if (afterTree !== null && afterTree !== split.tree) {
      const { entries } = await readLedgerTail(work, { entries: 300, bytes: 256 * 1024 }).catch(() => ({ entries: [] }));
      const afterWorktree = skipped.some((s) => s.worktreeTree !== null) ? await treeId(work).catch(() => null) : null;
      const stale = skipped.filter(
        (s) => passEntryForGate(entries, s.name, afterTree, s.worktreeTree === null ? {} : { worktreeTree: afterWorktree }) === null,
      );
      if (stale.length > 0) {
        const rerun = await runGates('pre-commit', {
          root: work,
          manifest: { ...manifest.manifest, gates: { ...(manifest.manifest?.gates ?? {}), preCommit: stale.map((s) => s.name) } },
          files: committedFiles,
          diffRange,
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
  const declaredSet = new Set(declared);
  // Early refusals from prepareDeclaration (version pin, unknown profile, invalid config) return
  // synthetic gate rows instead of the declared list; keep them and never pass undefined to cachedResult.
  const synthetic = freshGates.gates.filter((g) => !declaredSet.has(g.name));
  const combined = [
    ...synthetic,
    ...declared.flatMap((name) => {
      const hit = byName.get(name);
      if (hit) return [hit];
      const cached = skipped.find((s) => s.name === name);
      if (cached) return [cachedResult(cached)];
      if (synthetic.length > 0) return [];
      return [{ name, status: 'failed', detail: 'gate produced no result', adr: null }];
    }),
  ];
  const gates = { ...freshGates, gates: combined, failed: freshGates.failed || combined.some((g) => g.status === 'failed') };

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

  const commitMessage = buildSliceCommitMessage({
    subject,
    id,
    title,
    doc: promptMode ? null : resolved.slice.doc,
    section: promptMode ? null : resolved.slice.section,
    test,
    gates,
    message: flags.message ?? null,
    style: sliceConfig.commitStyle,
  });

  let sha = committed?.sha ?? null;
  if (committed === null) {
    try {
      await git(work, ['commit', '-m', commitMessage]);
      sha = await gitText(work, ['rev-parse', 'HEAD']);
    } catch (error) {
      const detail = String(error.stderr ?? error.message ?? error).trim().split('\n')[0];
      return fail(`the gates passed but the commit failed: ${detail}`, EXIT.FAIL, `run: git -C ${work} commit -m ${JSON.stringify(subject)}`);
    }
  }

  const mainHead = committed?.mainHead ?? (await gitText(main, ['rev-parse', 'HEAD']).catch(() => null));
  const diffstat = isReview && mainHead
    ? await gitText(work, ['diff', '--stat', `${mainHead}..HEAD`]).catch(() => '')
    : null;
  const acceptance = isReview && !promptMode ? extractAcceptance(resolved.slice.section) : null;

  let row = null;
  if (!promptMode) {
    try {
      row = await planDone(main, id, { doc: resolved.slice.doc, state: targetState, sha, test, dryRun: false });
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

  const land = await landSlice(main, {
    branch,
    worktree,
    row: promptMode ? null : row.file,
    strategy,
    message: commitMessage,
    rowMessage: `chore(plan): record ${id.toLowerCase()} (${sha.slice(0, 7)})`,
  });
  if (land.error) {
    return fail(
      `${sha} is committed${promptMode ? '' : ' and the row recorded'}, but landing into ${main} (${strategy}) failed: ${land.error}`,
      EXIT.FAIL,
      `inspect git status in ${main} and resolve before retrying`,
    );
  }

  if (strategy !== 'branch') {
    await removeIfPresent(recordPath(main, id));
    if (sliceConfig.cleanupBrief === true) {
      await removeIfPresent(briefPlace(main, id).briefPath);
    }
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
      strategy,
    },
  });

  const post = await runSliceHook('post-slice-finish', {
    ...hookContext,
    base: main,
    values: hookValues(promptMode ? 'started' : row.from, promptMode ? 'complete' : row.to, { 'slice.sha': sha, 'slice.merge': land.mergeSha }),
  });

  const reviewSummary = isReview
    ? {
        reviewer: promptMode ? null : resolved.slice.reviewer,
        diffstat: diffstat ?? '',
        acceptance,
        gates: gates.gates.map((g) => ({ name: g.name, status: g.status })),
      }
    : null;

  for (const s of skipped) note(`note     ${s.name}: already passed on this tree; not re-run`);
  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'slice finish',
      root,
      id,
      title,
      strategy,
      commit: { sha, subject },
      gates: gates.gates,
      staged,
      committedFiles,
      ...(reviewSummary ? { review: reviewSummary } : {}),
      land: {
        strategy,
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
            document: row.docStatus,
          }),
      hooks: hooksJson({ pre: pre.outcome, post: post.outcome, id }),
    });
    return postHookExit(post.outcome, id, flags);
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
    lines.push(...docStatusLines(row.docStatus));
    lines.push(`record   ${relative(main, row.file)} line ${row.line}  (${strategy === 'branch' ? 'updated in main checkout' : 'committed with the land'})`);
    if (row.evidenceRecorded) lines.push(`evidence ${sha}${test ? `  test: ${test}` : ''}`);
    else if (row.evidenceNote) lines.push(`note     ${row.evidenceNote}`);
  }
  if (reviewSummary) {
    lines.push(`review   reviewer: ${reviewSummary.reviewer ?? '(unassigned)'}`);
    if (reviewSummary.acceptance) lines.push(`accept   ${reviewSummary.acceptance}`);
    if (reviewSummary.diffstat) lines.push(`diffstat ${reviewSummary.diffstat.split('\n').pop()?.trim() ?? reviewSummary.diffstat}`);
  }
  lines.push(
    land.mergeSha === null
      ? `branch   ${branch} ready (${strategy} strategy; not merged into ${land.head})`
      : `merge    ${land.mergeSha}  ${branch} -> ${land.head} (${strategy})`,
  );
  lines.push(
    land.worktreeRemoved
      ? `removed  ${relative(main, worktree)}`
      : `kept     ${relative(main, worktree)} (${land.worktreeReason})`,
  );
  lines.push(land.branchDeleted ? `deleted  ${branch}` : `kept     ${branch} (${land.branchReason})`);
  emit(lines.join('\n'));
  return postHookExit(post.outcome, id, flags);
}
