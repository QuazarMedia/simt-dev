import { createHash, randomUUID } from 'node:crypto';
import { readdir, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadDecisionAuthority } from './authority.mjs';
import { DECISION_DIR_CANDIDATES } from './config.mjs';
import { packageDecisionsPath } from './source.mjs';
import { SPEC_PATHS } from '../commands/spec.mjs';
import { RULE_DIRS } from '../commands/why.mjs';
import { registryLocation } from '../graph/load.mjs';
import { fieldQueryTerms, ftsQuote } from '../index/bm25f.mjs';
import { affectsTokens, resolveToken, sourceRoots } from '../index/govern.mjs';
import { BASIS_SQL, governanceBasis, governanceInputState } from '../index/governance-store.mjs';
import { CODEOWNERS_PATHS } from '../index/impact.mjs';
import { readSqliteBatch } from '../index/persist.mjs';
import { LESSONS_DIR } from '../memory/lessons.mjs';
import { MANIFEST_FILE, MANIFEST_LEGACY } from '../name.mjs';
import { packageVersion } from '../package-version.mjs';
import { LOCAL_DIR } from '../state.mjs';
import { cmp } from '../util/sort.mjs';

const DEFAULT_FTS_LIMIT = 3;
const PACKAGE_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const DECISIONS_CACHE_FILE = join(LOCAL_DIR, 'decisions-authority.json');
const BASIS_CACHE_FILE = join(LOCAL_DIR, 'governance-basis-cache.json');
const DECISIONS_CACHE_VERSION = 1;

function isProposalStatus(status) {
  return /^(?:draft|proposed|proposal)\b/iu.test(String(status ?? ''));
}

