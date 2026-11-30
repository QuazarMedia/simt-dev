// Shared helpers for `simt slice` subcommands (`start`, `finish`, `abandon`, and ops).

import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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
import { CLI } from '../name.mjs';
import { planDefaults } from '../plan/config.mjs';
import { buildPlanGraph } from '../plan/graph.mjs';
import { planNext } from '../plan/index.mjs';
import { loadPlanState } from '../plan/state.mjs';
import { loadFormat } from '../plan/template.mjs';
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
export const CO_AUTHOR = 'Co-Authored-By: Simt Dev <noreply@simt.space>';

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

export async function releaseSlice(main, id, session) {
  if (session === null) return { released: false };
  try {
    return await withLeaseLock(main, async () => {
      const read = await readLeases(main);
      if (read.error !== null) return { error: read.error };
      const held = activeLeases(read);
      const idLower = id.toLowerCase();
      const mine = held.filter(
        (l) => l.kind === 'slice' && typeof l.slice === 'string' && l.slice.toLowerCase() === idLower && l.session === session,
      );
      if (mine.length === 0) return { released: false };
      await writeLeases(
        main,
        held.filter((l) => !mine.includes(l)),
      );
      return { released: true };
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
    const unmet = [
      ...full.unknownDeps.map((dep) => `${dep} (unknown)`),
      ...full.resolvedDeps.filter((dep) => !format.satisfies.has(dep.state)).map((dep) => `${dep.id} (${dep.state})`),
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

export async function landSlice(main, { branch, worktree, row }) {
  const head = await gitText(main, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => null);
  if (head === null || head === 'HEAD') {
    return { error: 'the main checkout has no branch checked out' };
  }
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
  let mergeSha;
  try {
    await git(main, ['commit', '--no-edit']);
    mergeSha = await gitText(main, ['rev-parse', 'HEAD']);
  } catch (error) {
    await git(main, ['merge', '--abort']).catch(() => {});
    return { error: `the merge could not be committed: ${gitDetail(error)}` };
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
    try {
      await git(main, ['branch', '-d', branch]);
      branchDeleted = true;
    } catch (error) {
      branchReason = gitDetail(error);
    }
  }
  return { mergeSha, head, worktreeRemoved, worktreeReason, branchDeleted, branchReason };
}
