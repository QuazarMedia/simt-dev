import { isAbsolute, posix, win32 } from 'node:path';

export const DEFAULT_PLAN_TEMPLATE = 'tracker';
export const DEFAULT_ARCHIVE_DIRECTORY = 'archive';
// One path segment, so the bound is a name a filesystem accepts (255 bytes) with room to
// spare: 64 UTF-16 units are at most 192 UTF-8 bytes.
export const MAX_ARCHIVE_DIRECTORY_LENGTH = 64;
export const PLAN_SELECTION_STRATEGIES = Object.freeze(['order', 'critical-path', 'unblock', 'tier-first']);
export const PLAN_LAND_STRATEGIES = Object.freeze(['merge', 'squash', 'ff-only', 'branch']);
export const PLAN_COMMIT_STYLES = Object.freeze(['adr-230', 'conventional']);

export const PLAN_TEMPLATE_KEYS = new Set(['$comment', 'name', 'directories', 'id', 'columns', 'states', 'ready', 'dependency', 'wave', 'section']);
export const PLAN_ID_KEYS = new Set(['pattern', 'headers']);
export const PLAN_COLUMN_KEYS = new Set(['state', 'depends', 'title', 'evidence', 'tier', 'lane', 'reviewer', 'files', 'priority', 'plan']);
export const PLAN_DIRECTORY_KEYS = new Set(['kind', 'word', 'path', 'naming', 'shape', 'skeleton']);
export const PLAN_DIRECTORY_NAMING = Object.freeze(['number', 'date']);
export const PLAN_DIRECTORY_SHAPES = Object.freeze(['slices', 'milestones']);
export const PLAN_DIRECTORY_SKELETONS = Object.freeze(['plan', 'review']);
export const PLAN_STATE_KEYS = new Set(['id', 'write', 'read', 'satisfies', 'role', 'kinds']);
export const PLAN_DEPENDENCY_KEYS = new Set(['empty', 'separators', 'notes', 'group']);
export const PLAN_WAVE_KEYS = new Set(['label', 'members']);
export const PLAN_SECTION_KEYS = new Set(['depth']);
export const PLAN_LIMIT_KEYS = new Set(['maxFiles', 'maxFileBytes', 'maxTotalBytes', 'ignore']);
export const PLAN_SELECTION_KEYS = new Set(['strategy', 'tierOrder', 'includeArchived']);
export const PLAN_SLICE_KEYS = new Set([
  'landStrategy',
  'branchPrefix',
  'worktreeDir',
  'leaseTtlSeconds',
  'reviewGate',
  'briefBudget',
  'commitStyle',
  'cleanupBrief',
  'requireAcceptance',
]);
const PLAN_KEYS = new Set([...PLAN_TEMPLATE_KEYS, 'template', 'archivableKinds', 'archiveDirectory', 'limits', 'selection', 'slice']);

export const PLAN_CONFIG_KEYS = Object.freeze([
  'plans',
  'plans.$comment',
  'plans.template',
  'plans.name',
  'plans.directories',
  'plans.id',
  'plans.id.pattern',
  'plans.id.headers',
  'plans.columns',
  ...['state', 'depends', 'title', 'evidence', 'tier', 'lane', 'reviewer', 'files', 'priority', 'plan'].map((key) => `plans.columns.${key}`),
  'plans.states',
  'plans.ready',
  'plans.dependency',
  ...['empty', 'separators', 'notes', 'group'].map((key) => `plans.dependency.${key}`),
  'plans.wave',
  'plans.wave.label',
  'plans.wave.members',
  'plans.section',
  'plans.section.depth',
  'plans.archivableKinds',
  'plans.archiveDirectory',
  'plans.limits',
  ...['maxFiles', 'maxFileBytes', 'maxTotalBytes', 'ignore'].map((key) => `plans.limits.${key}`),
  'plans.selection',
  ...['strategy', 'tierOrder', 'includeArchived'].map((key) => `plans.selection.${key}`),
  'plans.slice',
  ...['landStrategy', 'branchPrefix', 'worktreeDir', 'leaseTtlSeconds', 'reviewGate', 'briefBudget', 'commitStyle', 'cleanupBrief', 'requireAcceptance'].map((key) => `plans.slice.${key}`),
]);

