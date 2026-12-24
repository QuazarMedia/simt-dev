// Operational lifecycle commands for slices: `status`, `block`, and `gc`.

import { existsSync } from 'node:fs';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';

import { readLeases, withLeaseLock, writeLeases } from '../lease.mjs';
import { CLI } from '../name.mjs';
import { EXIT, emit, emitJson, fail, isJson, note, warnAndNote, writeMode } from '../output/index.mjs';
import { assembleSliceBrief, briefMatchesOptIn, writeCachedBrief } from '../plan/brief.mjs';
import { docStatusLines, planDone } from '../plan/index.mjs';
import { loadPlanState } from '../plan/state.mjs';
import { loadFormat } from '../plan/template.mjs';
import { LOCAL_DIR } from '../state.mjs';
import { git, gitText } from '../sys/git.mjs';
import {
  briefPlace,
  canonicalPath,
  emitSliceTransition,
  gitStatusZ,
  loadSliceConfig,
  mainCheckout,
  places,
  readSliceRecord,
  recordBase,
  releaseSlice,
  removeIfPresent,
  resolveSlice,
  sliceSession,
  validateContainment,
  validateSliceId,
  writeSliceRecord,
} from './slice-shared.mjs';

async function listDirSafe(dir) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

async function readAllRecords(main) {
  const dir = recordBase(main);
  const entries = await listDirSafe(dir);
  const records = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const slug = entry.name.slice(0, -5);
    try {
      const parsed = JSON.parse(await readFile(join(dir, entry.name), 'utf8'));
      records.push({ slug, path: join(dir, entry.name), ...parsed });
    } catch {
      records.push({ slug, path: join(dir, entry.name), corrupt: true });
    }
  }
  return records;
}

async function worktreeTelemetry(main, wtPath, mainHead) {
  if (!existsSync(wtPath)) return null;
  const branch = await gitText(wtPath, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null);
  const entries = await gitStatusZ(wtPath);
  let dirtyCount = 0;
  let untrackedCount = 0;
  for (const e of entries) {
    if (e.x === '?' && e.y === '?') untrackedCount += 1;
    else dirtyCount += 1;
  }
  let ahead = 0;
  let behind = 0;
  if (mainHead !== null) {
    ahead = Number(await gitText(wtPath, ['rev-list', '--count', `${mainHead}..HEAD`]).catch(() => '0'));
    behind = Number(await gitText(wtPath, ['rev-list', '--count', `HEAD..${mainHead}`]).catch(() => '0'));
  }
  return {
    path: relative(main, wtPath).split(sep).join('/'),
    branch,
    ahead,
    behind,
    dirtyCount,
    untrackedCount,
  };
}

async function briefTelemetry(main, slug, now) {
  const { briefPath } = briefPlace(main, slug);
  try {
    const info = await stat(briefPath);
    return {
      exists: true,
      path: relative(main, briefPath).split(sep).join('/'),
      bytes: info.size,
      ageSeconds: Math.max(0, Math.floor((now - info.mtimeMs) / 1000)),
    };
  } catch {
    return { exists: false, path: relative(main, briefPath).split(sep).join('/'), bytes: 0, ageSeconds: null };
  }
}

/**
 * What to run for a lease file that cannot be read.
 *
 * Moved aside rather than removed: the claims in it are other sessions' state, and a reader
 * who finds the damage was a stray character can put the file back. Nothing else needs
 * repairing, because `lease` and `slice start` write a fresh file on the next claim.
 */
export const leaseFileRemedy = (file) => `run: mv ${file} ${file}.bad`;

/**
 * Every active slice with its worktree, leases and anomalies. A lease file that cannot be
 * read comes back as `leaseError`, because reading it as empty makes the leases it holds
 * disappear from the report, and a slice that is leased then reads as unleased.
 */
