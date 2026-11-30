// Pre-commit ledger skip cache (ADR-281).
//
// When a non-mutating pre-commit gate (`lint`, `typecheck`, `test`, `secret-scan`, or
// a custom non-staged command) already passed on the exact staged `indexTree` with the
// same toolchain and gate configuration, running it again on the untouched index proves
// nothing new. Default on; opt out with `gates.preCommitCache: false` or `SIMT_NO_CACHE=1`.

import { getGate } from './gates.mjs';
import { indexTreeId, passEntryForGate, readLedgerTail } from '../ledger/index.mjs';
import { assertVersionPin } from '../package-version.mjs';

export function isPreCommitCacheEnabled(manifest, env = process.env) {
  const noCache = String(env?.SIMT_NO_CACHE ?? '').trim().toLowerCase();
  if (noCache === '1' || noCache === 'true') return false;
  if (manifest?.gates?.preCommitCache === false) return false;
  return true;
}

export function isCacheablePreCommitGate(gate) {
  return gate !== null && gate !== undefined && gate.kind !== 'staged';
}

export async function readPreCommitEntries(root, { entries = 300, bytes = 256 * 1024 } = {}) {
  const { entries: rows } = await readLedgerTail(root, { entries, bytes }).catch(() => ({ entries: [] }));
  return rows;
}

export function findPreCommitSkip({ entries, gateName, gate, indexTree, toolchain = null, gateConfigDigest = null }) {
  if (!indexTree || !isCacheablePreCommitGate(gate)) return null;
  const pass = passEntryForGate(entries, gateName, indexTree, { toolchain, gateConfigDigest });
  if (pass === null) return null;
  return {
    name: gateName,
    at: pass.ts,
    tree: indexTree,
    detail: `already passed on staged tree ${indexTree.slice(0, 12)} at ${pass.ts} (ledger)`,
    adr: 'ADR-281',
    entry: pass,
  };
}

export async function maybePreCommitSkip({ canCache, gateName, gate, snapshot, getEntries, toolchain, configDigest }) {
  if (!canCache || !snapshot?.indexTree || !isCacheablePreCommitGate(gate)) return null;
  const hit = findPreCommitSkip({
    entries: await getEntries(),
    gateName,
    gate,
    indexTree: snapshot.indexTree,
    toolchain,
    gateConfigDigest: configDigest,
  });
  return hit === null ? null : { name: gateName, status: 'skipped', detail: hit.detail, adr: hit.adr, exitCode: 0, cached: true };
}

/**
 * Partition declared pre-commit gates into `fresh` (must execute) and `skipped`
 * (already passed on the current staged index tree), shared by `slice finish` and
 * the hook dispatcher so both obey the exact same skip rule.
 */
export async function splitPreCommitGates(
  root,
  declared,
  manifestDoc,
  { toolchain = null, gateDigests = null, env = process.env } = {},
) {
  if (!Array.isArray(declared) || declared.length === 0) return { fresh: [], skipped: [], tree: null };
  if (!isPreCommitCacheEnabled(manifestDoc, env) || assertVersionPin(manifestDoc)) {
    return { fresh: [...declared], skipped: [], tree: null };
  }
  const stagedTree = await indexTreeId(root).catch(() => null);
  if (stagedTree === null) return { fresh: [...declared], skipped: [], tree: null };
  const entries = await readPreCommitEntries(root);
  const commands = manifestDoc?.gates?.commands;
  const fresh = [];
  const skipped = [];
  for (const name of declared) {
    const gate = getGate(name, commands);
    const match = findPreCommitSkip({
      entries,
      gateName: name,
      gate,
      indexTree: stagedTree,
      toolchain,
      gateConfigDigest: gateDigests instanceof Map ? (gateDigests.get(name) ?? null) : null,
    });
    if (match === null) fresh.push(name);
    else skipped.push(match);
  }
  return { fresh, skipped, tree: stagedTree };
}