const hasOwn = (value, key) => Object.hasOwn(value, key);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPositiveInt = (value) => Number.isSafeInteger(value) && value > 0;
const isSlug = (value) => typeof value === 'string' && /^[a-z][a-z0-9-]*$/.test(value);

export function planDefaults() {
  return {
    template: DEFAULT_PLAN_TEMPLATE,
    archivableKinds: ['plans', 'reviews'],
    archiveDirectory: DEFAULT_ARCHIVE_DIRECTORY,
    limits: {
      maxFiles: 10000,
      maxFileBytes: 1024 * 1024,
      maxTotalBytes: 64 * 1024 * 1024,
      ignore: [],
    },
    selection: {
      strategy: 'order',
      tierOrder: [],
      includeArchived: false,
    },
    slice: {
      landStrategy: 'merge',
      branchPrefix: 'slice/',
      worktreeDir: '.simt/local/worktrees',
      leaseTtlSeconds: 3600,
      reviewGate: false,
      briefBudget: 4096,
      commitStyle: 'adr-230',
      cleanupBrief: false,
      requireAcceptance: false,
    },
  };
}

export function compilePlanConfig(value = {}) {
  const defaults = planDefaults();
  return {
    template: value.template ?? defaults.template,
    archivableKinds: value.archivableKinds === undefined ? defaults.archivableKinds : [...value.archivableKinds],
    archiveDirectory: value.archiveDirectory ?? defaults.archiveDirectory,
    limits: { ...defaults.limits, ...value.limits },
    selection: { ...defaults.selection, ...value.selection },
    slice: { ...defaults.slice, ...value.slice },
  };
}

export function planTemplateOverlay(value) {
  return Object.fromEntries(Object.entries(value).filter(([key]) => PLAN_TEMPLATE_KEYS.has(key) || key.startsWith('x-')));
}

function unknownKeys(value, allowed, at, problems) {
  const extra = Object.keys(value).filter((key) => !allowed.has(key) && !key.startsWith('x-'));
  if (extra.length > 0) problems.push(at === null ? `unknown ${extra.join(', ')}` : `${at} has unknown ${extra.join(', ')}`);
}

function objectValue(value, at, allowed, problems) {
  if (!isObject(value)) {
    problems.push(`${at} must be an object`);
    return null;
  }
  unknownKeys(value, allowed, at, problems);
  return value;
}

function stringList(at, value, problems, { headers = false, nonempty = false } = {}) {
  if (!Array.isArray(value)) {
    problems.push(`${at} must be a list of ${headers ? 'column headers' : 'strings'}`);
    return false;
  }
  if (nonempty && value.length === 0) problems.push(`${at} needs at least one ${headers ? 'header' : 'entry'}`);
  for (const item of value) {
    if (typeof item !== 'string') {
      problems.push(`${at} has ${headers ? 'a header' : 'an entry'} that is not text`);
      return false;
    }
    if (headers && /[|\n\r]/.test(item)) {
      problems.push(`${at} has a header containing a pipe or a newline`);
      return false;
    }
    if (item.trim() === '') {
      problems.push(`${at} has ${headers ? 'a header' : 'an entry'} that is not text`);
      return false;
    }
  }
  return true;
}

function pathProblem(at, value, { json = false, prefix = false } = {}) {
  if (typeof value !== 'string' || value.length === 0) return `${at} must be a non-empty repository-relative path`;
  if (value !== value.trim()) return `${at} must not have leading or trailing whitespace`;
  if (/[\u0000-\u001f\u007f]/u.test(value)) return `${at} must not contain control characters`;
  if (value.includes('\\')) return `${at} must use "/" separators`;
  if (isAbsolute(value) || win32.isAbsolute(value) || /^[A-Za-z]:/u.test(value)) {
    return `${at} must be repository-relative, not an absolute path`;
  }
  if (value.split('/').includes('..')) return `${at} must not contain a ".." segment`;
  const normalized = posix.normalize(value);
  if (normalized === '.' || (!prefix && normalized.endsWith('/'))) return `${at} must name a ${json ? 'file' : 'directory'}`;
  if (prefix && !/^[A-Za-z0-9._/-]+\/$/.test(value)) return `${at} must be a directory prefix ending in "/"`;
  if (json && !normalized.endsWith('.json')) return `${at} must name a JSON file`;
  return null;
}