export async function collectSliceStatus(root, id = null, { doc = null } = {}) {
  const main = await mainCheckout(root);
  const sliceConfig = await loadSliceConfig(main);
  if (id) {
    const slugCheck = validateSliceId(id);
    if (slugCheck.error) return { error: slugCheck.error, code: EXIT.USAGE, remedy: slugCheck.remedy };
  }
  const now = Date.now();
  const mainHead = await gitText(main, ['rev-parse', 'HEAD']).catch(() => null);
  const loaded = await loadPlanState(main).catch(() => null);
  const slices = loaded && !loaded.error ? loaded.slices.filter((s) => !s.archived) : [];
  const format = loaded && !loaded.error ? loaded.format : null;
  const activeRoleIds = new Set(
    [format?.roleIds?.get('started'), format?.roleIds?.get('review'), format?.roleIds?.get('blocked')].filter(Boolean),
  );

  const records = await readAllRecords(main);
  const worktreeBase = join(main, sliceConfig.worktreeDir ?? join(LOCAL_DIR, 'worktrees'));
  const wtDirs = (await listDirSafe(worktreeBase)).filter((d) => d.isDirectory()).map((d) => d.name);
  const briefFiles = (await listDirSafe(join(main, LOCAL_DIR, 'briefs')))
    .filter((f) => f.isFile() && f.name.endsWith('.md'))
    .map((f) => f.name.slice(0, -3));

  const leaseRead = await readLeases(main);
  const sliceLeases = (leaseRead.leases ?? []).filter((l) => l.kind === 'slice');

  const slugs = new Set();
  for (const s of slices) {
    if (activeRoleIds.has(s.state) || (id && s.id.toLowerCase() === id.toLowerCase())) {
      slugs.add(s.id.toLowerCase());
    }
  }
  for (const r of records) slugs.add(r.slug);
  for (const w of wtDirs) slugs.add(w.toLowerCase());
  for (const l of sliceLeases) if (typeof l.slice === 'string') slugs.add(l.slice.toLowerCase());
  for (const b of briefFiles) slugs.add(b.toLowerCase());

  const filterSlug = id ? id.toLowerCase() : null;
  const items = [];
  const anomalies = [];

  for (const slug of [...slugs].sort()) {
    if (filterSlug && slug !== filterSlug) continue;
    const matchedTracked = slices.filter((s) => s.id.toLowerCase() === slug && (!doc || s.docName.includes(doc)));
    const record = records.find((r) => r.slug === slug) ?? null;
    const promptRecord = record && record.kind !== 'tracked' ? record : null;
    const primaryTracked =
      matchedTracked.find((s) => record?.doc && s.docName === record.doc) ??
      matchedTracked.find((s) => activeRoleIds.has(s.state)) ??
      matchedTracked[0] ??
      null;

    const wt = await worktreeTelemetry(main, places(main, slug, sliceConfig).worktree, mainHead);
    const brief = await briefTelemetry(main, slug, now);
    const leases = sliceLeases
      .filter((l) => typeof l.slice === 'string' && l.slice.toLowerCase() === slug)
      .map((l) => ({
        session: l.session,
        expiresAt: new Date(l.expiresAt).toISOString(),
        remainingSeconds: Math.max(0, Math.floor((l.expiresAt - now) / 1000)),
        expired: l.expiresAt <= now,
      }));

    const itemAnomalies = [];
    const isTrackedActive = primaryTracked !== null && activeRoleIds.has(primaryTracked.state);
    if (wt !== null && !isTrackedActive && promptRecord === null) {
      itemAnomalies.push({ kind: 'orphaned-worktree', detail: `${wt.path} has no active slice or prompt record` });
    }
    if (wt === null && isTrackedActive) {
      itemAnomalies.push({ kind: 'state-mismatch', detail: `${primaryTracked.id} is ${primaryTracked.state} with no worktree` });
    }
    if (wt === null && promptRecord !== null) {
      itemAnomalies.push({ kind: 'missing-worktree', detail: `prompt slice ${slug} has no worktree` });
    }
    if (wt !== null && primaryTracked !== null && !activeRoleIds.has(primaryTracked.state) && promptRecord === null) {
      itemAnomalies.push({ kind: 'state-mismatch', detail: `worktree exists while ${primaryTracked.id} is ${primaryTracked.state}` });
    }
    for (const l of leases) {
      if (l.expired) itemAnomalies.push({ kind: 'expired-lease', detail: `lease for ${l.session} expired at ${l.expiresAt}` });
    }
    if (brief.exists && wt === null && !isTrackedActive && promptRecord === null) {
      itemAnomalies.push({ kind: 'dangling-brief', detail: `${brief.path} has no active slice or worktree` });
    }

    for (const a of itemAnomalies) anomalies.push({ slug, ...a });
    items.push({
      id: primaryTracked?.id ?? promptRecord?.id ?? slug,
      slug,
      kind: primaryTracked ? 'tracked' : promptRecord ? 'prompt' : 'orphan',
      doc: primaryTracked?.docName ?? null,
      state: primaryTracked?.state ?? (promptRecord ? 'prompt' : null),
      worktree: wt,
      leases,
      brief,
      anomalies: itemAnomalies,
    });
  }

  if (filterSlug && items.length === 0) {
    return { error: `no active slice, worktree, lease or brief for ${id}`, code: EXIT.USAGE, remedy: `run: ${CLI} slice status` };
  }
  return {
    root,
    slices: items,
    anomalies,
    ...(leaseRead.error ? { leaseError: { file: leaseRead.file, detail: leaseRead.error } } : {}),
  };
}