function parseJson(value, fallback) {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function ftsMatchQuery(task) {
  const terms = fieldQueryTerms(task);
  if (terms.length === 0) return null;
  return terms.map(ftsQuote).join(' AND ');
}

function recordHaystack(record) {
  if (typeof record.haystack === 'string') return record.haystack;
  return `${record.title ?? ''}\n${record.rawBody ?? record.text ?? ''}\n${(record.affects ?? []).join(' ')}`.toLowerCase();
}

function scoreTaskFallback(records, task, limit) {
  const terms = fieldQueryTerms(task);
  if (terms.length === 0) return [];
  const scored = [];
  for (const record of records) {
    if (!record.effective) continue;
    const haystack = recordHaystack(record);
    let score = 0;
    let matchedAll = true;
    for (const term of terms) {
      if (haystack.includes(term.toLowerCase())) score += 1;
      else {
        matchedAll = false;
        break;
      }
    }
    if (matchedAll && score > 0) scored.push({ key: record.key, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || cmp(a.key, b.key))
    .slice(0, limit);
}

function normalizeRecord(row, fromSqlite) {
  if (!fromSqlite) {
    const authority = row.effective
      ? 'effective'
      : isProposalStatus(row.status)
        ? 'proposal'
        : 'historical';
    return {
      key: row.key,
      source: row.source,
      localId: row.localId,
      path: row.path,
      title: row.title,
      status: row.status,
      accepted: Boolean(row.accepted),
      effective: Boolean(row.effective),
      authority,
      affects: Array.isArray(row.affects) ? row.affects : affectsTokens(row.text ?? ''),
      rawBody: row.rawBody ?? '',
      text: row.text ?? '',
      conflicts: [...(row.conflicts ?? [])],
      supersededBy: row.supersededBy?.length ? [...row.supersededBy] : null,
    };
  }
  const effective = Boolean(row.effective);
  const authority = effective
    ? 'effective'
    : isProposalStatus(row.status)
      ? 'proposal'
      : 'historical';
  const supersededBy = parseJson(row.supersededByJson, []);
  const conflicts = parseJson(row.conflictsJson, []);
  return {
    key: row.key,
    source: row.source_id,
    localId: row.local_id,
    path: row.path,
    title: row.title,
    status: row.status,
    accepted: Boolean(row.accepted),
    effective,
    authority,
    affects: parseJson(row.affects_json, []),
    rawBody: '',
    text: '',
    conflicts: Array.isArray(conflicts) ? conflicts : [],
    supersededBy: Array.isArray(supersededBy) && supersededBy.length ? supersededBy : null,
  };
}

function normalizeConflict(row, fromSqlite) {
  if (!fromSqlite) {
    return {
      code: row.code ?? row.kind ?? 'decision-conflict',
      detail: row.detail ?? '',
      keys: [...(row.keys ?? (row.key ? [row.key] : []))],
      blocking: Boolean(row.blocking),
    };
  }
  return {
    code: row.kind ?? 'decision-conflict',
    detail: row.detail ?? '',
    keys: parseJson(row.keys_json, []),
    blocking: Boolean(row.blocking),
  };
}

function toSelectedItem(record, relevance, witness) {
  return {
    key: record.key,
    source: record.source,
    localId: record.localId,
    path: record.path,
    title: record.title,
    status: record.status,
    accepted: record.accepted,
    effective: record.effective,
    authority: record.authority,
    relevance,
    witness,
    conflicts: [...record.conflicts],
    ...(record.supersededBy ? { supersededBy: [...record.supersededBy] } : {}),
  };
}

async function statStamp(path) {
  try {
    const info = await stat(path, { bigint: true });
    return `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`;
  } catch {
    return '-';
  }
}

async function dirTreeStamp(dir) {
  const dirInfo = await statStamp(dir);
  if (dirInfo === '-') return '-';
  let names;
  try {
    names = (await readdir(dir)).sort(cmp);
  } catch {
    return dirInfo;
  }
  const stamps = new Array(names.length);
  for (let start = 0; start < names.length; start += 64) {
    const batch = names.slice(start, start + 64);
    const res = await Promise.all(batch.map((name) => statStamp(join(dir, name))));
    for (let j = 0; j < res.length; j += 1) stamps[start + j] = `${batch[j]}=${res[j]}`;
  }
  return `${dirInfo}|${stamps.join(',')}`;
}

async function customDecisionStamps(root, manifestStamp) {
  if (manifestStamp === '-') return [];
  const raw = await readFile(join(root, MANIFEST_FILE), 'utf8').catch(() => null);
  if (!raw) return [];
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return []; }
  const dec = parsed?.decisions;
  if (!dec || typeof dec !== 'object') return [];
  const targets = new Set();
  for (const key of ['dir', 'profile', 'template']) {
    if (typeof dec[key] === 'string' && dec[key]) targets.add(dec[key]);
  }
  if (Array.isArray(dec.sources)) {
    for (const src of dec.sources) {
      if (!src || typeof src !== 'object') continue;
      for (const key of ['dir', 'profile', 'template']) {
        if (typeof src[key] === 'string' && src[key]) targets.add(src[key]);
      }
    }
  }
  return Promise.all([...targets].sort(cmp).map(async (rel) => {
    const abs = join(root, rel);
    const info = await stat(abs).catch(() => null);
    return info?.isDirectory() ? dirTreeStamp(abs) : statStamp(abs);
  }));
}

async function decisionCacheStamp(root, isSelfPackage) {
  const [pkgDec, manifest, legacy, ...repoDirs] = await Promise.all([
    isSelfPackage ? dirTreeStamp(packageDecisionsPath()) : statStamp(packageDecisionsPath()),
    statStamp(join(root, MANIFEST_FILE)),
    statStamp(join(root, MANIFEST_LEGACY)),
    ...DECISION_DIR_CANDIDATES.map((rel) => dirTreeStamp(join(root, rel))),
  ]);
  const custom = await customDecisionStamps(root, manifest);
  return JSON.stringify([DECISIONS_CACHE_VERSION, packageVersion(), isSelfPackage, pkgDec, manifest, legacy, repoDirs, custom]);
}

async function governanceFastStamp(root, isSelfPackage, graphTree, dirtyPaths, cachedSignals) {
  const registry = await registryLocation({ root });
  const [decStamp, codeowners, regStat, ...extraDirs] = await Promise.all([
    decisionCacheStamp(root, isSelfPackage),
    Promise.all(CODEOWNERS_PATHS.map((rel) => statStamp(join(root, rel)))),
    registry.where ? statStamp(registry.where) : '-',
    ...[...RULE_DIRS, LESSONS_DIR].map((rel) => dirTreeStamp(join(root, rel))),
  ]);
  const today = new Date().toISOString().slice(0, 10);
  const dirty = Array.isArray(dirtyPaths) ? [...dirtyPaths].sort(cmp) : null;
  const signals = Array.isArray(cachedSignals) ? [...cachedSignals].sort(cmp) : null;
  return JSON.stringify([DECISIONS_CACHE_VERSION, today, graphTree, dirty, signals, decStamp, codeowners, regStat, extraDirs]);
}

async function checkGovernanceBasisCache(root, expectedBasis, isSelfPackage, graphTree, dirtyPaths, cachedSignals) {
  if (!graphTree || !Array.isArray(cachedSignals)) return { hit: false, stamp: null };
  const cacheFile = join(root, BASIS_CACHE_FILE);
  const [stamp, raw] = await Promise.all([
    governanceFastStamp(root, isSelfPackage, graphTree, dirtyPaths, cachedSignals),
    readFile(cacheFile, 'utf8').catch(() => null),
  ]);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.stamp === stamp && parsed.basis === expectedBasis) {
        return { hit: true, stamp };
      }
    } catch {
      // Fall through to exact recomputation.
    }
  }
  return { hit: false, stamp };
}