/**
 * Why `value` cannot name the directory `plan archive` moves a document into, or null.
 *
 * The name is one path segment joined under the document's own directory, so anything that
 * could address another directory is refused here rather than neutralised at the join:
 * a separator (which also rules out an absolute path), a dot-only name (`.`, `..`, and
 * `...`, which some filesystems read as a parent), or a character that is invisible or
 * that renders as something it is not.
 */
export function archiveDirectoryProblem(value) {
  const at = 'archiveDirectory';
  if (typeof value !== 'string' || value.length === 0) return `${at} must be a non-empty directory name`;
  if (value !== value.trim()) return `${at} must not have leading or trailing whitespace`;
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return `${at} must not contain control characters`;
  if (value.includes('/') || value.includes('\\')) return `${at} must be one directory name, not a path: no "/" or "\\"`;
  if (/^\.+$/.test(value)) return `${at} must not be "." or ".." or made only of dots`;
  if (value.length > MAX_ARCHIVE_DIRECTORY_LENGTH) return `${at} must be at most ${MAX_ARCHIVE_DIRECTORY_LENGTH} characters`;
  return null;
}

function templateProblem(value, problems) {
  if (value === undefined) return;
  if (typeof value !== 'string' || value.length === 0) {
    problems.push('template must be a built-in preset name or repository-relative JSON path');
    return;
  }
  if (isSlug(value)) return;
  const problem = pathProblem('template', value, { json: true });
  if (problem) problems.push(problem);
}

function directoryProblems(value, problems) {
  if (!Array.isArray(value) || value.length === 0) {
    problems.push('directories must list at least one directory');
    return;
  }
  const kinds = new Set();
  const words = new Set();
  const paths = new Set();
  value.forEach((entry, index) => {
    const at = `directories[${index}]`;
    if (!isObject(entry)) {
      problems.push(`${at} must be an object`);
      return;
    }
    unknownKeys(entry, PLAN_DIRECTORY_KEYS, at, problems);
    if (!isSlug(entry.kind)) problems.push(`${at}.kind must be a lower-case word`);
    if (entry.path !== undefined && (typeof entry.path !== 'string' || entry.path.length === 0)) problems.push(`${at}.path must be a directory inside the repository`);
    if (entry.word !== undefined && !isSlug(entry.word)) problems.push(`${at}.word must be a lower-case word`);
    if (entry.naming !== undefined && !PLAN_DIRECTORY_NAMING.includes(entry.naming)) {
      problems.push(`${at}.naming must be one of ${PLAN_DIRECTORY_NAMING.join(', ')}`);
    }
    if (entry.shape !== undefined && !PLAN_DIRECTORY_SHAPES.includes(entry.shape)) {
      problems.push(`${at}.shape must be one of ${PLAN_DIRECTORY_SHAPES.join(', ')}`);
    }
    if (entry.skeleton !== undefined && !PLAN_DIRECTORY_SKELETONS.includes(entry.skeleton)) {
      problems.push(`${at}.skeleton must be one of ${PLAN_DIRECTORY_SKELETONS.join(', ')}`);
    }
    if (isSlug(entry.kind)) {
      if (kinds.has(entry.kind)) problems.push(`kind ${entry.kind} is listed twice`);
      kinds.add(entry.kind);
    }
    if (isSlug(entry.word)) {
      if (words.has(entry.word)) problems.push(`word ${entry.word} is listed twice`);
      words.add(entry.word);
    }
    if (typeof entry.path === 'string') {
      if (paths.has(entry.path)) problems.push(`path ${entry.path} is listed twice`);
      paths.add(entry.path);
    }
  });
}