export async function statusSlices(root, id, flags) {
  const result = await collectSliceStatus(root, id, { doc: flags.doc ?? null });
  if (result.error) return fail(result.error, result.code, result.remedy);
  const { slices: items, anomalies, leaseError } = result;

  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'slice status',
      root,
      slices: items,
      anomalies,
      ...(leaseError ? { leaseError, remedy: leaseFileRemedy(leaseError.file) } : {}),
    });
    return EXIT.OK;
  }

  const lines = [`repo     ${root}`];
  if (leaseError) lines.push(`leases   ${leaseError.detail}; ${leaseFileRemedy(leaseError.file)}`);
  if (items.length === 0) {
    lines.push(leaseError ? 'slices   (none found; the claims in the lease file above could not be read)' : 'slices   (none active)');
    emit(lines.join('\n'));
    return EXIT.OK;
  }
  for (const item of items) {
    const wtPart = item.worktree
      ? `${item.worktree.branch} (+${item.worktree.ahead}/-${item.worktree.behind}, dirty ${item.worktree.dirtyCount}, untracked ${item.worktree.untrackedCount})`
      : 'no worktree';
    const leasePart = item.leases.length === 0
      ? 'unleased'
      : item.leases.map((l) => `${l.session} (${l.expired ? 'EXPIRED' : `${l.remainingSeconds}s`})`).join(', ');
    const briefPart = item.brief.exists ? `brief ${item.brief.bytes}B (${item.brief.ageSeconds}s)` : 'no brief';
    lines.push(`slice    ${item.id.padEnd(10)} ${String(item.state ?? item.kind).padEnd(12)} ${wtPart}  |  ${leasePart}  |  ${briefPart}`);
    for (const a of item.anomalies) lines.push(`  ! ${a.kind}: ${a.detail}`);
  }
  emit(lines.join('\n'));
  return EXIT.OK;
}

