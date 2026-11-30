// Agent continuation commands for slices (`handoff` and `resume`).

import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { buildCapsule, checkResume, reopenFor } from '../coordination/handoff.mjs';
import { digestOf } from '../knowledge/observations.mjs';
import { DEFAULT_TTL_SECONDS, activeLeases, readLeases } from '../lease.mjs';
import { readLedger, treeId } from '../ledger/index.mjs';
import { CLI } from '../name.mjs';
import { EXIT, emit, emitJson, fail, isJson, writeMode } from '../output/index.mjs';
import { parseSliceSection } from '../plan/brief.mjs';
import { loadPlanState } from '../plan/state.mjs';
import { scanText } from '../secrets.mjs';
import { LOCAL_DIR } from '../state.mjs';
import { git, gitText } from '../sys/git.mjs';
import { canonicalJson } from '../util/canonical.mjs';
import {
  briefPlace,
  claimSlice,
  gitStatusZ,
  loadSliceConfig,
  mainCheckout,
  places,
  readSliceRecord,
  resolveSlice,
  sliceLeaseRel,
  sliceSession,
  validateContainment,
  validateSliceId,
} from './slice-shared.mjs';

const TEST_CMD_RE = /^(?:node\s+--test\b|npm\s+(?:run\s+)?test\b|pytest\b|uv\s+run\b.*\bpytest\b|poetry\s+run\b.*\bpytest\b|\.\/gradlew\s+test\b)/i;

export function handoffPath(main, id) {
  return join(main, LOCAL_DIR, 'slices', `${id.toLowerCase()}.handoff.json`);
}

export async function resolveTarget(root, id, flags, { requireWorktree = true } = {}) {
  const slugCheck = validateSliceId(id);
  if (slugCheck.error) return { error: slugCheck.error, code: EXIT.USAGE, remedy: slugCheck.remedy };

  const main = await mainCheckout(root);
  const sliceConfig = await loadSliceConfig(main);
  const contained = validateContainment(main, id, sliceConfig);
  if (contained.error) return { error: contained.error, code: EXIT.USAGE, remedy: contained.remedy };

  const docFilter = flags.doc ?? null;
  const resolved = await resolveSlice(main, id, docFilter);
  const record = resolved.error ? await readSliceRecord(main, id) : null;
  const promptMode = record !== null && record.kind !== 'tracked';
  if (resolved.error && !promptMode) {
    return { error: resolved.error, code: EXIT.USAGE, remedy: resolved.remedy };
  }

  const slice = promptMode ? null : resolved.slice;
  const title = promptMode ? record.title : slice.title;
  const doc = promptMode ? null : slice.doc;
  const section = promptMode ? '' : (slice.section ?? '');
  const { branch, worktree } = places(main, id, sliceConfig);
  const worktreeRel = relative(main, worktree).split(sep).join('/');
  const worktreeExists = existsSync(worktree);
  if (requireWorktree && !worktreeExists) {
    return {
      error: `worktree ${worktreeRel} does not exist for ${id}`,
      code: EXIT.FAIL,
      remedy: `run: ${CLI} slice start ${id}`,
    };
  }
  return {
    main,
    sliceConfig,
    slug: slugCheck.slug,
    id: slice?.id ?? record?.id ?? id,
    title,
    doc,
    section,
    slice,
    record,
    promptMode,
    branch,
    worktree,
    worktreeRel,
    worktreeExists,
  };
}

export async function readCombinedLedger(main, worktree) {
  const mainLedger = await readLedger(main).catch(() => ({ entries: [], errors: [] }));
  const entries = [...(mainLedger.entries ?? [])];
  if (worktree && worktree !== main && existsSync(worktree)) {
    const wtLedger = await readLedger(worktree).catch(() => ({ entries: [], errors: [] }));
    entries.push(...(wtLedger.entries ?? []));
  }
  return entries;
}

export function passingReceiptsForTree(entries, tree) {
  if (!tree) return [];
  const scoped = entries.filter(
    (e) => e && (e.subjectTree === tree || e.indexTree === tree || e.tree === tree),
  );
  const latest = new Map();
  for (const entry of scoped) {
    const key = typeof entry.gate === 'string' ? `gate:${entry.gate}` : `cmd:${entry.cmd}`;
    latest.set(key, entry);
  }
  const receipts = [];
  for (const [identity, entry] of latest.entries()) {
    if (entry.exit !== 0) continue;
    if (entry.outcome === 'timeout' || entry.outcome === 'cancelled') continue;
    receipts.push({
      identity,
      cmd: entry.cmd ?? null,
      kind: entry.kind ?? null,
      gate: entry.gate ?? null,
      receipt: entry.outputDigest ?? 'exit-0',
      revision: tree,
    });
  }
  return receipts.sort((a, b) => a.identity.localeCompare(b.identity));
}

