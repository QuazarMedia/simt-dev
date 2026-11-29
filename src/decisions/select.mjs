import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadDecisionAuthority } from './authority.mjs';
import { SPEC_PATHS } from '../commands/spec.mjs';
import { fieldQueryTerms, ftsQuote } from '../index/bm25f.mjs';
import { affectsTokens, resolveToken, sourceRoots } from '../index/govern.mjs';
import { BASIS_SQL, governanceBasis, governanceInputState } from '../index/governance-store.mjs';
import { readSqliteBatch } from '../index/persist.mjs';
import { cmp } from '../util/sort.mjs';

const DEFAULT_FTS_LIMIT = 3;
const PACKAGE_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));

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

function scoreTaskFallback(records, task, limit) {
  const terms = fieldQueryTerms(task);
  if (terms.length === 0) return [];
  const scored = [];
  for (const record of records) {
    if (!record.effective) continue;
    const haystack = `${record.title ?? ''}\n${record.rawBody ?? record.text ?? ''}\n${(record.affects ?? []).join(' ')}`.toLowerCase();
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

async function loadDecisionState(root, ctx, { task, ftsLimit, includeFts, inputState, authority }) {
  const ftsQuery = includeFts ? ftsMatchQuery(task) : null;
  if (!authority) {
    const state = inputState ?? await governanceInputState(root, { trackedPaths: ctx.files });
    const basisCtx = { files: ctx.files, commands: new Set(SPEC_PATHS), roots: ctx.roots };
    const basis = await governanceBasis(root, basisCtx, state);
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
    if (!cached.error && basisRows[0]?.value === basis.basis) {
      return {
        basis: 'sqlite',
        records: recordRows.map((row) => normalizeRecord(row, true)),
        conflicts: conflictRows.map((row) => normalizeConflict(row, true)),
        ftsHits: (ftsRows ?? []).map((row) => ({ key: row.key, score: row.score })),
      };
    }
  }
  const view = authority ?? await loadDecisionAuthority(root);
  const records = (view.records ?? []).map((record) => normalizeRecord(record, false));
  const conflicts = (view.conflicts ?? []).map((conflict) => normalizeConflict(conflict, false));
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
  const state = await loadDecisionState(root, ctx, { task, ftsLimit, includeFts, inputState, authority });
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