export async function blockSlice(root, id, flags) {
  const mode = writeMode(flags);
  const slugCheck = validateSliceId(id);
  if (slugCheck.error) return fail(slugCheck.error, EXIT.USAGE, slugCheck.remedy);

  const reason = typeof flags.reason === 'string' ? flags.reason.trim() : '';
  if (!reason) {
    return fail(
      `${CLI} slice block needs --reason "<text>"`,
      EXIT.USAGE,
      `run: ${CLI} slice block ${id} --reason "waiting on upstream fix" --yes`,
    );
  }
  if (/[|\n\r]/.test(reason)) {
    return fail('--reason cannot contain a pipe or newline', EXIT.USAGE, `simplify --reason and retry`);
  }

  const main = await mainCheckout(root);
  const docFilter = flags.doc ?? null;
  const resolved = await resolveSlice(main, id, docFilter);
  if (resolved.error) return fail(resolved.error, EXIT.USAGE, resolved.remedy);

  const loaded = await loadFormat(main);
  if (loaded.error) return fail(loaded.error, EXIT.USAGE, loaded.remedy);
  const fmt = loaded.format;
  const blockedId = fmt.roleIds?.get('blocked');
  const blockedDisplay = fmt.blockedWrite ?? (blockedId ? fmt.canonical(blockedId) : null) ?? fmt.canonical('blocked') ?? 'Blocked';

  const docOpt = docFilter ? ` --doc ${JSON.stringify(docFilter)}` : '';
  const force = flags.force === true;
  const session = sliceSession(flags);
  const apply = `run: ${CLI} slice block ${id} --reason ${JSON.stringify(reason)}${docOpt}${force ? ' --force' : ''} --yes`;

  const preview = await planDone(main, id, {
    doc: resolved.slice.doc,
    state: blockedDisplay,
    note: `blocked: ${reason}`,
    dryRun: true,
  });
  if (preview.error) return fail(preview.error, EXIT.USAGE, preview.remedy ?? `run: ${CLI} plan status`);

  if (!mode.apply) {
    if (isJson(flags)) {
      emitJson({
        ok: true,
        command: 'slice block',
        root,
        id,
        dryRun: true,
        reason,
        state: { from: preview.from, to: preview.to, changed: preview.wouldChange },
        remedy: apply,
      });
      return EXIT.OK;
    }
    emit([
      `repo     ${root}`,
      `slice    ${id}  ${resolved.slice.doc}`,
      `state    ${preview.from} -> ${preview.to}`,
      `reason   ${reason}`,
      `apply    ${apply}`,
    ].join('\n'));
    return EXIT.OK;
  }

  const row = await planDone(main, id, {
    doc: resolved.slice.doc,
    state: blockedDisplay,
    note: `blocked: ${reason}`,
    dryRun: false,
  });
  if (row.error) return fail(row.error, EXIT.FAIL, row.remedy ?? `run: ${CLI} plan status`);

  const releaseRequested = session !== null || force;
  const released = releaseRequested ? await releaseSlice(main, id, session, { force }) : { released: false };

  await emitSliceTransition(main, {
    subject: resolved.slice.key,
    session,
    data: {
      action: 'slice.block',
      id,
      doc: resolved.slice.doc,
      from: row.from,
      to: row.to,
      reason,
    },
  });

  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'slice block',
      root,
      id,
      reason,
      leaseReleased: released.released === true,
      state: { from: row.from, to: row.to, changed: row.changed },
      document: row.docStatus,
    });
    return EXIT.OK;
  }
  emit([
    `repo     ${root}`,
    `slice    ${id}  ${resolved.slice.doc}`,
    `state    ${row.from} -> ${row.to}`,
    ...docStatusLines(row.docStatus),
    `reason   ${reason}`,
    `lease    ${released.released ? 'released' : 'unchanged'}`,
  ].join('\n'));
  return EXIT.OK;
}