export async function worktreeTelemetrySummary(worktree, mainHead) {
  const head = await gitText(worktree, ['rev-parse', 'HEAD']).catch(() => null);
  const statusEntries = await gitStatusZ(worktree);
  let dirtyCount = 0;
  let untrackedCount = 0;
  for (const e of statusEntries) {
    if (e.x === '?' && e.y === '?') untrackedCount += 1;
    else dirtyCount += 1;
  }
  let ahead = 0;
  let behind = 0;
  if (mainHead && head) {
    ahead = Number(await gitText(worktree, ['rev-list', '--count', `${mainHead}..HEAD`]).catch(() => '0'));
    behind = Number(await gitText(worktree, ['rev-list', '--count', `HEAD..${mainHead}`]).catch(() => '0'));
  }
  const numstatRaw = mainHead
    ? await git(worktree, ['diff', '--numstat', mainHead], { allowFailure: true }).catch(() => '')
    : '';
  const files = [];
  for (const line of String(numstatRaw ?? '').split('\n')) {
    if (!line.trim()) continue;
    const [addedRaw, deletedRaw, ...pathParts] = line.split('\t');
    const path = pathParts.join('\t');
    if (!path) continue;
    files.push({
      path,
      added: addedRaw === '-' ? 0 : Number(addedRaw),
      deleted: deletedRaw === '-' ? 0 : Number(deletedRaw),
    });
  }
  return { head, ahead, behind, dirtyCount, untrackedCount, files };
}

function intentDigestFor({ id, title, doc, section, slice }) {
  return digestOf(
    canonicalJson({
      id,
      doc: doc ?? null,
      title: String(title ?? ''),
      section: String(section ?? ''),
      depends: slice?.depends ?? [],
    }),
  );
}

async function sliceLeaseInfo(main, id, worktree) {
  const read = await readLeases(main);
  if (read.error !== null) return { error: read.error, lease: null, active: [] };
  const leaseRel = sliceLeaseRel(main, worktree);
  const idLower = id.toLowerCase();
  const matching = (read.leases ?? []).filter(
    (l) =>
      (l.kind === 'slice' && typeof l.slice === 'string' && l.slice.toLowerCase() === idLower) ||
      (leaseRel !== null && l.path === leaseRel),
  );
  matching.sort((a, b) => (b.expiresAt ?? 0) - (a.expiresAt ?? 0));
  const now = Date.now();
  const active = activeLeases(read, now).filter((l) => matching.includes(l));
  return {
    error: null,
    lease: active[0] ?? matching[0] ?? null,
    active,
    expired: matching.find((l) => l.expiresAt <= now) ?? null,
    leaseRel,
  };
}

function remainingAcceptanceItems(extracted, receipts) {
  const passedCmds = new Set(receipts.map((r) => String(r.cmd ?? '').trim()).filter(Boolean));
  const remaining = [];
  for (const cmd of extracted.commands) {
    if (TEST_CMD_RE.test(cmd) && !passedCmds.has(cmd.trim())) {
      const covered = receipts.some((r) => r.cmd && (r.cmd === cmd || (/\bnpm\s+(?:run\s+)?test\b/.test(r.cmd))));
      if (!covered) remaining.push(`run: ${cmd}`);
    }
  }
  if (remaining.length === 0 && extracted.acceptance.length > 0 && receipts.length === 0) {
    for (const item of extracted.acceptance) remaining.push(item);
  }
  return remaining;
}

