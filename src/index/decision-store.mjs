import { createHash } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import { join, posix, resolve } from 'node:path';

import { within } from '../trust/paths.mjs';
import { readBoundedFile, rawDecisionDigest } from '../decisions/bytes.mjs';
import {
  MAX_DECISION_RECORDS,
  MAX_DECISION_SOURCES,
  MAX_DECISION_TEXT_BYTES,
  PACKAGE_SOURCE_ID,
} from '../decisions/config.mjs';
import { resolveDecisionSources } from '../decisions/source.mjs';
import { loadDecisionProfile, MAX_DECISION_PROFILE_BYTES } from '../decisions/profile.mjs';
import { recordFiles } from '../decisions/records.mjs';
import { MAX_DECISION_TEMPLATE_BYTES } from '../decisions/template.mjs';

export const DECISION_SCHEMA = `
create table if not exists decision_sources(
  source_id text primary key,
  kind text not null,
  path text not null,
  profile text not null,
  authority text not null,
  config_digest text not null
);
create table if not exists decision_records(
  key text not null,
  source_id text not null,
  local_id text not null,
  path text not null,
  digest text not null,
  status text not null,
  accepted integer not null,
  effective integer not null,
  title text not null,
  summary text not null,
  affects_json text not null,
  props text not null
);
create index if not exists decision_records_source on decision_records(source_id, local_id);
create index if not exists decision_records_path on decision_records(path);
create table if not exists decision_edges(
  src_key text not null,
  kind text not null,
  dst_key text not null,
  ruling integer,
  target_digest text,
  props text not null
);
create index if not exists decision_edges_target on decision_edges(dst_key, kind, src_key);
create index if not exists decision_edges_source on decision_edges(src_key, kind, dst_key);
create table if not exists decision_conflicts(
  id text primary key,
  kind text not null,
  detail text not null,
  keys_json text not null,
  blocking integer not null
);
create index if not exists decision_conflicts_kind on decision_conflicts(kind, blocking);
create virtual table if not exists decision_fts using fts5(
  key UNINDEXED, source UNINDEXED, status UNINDEXED, authority UNINDEXED,
  title, body, affects, tokenize = "unicode61 remove_diacritics 2"
);
`;

const signatureCache = new Map();

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

async function canonical(path) {
  return realpath(path).catch(() => resolve(path));
}

async function fileFact(path, limit) {
  let info;
  try {
    info = await stat(path, { bigint: true });
  } catch (error) {
    return { state: error.code === 'ENOENT' ? 'missing' : error.code ?? 'unreadable', size: null, digest: null };
  }
  if (!info.isFile()) return { state: 'not-file', size: Number(info.size), digest: null };
  const cacheKey = JSON.stringify([path, limit, String(info.dev), String(info.ino), String(info.size), String(info.mtimeNs), String(info.ctimeNs)]);
  const cached = signatureCache.get(cacheKey);
  if (cached) return cached;
  const read = await readBoundedFile(path, limit);
  const fact = read.ok
    ? { state: 'read', size: read.bytes.length, digest: rawDecisionDigest(read.bytes) }
    : { state: read.reason, size: read.size ?? Number(info.size), digest: null };
  if (signatureCache.size >= 8192) signatureCache.delete(signatureCache.keys().next().value);
  signatureCache.set(cacheKey, fact);
  return fact;
}

function configFallback(source) {
  return digest({
    id: source.id,
    kind: source.kind,
    dir: source.dir,
    profile: source.profile,
    profilePath: source.profilePath ?? null,
    template: source.template ?? null,
    templatePath: source.templatePath ?? null,
    historicalCutoff: source.historicalCutoff ?? 0,
  });
}

