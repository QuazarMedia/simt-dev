import { realpath } from 'node:fs/promises';
import { join, posix } from 'node:path';

import { remedyFor } from '../kernel/finding-rows.mjs';
import { within } from '../trust/paths.mjs';
import {
  DEFAULT_MAX_RECORD_BYTES,
  MAX_DECISION_RECORDS,
  MAX_DECISION_TEXT_BYTES,
  PACKAGE_SOURCE_ID,
} from './config.mjs';
import { decisionKey, parseDecision, parseDecisionKey } from './index.mjs';
import { loadDecisionProfile } from './profile.mjs';
import { recordFiles } from './records.mjs';
import { resolveDecisionSources } from './source.mjs';
import { readBoundedFile, rawDecisionDigest } from './bytes.mjs';

const parseCache = new Map();

function finding(code, detail, { source = null, path = null, key = null, blocking = true, remedy } = {}) {
  return { code, status: code, severity: blocking ? 'error' : 'warning', blocking, source, path, key, detail, ...(remedy && { remedy }) };
}

function compareRecords(a, b) {
  const number = (record) => Number(record.localId.replace(/^ADR-/i, ''));
  return number(a) - number(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

function boundTarget(source, target) {
  const parsed = parseDecisionKey(target);
  return parsed ? decisionKey(parsed.source, parsed.localId) : decisionKey(source, target);
}

function cachedParse(cacheKey, file, text, options) {
  const cached = parseCache.get(cacheKey);
  if (cached) {
    parseCache.delete(cacheKey);
    parseCache.set(cacheKey, cached);
    return cached;
  }
  const parsed = parseDecision(file, text, options);
  if (parseCache.size >= 4096) parseCache.delete(parseCache.keys().next().value);
  parseCache.set(cacheKey, parsed);
  return parsed;
}

export async function readDecisionSource(source, {
  all = false,
  maxRecordBytes = DEFAULT_MAX_RECORD_BYTES,
  maxRecords = MAX_DECISION_RECORDS,
  maxTextBytes = MAX_DECISION_TEXT_BYTES,
  profile = null,
} = {}) {
  const records = [];
  const findings = [];
  let bytes = 0;
  let readCount = 0;
  let truncated = false;
  const activeProfile = profile ?? await loadDecisionProfile(source);
  if (!activeProfile.ok) {
    for (const problem of activeProfile.problems) {
      findings.push(finding('decision-profile-invalid', problem, { source: source.id }));
    }
    return { records, findings, bytes, readCount, truncated };
  }

  let files;
  try {
    files = await recordFiles(source.path, activeProfile.profile);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { records, findings, bytes, readCount, truncated };
    findings.push(finding('decision-config-invalid', `decision source \`${source.id}\` could not be read: ${error.message}`, { source: source.id }));
    return { records, findings, bytes, readCount, truncated };
  }

  for (const file of files.filter((entry) => !entry.ok).slice(0, Math.max(0, maxRecords))) {
    const path = posix.join(source.dir, file.name);
    findings.push(finding('decision-file-unrecognized', `${path} is not read: ${file.reason}`, {
      source: source.id,
      path,
      blocking: false,
      remedy: remedyFor('decision-file-unrecognized', { source: source.registry ? source.id : null }),
    }));
  }
  const candidates = files.filter((entry) => entry.ok);
  if (candidates.length > maxRecords) {
    truncated = true;
    findings.push(finding('decision-read-bound-exceeded', `decision source \`${source.id}\` has ${candidates.length} records; the catalog reads at most ${maxRecords}`, { source: source.id }));
  }

  for (const { name } of candidates.slice(0, Math.max(0, maxRecords))) {
    const fullPath = join(source.path, name);
    const path = posix.join(source.dir, name);
    const contained = within(source.root, fullPath);
    if (!contained.ok) {
      findings.push(finding('decision-source-escape', `decision record must stay inside the repository: ${contained.reason}`, { source: source.id, path }));
      continue;
    }
    const read = await readBoundedFile(fullPath, maxRecordBytes);
    if (!read.ok) {
      const code = read.reason === 'size' ? 'decision-read-bound-exceeded' : read.reason === 'not-file' ? 'decision-profile-invalid' : 'decision-config-invalid';
      const detail = read.reason === 'size'
        ? `${path} is ${read.size} bytes; the per-record bound is ${maxRecordBytes}`
        : `${path} could not be read as a regular decision file (${read.reason})`;
      findings.push(finding(code, detail, { source: source.id, path }));
      continue;
    }
    readCount += 1;
    bytes += read.bytes.length;
    if (bytes > maxTextBytes) {
      truncated = true;
      // No `path`: the bound is over the whole corpus, not the record where it was crossed.
      findings.push(finding('decision-read-bound-exceeded', `decision corpus exceeds ${maxTextBytes} bytes at ${path}`, { source: source.id }));
      continue;
    }

    const digest = rawDecisionDigest(read.bytes);
    const profileIdentity = activeProfile.profile.digest ?? activeProfile.profile.id ?? JSON.stringify(activeProfile.profile);
    const cacheKey = JSON.stringify([source.id, source.kind, profileIdentity, name, digest, all]);
    const parsed = cachedParse(cacheKey, name, read.text, {
      all,
      profile: activeProfile.profile,
      source: source.id,
    });
    if (!parsed.ok) {
      const code = /filename identifies|heading identifies/.test(parsed.error) ? 'decision-id-mismatch' : 'decision-profile-invalid';
      findings.push(finding(code, parsed.error, { source: source.id, path }));
      continue;
    }

    const key = decisionKey(source.id, parsed.decision.localId);
    const supersedesRulings = parsed.decision.supersedesRulings.map((entry) => {
      const targetSource = entry.source ?? source.id;
      return { ...entry, source: targetSource, targetKey: decisionKey(targetSource, entry.adr) };
    });
    const supersedes = [...new Set([
      ...supersedesRulings.filter((entry) => entry.ruling === null).map((entry) => entry.targetKey),
      ...parsed.decision.supersedes.map((target) => boundTarget(source.id, target)),
    ])];
    const record = {
      ...structuredClone(parsed.decision),
      id: key,
      key,
      source: source.id,
      sourceKind: source.kind ?? (source.id === PACKAGE_SOURCE_ID ? 'package' : 'repository'),
      localId: parsed.decision.localId,
      path,
      absolutePath: fullPath,
      digest,
      profile: activeProfile.profile.id ?? source.profile,
      supersedes,
      supersedesRulings,
      supersededBy: parsed.decision.supersededBy ? boundTarget(source.id, parsed.decision.supersededBy) : null,
      partial: parsed.decision.partial.map((entry) => ({
        ...entry,
        by: entry.by ? boundTarget(source.id, entry.by) : null,
      })),
      effective: null,
      conflicts: [],
    };

    if (record.frontmatter?.source && record.frontmatter.source !== source.id) {
      const detail = `${path} declares source \`${record.frontmatter.source}\`, but its configured source is \`${source.id}\``;
      findings.push(finding('decision-id-mismatch', detail, { source: source.id, path, key }));
      record.conflicts.push('decision-id-mismatch');
    }
    if (record.frontmatter?.digest && record.frontmatter.digest !== digest) {
      const detail = `${path} declares digest ${record.frontmatter.digest}, but its raw bytes hash to ${digest}`;
      findings.push(finding('decision-target-drift', detail, { source: source.id, path, key }));
      record.conflicts.push('decision-target-drift');
    }
    records.push(record);
  }

  records.sort(compareRecords);
  return { records, findings, bytes, readCount, truncated };
}

export function byKey(records) {
  const index = new Map();
  for (const record of records) {
    const rows = index.get(record.key) ?? [];
    rows.push(record);
    index.set(record.key, rows);
  }
  return index;
}

export async function loadDecisionCatalog(inputRoot, options = {}) {
  const resolved = options.sources
    ? { ok: true, findings: [], sources: options.sources, index: null, indexPath: null, maxRecordBytes: options.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES }
    : await resolveDecisionSources(inputRoot);
  const findings = resolved.findings.map((entry) => finding(entry.code, entry.detail, entry));
  const records = [];
  let bytes = 0;
  let remainingRecords = options.maxRecords ?? MAX_DECISION_RECORDS;
  let remainingBytes = options.maxTextBytes ?? MAX_DECISION_TEXT_BYTES;
  let exhausted = false;

  const read = options.repositoryOnly ? resolved.sources.filter((source) => source.kind === 'repository') : resolved.sources;
  for (const source of read) {
    if (exhausted) break;
    const result = await readDecisionSource(source, {
      all: options.all ?? false,
      maxRecordBytes: options.maxRecordBytes ?? resolved.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES,
      maxRecords: remainingRecords,
      maxTextBytes: remainingBytes,
    });
    records.push(...result.records);
    findings.push(...result.findings);
    bytes += result.bytes;
    remainingRecords = Math.max(0, remainingRecords - result.readCount);
    remainingBytes = Math.max(0, remainingBytes - result.bytes);
    if (result.truncated) exhausted = true;
  }

  for (const [key, rows] of byKey(records)) {
    if (rows.length < 2) continue;
    const paths = rows.map((record) => record.path).join(', ');
    findings.push(finding('decision-duplicate-key', `${key} is declared by ${paths}`, { key }));
    for (const record of rows) record.conflicts.push('decision-duplicate-key');
  }

  const ok = resolved.ok && !findings.some((item) => item.blocking);
  return {
    ok,
    records,
    findings,
    errors: findings.map((item) => item.detail),
    sources: resolved.sources,
    index: resolved.index ?? null,
    indexPath: resolved.indexPath ?? null,
    maxRecordBytes: options.maxRecordBytes ?? resolved.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES,
    bytes,
  };
}

/** The historical repository-local `{id, title, text}` projection. */
export async function decisionRecords(root, options = {}) {
  const catalog = await loadDecisionCatalog(root, options);
  const packageOnly = catalog.sources.length === 1 && catalog.sources[0].kind === 'package';
  const inPackage = packageOnly && await realpath(root).then((path) => path === catalog.sources[0].root, () => false);
  const records = inPackage ? catalog.records : catalog.records.filter((record) => record.sourceKind === 'repository');
  return records.map((record) => ({ ...record, id: record.localId }));
}
