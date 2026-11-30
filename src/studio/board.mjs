// The Board's data: plan rows plus the worktree and lease readers the CLI already uses.
//
// The plan reader owns tracker parsing, the lease reader owns claims, and the local
// worktree directory owns presence. This module joins their answers; it does not parse a
// tracker or a lease file a second time, so the board cannot drift from `plan` or `lease`.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { activeLeases, readLeases } from '../lease.mjs';
import { buildPlanGraph } from '../plan/graph.mjs';
import { loadPlanState, planBoardSlices, planNext, planStatus } from '../plan/index.mjs';
import { sliceKey } from '../plan/parser.mjs';
import { LOCAL_DIR } from '../state.mjs';

async function listWorktrees(root) {
  try {
    const entries = await readdir(join(root, LOCAL_DIR, 'worktrees'), { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({ id: entry.name, path: `${LOCAL_DIR}/worktrees/${entry.name}` }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
}

async function readPromptSlices(root) {
  const dir = join(root, LOCAL_DIR, 'slices');
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
  const promptSlices = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const slug = entry.name.slice(0, -5);
    try {
      const parsed = JSON.parse(await readFile(join(dir, entry.name), 'utf8'));
      if (parsed.kind === 'tracked') continue;
      const id = parsed.id ?? slug;
      promptSlices.push({
        key: `prompt:${id}`,
        id,
        slug,
        doc: 'prompt',
        kind: 'prompt',
        archived: false,
        title: parsed.title ?? id,
        state: 'prompt',
        tier: null,
        lane: 'prompt',
        reviewer: null,
        files: null,
        priority: null,
        waves: [],
        dependsOn: [],
        resolvedDeps: [],
        unknownDependencies: [],
        duplicate: false,
        inCycle: false,
        branch: parsed.branch ?? null,
        worktree: parsed.worktree ?? null,
        createdAt: parsed.createdAt ?? null,
      });
    } catch {
      // Ignore corrupt prompt state on read-only board rendering.
    }
  }
  return promptSlices.sort((a, b) => a.id.localeCompare(b.id));
}

async function readBriefs(root, slices) {
  const briefs = {};
  const idCounts = new Map();
  for (const slice of slices) {
    const key = String(slice.id).toLowerCase();
    idCounts.set(key, (idCounts.get(key) ?? 0) + 1);
  }
  const cache = new Map();
  await Promise.all(
    slices.map(async (slice) => {
      const slug = slice.id.toLowerCase();
      if (!cache.has(slug)) {
        const promise = readFile(join(root, LOCAL_DIR, 'briefs', `${slug}.md`), 'utf8').catch((error) => {
          if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
          throw error;
        });
        cache.set(slug, promise);
      }
      const text = await cache.get(slug);
      if (text === null) return;
      if (slice.key) briefs[slice.key] = text;
      if (idCounts.get(slug) === 1) briefs[slice.id] = text;
    }),
  );
  return briefs;
}

/**
 * The board's one payload.
 *
 * `plan` and `next` are the doors' own answers, not re-rendered copies. The remaining
 * fields are the readers the CLI calls for worktrees, claims, prompt slices, and briefs.
 * Plan state is loaded once and shared across `planStatus`, `planNext`, and `planBoardSlices`.
 */
export async function boardPayload(root) {
  const loaded = await loadPlanState(root);
  if (loaded.error) return { ok: false, error: loaded.error, remedy: loaded.remedy };

  const [plan, next, sliceRows, leaseRead, promptSlices, worktrees] = await Promise.all([
    planStatus(root, { loaded }),
    planNext(root, null, { loaded }),
    planBoardSlices(root, { loaded }),
    readLeases(root),
    readPromptSlices(root),
    listWorktrees(root),
  ]);
  if (plan.error) return { ok: false, error: plan.error, remedy: plan.remedy };

  const slices = Array.isArray(sliceRows) ? sliceRows : [];
  const graph = buildPlanGraph(loaded.slices, loaded.format);
  const cycles = graph.cycles.map((chain) => ({
    chain,
    keys: chain,
  }));
  // Preserve `next.cycles` when present, or fall back to full-graph cycles.
  const allCycles = (next.cycles?.length ?? 0) > 0 ? next.cycles : cycles;
  const enrichedSlices = slices.map((slice) => ({
    ...slice,
    inCycle: slice.inCycle ?? graph.inCycle.has(sliceKey(slice.path, slice.id)),
  }));
  const briefs = await readBriefs(root, [...enrichedSlices, ...promptSlices]);

  return {
    ok: true,
    command: 'board',
    root,
    // These are the doors' documents in their CLI envelopes, so a reader can compare
    // `payload.plan` with `plan status --json` without translating a second shape.
    plan: { schemaVersion: 1, ok: true, command: 'plan status', exitCode: 0, ...plan },
    next: { schemaVersion: 1, ok: true, command: 'plan next', exitCode: 0, ...next },
    active: plan.active,
    archived: plan.archived,
    cycles: allCycles,
    slices: enrichedSlices,
    promptSlices,
    slicesError: Array.isArray(sliceRows) ? null : sliceRows.error,
    leases: activeLeases(leaseRead),
    leasesError: leaseRead.error,
    worktrees,
    briefs,
  };
}