function buildBoundedSliceCapsule({
  goal,
  intentDigest,
  targetIdentity,
  incarnation,
  snapshotDigest,
  revision,
  completed,
  uncertainty,
  nextAction,
  admissible,
  seconds,
}) {
  // Check raw inputs before truncation so a secret cannot be trimmed away and hidden.
  const preCheck = canonicalJson({ goal, targetIdentity, completed, uncertainty, nextAction });
  const preFindings = scanText(preCheck);
  if (preFindings.length > 0) {
    throw new Error(
      `a capsule excludes secrets and credentials (${preFindings[0].kind}: ${preFindings[0].preview}); refused rather than silently redacted`,
    );
  }

  let trimmedCompleted = completed.slice(0, 8).map((c) => ({
    obligation: String(c.obligation).slice(0, 80),
    receipt: String(c.receipt).slice(0, 40),
    revision: String(c.revision).slice(0, 16),
  }));
  let trimmedUncertainty = uncertainty.slice(0, 4).map((u) => ({
    id: String(u.id).slice(0, 32),
    reason: String(u.reason).slice(0, 120),
  }));

  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return buildCapsule({
        goal: String(goal).slice(0, 240),
        intent: { digest: intentDigest },
        target: { identity: targetIdentity, incarnation },
        snapshot: { digest: snapshotDigest, revision },
        completed: trimmedCompleted,
        uncertainty: trimmedUncertainty,
        next: { action: nextAction, admissible },
        budget: { actions: null, seconds: seconds ?? null },
      });
    } catch (error) {
      if (!/over the \d+ bound/.test(error.message) || attempt === 3) throw error;
      if (trimmedUncertainty.length > 1) trimmedUncertainty = trimmedUncertainty.slice(0, Math.ceil(trimmedUncertainty.length / 2));
      else if (trimmedCompleted.length > 2) trimmedCompleted = trimmedCompleted.slice(0, Math.ceil(trimmedCompleted.length / 2));
      else {
        trimmedUncertainty = [];
        trimmedCompleted = trimmedCompleted.slice(0, 1);
      }
    }
  }
}