export async function gcSlices(root, flags) {
  const mode = writeMode(flags);
  const main = await mainCheckout(root);
  const sliceConfig = await loadSliceConfig(main);
  const now = Date.now();
  const mainHead = await gitText(main, ['rev-parse', 'HEAD']).catch(() => null);

  const loaded = await loadPlanState(main).catch(() => null);
  const slices = loaded && !loaded.error ? loaded.slices.filter((s) => !s.archived) : [];
  const format = loaded && !loaded.error ? loaded.format : null;
  const activeRoleIds = new Set(
    [format?.roleIds?.get('started'), format?.roleIds?.get('review'), format?.roleIds?.get('blocked')].filter(Boolean),
  );
  const activeSlugs = new Set(slices.filter((s) => activeRoleIds.has(s.state)).map((s) => s.id.toLowerCase()));

  const records = await readAllRecords(main);
  const worktreeBase = join(main, sliceConfig.worktreeDir ?? join(LOCAL_DIR, 'worktrees'));
  const wtDirs = (await listDirSafe(worktreeBase)).filter((d) => d.isDirectory()).map((d) => d.name);

  const orphanedWorktrees = [];
  const skippedWorktrees = [];
  const livePromptSlugs = new Set();

  for (const r of records) {
    if (r.kind !== 'tracked' && existsSync(places(main, r.slug, sliceConfig).worktree)) {
      livePromptSlugs.add(r.slug);
    }
  }

  for (const dirName of wtDirs) {
    const slug = dirName.toLowerCase();
    const wtPath = join(worktreeBase, dirName);
    if (!validateContainment(main, slug, sliceConfig).ok) continue;
    if (activeSlugs.has(slug) || livePromptSlugs.has(slug)) continue;
    const tel = await worktreeTelemetry(main, wtPath, mainHead);
    if (!tel) continue;
    if (tel.dirtyCount > 0 || tel.untrackedCount > 0 || tel.ahead > 0) {
      skippedWorktrees.push({
        slug,
        path: tel.path,
        reason: `${tel.ahead} unmerged commit(s), ${tel.dirtyCount} dirty, ${tel.untrackedCount} untracked`,
      });
    } else {
      orphanedWorktrees.push({ slug, path: tel.path, absPath: wtPath, branch: tel.branch });
    }
  }

  const pruneDry = await gitText(main, ['worktree', 'prune', '--dry-run', '--verbose']).catch(() => '');
  const staleAdmin = pruneDry ? pruneDry.split('\n').filter(Boolean) : [];

  const orphanRemovingSet = new Set(orphanedWorktrees.map((o) => o.slug));
  const completedRecords = records.filter((r) => {
    const wtPath = places(main, r.slug, sliceConfig).worktree;
    return !existsSync(wtPath) || orphanRemovingSet.has(r.slug);
  });

  const briefDir = join(main, LOCAL_DIR, 'briefs');
  const briefEntries = (await listDirSafe(briefDir)).filter((f) => f.isFile() && f.name.endsWith('.md'));
  const liveWorktreeSlugs = new Set(wtDirs.map((d) => d.toLowerCase()).filter((s) => !orphanRemovingSet.has(s)));
  const danglingBriefs = briefEntries
    .map((f) => ({ slug: f.name.slice(0, -3).toLowerCase(), path: relative(main, join(briefDir, f.name)).split(sep).join('/'), absPath: join(briefDir, f.name) }))
    .filter((b) => !activeSlugs.has(b.slug) && !livePromptSlugs.has(b.slug) && !liveWorktreeSlugs.has(b.slug));

  const leaseRead = await readLeases(main);
  const expiredLeases = (leaseRead.leases ?? []).filter((l) => l.kind === 'slice' && l.expiresAt <= now);

  const summary = {
    orphanedWorktrees: orphanedWorktrees.map(({ slug, path, branch }) => ({ slug, path, branch })),
    skippedWorktrees,
    staleWorktreeAdmin: staleAdmin,
    completedRecords: completedRecords.map((r) => ({ slug: r.slug, path: relative(main, r.path).split(sep).join('/') })),
    danglingBriefs: danglingBriefs.map(({ slug, path }) => ({ slug, path })),
    expiredLeases: expiredLeases.map((l) => ({ slice: l.slice, session: l.session, expiresAt: new Date(l.expiresAt).toISOString() })),
  };

  const apply = `run: ${CLI} slice gc --yes`;
  if (!mode.apply) {
    if (isJson(flags)) {
      emitJson({ ok: true, command: 'slice gc', root, dryRun: true, ...summary, remedy: apply });
      return EXIT.OK;
    }
    const lines = [
      `repo     ${root}`,
      `worktree ${orphanedWorktrees.length} orphaned clean (${skippedWorktrees.length} dirty/unmerged skipped)`,
      `prune    ${staleAdmin.length} stale admin entry(s)`,
      `records  ${completedRecords.length} stale slice record(s)`,
      `briefs   ${danglingBriefs.length} dangling brief(s)`,
      `leases   ${expiredLeases.length} expired slice lease(s)`,
      `apply    ${apply}`,
    ];
    emit(lines.join('\n'));
    return EXIT.OK;
  }

  for (const wt of orphanedWorktrees) {
    const removed = await git(main, ['worktree', 'remove', wt.absPath], { allowFailure: true });
    if (removed === null && existsSync(wt.absPath)) {
      const top = canonicalPath(wt.absPath);
      if (top !== canonicalPath(main)) await rm(wt.absPath, { recursive: true, force: true }).catch(() => {});
    }
    if (wt.branch && wt.branch !== 'HEAD') {
      await git(main, ['branch', '-d', wt.branch], { allowFailure: true });
    }
  }
  await git(main, ['worktree', 'prune'], { allowFailure: true });
  for (const rec of completedRecords) await removeIfPresent(rec.path);
  for (const b of danglingBriefs) await removeIfPresent(b.absPath);
  if (expiredLeases.length > 0) {
    await withLeaseLock(main, async () => {
      const fresh = await readLeases(main);
      if (fresh.error !== null) return;
      const kept = fresh.leases.filter((l) => !(l.kind === 'slice' && l.expiresAt <= now));
      await writeLeases(main, kept);
    }).catch(() => {});
  }

  if (isJson(flags)) {
    emitJson({ ok: true, command: 'slice gc', root, pruned: true, ...summary });
    return EXIT.OK;
  }
  emit([
    `repo     ${root}`,
    `removed  ${orphanedWorktrees.length} orphaned worktree(s), ${completedRecords.length} record(s), ${danglingBriefs.length} brief(s), ${expiredLeases.length} expired lease(s)`,
    `pruned   ${staleAdmin.length} stale git admin entry(s)`,
    ...(skippedWorktrees.length > 0 ? [`skipped  ${skippedWorktrees.map((s) => `${s.path} (${s.reason})`).join('; ')}`] : []),
  ].join('\n'));
  return EXIT.OK;
}

