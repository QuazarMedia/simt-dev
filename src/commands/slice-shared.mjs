// Shared helpers for `simt slice` subcommands (`start`, `finish`, `abandon`, and ops).

import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { SESSION_ENV } from '../agenthooks/policy.mjs';
import {
  DEFAULT_TTL_SECONDS,
  activeLeases,
  canonicalLeasePath,
  readLeases,
  withLeaseLock,
  writeLeases,
} from '../lease.mjs';
import { hookRefusal, lifecycleLines, postHookFailure, runLifecycle } from '../hooks/lifecycle.mjs';
import { CLI, MANIFEST_FILE } from '../name.mjs';
import { EXIT, emit, emitJson, fail, isJson } from '../output/index.mjs';
import { planDefaults } from '../plan/config.mjs';
import { buildPlanGraph } from '../plan/graph.mjs';
import { planNext } from '../plan/index.mjs';
import { loadPlanState } from '../plan/state.mjs';
import { loadFormat } from '../plan/template.mjs';
import { readManifest } from '../projection/manifest.mjs';
import { coreIgnoreCase } from '../repo-root.mjs';
import { LOCAL_DIR } from '../state.mjs';
import { noteEvent } from '../state/events.mjs';
import { git, gitText } from '../sys/git.mjs';

export const SLICE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Conventional Commits type: one lower-case word, optionally scoped, optionally breaking.
 */
export const TYPE = /^[a-z]+(?:\([a-z0-9][a-z0-9._-]*\))?!?$/;

/** Attribution trailer aligned with the `slice-commit` rule. */
export const CO_AUTHOR = 'Co-Authored-By: SIMT Dev <dev@simt.app>';

export function validateSliceId(id, label = 'slice id') {
  if (typeof id !== 'string' || id === '' || !SLICE_ID_RE.test(id.toLowerCase())) {
    return {
      error: `invalid ${label} ${JSON.stringify(id)}: expected 1-64 characters of [a-z0-9._-] starting with [a-z0-9]`,
      remedy: `pass a safe slug (e.g. a26 or fix-parser): run: ${CLI} plan next`,
    };
  }
  return { ok: true, slug: id.toLowerCase() };
}

/** Resolve symlinks on the deepest existing ancestor so missing targets compare safely on macOS. */
export function canonicalPath(target) {
  const base = resolve(target);
  let anchor = base;
  while (anchor !== resolve(anchor, '..')) {
    if (existsSync(anchor)) break;
    anchor = dirname(anchor);
  }
  let realAnchor;
  try {
    realAnchor = realpathSync(anchor);
  } catch {
    realAnchor = anchor;
  }
  const rest = relative(anchor, base);
  return rest === '' ? realAnchor : join(realAnchor, rest);
}

export function isWithin(baseDir, targetPath) {
  const base = canonicalPath(baseDir);
  const target = canonicalPath(targetPath);
  const rel = relative(base, target);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export async function mainCheckout(root) {
  try {
    const common = await gitText(root, ['rev-parse', '--git-common-dir']);
    return dirname(resolve(root, common));
  } catch {
    return root;
  }
}

export async function isMainCheckout(root, main) {
  const top = await gitText(root, ['rev-parse', '--show-toplevel']).catch(() => null);
  return top !== null && canonicalPath(top) === canonicalPath(main);
}

export function gitDetail(error) {
  const detail = String(error?.stderr ?? '').trim() || String(error?.message ?? error).trim();
  return detail.split('\n')[0];
}

export function parseStatusZ(raw) {
  const tokens = String(raw ?? '').split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    const x = token[0] ?? ' ';
    const y = token[1] ?? ' ';
    const path = token.slice(3);
    let origPath = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = tokens[i + 1] ?? null;
      i += 1;
    }
    entries.push({ x, y, path, origPath });
  }
  return entries;
}

export async function gitStatusZ(root, extraArgs = []) {
  const raw = await git(root, ['status', '--porcelain=v1', '-z', ...extraArgs], { allowFailure: true });
  if (raw === null) return [];
  return parseStatusZ(raw);
}

