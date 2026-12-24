// `simt slice abandon <id>`: take the slice back down. The worktree is removed, the
// branch deleted, the brief cleaned up, and the tracker row returns to the ready state.

import { existsSync } from 'node:fs';
import { relative } from 'node:path';

import { declaredHooks, declaredLines } from '../hooks/lifecycle.mjs';
import { CLI } from '../name.mjs';
import { EXIT, emit, emitJson, fail, isJson, writeMode } from '../output/index.mjs';
import { docStatusLines, planDone } from '../plan/index.mjs';
import { loadFormat } from '../plan/template.mjs';
import { git, gitText } from '../sys/git.mjs';
import {
  branchExists,
  briefPlace,
  canonicalPath,
  emitSliceTransition,
  gitDetail,
  gitStatusZ,
  hooksJson,
  isWithin,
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
  validateContainment,
  validateSliceId,
} from './slice-shared.mjs';

async function inspectWorktreeState(main, worktree, branch) {
  const mainHead = await gitText(main, ['rev-parse', 'HEAD']).catch(() => null);
  const wtExists = existsSync(worktree);
  let dirtyCount = 0;
  let untrackedCount = 0;
  if (wtExists) {
    const entries = await gitStatusZ(worktree);
    for (const e of entries) {
      if (e.x === '?' && e.y === '?') untrackedCount += 1;
      else dirtyCount += 1;
    }
  }
  let unmergedCount = 0;
  if (mainHead !== null) {
    if (wtExists) {
      unmergedCount = Number(await gitText(worktree, ['rev-list', '--count', `${mainHead}..HEAD`]).catch(() => '0'));
    } else if (await branchExists(main, branch)) {
      unmergedCount = Number(await gitText(main, ['rev-list', '--count', `${mainHead}..${branch}`]).catch(() => '0'));
    }
  }
  return { wtExists, dirtyCount, untrackedCount, unmergedCount };
}