function stateProblems(value, problems) {
  if (!Array.isArray(value) || value.length === 0) {
    problems.push('states must list at least one state');
    return;
  }
  const ids = new Set();
  const roles = new Set();
  let satisfies = false;
  value.forEach((entry, index) => {
    const at = `states[${index}]`;
    if (!isObject(entry)) {
      problems.push(`${at} must be an object`);
      return;
    }
    unknownKeys(entry, PLAN_STATE_KEYS, at, problems);
    if (!isSlug(entry.id)) problems.push(`${at}.id must be a lower-case word`);
    else if (ids.has(entry.id)) problems.push(`state ${entry.id} is listed twice`);
    else ids.add(entry.id);
    if (typeof entry.write !== 'string' || entry.write.trim() === '' || /[|\n\r]/.test(entry.write)) {
      problems.push(`${at}.write must be text without a pipe or a newline`);
    }
    stringList(`${at}.read`, entry.read, problems, { nonempty: true });
    if (entry.role !== undefined) {
      if (!isSlug(entry.role)) problems.push(`${at}.role must be a lower-case word`);
      else if (roles.has(entry.role)) problems.push(`role ${entry.role} is claimed twice`);
      else roles.add(entry.role);
    }
    if (entry.satisfies !== undefined && typeof entry.satisfies !== 'boolean') problems.push(`${at}.satisfies must be true or false`);
    if (entry.satisfies === true) satisfies = true;
    if (entry.kinds !== undefined) {
      if (!Array.isArray(entry.kinds) || entry.kinds.length === 0 || !entry.kinds.every(isSlug)) {
        problems.push(`${at}.kinds must list directory kinds as lower-case words`);
      }
    }
  });
  if (!satisfies) problems.push('one state must have satisfies true, or nothing can ever be ready');
}

function templateProblems(value, problems) {
  if (hasOwn(value, '$comment') && typeof value.$comment !== 'string') stringList('$comment', value.$comment, problems);
  if (hasOwn(value, 'name') && (typeof value.name !== 'string' || value.name.trim() === '')) problems.push('name must be a non-empty string');
  if (hasOwn(value, 'directories')) directoryProblems(value.directories, problems);
  if (hasOwn(value, 'states')) stateProblems(value.states, problems);
  if (hasOwn(value, 'ready') && (typeof value.ready !== 'string' || value.ready === '')) problems.push('ready must name a state');

  for (const [key, allowed] of [
    ['id', PLAN_ID_KEYS],
    ['columns', PLAN_COLUMN_KEYS],
    ['dependency', PLAN_DEPENDENCY_KEYS],
    ['wave', PLAN_WAVE_KEYS],
    ['section', PLAN_SECTION_KEYS],
  ]) {
    if (!hasOwn(value, key)) continue;
    const branch = objectValue(value[key], key, allowed, problems);
    if (branch === null) continue;
    if (key === 'id') {
      if (hasOwn(branch, 'headers')) stringList('id.headers', branch.headers, problems, { headers: true, nonempty: true });
      if (hasOwn(branch, 'pattern')) {
        if (typeof branch.pattern !== 'string' || branch.pattern.length === 0 || branch.pattern.length > 200) problems.push('id.pattern must be a pattern of at most 200 characters');
        else {
          try { new RegExp(branch.pattern); } catch { problems.push('id.pattern is not a valid pattern'); }
        }
      }
    }
    if (key === 'columns') {
      for (const column of PLAN_COLUMN_KEYS) {
        if (hasOwn(branch, column)) stringList(`columns.${column}`, branch[column], problems, { headers: true, nonempty: column === 'state' });
      }
    }
    if (key === 'dependency') {
      if (hasOwn(branch, 'empty')) stringList('dependency.empty', branch.empty, problems);
      if (hasOwn(branch, 'separators')) {
        if (typeof branch.separators !== 'string' || branch.separators.length === 0 || branch.separators.length > 8) {
          problems.push('dependency.separators must be one to eight characters');
        } else if (/[A-Za-z0-9\s\\]/.test(branch.separators)) {
          problems.push('dependency.separators must be punctuation');
        }
      }
      if (hasOwn(branch, 'notes') && typeof branch.notes !== 'boolean') problems.push('dependency.notes must be true or false');
      if (hasOwn(branch, 'group')) {
        if (typeof branch.group !== 'string' || branch.group.length === 0 || branch.group.length > 200) problems.push('dependency.group must be a pattern of at most 200 characters');
        else {
          try { new RegExp(branch.group, 'i'); } catch { problems.push('dependency.group is not a valid pattern'); }
        }
      }
    }
    if (key === 'wave') {
      for (const field of ['label', 'members']) {
        if (hasOwn(branch, field)) stringList(`wave.${field}`, branch[field], problems, { headers: true, nonempty: true });
      }
    }
    if (key === 'section' && hasOwn(branch, 'depth') && (!Number.isInteger(branch.depth) || branch.depth < 1 || branch.depth > 6)) {
      problems.push('section.depth must be from 1 to 6');
    }
  }
}