async function sourceFact(source, maxRecordBytes, remainingBytes, remainingRecords) {
  const [path, profilePath, templatePath, profile] = await Promise.all([
    canonical(source.path),
    source.profilePath ? canonical(source.profilePath) : Promise.resolve(null),
    source.templatePath ? canonical(source.templatePath) : Promise.resolve(null),
    loadDecisionProfile(source),
  ]);
  const profileFile = source.profilePath ? await fileFact(source.profilePath, MAX_DECISION_PROFILE_BYTES) : null;
  const templateFile = source.templatePath ? await fileFact(source.templatePath, MAX_DECISION_TEMPLATE_BYTES) : null;
  const descriptor = {
    id: source.id,
    kind: source.kind,
    dir: source.dir,
    path,
    profile: source.profile,
    profilePath,
    template: source.template ?? null,
    templatePath,
    historicalCutoff: source.historicalCutoff ?? 0,
    profileFile,
    templateFile,
  };
  const configDigest = digest(descriptor);
  const base = {
    ...descriptor,
    configDigest,
    profileIdentity: profile.ok ? profile.profile.digest ?? profile.profile.id ?? digest(profile.profile) : digest(profile.problems),
    profileProblems: profile.problems,
  };

  let listed;
  try {
    listed = await recordFiles(source.path, profile.ok ? profile.profile : null);
  } catch (error) {
    return {
      source: base,
      state: error.code === 'ENOENT' ? 'missing' : error.code ?? 'unreadable',
      candidates: 0,
      files: [],
      unrecognized: [],
      bytes: 0,
      exhausted: false,
    };
  }
  const candidates = listed.filter((entry) => entry.ok);
  const files = [];
  let bytes = 0;
  let exhausted = false;
  for (const entry of candidates.slice(0, Math.max(0, remainingRecords))) {
    if (exhausted) break;
    const fullPath = join(source.path, entry.name);
    const contained = within(source.root, fullPath);
    const fact = contained.ok
      ? await fileFact(fullPath, maxRecordBytes)
      : { state: 'outside-repository', size: null, digest: null };
    files.push({ name: entry.name, path: posix.join(source.dir, entry.name), ...fact });
    if (fact.state === 'read') {
      bytes += fact.size;
      if (bytes > MAX_DECISION_TEXT_BYTES || bytes > remainingBytes) exhausted = true;
    }
  }
  return {
    source: base,
    state: 'read',
    candidates: candidates.length,
    files,
    // In the digest, so that adding one cannot leave a warm cache hiding its finding.
    unrecognized: listed.filter((entry) => !entry.ok).map((entry) => entry.name).slice(0, MAX_DECISION_RECORDS),
    bytes,
    exhausted: exhausted || candidates.length > remainingRecords,
  };
}

export async function decisionGovernanceInput(root, options = {}) {
  const resolved = await resolveDecisionSources(root);
  const maxRecordBytes = resolved.maxRecordBytes ?? options.maxRecordBytes ?? 256 * 1024;
  const sources = [];
  let remainingBytes = MAX_DECISION_TEXT_BYTES;
  let remainingRecords = MAX_DECISION_RECORDS;
  for (const source of resolved.sources) {
    if (remainingRecords <= 0 || remainingBytes <= 0) break;
    const fact = await sourceFact(source, maxRecordBytes, remainingBytes, remainingRecords);
    sources.push(fact);
    remainingBytes = Math.max(0, remainingBytes - fact.bytes);
    remainingRecords = Math.max(0, remainingRecords - fact.files.length);
    if (fact.exhausted) remainingBytes = 0;
  }
  return {
    ok: resolved.ok,
    problems: resolved.problems,
    sources,
    sourceCount: resolved.sources.length,
    maxSources: MAX_DECISION_SOURCES,
    maxRecordBytes,
    maxRecords: MAX_DECISION_RECORDS,
    maxTextBytes: MAX_DECISION_TEXT_BYTES,
    configDigest: digest({ problems: resolved.problems, sources: sources.map((fact) => fact.source), bounds: [maxRecordBytes, MAX_DECISION_RECORDS, MAX_DECISION_TEXT_BYTES] }),
  };
}

function recordAuthority(record) {
  if (record.effective) return 'effective';
  if (/^(?:draft|proposed|proposal)\b/i.test(record.status ?? '')) return 'proposal';
  return 'historical';
}

function sourceAuthority(source) {
  return source.kind === 'package' || source.id === PACKAGE_SOURCE_ID ? 'baseline' : 'repository';
}

