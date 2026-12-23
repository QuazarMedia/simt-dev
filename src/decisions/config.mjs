import { isAbsolute, posix, win32 } from 'node:path';

export const PACKAGE_SOURCE_ID = 'simt';
export const DEFAULT_SOURCE_ID = 'repo';
export const DEFAULT_DECISIONS_DIR = 'docs/decisions';
export const DEFAULT_DECISION_INDEX = 'docs/decisions-index.md';
export const DEFAULT_MAX_RECORD_BYTES = 256 * 1024;
export const MIN_MAX_RECORD_BYTES = 1024;
export const MAX_MAX_RECORD_BYTES = 1024 * 1024;
export const MAX_DECISION_SOURCES = 8;
export const MAX_DECISION_RECORDS = 10000;
export const MAX_DECISION_TEXT_BYTES = 64 * 1024 * 1024;
export const DECISION_DIR_CANDIDATES = Object.freeze([
  'docs/decisions',
  'docs/adr',
  'docs/adrs',
  'adr',
  'doc/decisions',
  'doc/adr',
  'doc/adrs',
]);
export const BUILTIN_DECISION_PROFILES = Object.freeze(['simt', 'numbered']);

const TOP_KEYS = new Set(['dir', 'sourceId', 'profile', 'template', 'index', 'historicalCutoff', 'maxRecordBytes', 'sources']);
const SOURCE_KEYS = new Set(['id', 'dir', 'profile', 'template', 'historicalCutoff']);
const SHORTHAND_KEYS = ['dir', 'sourceId', 'profile', 'template', 'historicalCutoff'];
const SOURCE_ID = /^[a-z][a-z0-9-]{0,63}$/;
const hasOwn = (value, key) => Object.hasOwn(value, key);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function unknownKeyProblems(value, allowed, at) {
  return Object.keys(value)
    .filter((key) => !allowed.has(key) && !key.startsWith('x-'))
    .map((key) => `${at}.${key} is not a known key`);
}

function sourceIdProblem(value) {
  if (typeof value !== 'string' || !SOURCE_ID.test(value)) {
    return 'source id must be a lowercase slug matching ^[a-z][a-z0-9-]{0,63}$';
  }
  if (value === PACKAGE_SOURCE_ID) return `source id \`${PACKAGE_SOURCE_ID}\` is reserved for the package baseline`;
  return null;
}

function pathValue(at, raw, kind) {
  if (typeof raw !== 'string' || raw.length === 0) return { problem: `${at} must be a non-empty repository-relative path` };
  if (raw !== raw.trim()) return { problem: `${at} must not have leading or trailing whitespace` };
  if (/[\u0000-\u001f\u007f]/u.test(raw)) return { problem: `${at} must not contain control characters` };
  if (raw.includes('\\')) return { problem: `${at} must use "/" separators` };
  if (isAbsolute(raw) || win32.isAbsolute(raw) || /^[A-Za-z]:/u.test(raw)) {
    return { problem: `${at} must be repository-relative, not an absolute path` };
  }
  if (raw.split('/').includes('..')) return { problem: `${at} must not contain a ".." segment` };
  const value = posix.normalize(raw).replace(/\/+$/u, '');
  if (value === '.' && kind !== 'dir') return { problem: `${at} must name a file` };
  if (kind === 'profile' && !value.toLowerCase().endsWith('.json')) {
    return { problem: `${at} must name a JSON profile file` };
  }
  if ((kind === 'template' || kind === 'index') && !value.toLowerCase().endsWith('.md')) {
    return { problem: `${at} must name a Markdown file` };
  }
  return { value };
}

function profileValue(at, value, problems) {
  if (value === undefined) return { profile: 'simt', profilePath: null };
  if (typeof value === 'string' && BUILTIN_DECISION_PROFILES.includes(value)) {
    return { profile: value, profilePath: null };
  }
  const path = pathValue(at, value, 'profile');
  if (path.problem) {
    problems.push(`${at} must be ${BUILTIN_DECISION_PROFILES.join(' or ')}, or ${path.problem}`);
    return { profile: null, profilePath: null };
  }
  return { profile: path.value, profilePath: path.value };
}

function nullablePath(at, value, kind, problems) {
  if (value === undefined || value === null) return null;
  const path = pathValue(at, value, kind);
  if (path.problem) problems.push(path.problem);
  return path.value ?? null;
}