function wrapText(prefix, text, width = 72) {
  const words = String(text ?? '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  if (words.length === 0) return prefix.trimEnd();
  const lines = [];
  let line = prefix;
  for (const word of words) {
    const candidate = line === prefix ? `${line}${word}` : `${line} ${word}`;
    if (candidate.length > width && line !== prefix) {
      lines.push(line);
      line = `  ${word}`;
    } else {
      line = candidate;
    }
  }
  if (line.trim() !== '') lines.push(line);
  return lines.join('\n');
}

export function extractAcceptance(section) {
  const text = String(section ?? '');
  const m = /(?:^|\n)(?:\*\*Acceptance\.?\*\*|Acceptance:?)\s*([\s\S]*?)(?=\n#{1,6}\s|\n\*\*[A-Z]|\n*$)/i.exec(text);
  if (!m) return null;
  return m[1].replace(/\s+/g, ' ').trim() || null;
}

export function buildSliceCommitMessage({ subject, id, title, doc = null, section = null, test = null, gates = null, message = null, style = 'adr-230' }) {
  if (typeof message === 'string' && message.trim() !== '') {
    const body = message.trimEnd();
    return body.includes('Co-Authored-By:') ? body : `${body}\n\n${CO_AUTHOR}`;
  }
  if (style === 'conventional') {
    return `${subject}\n\n${CO_AUTHOR}`;
  }
  const cleanTitle = String(title ?? '').replace(/\s+/g, ' ').trim() || id;
  const what = wrapText('What: ', `${cleanTitle}.`);
  const sectionText = String(section ?? '')
    .replace(/^#{1,6}\s+.*$/gm, '')
    .replace(/\*\*Acceptance[\s\S]*$/i, '')
    .trim();
  const firstPara = sectionText.split(/\n\s*\n/).map((p) => p.replace(/\s+/g, ' ').trim()).find(Boolean);
  const whyText = firstPara
    ? `${firstPara.slice(0, 200)}${firstPara.length > 200 ? '...' : ''}`
    : `Implements ${id}${doc ? ` from ${doc}` : ''}.`;
  const why = wrapText('Why: ', whyText);

  const evidenceParts = [];
  if (test) evidenceParts.push(test);
  if (gates?.gates?.length > 0) {
    evidenceParts.push(`gates: ${gates.gates.map((g) => `${g.name}=${g.status}`).join(', ')}`);
  }
  const evidence = evidenceParts.length > 0 ? wrapText('Evidence: ', evidenceParts.join('; ')) : null;

  const adrs = [...new Set((String(section ?? '').match(/\bADR-\d{3}\b/g) ?? []))];
  const refs = [id, ...adrs];
  if (doc) refs.push(doc.replace(/\.md$/i, ''));
  const trailers = [`Refs: ${refs.join(', ')}`, CO_AUTHOR].join('\n');

  return [subject, what, why, evidence, trailers].filter(Boolean).join('\n\n');
}

export async function loadSliceConfig(main) {
  const loaded = await loadFormat(main).catch(() => null);
  if (loaded && !loaded.error && loaded.config?.slice) return loaded.config.slice;
  return planDefaults().slice;
}

export function places(main, id, sliceConfig = null) {
  const slug = id.toLowerCase();
  const branchPrefix = sliceConfig?.branchPrefix ?? 'slice/';
  const worktreeDir = sliceConfig?.worktreeDir ?? join(LOCAL_DIR, 'worktrees');
  const worktreeBase = join(main, worktreeDir);
  return {
    branch: `${branchPrefix}${slug}`,
    worktreeBase,
    worktree: join(worktreeBase, slug),
  };
}

export function briefPlace(main, id) {
  const briefBase = join(main, LOCAL_DIR, 'briefs');
  return {
    briefBase,
    briefPath: join(briefBase, `${id.toLowerCase()}.md`),
  };
}

export function recordBase(main) {
  return join(main, LOCAL_DIR, 'slices');
}

export function recordPath(main, id) {
  return join(recordBase(main), `${id.toLowerCase()}.json`);
}

export async function writeSliceRecord(main, id, record) {
  const path = recordPath(main, id);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
  return path;
}

export async function readSliceRecord(main, id) {
  try {
    return JSON.parse(await readFile(recordPath(main, id), 'utf8'));
  } catch {
    return null;
  }
}

export function validateContainment(main, id, sliceConfig = null) {
  const { worktreeBase, worktree } = places(main, id, sliceConfig);
  const { briefBase, briefPath } = briefPlace(main, id);
  const recBase = recordBase(main);
  const recPath = recordPath(main, id);
  if (!isWithin(worktreeBase, worktree) || !isWithin(briefBase, briefPath) || !isWithin(recBase, recPath)) {
    return {
      error: `slice paths for ${id} escape local state directories`,
      remedy: `pass a safe slice id: run: ${CLI} plan next`,
    };
  }
  return { ok: true };
}

export async function startedState(main) {
  const loaded = await loadFormat(main);
  if (loaded.error) return { error: loaded.error, remedy: loaded.remedy };
  const { format } = loaded;
  return { state: format.startedWrite ?? format.canonical('in-progress') ?? 'In progress' };
}

export function subjectFor(type, id, title) {
  const description = String(title ?? '').replace(/\s+/g, ' ').trim().replace(/\.$/, '') || id;
  return `${type}(${id.toLowerCase()}): ${description}`;
}

export function slugify(text) {
  const slug = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return slug === '' ? 'slice' : slug;
}

export function sliceSession(flags) {
  const session = flags.session ?? process.env[SESSION_ENV] ?? null;
  return typeof session === 'string' && session !== '' ? session : null;
}

export function sliceLeaseRel(main, worktree) {
  return canonicalLeasePath(main, worktree, { ignoreCase: coreIgnoreCase(main) });
}

export async function findSliceLeaseConflict(main, id, leaseRel, session) {
  const read = await readLeases(main);
  if (read.error !== null) return { error: read.error, path: read.path };
  const held = activeLeases(read);
  const idLower = id.toLowerCase();
  const conflict = held.find((l) => {
    const matchesSlice =
      (l.kind === 'slice' && typeof l.slice === 'string' && l.slice.toLowerCase() === idLower) ||
      (leaseRel !== null && l.path === leaseRel);
    if (!matchesSlice) return false;
    return session === null || l.session !== session;
  });
  return { conflict: conflict ?? null };
}

export async function claimSlice(main, id, leaseRel, session, ttlSeconds = DEFAULT_TTL_SECONDS) {
  try {
    return await withLeaseLock(main, async () => {
      const read = await readLeases(main);
      if (read.error !== null) return { error: read.error, path: read.path };
      const held = activeLeases(read);
      const idLower = id.toLowerCase();
      const other = held.find(
        (l) =>
          l.session !== session &&
          ((l.kind === 'slice' && typeof l.slice === 'string' && l.slice.toLowerCase() === idLower) ||
            (leaseRel !== null && l.path === leaseRel)),
      );
      if (other) return { conflict: other };
      const now = Date.now();
      const mine = {
        resource: { kind: 'dir', id: leaseRel },
        holder: { session, harness: null },
        fence: 1,
        acquiredAt: now,
        expiresAt: now + ttlSeconds * 1000,
        path: leaseRel,
        session,
        kind: 'slice',
        slice: id,
      };
      const kept = held.filter(
        (l) => !(l.kind === 'slice' && typeof l.slice === 'string' && l.slice.toLowerCase() === idLower && l.session === session),
      );
      const path = await writeLeases(main, [...kept, mine]);
      return { mine, path };
    });
  } catch (error) {
    return { error: error.message };
  }
}

export async function releaseSlice(main, id, session, { force = false } = {}) {
  if (session === null && !force) return { released: false };
  try {
    return await withLeaseLock(main, async () => {
      const read = await readLeases(main);
      if (read.error !== null) return { error: read.error };
      const held = activeLeases(read);
      const idLower = id.toLowerCase();
      const mine = held.filter(
        (l) =>
          l.kind === 'slice' &&
          typeof l.slice === 'string' &&
          l.slice.toLowerCase() === idLower &&
          (force || l.session === session),
      );
      if (mine.length === 0) return { released: false };
      await writeLeases(
        main,
        held.filter((l) => !mine.includes(l)),
      );
      return { released: true, count: mine.length };
    });
  } catch (error) {
    return { error: error.message };
  }
}

export async function discardWorktree(main, worktree, branch, { removeTree = true, deleteBranch = true } = {}) {
  if (removeTree) {
    await git(main, ['worktree', 'remove', '--force', worktree]).catch(async () => {
      await rm(worktree, { recursive: true, force: true }).catch(() => {});
      await git(main, ['worktree', 'prune']).catch(() => {});
    });
  }
  if (deleteBranch) await git(main, ['branch', '-D', branch]).catch(() => {});
}

export async function branchExists(main, branch) {
  try {
    await git(main, ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`]);
    return true;
  } catch {
    return false;
  }
}

export async function resolveSlice(main, id, doc = null) {
  let targetDoc = doc;
  if (!targetDoc) {
    const rec = await readSliceRecord(main, id);
    if (rec && rec.kind === 'tracked' && typeof rec.doc === 'string' && rec.doc !== '') {
      targetDoc = rec.doc;
    }
  }
  const found = await planNext(main, id, { doc: targetDoc });
  if (found.error) return { error: found.error, remedy: found.remedy ?? `run: ${CLI} plan status` };
  if (!found.next) return { error: found.reason ?? `${id} has no section`, remedy: `run: ${CLI} plan status` };
  return { slice: found.next };
}

export async function findTrackedById(main, id) {
  const loaded = await loadPlanState(main).catch(() => null);
  if (!loaded || loaded.error) return null;
  const lower = id.toLowerCase();
  return loaded.slices.find((s) => !s.archived && s.id.toLowerCase() === lower) ?? null;
}

export async function checkStartEligibility(main, slice, { reopen = false, force = false } = {}) {
  const loaded = await loadPlanState(main);
  if (loaded.error) return { error: loaded.error, remedy: loaded.remedy };
  const { slices, format } = loaded;
  const full = slices.find((s) => s.key === slice.key);
  if (!full) return { ok: true };

  const reviewId = format.roleIds.get('review');
  const blockedId = format.roleIds.get('blocked');
  if ((format.satisfies.has(full.state) || (reviewId && full.state === reviewId)) && !reopen) {
    return {
      error: `${full.id} is already ${full.state}; pass --reopen to restart it`,
      remedy: `run: ${CLI} slice start ${full.id} --doc ${JSON.stringify(full.docName)} --reopen --yes`,
    };
  }
  if (blockedId && full.state === blockedId && !reopen && !force) {
    return {
      error: `${full.id} is ${full.state}; pass --reopen or --force to start it`,
      remedy: `run: ${CLI} slice start ${full.id} --doc ${JSON.stringify(full.docName)} --reopen --yes`,
    };
  }

  const graph = buildPlanGraph(slices, format);
  const metric = graph.metricFor(full);
  if (metric?.inCycle && !force) {
    return {
      error: `${full.id} is in a dependency cycle; resolve the cycle or pass --force`,
      remedy: `run: ${CLI} plan lint`,
    };
  }
  if (!full.depsComplete && !force) {
    // A resolved dependency is a reference (id, path, key), not the row: its state lives on the
    // target slice, and depsComplete is judged on that same state.
    const unmet = [
      ...full.unknownDeps.map((dep) => `${dep} (unknown)`),
      ...full.resolvedDeps
        .map((dep) => ({ dep, target: slices.find((s) => s.key === dep.key) }))
        .filter(({ target }) => !format.satisfies.has(target?.state))
        .map(({ dep, target }) => `${dep.id} (${target?.stateRaw ?? target?.state})`),
    ];
    return {
      error: `${full.id} has unmet dependencies: ${unmet.join(', ')}`,
      remedy: `complete upstream dependencies first, or override with: ${CLI} slice start ${full.id} --doc ${JSON.stringify(full.docName)} --force --yes`,
    };
  }
  return { ok: true };
}

export async function emitSliceTransition(main, { subject, session = null, data }) {
  return noteEvent(main, {
    kind: 'slice.transitioned',
    session,
    subject,
    data,
  });
}

export async function landSlice(main, { branch, worktree, row, strategy = 'merge', message = null, rowMessage = null }) {
  const head = await gitText(main, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null);
  if (head === null || head === 'HEAD') {
    return { error: 'the main checkout has no branch checked out' };
  }
  if (strategy === 'branch') {
    return {
      mergeSha: null,
      head,
      strategy,
      worktreeRemoved: false,
      worktreeReason: 'kept for branch strategy',
      branchDeleted: false,
      branchReason: 'kept for branch strategy',
    };
  }

  let mergeSha = null;
  if (strategy === 'ff-only') {
    try {
      await git(main, ['merge', '--ff-only', branch]);
      mergeSha = await gitText(main, ['rev-parse', 'HEAD']);
    } catch (error) {
      return { error: gitDetail(error) };
    }
    if (row !== null) {
      try {
        await git(main, ['add', '--', relative(main, row)]);
        await git(main, ['commit', '-m', rowMessage ?? `chore(plan): record ${branch}`]);
        mergeSha = await gitText(main, ['rev-parse', 'HEAD']);
      } catch (error) {
        return { error: `the tracker row could not be committed after fast-forward: ${gitDetail(error)}` };
      }
    }
  } else if (strategy === 'squash') {
    try {
      await git(main, ['merge', '--squash', branch]);
    } catch (error) {
      await git(main, ['reset', '--merge']).catch(() => {});
      return { error: gitDetail(error) };
    }
    const staged = await git(main, ['diff', '--cached', '--name-only'], { allowFailure: true });
    if (!String(staged ?? '').trim()) {
      return { error: `${branch} has no commits that ${head} does not already have` };
    }
    if (row !== null) {
      try {
        await git(main, ['add', '--', relative(main, row)]);
      } catch (error) {
        await git(main, ['reset', '--merge']).catch(() => {});
        return { error: `the tracker row could not be staged: ${gitDetail(error)}` };
      }
    }
    try {
      await git(main, ['commit', '-m', message ?? `chore(slice): squash ${branch}\n\n${CO_AUTHOR}`]);
      mergeSha = await gitText(main, ['rev-parse', 'HEAD']);
    } catch (error) {
      await git(main, ['reset', '--merge']).catch(() => {});
      return { error: `the squash commit could not be created: ${gitDetail(error)}` };
    }
  } else {
    try {
      await git(main, ['merge', '--no-ff', '--no-commit', branch]);
    } catch (error) {
      await git(main, ['merge', '--abort']).catch(() => {});
      return { error: gitDetail(error) };
    }
    const merging = await gitText(main, ['rev-parse', '-q', '--verify', 'MERGE_HEAD']).catch(() => null);
    if (merging === null) {
      return { error: `${branch} has no commits that ${head} does not already have` };
    }
    if (row !== null) {
      try {
        await git(main, ['add', '--', relative(main, row)]);
      } catch (error) {
        await git(main, ['merge', '--abort']).catch(() => {});
        return { error: `the tracker row could not be staged: ${gitDetail(error)}` };
      }
    }
    try {
      await git(main, ['commit', '--no-edit']);
      mergeSha = await gitText(main, ['rev-parse', 'HEAD']);
    } catch (error) {
      await git(main, ['merge', '--abort']).catch(() => {});
      return { error: `the merge could not be committed: ${gitDetail(error)}` };
    }
  }

  let worktreeRemoved = false;
  let worktreeReason = null;
  try {
    await git(main, ['worktree', 'remove', worktree]);
    worktreeRemoved = true;
  } catch (error) {
    worktreeReason = gitDetail(error);
  }
  let branchDeleted = false;
  let branchReason = worktreeRemoved ? null : 'the branch is still checked out in the worktree';
  if (worktreeRemoved) {
    const deleteFlag = strategy === 'squash' ? '-D' : '-d';
    try {
      await git(main, ['branch', deleteFlag, branch]);
      branchDeleted = true;
    } catch (error) {
      branchReason = gitDetail(error);
    }
  }
  return { mergeSha, head, strategy, worktreeRemoved, worktreeReason, branchDeleted, branchReason };
}

export async function removeIfPresent(filePath) {
  await unlink(filePath).catch(() => {});
}

/**
 * The manifest every lifecycle event of one slice answers to. It is read from the main
 * checkout, never the worktree: a slice branch can edit `simt.json`, and the hooks that
 * guard its start must be the ones that guard its finish.
 */
export async function loadHookManifest(main) {
  const loaded = await readManifest(main);
  if (loaded.error) {
    return { error: `${MANIFEST_FILE}: ${loaded.error}`, remedy: `fix ${MANIFEST_FILE}, or run: ${CLI} init` };
  }
  return { manifest: loaded.manifest };
}

/**
 * The flat context a slice lifecycle event receives, for a tracked slice (`slice` is the
 * resolved row) and a prompt slice (`slice` is null, so doc, lane, tier and wave are null).
 * `extra` carries the per-action fields: strategy and type, sha and merge, or force.
 */
export function sliceHookValues({ main, manifest, id, slice = null, title, branch, worktree, base = null, session = null, from = null, to = null, extra = {} }) {
  const tracked = slice !== null;
  return {
    root: main,
    repo: manifest?.id ?? null,
    session,
    'slice.id': tracked ? slice.id : id,
    'slice.key': tracked ? slice.key : id,
    'slice.title': title,
    'slice.kind': tracked ? 'tracked' : 'prompt',
    'slice.doc': tracked ? relative(main, slice.path).split(sep).join('/') : null,
    'slice.lane': tracked ? slice.lane || null : null,
    'slice.tier': tracked ? slice.tier || null : null,
    'slice.wave': tracked ? slice.waves?.[0] ?? null : null,
    'slice.branch': branch,
    'slice.worktree': worktree,
    'slice.base': base,
    'slice.from': from,
    'slice.to': to,
    ...extra,
  };
}

/** `hooks <event>: names` preview lines for the events a repository declared; none otherwise. */
export function hookPreviewLines(declared) {
  return [declared.pre, declared.post]
    .filter((side) => side.names.length > 0)
    .map((side) => `hooks    ${side.event}: ${side.names.join(', ')}`);
}

function hookJson(outcome, target = null) {
  const failedPost = target !== null && outcome.reason !== null;
  return {
    event: outcome.event,
    proceed: outcome.proceed,
    ran: outcome.ran,
    reason: outcome.reason,
    gates: outcome.run?.gates ?? [],
    ...(failedPost ? postHookFailure(outcome, { target }) : {}),
  };
}

/** The `hooks` member of an apply payload; a side that did not run is omitted. */
export function hooksJson({ pre = null, post = null, id = null }) {
  return {
    ...(pre === null ? {} : { pre: hookJson(pre) }),
    ...(post === null ? {} : { post: hookJson(post, `--slice ${id}`) }),
  };
}

/**
 * Run one lifecycle event of a slice command. On a pre event that does not let the action
 * proceed, `exit` is the code the command returns, already reported; otherwise it is null.
 * A post event never carries an exit: the action is done, so see `postHookExit`.
 */
export async function runSliceHook(event, { root, main, base, manifest, values, flags, command, id }) {
  const outcome = await runLifecycle(event, { root: main, base, manifest, values });
  if (!isJson(flags)) {
    const lines = lifecycleLines(outcome);
    if (lines.length > 0) emit(lines.join('\n'));
  }
  if (!event.startsWith('pre-') || outcome.proceed) return { outcome, exit: null };
  const { error, remedy } = hookRefusal(outcome);
  if (isJson(flags)) {
    emitJson({ ok: false, command, root, id, exitCode: EXIT.FAIL, error, remedy, hooks: hooksJson({ pre: outcome }) });
    return { outcome, exit: EXIT.FAIL };
  }
  return { outcome, exit: fail(error, EXIT.FAIL, remedy) };
}

/**
 * The exit after a command's normal output when its post hook failed. JSON carries the
 * failure and the rerun command in `hooks.post`, so only text needs the report here.
 */
export function postHookExit(outcome, id, flags) {
  if (outcome.reason === null) return EXIT.OK;
  if (isJson(flags)) return EXIT.FAIL;
  const { error, remedy } = postHookFailure(outcome, { target: `--slice ${id}` });
  return fail(error, EXIT.FAIL, remedy);
}