export async function briefSlice(root, id, flags) {
  const slugCheck = validateSliceId(id);
  if (slugCheck.error) return fail(slugCheck.error, EXIT.USAGE, slugCheck.remedy);

  const main = await mainCheckout(root);
  const sliceConfig = await loadSliceConfig(main);
  const contained = validateContainment(main, id, sliceConfig);
  if (contained.error) return fail(contained.error, EXIT.USAGE, contained.remedy);

  const budget = flags.budget !== undefined && flags.budget !== null && flags.budget !== ''
    ? Number(flags.budget)
    : (sliceConfig.briefBudget ?? 4096);
  if (!Number.isSafeInteger(budget) || budget < 0) {
    return fail(`invalid --budget ${JSON.stringify(flags.budget)}: expected a non-negative integer`, EXIT.USAGE, `example: run: ${CLI} slice brief ${id} --budget 4096`);
  }

  const docFilter = flags.doc ?? null;
  const resolved = await resolveSlice(main, id, docFilter);
  const record = resolved.error ? await readSliceRecord(main, id) : null;
  const promptMode = record !== null && record.kind !== 'tracked';
  if (resolved.error && !promptMode) {
    return fail(resolved.error, EXIT.USAGE, resolved.remedy);
  }

  const title = promptMode ? record.title : resolved.slice.title;
  const doc = promptMode ? null : resolved.slice.doc;
  const { branch, worktree } = places(main, id, sliceConfig);
  const { briefPath } = briefPlace(main, id);
  const briefRel = relative(main, briefPath).split(sep).join('/');
  const mainHead = await gitText(main, ['rev-parse', 'HEAD']).catch(() => null);

  let existingText = null;
  let briefMtime = null;
  try {
    const st = await stat(briefPath);
    briefMtime = st.mtimeMs;
    existingText = await briefMatchesOptIn(main, briefPath) ? await readFile(briefPath, 'utf8') : null;
  } catch {
    existingText = null;
  }

  let stale = existingText === null;
  if (!stale && !promptMode && resolved.slice.path) {
    const docStat = await stat(resolved.slice.path).catch(() => null);
    if (docStat && briefMtime !== null && docStat.mtimeMs > briefMtime) stale = true;
  }
  if (!stale && record?.briefHead && mainHead && record.briefHead !== mainHead) {
    stale = true;
  }

  if (existingText !== null && flags.refresh !== true) {
    if (isJson(flags)) {
      emitJson({
        ok: true,
        command: 'slice brief',
        root,
        id,
        refreshed: false,
        stale,
        path: briefRel,
        bytes: Buffer.byteLength(existingText, 'utf8'),
        budget,
        text: existingText,
        ...(stale ? { remedy: `run: ${CLI} slice brief ${id} --refresh` } : {}),
      });
      return EXIT.OK;
    }
    if (stale) note(`note     brief is stale (tracker or HEAD moved); refresh with: ${CLI} slice brief ${id} --refresh`);
    emit(existingText);
    return EXIT.OK;
  }

  const assembled = await assembleSliceBrief({
    main,
    id,
    title,
    doc,
    slice: promptMode ? null : resolved.slice,
    worktree,
    branch,
    budget,
    build: flags.index !== false,
  });
  await writeCachedBrief(main, briefPath, assembled.text);
  if (assembled.embeddingNote) warnAndNote(assembled.embeddingNote, { json: isJson(flags) });
  if (record !== null) {
    await writeSliceRecord(main, id, { ...record, briefHead: mainHead }).catch(() => {});
  }

  if (assembled.fallback && assembled.cold) {
    note(`note     index at ${main} is cold; brief carries SLICE CONTRACT only (run \`${CLI} index\` for retrieval)`);
  }
  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'slice brief',
      root,
      id,
      refreshed: true,
      stale: false,
      path: briefRel,
      bytes: assembled.bytes,
      budget,
      cold: assembled.cold,
      fallback: assembled.fallback,
      text: assembled.text,
    });
    return EXIT.OK;
  }
  emit(assembled.text);
  return EXIT.OK;
}