export function writeDecisionCatalog(db, authority, sourceConfigs = {}) {
  db.exec(DECISION_SCHEMA);
  db.exec('delete from decision_fts; delete from decision_edges; delete from decision_conflicts; delete from decision_records; delete from decision_sources');
  const addSource = db.prepare('insert into decision_sources values (?, ?, ?, ?, ?, ?)');
  for (const source of authority.sources ?? []) {
    addSource.run(source.id, source.kind, source.path, source.profile, sourceAuthority(source),
      source.configDigest ?? sourceConfigs[source.id] ?? configFallback(source));
  }
  const addRecord = db.prepare('insert into decision_records values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const addFts = db.prepare('insert into decision_fts(key, source, status, authority, title, body, affects) values (?, ?, ?, ?, ?, ?, ?)');
  const tagFile = db.prepare(`update sources set props = json_set(coalesce(props, '{}'), '$.decision', json(?))
    where kind = 'blob' and path = ?`);
  db.prepare(`update sources set props = json_remove(props, '$.decision')
    where kind = 'blob' and json_type(props, '$.decision') is not null`).run();
  for (const record of authority.records ?? []) {
    const summary = JSON.stringify(record.summary ?? null);
    const affects = Array.isArray(record.affects) ? record.affects : [];
    const props = JSON.stringify({
      sourceKind: record.sourceKind ?? null,
      profile: record.profile ?? null,
      bytes: record.bytes ?? Buffer.byteLength(record.text ?? ''),
      text: record.text ?? '',
      rawBody: record.rawBody ?? '',
      frontmatter: record.frontmatter ?? null,
      supersedes: record.supersedes ?? [],
      supersedesRulings: record.supersedesRulings ?? [],
      supersededBy: record.supersededBy ?? null,
      partial: record.partial ?? [],
      rulings: record.rulings ?? [],
      conflicts: record.conflicts ?? [],
      absolutePath: record.absolutePath ?? null,
    });
    addRecord.run(record.key, record.source, record.localId, record.path, record.digest, record.status,
      record.accepted ? 1 : 0, record.effective ? 1 : 0, record.title, summary, JSON.stringify(affects), props);
    addFts.run(record.key, record.source, record.status, recordAuthority(record), record.title,
      record.rawBody ?? record.text ?? '', affects.join('\n'));
    if (record.sourceKind === 'repository' || record.source !== PACKAGE_SOURCE_ID) {
      tagFile.run(JSON.stringify({
        key: record.key,
        source: record.source,
        localId: record.localId,
        profile: record.profile ?? null,
        digest: record.digest,
        status: record.status,
        accepted: Boolean(record.accepted),
        effective: Boolean(record.effective),
        conflicts: record.conflicts ?? [],
      }), record.path);
    }
  }
  const addEdge = db.prepare('insert into decision_edges values (?, ?, ?, ?, ?, ?)');
  for (const edge of authority.edges ?? []) {
    addEdge.run(edge.from, edge.kind, edge.target, edge.ruling ?? null, edge.digest ?? null, JSON.stringify({
      scope: edge.scope,
      origin: edge.origin,
      claimant: edge.claimant ?? null,
      valid: Boolean(edge.valid),
      active: Boolean(edge.active),
      reason: edge.reason ?? null,
    }));
  }
  const addConflict = db.prepare('insert into decision_conflicts values (?, ?, ?, ?, ?)');
  const conflicts = [...(authority.conflicts ?? [])];
  const conflictSignatures = new Set(conflicts.map((conflict) => JSON.stringify([
    conflict.code ?? conflict.kind, conflict.detail, conflict.keys ?? [], Boolean(conflict.blocking),
  ])));
  for (const finding of authority.findings ?? []) {
    if (!finding.blocking) continue;
    const signature = JSON.stringify([finding.code, finding.detail, finding.keys ?? [], true]);
    if (conflictSignatures.has(signature)) continue;
    conflictSignatures.add(signature);
    conflicts.push(finding);
  }
  conflicts.forEach((conflict, index) => {
    addConflict.run(`conflict:${index + 1}`, conflict.code ?? conflict.kind ?? 'decision-conflict',
      conflict.detail ?? '', JSON.stringify(conflict.keys ?? (conflict.key ? [conflict.key] : [])), conflict.blocking ? 1 : 0);
  });
}