function configProblems(value, problems) {
  templateProblem(value.template, problems);
  if (hasOwn(value, 'archivableKinds')) {
    if (stringList('archivableKinds', value.archivableKinds, problems, { nonempty: true })) {
      if (new Set(value.archivableKinds).size !== value.archivableKinds.length) problems.push('archivableKinds must not repeat a kind');
      if (!value.archivableKinds.every(isSlug)) problems.push('archivableKinds entries must be lower-case words');
    }
  }
  if (hasOwn(value, 'archiveDirectory')) {
    const problem = archiveDirectoryProblem(value.archiveDirectory);
    if (problem) problems.push(problem);
  }
  if (hasOwn(value, 'limits')) {
    const limits = objectValue(value.limits, 'limits', PLAN_LIMIT_KEYS, problems);
    if (limits !== null) {
      for (const key of ['maxFiles', 'maxFileBytes', 'maxTotalBytes']) {
        if (hasOwn(limits, key) && !isPositiveInt(limits[key])) problems.push(`limits.${key} must be a positive safe integer`);
      }
      if (hasOwn(limits, 'ignore')) stringList('limits.ignore', limits.ignore, problems);
    }
  }
  if (hasOwn(value, 'selection')) {
    const selection = objectValue(value.selection, 'selection', PLAN_SELECTION_KEYS, problems);
    if (selection !== null) {
      if (hasOwn(selection, 'strategy') && !PLAN_SELECTION_STRATEGIES.includes(selection.strategy)) {
        problems.push(`selection.strategy must be one of ${PLAN_SELECTION_STRATEGIES.join(', ')}`);
      }
      if (hasOwn(selection, 'tierOrder')) {
        if (stringList('selection.tierOrder', selection.tierOrder, problems, { nonempty: true })) {
          if (new Set(selection.tierOrder).size !== selection.tierOrder.length) problems.push('selection.tierOrder must not repeat a tier');
        }
      }
      if (hasOwn(selection, 'includeArchived') && typeof selection.includeArchived !== 'boolean') problems.push('selection.includeArchived must be true or false');
    }
  }
  if (hasOwn(value, 'slice')) {
    const slice = objectValue(value.slice, 'slice', PLAN_SLICE_KEYS, problems);
    if (slice !== null) {
      if (hasOwn(slice, 'landStrategy') && !PLAN_LAND_STRATEGIES.includes(slice.landStrategy)) {
        problems.push(`slice.landStrategy must be one of ${PLAN_LAND_STRATEGIES.join(', ')}`);
      }
      if (hasOwn(slice, 'commitStyle') && !PLAN_COMMIT_STYLES.includes(slice.commitStyle)) {
        problems.push(`slice.commitStyle must be one of ${PLAN_COMMIT_STYLES.join(', ')}`);
      }
      for (const key of ['branchPrefix', 'worktreeDir']) {
        if (hasOwn(slice, key)) {
          const problem = pathProblem(`slice.${key}`, slice[key], { prefix: key === 'branchPrefix' });
          if (problem) problems.push(problem);
        }
      }
      for (const key of ['leaseTtlSeconds', 'briefBudget']) {
        if (hasOwn(slice, key) && !isPositiveInt(slice[key])) problems.push(`slice.${key} must be a positive safe integer`);
      }
      for (const key of ['reviewGate', 'cleanupBrief', 'requireAcceptance']) {
        if (hasOwn(slice, key) && typeof slice[key] !== 'boolean') problems.push(`slice.${key} must be true or false`);
      }
    }
  }
}

export function planConfigProblems(value = {}, { templateOnly = false } = {}) {
  if (!isObject(value)) return ['plans must be an object'];
  const problems = [];
  unknownKeys(value, templateOnly ? PLAN_TEMPLATE_KEYS : PLAN_KEYS, null, problems);
  templateProblems(value, problems);
  if (!templateOnly) configProblems(value, problems);
  return problems;
}