async function writeGovernanceBasisCache(root, stamp, basis) {
  if (!stamp || !basis) return;
  const localDirInfo = await stat(join(root, LOCAL_DIR)).catch(() => null);
  if (!localDirInfo?.isDirectory()) return;
  const cacheFile = join(root, BASIS_CACHE_FILE);
  const tmp = `${cacheFile}.tmp.${process.pid}.${randomUUID()}`;
  await writeFile(tmp, JSON.stringify({ stamp, basis }) + '\n').then(() => rename(tmp, cacheFile)).catch(() => {});
}

async function readAuthorityFallback(root, isSelfPackage) {
  const cacheFile = join(root, DECISIONS_CACHE_FILE);
  const [stamp, raw] = await Promise.all([
    decisionCacheStamp(root, isSelfPackage),
    readFile(cacheFile, 'utf8').catch(() => null),
  ]);
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.key === stamp && Array.isArray(parsed.records) && Array.isArray(parsed.conflicts)) {
        return { records: parsed.records, conflicts: parsed.conflicts };
      }
    } catch {
      // Fall through and recompute from source files.
    }
  }
  const view = await loadDecisionAuthority(root);
  const rawRecords = (view.records ?? []).map((record) => normalizeRecord(record, false));
  const records = rawRecords.map((r) => ({
    key: r.key,
    source: r.source,
    localId: r.localId,
    path: r.path,
    title: r.title,
    status: r.status,
    accepted: r.accepted,
    effective: r.effective,
    authority: r.authority,
    affects: r.affects,
    haystack: recordHaystack(r),
    conflicts: r.conflicts,
    ...(r.supersededBy ? { supersededBy: r.supersededBy } : {}),
  }));
  const conflicts = (view.conflicts ?? []).map((conflict) => normalizeConflict(conflict, false));
  const localDirInfo = await stat(join(root, LOCAL_DIR)).catch(() => null);
  if (localDirInfo?.isDirectory()) {
    const tmp = `${cacheFile}.tmp.${process.pid}.${randomUUID()}`;
    await writeFile(tmp, JSON.stringify({ key: stamp, records, conflicts }) + '\n').then(() => rename(tmp, cacheFile)).catch(() => {});
  }
  return { records, conflicts };
}

async function loadDecisionState(root, ctx, {
  task, ftsLimit, includeFts, inputState, cachedSignals, graphTree, dirtyPaths, authority, isSelfPackage,
}) {
  const ftsQuery = includeFts ? ftsMatchQuery(task) : null;
  if (!authority) {
    const queries = [
      [BASIS_SQL],
      [`select key, source_id, local_id, path, digest, status, accepted, effective, title, affects_json,
          json_extract(props, '$.supersededBy') as supersededByJson,
          json_extract(props, '$.conflicts') as conflictsJson
        from decision_records`],
      ['select id, kind, detail, keys_json, blocking from decision_conflicts'],
    ];
    if (ftsQuery) {
      queries.push([
        `select key, -bm25(decision_fts) as score
         from decision_fts
         where authority = 'effective' and decision_fts match ?
         order by score desc, key asc
         limit ?`,
        [ftsQuery, ftsLimit],
      ]);
    }
    const cached = await readSqliteBatch(root, queries);
    const [basisRows, recordRows, conflictRows, ftsRows] = cached.results ?? [[], [], [], []];
    if (!cached.error && basisRows[0]?.value) {
      const fast = inputState
        ? { hit: false, stamp: null }
        : await checkGovernanceBasisCache(root, basisRows[0].value, isSelfPackage, graphTree, dirtyPaths, cachedSignals);
      let matched = fast.hit;
      if (!matched) {
        const state = inputState ?? await governanceInputState(root, { trackedPaths: ctx.files, cachedSignals });
        const basisCtx = { files: ctx.files, commands: new Set(SPEC_PATHS), roots: ctx.roots };
        const basis = await governanceBasis(root, basisCtx, state);
        if (basisRows[0].value === basis.basis) {
          matched = true;
          if (fast.stamp) await writeGovernanceBasisCache(root, fast.stamp, basis.basis);
        }
      }
      if (matched) {
        return {
          basis: 'sqlite',
          records: recordRows.map((row) => normalizeRecord(row, true)),
          conflicts: conflictRows.map((row) => normalizeConflict(row, true)),
          ftsHits: (ftsRows ?? []).map((row) => ({ key: row.key, score: row.score })),
        };
      }
    }
  }
  if (authority) {
    const records = (authority.records ?? []).map((record) => normalizeRecord(record, false));
    const conflicts = (authority.conflicts ?? []).map((conflict) => normalizeConflict(conflict, false));
    const ftsHits = ftsQuery ? scoreTaskFallback(records, task, ftsLimit) : [];
    return { basis: 'worktree', records, conflicts, ftsHits };
  }
  const { records, conflicts } = await readAuthorityFallback(root, isSelfPackage);
  const ftsHits = ftsQuery ? scoreTaskFallback(records, task, ftsLimit) : [];
  return { basis: 'worktree', records, conflicts, ftsHits };
}