function cutoffValue(at, value, problems) {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    problems.push(`${at} must be a non-negative finite number`);
    return 0;
  }
  return Math.floor(value);
}

function sourceValue(value, index, problems) {
  const at = `decisions.sources[${index}]`;
  if (!isObject(value)) {
    problems.push(`${at} must be an object`);
    return null;
  }
  problems.push(...unknownKeyProblems(value, SOURCE_KEYS, at));
  const id = value.id;
  const idProblem = sourceIdProblem(id);
  if (idProblem) problems.push(`${at}.id ${idProblem}`);
  const dir = pathValue(`${at}.dir`, value.dir, 'dir');
  if (dir.problem) problems.push(dir.problem);
  const profile = profileValue(`${at}.profile`, value.profile, problems);
  const template = nullablePath(`${at}.template`, value.template, 'template', problems);
  const historicalCutoff = cutoffValue(`${at}.historicalCutoff`, value.historicalCutoff, problems);
  if (idProblem || dir.problem || profile.profile === null) return null;
  return { id, dir: dir.value, ...profile, template, historicalCutoff };
}

/** Compile the shorthand and explicit registry into the same validated source shape. */
export function compileDecisionConfig(value, { detectedDir = DEFAULT_DECISIONS_DIR } = {}) {
  if (value === undefined) value = {};
  if (!isObject(value)) {
    return { ok: false, problems: ['decisions must be an object'], sources: [], index: null, maxRecordBytes: DEFAULT_MAX_RECORD_BYTES };
  }
  const problems = unknownKeyProblems(value, TOP_KEYS, 'decisions');
  const registry = hasOwn(value, 'sources');
  if (registry) {
    const mixed = SHORTHAND_KEYS.filter((key) => hasOwn(value, key));
    if (mixed.length > 0) problems.push(`decisions.sources cannot be combined with ${mixed.map((key) => `decisions.${key}`).join(', ')}`);
  }

  const sources = [];
  if (registry) {
    if (!Array.isArray(value.sources)) problems.push('decisions.sources must be a list');
    else if (value.sources.length > MAX_DECISION_SOURCES) problems.push(`decisions.sources must contain at most ${MAX_DECISION_SOURCES} sources`);
    else value.sources.forEach((source, index) => {
      const compiled = sourceValue(source, index, problems);
      if (compiled) sources.push(compiled);
    });
  } else {
    const id = value.sourceId ?? DEFAULT_SOURCE_ID;
    const idProblem = sourceIdProblem(id);
    if (idProblem) problems.push(`decisions.sourceId ${idProblem}`);
    const dir = pathValue('decisions.dir', value.dir ?? detectedDir, 'dir');
    if (dir.problem) problems.push(dir.problem);
    const profile = profileValue('decisions.profile', value.profile, problems);
    const template = nullablePath('decisions.template', value.template, 'template', problems);
    const historicalCutoff = cutoffValue('decisions.historicalCutoff', value.historicalCutoff, problems);
    if (!idProblem && !dir.problem && profile.profile !== null) {
      sources.push({ id, dir: dir.value, ...profile, template, historicalCutoff });
    }
  }

  const ids = new Set();
  const dirs = new Set();
  for (const source of sources) {
    if (ids.has(source.id)) problems.push(`decision source id \`${source.id}\` is declared twice`);
    if (dirs.has(source.dir)) problems.push(`decision source id \`${source.id}\` repeats the directory \`${source.dir}\``);
    ids.add(source.id);
    dirs.add(source.dir);
  }

  const index = value.index === undefined
    ? DEFAULT_DECISION_INDEX
    : nullablePath('decisions.index', value.index, 'index', problems);
  let maxRecordBytes = DEFAULT_MAX_RECORD_BYTES;
  if (value.maxRecordBytes !== undefined) {
    if (!Number.isInteger(value.maxRecordBytes) || value.maxRecordBytes < MIN_MAX_RECORD_BYTES || value.maxRecordBytes > MAX_MAX_RECORD_BYTES) {
      problems.push(`decisions.maxRecordBytes must be an integer from ${MIN_MAX_RECORD_BYTES} to ${MAX_MAX_RECORD_BYTES}`);
    } else maxRecordBytes = value.maxRecordBytes;
  }

  if (problems.length > 0) return { ok: false, problems, sources: [], index: null, maxRecordBytes };
  return { ok: true, problems: [], sources, index, maxRecordBytes };
}

export function decisionConfigProblems(value) {
  return compileDecisionConfig(value).problems;
}