export async function handoffSlice(root, id, flags) {
  const mode = writeMode(flags);
  const target = await resolveTarget(root, id, flags, { requireWorktree: true });
  if (target.error) return fail(target.error, target.code, target.remedy);

  const { main, slug, id: sliceId, title, doc, section, slice, branch, worktree, worktreeRel } = target;
  const mainHead = await gitText(main, ['rev-parse', 'HEAD']).catch(() => null);
  const tel = await worktreeTelemetrySummary(worktree, mainHead);
  if (!tel.head) {
    return fail(`worktree ${worktreeRel} has no readable HEAD`, EXIT.FAIL, `inspect ${worktreeRel} with git status`);
  }
  const wtTree = await treeId(worktree);
  const entries = await readCombinedLedger(main, worktree);
  const receipts = passingReceiptsForTree(entries, wtTree);
  const extracted = parseSliceSection(section);
  const remaining = remainingAcceptanceItems(extracted, receipts);
  const leaseInfo = await sliceLeaseInfo(main, sliceId, worktree);
  if (leaseInfo.error) return fail(leaseInfo.error, EXIT.FAIL, `inspect .simt/local/leases.json`);

  const session = sliceSession(flags);
  const activeLease = leaseInfo.active[0] ?? null;
  if (activeLease && session !== null && activeLease.session !== session) {
    return fail(
      `${sliceId} is leased to ${activeLease.session}, not ${session}`,
      EXIT.FAIL,
      `handoff from the owning session or wait for lease expiry`,
    );
  }

  const intentDigest = intentDigestFor({ id: sliceId, title, doc, section, slice });
  const uncertainty = remaining.map((reason, idx) => ({ id: `acc-${idx + 1}`, reason }));
  if (tel.dirtyCount > 0 || tel.untrackedCount > 0) {
    uncertainty.push({
      id: 'worktree-dirty',
      reason: `${tel.dirtyCount} dirty, ${tel.untrackedCount} untracked`,
    });
  }

  let capsule;
  try {
    capsule = buildBoundedSliceCapsule({
      goal: `${sliceId}: ${title}`,
      intentDigest,
      targetIdentity: `${doc ?? 'prompt'}:${sliceId}`,
      incarnation: tel.head,
      snapshotDigest: wtTree,
      revision: `${tel.ahead}/${tel.behind}`,
      completed: receipts.map((r) => ({
        obligation: r.identity,
        receipt: r.receipt,
        revision: r.revision,
      })),
      uncertainty,
      nextAction: remaining.length === 0 ? `${CLI} slice finish ${sliceId} --yes` : `${CLI} slice verify ${sliceId}`,
      admissible: remaining.length === 0,
      seconds: activeLease ? Math.max(0, Math.floor((activeLease.expiresAt - Date.now()) / 1000)) : null,
    });
  } catch (error) {
    return fail(error.message, EXIT.FAIL, `remove secrets from slice metadata and retry`);
  }

  const finalScan = scanText(canonicalJson(capsule));
  if (finalScan.length > 0) {
    return fail(
      `a capsule excludes secrets and credentials (${finalScan[0].kind}: ${finalScan[0].preview}); refused rather than silently redacted`,
      EXIT.FAIL,
      `remove secrets from slice metadata and retry`,
    );
  }

  const outFile = handoffPath(main, slug);
  const outRel = relative(main, outFile).split(sep).join('/');
  const handoffRecord = {
    schema: 'simt.slice-handoff/1',
    id: sliceId,
    slug,
    doc,
    branch,
    worktree: worktreeRel,
    createdAt: new Date().toISOString(),
    intentDigest,
    mainHead,
    worktreeHead: tel.head,
    worktreeTree: wtTree,
    ahead: tel.ahead,
    behind: tel.behind,
    diffstat: {
      files: tel.files.slice(0, 25),
      dirtyCount: tel.dirtyCount,
      untrackedCount: tel.untrackedCount,
    },
    receipts,
    remainingAcceptance: remaining,
    lease: activeLease
      ? {
          session: activeLease.session,
          path: activeLease.path,
          expiresAt: new Date(activeLease.expiresAt).toISOString(),
          expiresAtMs: activeLease.expiresAt,
        }
      : null,
    capsule,
  };

  const docOpt = doc ? ` --doc ${JSON.stringify(doc)}` : '';
  const sessOpt = session ? ` --session ${JSON.stringify(session)}` : '';
  const apply = `run: ${CLI} slice handoff ${sliceId}${docOpt}${sessOpt} --yes`;

  if (!mode.apply) {
    if (isJson(flags)) {
      emitJson({
        ok: true,
        command: 'slice handoff',
        root,
        id: sliceId,
        dryRun: true,
        path: outRel,
        ...handoffRecord,
        remedy: apply,
      });
      return EXIT.OK;
    }
    emit([
      `repo     ${root}`,
      `slice    ${sliceId}  ${doc ?? 'prompt'}`,
      `head     ${tel.head.slice(0, 7)}  tree=${wtTree.slice(0, 7)}  (+${tel.ahead}/-${tel.behind})`,
      `receipts ${receipts.length} passing on current tree`,
      `remain   ${remaining.length} acceptance item(s)`,
      `capsule  ${capsule.schema}  ${capsule.digest.slice(0, 18)}`,
      `apply    ${apply}`,
    ].join('\n'));
    return EXIT.OK;
  }

  await mkdir(dirname(outFile), { recursive: true });
  await writeFile(outFile, `${JSON.stringify(handoffRecord, null, 2)}\n`, 'utf8');

  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'slice handoff',
      root,
      id: sliceId,
      written: true,
      path: outRel,
      ...handoffRecord,
    });
    return EXIT.OK;
  }
  emit([
    `repo     ${root}`,
    `slice    ${sliceId}  ${doc ?? 'prompt'}`,
    `wrote    ${outRel}`,
    `head     ${tel.head.slice(0, 7)}  tree=${wtTree.slice(0, 7)}  (+${tel.ahead}/-${tel.behind})`,
    `receipts ${receipts.length} passing on current tree`,
    `next     ${CLI} slice resume ${sliceId}${docOpt}`,
  ].join('\n'));
  return EXIT.OK;
}

