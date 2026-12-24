// `simt slice start`: create the slice worktree, branch, brief, lease and row transition.

import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { relative } from 'node:path';

import { assembleSliceBrief, writeCachedBrief } from '../plan/brief.mjs';
import { declaredHooks, declaredLines } from '../hooks/lifecycle.mjs';
import { DEFAULT_TTL_SECONDS } from '../lease.mjs';
import { CLI } from '../name.mjs';
import { EXIT, emit, emitJson, fail, isJson, note, writeMode } from '../output/index.mjs';
import { docStatusLines, planDone } from '../plan/index.mjs';
import { git } from '../sys/git.mjs';
import {
  branchExists,
  briefPlace,
  checkStartEligibility,
  claimSlice,
  discardWorktree,
  emitSliceTransition,
  findSliceLeaseConflict,
  findTrackedById,
  hooksJson,
  loadHookManifest,
  loadSliceConfig,
  mainCheckout,
  places,
  postHookExit,
  recordPath,
  releaseSlice,
  resolveSlice,
  runSliceHook,
  sliceHookValues,
  sliceLeaseRel,
  sliceSession,
  startedState,
  validateContainment,
  validateSliceId,
  writeSliceRecord,
} from './slice-shared.mjs';

function parseTtl(raw, defaultTtl) {
  if (raw === undefined || raw === null || raw === '') return { ttl: defaultTtl ?? DEFAULT_TTL_SECONDS };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    return {
      error: `invalid --ttl ${JSON.stringify(raw)}: expected a positive integer number of seconds`,
      remedy: `example: run: ${CLI} slice start <id> --ttl 3600 --yes`,
    };
  }
  return { ttl: n };
}

function buildApplyHint(id, { promptMode, prompt, flags, session }) {
  const parts = [`${CLI} slice start`];
  if (!promptMode) parts.push(id);
  if (promptMode && flags.id) parts.push(`--id ${JSON.stringify(String(flags.id))}`);
  if (flags.doc) parts.push(`--doc ${JSON.stringify(String(flags.doc))}`);
  if (flags.base) parts.push(`--base ${JSON.stringify(String(flags.base))}`);
  if (flags.ttl !== undefined && flags.ttl !== null && flags.ttl !== '') parts.push(`--ttl ${Number(flags.ttl)}`);
  if (flags.reopen) parts.push('--reopen');
  if (flags.force) parts.push('--force');
  if (session !== null && flags.session) parts.push(`--session ${JSON.stringify(session)}`);
  parts.push('--yes');
  if (promptMode) parts.push(`-- ${JSON.stringify(prompt)}`);
  return `run: ${parts.join(' ')}`;
}