export async function abandonSlice(root, id, flags) {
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
  const hookManifest = await loadHookManifest(main);
  if (hookManifest.error) return fail(hookManifest.error, EXIT.CONFIG, hookManifest.remedy);
  const hooksDeclared = declaredHooks(hookManifest.manifest, 'slice.abandon');
  const title = promptMode ? record.title : resolved.slice.title;
  const doc = promptMode ? record.title : resolved.slice.doc;
  const recRel = relative(main, recordPath(main, id));
  const { briefPath } = briefPlace(main, id);
  const { branch, worktree } = places(main, id, sliceConfig);
  const session = sliceSession(flags);
  const force = flags.force === true;
  const docOpt = docFilter ? ` --doc ${JSON.stringify(docFilter)}` : '';
  const forceOpt = force ? ' --force' : '';
  const apply = `run: ${CLI} slice abandon ${id}${docOpt}${forceOpt} --yes`;

  let readyDisplay = 'Queued';
  let preview = null;
  if (!promptMode) {
    const loaded = await loadFormat(main);
    if (loaded.error) return fail(loaded.error, EXIT.USAGE, loaded.remedy);
    if (loaded.format.satisfies.has(resolved.slice.state) && !force) {
      return fail(
        `${id} is already ${resolved.slice.state}; pass --force to abandon a completed slice`,
        EXIT.USAGE,
        `run: ${CLI} slice abandon ${id}${docOpt} --force --yes`,
      );
    }
    readyDisplay = loaded.format.canonical(loaded.format.ready) ?? 'Queued';
    preview = await planDone(main, id, { doc: resolved.slice.doc, state: readyDisplay, dryRun: true });
    if (preview.error) return fail(preview.error, EXIT.USAGE, preview.remedy ?? `run: ${CLI} plan status`);
  }

  const inspection = await inspectWorktreeState(main, worktree, branch);
  const hasUnmergedWork = inspection.unmergedCount > 0 || inspection.dirtyCount > 0;
  const stateLine = promptMode ? `state    (no tracker row; removing ${recRel})` : `state    ${preview.from} -> ${preview.to}`;
  const stateJson = promptMode ? { row: false, record: recRel } : { from: preview.from, to: preview.to, changed: preview.wouldChange };

  if (!mode.apply) {
    if (isJson(flags)) {
      emitJson({
        ok: true,
        command: 'slice abandon',
        root,
        id,
        dryRun: true,
        branch,
        worktree: relative(main, worktree),
        unmergedCommits: inspection.unmergedCount,
        dirtyFiles: inspection.dirtyCount,
        untrackedFiles: inspection.untrackedCount,
        requiresForce: hasUnmergedWork && !force,
        brief: existsSync(briefPath) ? relative(main, briefPath) : null,
        state: stateJson,
        hooks: { declared: hooksDeclared },
        remedy: hasUnmergedWork && !force ? `run: ${CLI} slice abandon ${id}${docOpt} --force --yes` : apply,
      });
      return EXIT.OK;
    }
    const lines = [
      `repo     ${root}`,
      `slice    ${id}  ${doc}`,
      `remove   ${relative(main, worktree)} and branch ${branch} (on apply)`,
      `work     ${inspection.unmergedCount} unmerged commit(s), ${inspection.dirtyCount} dirty file(s), ${inspection.untrackedCount} untracked file(s)`,
      stateLine,
      ...declaredLines(hooksDeclared),
      ...(hasUnmergedWork && !force ? [`refusal  unmerged or dirty work present; pass --force to discard`] : []),
      `apply    ${hasUnmergedWork && !force ? `run: ${CLI} slice abandon ${id}${docOpt} --force --yes` : apply}`,
    ];
    emit(lines.join('\n'));
    return EXIT.OK;
  }

  const top = await gitText(root, ['rev-parse', '--show-toplevel']).catch(() => null);
  if (top !== null && (canonicalPath(top) === canonicalPath(worktree) || isWithin(worktree, top))) {
    return fail(
      `cannot abandon ${id} from inside its worktree`,
      EXIT.USAGE,
      `move to the main checkout (${main}) and rerun: ${apply}`,
    );
  }

  if (hasUnmergedWork && !force) {
    return fail(
      `${id} has ${inspection.unmergedCount} unmerged commit(s) and ${inspection.dirtyCount} dirty file(s); pass --force to discard them`,
      EXIT.USAGE,
      `run: ${CLI} slice abandon ${id}${docOpt} --force --yes`,
    );
  }

  const hookValues = (from, to) => sliceHookValues({
    main,
    manifest: hookManifest.manifest,
    id,
    slice: promptMode ? null : resolved.slice,
    title,
    branch,
    worktree,
    session,
    from,
    to,
    extra: { 'slice.force': force },
  });
  const hookContext = { root, main, manifest: hookManifest.manifest, flags, command: 'slice abandon', id };
  const pre = await runSliceHook('pre-slice-abandon', {
    ...hookContext,
    base: inspection.wtExists ? worktree : main,
    values: hookValues(promptMode ? 'started' : preview.from, promptMode ? 'abandoned' : preview.to),
  });
  if (pre.exit !== null) return pre.exit;

  const removed = [];
  if (inspection.wtExists) {
    try {
      await git(main, ['worktree', 'remove', '--force', worktree]);
      removed.push(`removed  ${relative(main, worktree)}`);
    } catch (error) {
      const detail = gitDetail(error);
      if (existsSync(worktree)) {
        return fail(
          `could not remove worktree ${relative(main, worktree)}: ${detail}; tracker row left untouched`,
          EXIT.FAIL,
          `inspect open handles or permissions in ${relative(main, worktree)}, then rerun: ${apply}`,
        );
      }
      removed.push(`kept     ${relative(main, worktree)} (${detail})`);
    }
  }
  try {
    await git(main, ['branch', '-D', branch]);
    removed.push(`deleted  ${branch}`);
  } catch (error) {
    removed.push(`kept     ${branch} (${gitDetail(error)})`);
  }

  let row = null;
  if (promptMode) {
    await removeIfPresent(recordPath(main, id));
  } else {
    row = await planDone(main, id, { doc: resolved.slice.doc, state: readyDisplay, dryRun: false });
    if (row.error) {
      return fail(
        `the worktree is down, but the tracker row was not updated: ${row.error}`,
        EXIT.FAIL,
        row.remedy ?? `run: ${CLI} plan status`,
      );
    }
    await removeIfPresent(recordPath(main, id));
  }
  await removeIfPresent(briefPath);
  await removeIfPresent(`${briefPath}.embed`);

  const released = await releaseSlice(main, id, session, { force: force || session === null });
  const leaseLine =
    released.released === true
      ? 'released the slice lease'
      : released.error
        ? `the slice lease could not be released (${released.error}); the TTL reaps it`
        : 'no slice lease was held';

  await emitSliceTransition(main, {
    subject: promptMode ? id : resolved.slice.key,
    session,
    data: {
      action: 'slice.abandon',
      id,
      doc: promptMode ? null : resolved.slice.doc,
      from: promptMode ? 'started' : row.from,
      to: promptMode ? 'abandoned' : row.to,
      force,
    },
  });

  const post = await runSliceHook('post-slice-abandon', {
    ...hookContext,
    base: main,
    values: hookValues(promptMode ? 'started' : row.from, promptMode ? 'abandoned' : row.to),
  });

  const abandonStateJson = promptMode ? { row: false, record: recRel, removed: true } : { from: row.from, to: row.to, changed: row.changed };
  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'slice abandon',
      root,
      id,
      branch,
      worktree: relative(main, worktree),
      lease: released.released === true ? { slice: id, session, forced: force || session === null } : null,
      state: abandonStateJson,
      ...(promptMode ? {} : { document: row.docStatus }),
      hooks: hooksJson({ pre: pre.outcome, post: post.outcome, id }),
    });
    return postHookExit(post.outcome, id, flags);
  }
  const lines = [
    `repo     ${root}`,
    `slice    ${id}  ${doc}`,
    ...removed,
    promptMode ? `state    (no tracker row; removed ${recRel})` : `state    ${row.from} -> ${row.to}`,
    ...(promptMode ? [] : docStatusLines(row.docStatus)),
    `lease    ${leaseLine}`,
  ];
  emit(lines.join('\n'));
  return postHookExit(post.outcome, id, flags);
}