export async function selectDecisions(root, {
  paths = [],
  files = new Set(),
  commands = new Set(),
  task = '',
  ftsLimit = DEFAULT_FTS_LIMIT,
  includeFts = Boolean(String(task ?? '').trim()),
  inputState = null,
  cachedSignals = null,
  graphTree = null,
  dirtyPaths = null,
  authority = null,
} = {}) {
  const fileSet = files instanceof Set ? files : new Set(files);
  const commandSet = commands instanceof Set ? commands : new Set(commands);
  const targetPaths = [...new Set(paths)].sort(cmp);
  const targetSet = new Set(targetPaths);
  const ctx = {
    files: fileSet,
    commands: commandSet,
    roots: sourceRoots(fileSet),
  };

  const [resolvedRoot, resolvedPackageRoot] = await Promise.all([
    realpath(root).catch(() => resolve(String(root))),
    realpath(PACKAGE_ROOT).catch(() => PACKAGE_ROOT),
  ]);
  const isSelfPackage = resolvedRoot === resolvedPackageRoot;
  const state = await loadDecisionState(root, ctx, {
    task, ftsLimit, includeFts, inputState, cachedSignals, graphTree, dirtyPaths, authority, isSelfPackage,
  });
  const byKey = new Map(state.records.map((record) => [record.key, record]));
  const tokenCache = new Map();
  const resolveCached = (token) => {
    if (!tokenCache.has(token)) tokenCache.set(token, resolveToken(token, ctx));
    return tokenCache.get(token);
  };

  const directEffective = [];
  const proposals = [];
  const historical = [];
  const conflicted = [];
  const directKeys = new Set();
  const unresolvedSet = new Set();

  for (const record of state.records) {
    if (record.source === 'simt' && !isSelfPackage) continue;
    let matchedPath = null;
    const dangling = [];
    for (const token of record.affects) {
      const resolved = resolveCached(token);
      if (resolved.kind === 'unresolved') {
        dangling.push(resolved.token);
      } else if (resolved.kind === 'paths') {
        for (const p of resolved.paths) {
          if (targetSet.has(p) && (matchedPath === null || cmp(p, matchedPath) < 0)) {
            matchedPath = p;
          }
        }
      }
    }
    if (matchedPath === null) continue;
    directKeys.add(record.key);
    const item = toSelectedItem(record, 'direct', matchedPath);
    if (record.effective) {
      directEffective.push(item);
      for (const token of dangling) unresolvedSet.add(token);
    } else if (record.authority === 'proposal') {
      proposals.push(item);
    } else if (record.conflicts.length > 0) {
      conflicted.push(item);
    } else {
      historical.push(item);
    }
  }

  directEffective.sort((a, b) => cmp(a.key, b.key));
  conflicted.sort((a, b) => cmp(a.key, b.key));
  historical.sort((a, b) => cmp(a.key, b.key));
  proposals.sort((a, b) => cmp(a.key, b.key));

  const ftsEffective = [];
  const ftsSlots = Math.max(0, ftsLimit - directEffective.length);
  for (const hit of state.ftsHits) {
    if (ftsEffective.length >= ftsSlots) break;
    if (directKeys.has(hit.key)) continue;
    const record = byKey.get(hit.key);
    if (!record || !record.effective) continue;
    ftsEffective.push(toSelectedItem(record, 'fts', null));
  }

  const decisions = [
    ...directEffective,
    ...ftsEffective,
    ...conflicted,
    ...historical,
    ...proposals,
  ];
  const selectedKeys = new Set(decisions.map((item) => item.key));
  const conflictSeen = new Set();
  const conflicts = [];
  for (const conflict of state.conflicts) {
    const touchesSelected = conflict.keys.some((key) => selectedKeys.has(key));
    if (!touchesSelected && !conflict.blocking) continue;
    const sig = createHash('sha256')
      .update(JSON.stringify([conflict.code, conflict.detail, conflict.keys, conflict.blocking]))
      .digest('hex');
    if (conflictSeen.has(sig)) continue;
    conflictSeen.add(sig);
    conflicts.push(conflict);
  }

  return {
    basis: state.basis,
    decisions,
    proposals,
    historical,
    conflicts,
    unresolved: [...unresolvedSet].sort(cmp),
  };
}