export async function resumeSlice(root, id, flags) {
  const mode = writeMode(flags);
  const target = await resolveTarget(root, id, flags, { requireWorktree: true });
  if (target.error) return fail(target.error, target.code, target.remedy);

  const { main, slug, id: sliceId, title, doc, section, slice, branch, worktree, worktreeRel } = target;
  const session = sliceSession(flags);
  const mainHead = await gitText(main, ['rev-parse', 'HEAD']).catch(() => null);
  const tel = await worktreeTelemetrySummary(worktree, mainHead);
  const wtTree = await treeId(worktree);
  const entries = await readCombinedLedger(main, worktree);
  const currentReceipts = passingReceiptsForTree(entries, wtTree);
  const extracted = parseSliceSection(section);

  const file = handoffPath(main, slug);
  const fileRel = relative(main, file).split(sep).join('/');
  let handoffRecord = null;
  let fromHandoff = false;
  if (existsSync(file)) {
    try {
      handoffRecord = JSON.parse(await readFile(file, 'utf8'));
      fromHandoff = true;
    } catch (error) {
      return fail(`corrupt handoff capsule at ${fileRel}: ${error.message}`, EXIT.FAIL, `re-run: ${CLI} slice handoff ${sliceId} --yes`);
    }
    const cap = handoffRecord?.capsule;
    if (!cap || cap.schema !== 'simt.capsule/1') {
      return fail(`invalid capsule schema at ${fileRel}`, EXIT.FAIL, `re-run: ${CLI} slice handoff ${sliceId} --yes`);
    }
    const { digest: recordedDigest, ...capBody } = cap;
    if (recordedDigest !== digestOf(canonicalJson(capBody))) {
      return fail(`handoff capsule digest mismatch at ${fileRel}`, EXIT.FAIL, `re-run: ${CLI} slice handoff ${sliceId} --yes`);
    }
  }

  const currentIntentDigest = intentDigestFor({ id: sliceId, title, doc, section, slice });
  const capsule = handoffRecord?.capsule ?? buildBoundedSliceCapsule({
    goal: `${sliceId}: ${title}`,
    intentDigest: currentIntentDigest,
    targetIdentity: `${doc ?? 'prompt'}:${sliceId}`,
    incarnation: tel.head ?? 'unknown',
    snapshotDigest: wtTree,
    revision: `${tel.ahead}/${tel.behind}`,
    completed: currentReceipts.map((r) => ({
      obligation: r.identity,
      receipt: r.receipt,
      revision: r.revision,
    })),
    uncertainty: [],
    nextAction: `${CLI} slice verify ${sliceId}`,
    admissible: true,
    seconds: null,
  });

  const leaseInfo = await sliceLeaseInfo(main, sliceId, worktree);
  if (leaseInfo.error) return fail(leaseInfo.error, EXIT.FAIL, `inspect .simt/local/leases.json`);

  let activeLease = leaseInfo.active[0] ?? null;
  let leaseAction = 'unchanged';
  if (mode.apply) {
    if (!session) {
      return fail(
        `${CLI} slice resume --yes requires --session <id> (or SIMT_SESSION) to claim or refresh the slice lease`,
        EXIT.USAGE,
        `run: ${CLI} slice resume ${sliceId} --session <id> --yes`,
      );
    }
    if (activeLease && activeLease.session !== session) {
      return fail(
        `${sliceId} is actively leased to ${activeLease.session} until ${new Date(activeLease.expiresAt).toISOString()}`,
        EXIT.FAIL,
        `wait for lease expiry or resume from session ${activeLease.session}`,
      );
    }
    const claimed = await claimSlice(main, sliceId, leaseInfo.leaseRel, session, DEFAULT_TTL_SECONDS);
    if (claimed.error) return fail(claimed.error, EXIT.FAIL, `inspect .simt/local/leases.json`);
    if (claimed.conflict) {
      return fail(
        `${sliceId} is leased to ${claimed.conflict.session}`,
        EXIT.FAIL,
        `wait for lease expiry`,
      );
    }
    leaseAction = activeLease ? 'refreshed' : leaseInfo.expired ? 'claimed-expired' : 'claimed';
    activeLease = claimed.mine;
  }

  const loaded = slice ? await loadPlanState(main).catch(() => null) : null;
  const format = loaded && !loaded.error ? loaded.format : null;
  const fullSlice = loaded && !loaded.error && slice?.key ? loaded.slices.find((s) => s.key === slice.key) ?? slice : slice;
  const doneStates = format?.satisfies ?? new Set();
  const sliceClosed = fullSlice ? doneStates.has(fullSlice.state) : false;

  const competingLease = activeLease && (session === null || activeLease.session !== session);
  let permission = null;
  if (sliceClosed) {
    permission = { denied: true, reason: `${sliceId} is already ${fullSlice.state}` };
  } else if (competingLease) {
    permission = { denied: true, reason: `${sliceId} is leased to ${activeLease.session}` };
  } else if (fromHandoff && handoffRecord.intentDigest && handoffRecord.intentDigest !== currentIntentDigest) {
    permission = { denied: true, reason: `slice specification changed since handoff was recorded` };
  }

  const dependencies = (fullSlice?.resolvedDeps ?? []).map((dep) => {
    const depSlice = loaded?.slices?.find((s) => s.key === dep.key) ?? dep;
    return {
      id: dep.id,
      state: depSlice.state,
      current: format ? format.satisfies.has(depSlice.state) : true,
    };
  });

  const now = Date.now();
  const leaseForCheck = activeLease ?? leaseInfo.expired ?? null;
  const resumeCheck = checkResume(capsule, {
    permission,
    target: { incarnation: tel.head ?? 'unknown' },
    dependencies,
    lease: leaseForCheck,
    now,
  });

  const currentReceiptMap = new Map(currentReceipts.map((r) => [r.identity, r]));
  const retained = [];
  const staleEvidence = [];
  for (const entry of capsule.completed ?? []) {
    const cur = currentReceiptMap.get(entry.obligation);
    if (cur && cur.revision === wtTree && (!handoffRecord || handoffRecord.worktreeTree === wtTree)) {
      retained.push(entry.obligation);
    } else {
      staleEvidence.push({
        obligation: entry.obligation,
        reason: handoffRecord && handoffRecord.worktreeTree !== wtTree
          ? `worktree tree moved from ${handoffRecord.worktreeTree.slice(0, 7)} to ${wtTree.slice(0, 7)}`
          : `no passing receipt for ${entry.obligation} on current tree ${wtTree.slice(0, 7)}`,
      });
    }
  }
  const reopened = reopenFor({
    capsule,
    target: { incarnation: tel.head ?? 'unknown' },
  }).reopened;

  const baseDrift = {
    behind: tel.behind,
    ahead: tel.ahead,
    mainHead,
    worktreeHead: tel.head,
    drifted: tel.behind > 0,
  };
  const briefInfo = briefPlace(main, slug);
  const briefRel = existsSync(briefInfo.briefPath) ? relative(main, briefInfo.briefPath).split(sep).join('/') : null;
  const remaining = remainingAcceptanceItems(extracted, currentReceipts);

  const resumable = resumeCheck.resumable && staleEvidence.length === 0;
  let nextAction = `${CLI} slice finish ${sliceId} --yes`;
  if (baseDrift.drifted) nextAction = `${CLI} slice sync ${sliceId} --yes`;
  else if (staleEvidence.length > 0 || remaining.length > 0) nextAction = `${CLI} slice verify ${sliceId}`;
  else if (leaseInfo.expired && !activeLease) nextAction = `${CLI} slice resume ${sliceId} --session <id> --yes`;

  const payload = {
    ok: true,
    command: 'slice resume',
    root,
    id: sliceId,
    doc,
    branch,
    worktree: worktreeRel,
    fromHandoff,
    handoffPath: fromHandoff ? fileRel : null,
    briefPath: briefRel,
    resumable,
    failures: resumeCheck.failures,
    baseDrift,
    staleEvidence,
    reopened,
    retained,
    remainingAcceptance: remaining,
    lease: activeLease
      ? {
          active: true,
          session: activeLease.session,
          action: leaseAction,
          remainingSeconds: Math.max(0, Math.floor((activeLease.expiresAt - now) / 1000)),
        }
      : leaseInfo.expired
        ? { active: false, expired: true, session: leaseInfo.expired.session, action: leaseAction }
        : { active: false, action: leaseAction },
    nextAction,
  };

  if (isJson(flags)) {
    emitJson(payload);
    return EXIT.OK;
  }

  const lines = [
    `repo     ${root}`,
    `slice    ${sliceId}  ${doc ?? 'prompt'}  (${fromHandoff ? `from ${fileRel}` : 'live worktree state'})`,
    `resume   ${resumable ? 'RESUMABLE' : 'NEEDS-ATTENTION'}  head=${(tel.head ?? '').slice(0, 7)}  tree=${wtTree.slice(0, 7)}`,
    `drift    +${tel.ahead}/-${tel.behind} vs main${baseDrift.drifted ? ' (behind main)' : ''}`,
    `evidence ${retained.length} retained, ${staleEvidence.length} stale`,
    `lease    ${activeLease ? `${activeLease.session} (${leaseAction}, ${payload.lease.remainingSeconds}s left)` : leaseInfo.expired ? `EXPIRED (${leaseInfo.expired.session})` : 'unleased'}`,
    ...(briefRel ? [`brief    ${briefRel}`] : []),
    ...resumeCheck.failures.map((f) => `  ! ${f.check}: ${f.reason}`),
    ...staleEvidence.map((s) => `  ! stale ${s.obligation}: ${s.reason}`),
    `next     ${nextAction}`,
  ];
  emit(lines.join('\n'));
  return EXIT.OK;
}