export async function startSlice(root, id, flags, prompt) {
  const mode = writeMode(flags);
  const slugCheck = validateSliceId(id, prompt !== null && flags.id ? '--id' : 'slice id');
  if (slugCheck.error) return fail(slugCheck.error, EXIT.USAGE, slugCheck.remedy);

  const main = await mainCheckout(root);
  const sliceConfig = await loadSliceConfig(main);
  const contained = validateContainment(main, id, sliceConfig);
  if (contained.error) return fail(contained.error, EXIT.USAGE, contained.remedy);

  const hookManifest = await loadHookManifest(main);
  if (hookManifest.error) return fail(hookManifest.error, EXIT.CONFIG, hookManifest.remedy);
  const manifest = hookManifest.manifest;
  const hooksDeclared = declaredHooks(manifest, 'slice.start');

  const ttlParsed = parseTtl(flags.ttl, sliceConfig.leaseTtlSeconds);
  if (ttlParsed.error) return fail(ttlParsed.error, EXIT.USAGE, ttlParsed.remedy);
  const ttlSeconds = ttlParsed.ttl;

  const baseRef = typeof flags.base === 'string' && flags.base !== '' ? flags.base : null;
  if (baseRef !== null) {
    const validBase = await git(main, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], { allowFailure: true });
    if (validBase === null) {
      return fail(
        `--base ref ${JSON.stringify(baseRef)} does not resolve to a commit in ${main}`,
        EXIT.USAGE,
        `pass a valid branch, tag or commit sha: run: ${CLI} slice start ${id} --base main --yes`,
      );
    }
  }

  const promptMode = prompt !== null;
  let title;
  let doc;
  let resolvedSlice = null;
  if (promptMode) {
    const collided = await findTrackedById(main, id);
    if (collided) {
      return fail(
        `prompt slice id "${id}" collides with tracked slice ${collided.id} in ${collided.docName}`,
        EXIT.USAGE,
        `pick a distinct --id, or start the tracked slice directly: run: ${CLI} slice start ${collided.id} --yes`,
      );
    }
    title = prompt;
    doc = prompt;
  } else {
    const resolved = await resolveSlice(main, id, flags.doc ?? null);
    if (resolved.error) return fail(resolved.error, EXIT.USAGE, resolved.remedy);
    resolvedSlice = resolved.slice;
    const eligible = await checkStartEligibility(main, resolvedSlice, {
      reopen: flags.reopen === true,
      force: flags.force === true,
    });
    if (eligible.error) return fail(eligible.error, EXIT.USAGE, eligible.remedy);
    ({ title, doc } = resolvedSlice);
  }

  const { branch, worktree } = places(main, id, sliceConfig);
  const { briefPath } = briefPlace(main, id);
  const leaseRel = sliceLeaseRel(main, worktree);
  const session = sliceSession(flags);
  const apply = buildApplyHint(id, { promptMode, prompt, flags, session });
  const record = recordPath(main, id);

  const started = promptMode ? { state: null } : await startedState(main);
  if (started.error) return fail(started.error, EXIT.USAGE, started.remedy);
  const preview = promptMode
    ? null
    : await planDone(main, id, { doc: resolvedSlice.doc, state: started.state, dryRun: true });
  if (preview !== null && preview.error) {
    return fail(preview.error, EXIT.USAGE, preview.remedy ?? `run: ${CLI} plan status`);
  }

  const leaseCheck = await findSliceLeaseConflict(main, id, leaseRel, session);
  if (leaseCheck.error) {
    return fail(`the slice leases could not be read: ${leaseCheck.error}`, EXIT.FAIL, `run: ${CLI} lease to inspect claims`);
  }

  const conflict = leaseCheck.conflict;
  const leaseLine = conflict
    ? `lease    CONFLICT: held by session ${conflict.session} until ${new Date(conflict.expiresAt).toISOString()}`
    : session === null
      ? 'lease    (no session: pass --session or set SIMT_SESSION to lease the slice)'
      : `lease    slice ${id} as ${session} (ttl ${ttlSeconds}s, claimed on apply)`;
  const stateLine = promptMode
    ? `state    (no tracker row; recorded at ${relative(main, record)})`
    : `state    ${preview.from} -> ${preview.to}`;
  const stateJson = promptMode
    ? { row: false, record: relative(main, record) }
    : { from: preview.from, to: preview.to, changed: preview.wouldChange };

  if (!mode.apply) {
    if (isJson(flags)) {
      emitJson({
        ok: true,
        command: 'slice start',
        root,
        id,
        title,
        dryRun: true,
        branch,
        base: baseRef,
        worktree: relative(main, worktree),
        brief: { path: relative(main, briefPath), bytes: null },
        lease: session === null ? null : { slice: id, path: leaseRel, session, ttl: ttlSeconds },
        leaseConflict: conflict ? { session: conflict.session, expiresAt: conflict.expiresAt } : null,
        state: stateJson,
        hooks: { declared: hooksDeclared },
        remedy: apply,
      });
      return EXIT.OK;
    }
    const lines = [
      `repo     ${root}`,
      `slice    ${id}  ${doc}`,
      `branch   ${branch}${baseRef ? `  (from ${baseRef})` : ''}`,
      `worktree ${relative(main, worktree)}`,
      `brief    ${relative(main, briefPath)} (assembled on apply)`,
      leaseLine,
      stateLine,
      ...declaredLines(hooksDeclared),
      `finish   from ${main}: ${CLI} slice finish ${id}`,
      `apply    ${apply}`,
    ];
    emit(lines.join('\n'));
    return EXIT.OK;
  }

  if (conflict) {
    const holder = conflict.session;
    const until = new Date(conflict.expiresAt).toISOString();
    return fail(
      `${id} is already started by session ${holder} (lease until ${until})`,
      EXIT.FAIL,
      `wait for the TTL or ask ${holder} to finish or abandon it; run: ${CLI} lease to see every claim`,
    );
  }

  const briefBudget = flags.budget !== undefined && flags.budget !== null && flags.budget !== ''
    ? Number(flags.budget)
    : (sliceConfig.briefBudget ?? 4096);
  if (!Number.isSafeInteger(briefBudget) || briefBudget < 0) {
    return fail(`invalid --budget ${JSON.stringify(flags.budget)}: expected a non-negative integer`, EXIT.USAGE, `example: run: ${CLI} slice start ${id} --budget 4096 --yes`);
  }

  const packet = await assembleSliceBrief({
    main,
    id,
    title,
    doc: promptMode ? null : resolvedSlice.doc,
    slice: promptMode ? null : resolvedSlice,
    worktree,
    branch,
    budget: briefBudget,
    build: flags.index !== false,
  });
  if (packet.fallback && packet.cold) {
    note(`note     index at ${main} is cold; brief carries SLICE CONTRACT only (run \`${CLI} index\` for retrieval)`);
  } else if (packet.fallback && packet.error) {
    note(`note     brief retrieval fell back to SLICE CONTRACT (${packet.error})`);
  }

  if (packet.embeddingNote) note(`note     ${packet.embeddingNote}`);

  const hookValues = (from, to) => sliceHookValues({
    main,
    manifest,
    id,
    slice: resolvedSlice,
    title,
    branch,
    worktree,
    base: baseRef,
    session,
    from,
    to,
  });
  const hookContext = { root, main, manifest, flags, command: 'slice start', id };
  const pre = await runSliceHook('pre-slice-start', {
    ...hookContext,
    base: main,
    values: hookValues(promptMode ? null : preview.from, promptMode ? 'started' : preview.to),
  });
  if (pre.exit !== null) return pre.exit;

  let lease = null;
  if (session !== null) {
    const claimed = await claimSlice(main, id, leaseRel, session, ttlSeconds);
    if (claimed.error) {
      return fail(`the slice could not be leased: ${claimed.error}`, EXIT.FAIL, `run: ${CLI} lease to see every claim`);
    }
    if (claimed.conflict) {
      const holder = claimed.conflict.session;
      const until = new Date(claimed.conflict.expiresAt).toISOString();
      return fail(
        `${id} is already started by session ${holder} (lease until ${until})`,
        EXIT.FAIL,
        `wait for the TTL or ask ${holder} to finish or abandon it; run: ${CLI} lease to see every claim`,
      );
    }
    lease = claimed.mine;
  }

  const worktreeExisted = existsSync(worktree);
  const branchExisted = await branchExists(main, branch);
  const worktreeArgs = ['worktree', 'add', '-b', branch, worktree];
  if (baseRef !== null) worktreeArgs.push(baseRef);
  try {
    await git(main, worktreeArgs);
  } catch (error) {
    const detail = String(error.stderr ?? error.message ?? error).trim().split('\n')[0];
    await discardWorktree(main, worktree, branch, { removeTree: !worktreeExisted, deleteBranch: !branchExisted });
    if (lease !== null) await releaseSlice(main, id, session);
    return fail(`the worktree could not be created: ${detail}`, EXIT.FAIL, `run: git -C ${main} worktree list`);
  }

  const briefExisted = existsSync(briefPath);
  const recordExisted = existsSync(record);
  let briefWritten = false;
  let recordWritten = false;
  const rollbackStart = async () => {
    if (recordWritten && !recordExisted) await rm(record, { force: true }).catch(() => {});
    if (briefWritten && !briefExisted) await rm(briefPath, { force: true }).catch(() => {});
    await discardWorktree(main, worktree, branch, { removeTree: !worktreeExisted, deleteBranch: !branchExisted });
    if (lease !== null) await releaseSlice(main, id, session);
  };

  try {
    await writeCachedBrief(main, briefPath, packet.text);
    briefWritten = true;
  } catch (error) {
    await rollbackStart();
    return fail(`the brief for ${id} could not be written: ${error.message}`, EXIT.FAIL, `check permissions at ${briefPath}`);
  }

  let row = null;
  if (promptMode) {
    try {
      await writeSliceRecord(main, id, {
        id,
        title,
        kind: 'prompt',
        branch,
        worktree: relative(main, worktree),
        createdAt: new Date().toISOString(),
      });
      recordWritten = true;
    } catch (error) {
      await rollbackStart();
      return fail(`the slice record for ${id} could not be written: ${error.message}`, EXIT.FAIL, `check permissions at ${record}`);
    }
  } else {
    try {
      await writeSliceRecord(main, id, {
        id: resolvedSlice.id,
        key: resolvedSlice.key,
        doc: resolvedSlice.doc,
        kind: 'tracked',
        branch,
        worktree: relative(main, worktree),
        createdAt: new Date().toISOString(),
      });
      recordWritten = true;
      row = await planDone(main, id, { doc: resolvedSlice.doc, state: started.state, dryRun: false });
    } catch (error) {
      row = { error: String(error?.message ?? error), remedy: `run: ${CLI} plan status` };
    }
    if (row.error) {
      await rollbackStart();
      return fail(`${branch} exists with its brief, but the tracker row was not updated: ${row.error}`, EXIT.FAIL, row.remedy ?? `run: ${CLI} plan status`);
    }
  }

  await emitSliceTransition(main, {
    subject: promptMode ? id : resolvedSlice.key,
    session,
    data: {
      action: 'slice.start',
      id,
      doc: promptMode ? null : resolvedSlice.doc,
      from: promptMode ? null : row.from,
      to: promptMode ? 'started' : row.to,
      branch,
      base: baseRef,
    },
  });

  const post = await runSliceHook('post-slice-start', {
    ...hookContext,
    base: worktree,
    values: hookValues(promptMode ? null : row.from, promptMode ? 'started' : row.to),
  });

  const bytes = packet.bytes;
  if (session === null) note('note     no session: the slice is not leased; a second start will not see this one');
  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'slice start',
      root,
      id,
      title,
      branch,
      base: baseRef,
      worktree: relative(main, worktree),
      brief: { path: relative(main, briefPath), bytes },
      lease,
      state: promptMode
        ? { row: false, record: relative(main, record) }
        : { from: row.from, to: row.to, changed: row.changed },
      ...(promptMode ? {} : { document: row.docStatus }),
      hooks: hooksJson({ pre: pre.outcome, post: post.outcome, id }),
    });
    return postHookExit(post.outcome, id, flags);
  }
  const lines = [
    `repo     ${root}`,
    `slice    ${id}  ${doc}`,
    `branch   ${branch}${baseRef ? `  (from ${baseRef})` : ''}`,
    `worktree ${relative(main, worktree)}`,
    `brief    ${relative(main, briefPath)}  ${bytes} bytes`,
    lease === null ? 'lease    (none)' : `lease    slice ${id} as ${session}`,
    promptMode
      ? `state    (no tracker row; recorded at ${relative(main, record)})`
      : `state    ${row.from} -> ${row.to}`,
    ...(promptMode ? [] : docStatusLines(row.docStatus)),
    `finish   from ${main}: ${CLI} slice finish ${id}`,
  ];
  emit(lines.join('\n'));
  return postHookExit(post.outcome, id, flags);
}
