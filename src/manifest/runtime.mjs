// Typed validation helpers for extended `gates.*`, `agentHooks.*`, and `watch.*`
// manifest declarations (ADR-281, ADR-282, ADR-283).

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isPositiveInt = (value) => Number.isInteger(value) && value > 0;
const isNonNegativeInt = (value) => Number.isInteger(value) && value >= 0;
const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const isStringList = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');
const isNameList = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string' && item !== '');

const COMMAND_KEYS = new Set(['cmd', 'staged', 'extensions', 'paths', 'timeout', 'cwd']);
const FILTER_KEYS = new Set(['paths', 'extensions']);
const PROFILE_KEYS = new Set(['preCommit', 'prePush', 'failFast', 'concurrency']);
const MATCH_KEYS = new Set(['bin', 'sub', 'flag', 'argPattern']);
const BLOCKED_CMD_KEYS = new Set(['id', 'match', 'action', 'reason', 'adr']);
const PROMPT_KEYS = new Set(['skipTrivial', 'sessionDedup', 'includeGateStatus', 'backgroundIndex']);
const POST_EDIT_KEYS = new Set(['secrets', 'fileLines', 'generatedRegions', 'watcherDiagnostics']);

export function isSafeRelativePath(value) {
  if (typeof value !== 'string' || value.trim() === '') return false;
  if (value.startsWith('/') || value.includes('\0')) return false;
  const parts = value.split('/');
  return parts.every((part) => part !== '' && part !== '.' && part !== '..');
}

function hasOnlyAllowedKeys(obj, allowed) {
  return Object.keys(obj).every((key) => allowed.has(key) || key.startsWith('x-'));
}

function validCommandEntry(entry) {
  if (typeof entry === 'string') return entry !== '';
  if (!isObject(entry) || !hasOnlyAllowedKeys(entry, COMMAND_KEYS)) return false;
  if (!isNonEmptyString(entry.cmd)) return false;
  if (entry.staged !== undefined && typeof entry.staged !== 'boolean') return false;
  if (entry.extensions !== undefined && !isNameList(entry.extensions)) return false;
  if (entry.paths !== undefined && !isNameList(entry.paths)) return false;
  if (entry.timeout !== undefined && !isNonNegativeInt(entry.timeout)) return false;
  if (entry.cwd !== undefined && !isNonEmptyString(entry.cwd)) return false;
  return true;
}

export function gateCommandsProblem(value) {
  if (!isObject(value)) {
    return 'gates.commands must be an object of gate name to a command string or {cmd, staged?, extensions?, paths?, timeout?, cwd?}';
  }
  for (const [name, entry] of Object.entries(value)) {
    if (name === '' || !validCommandEntry(entry)) {
      return 'gates.commands must be an object of gate name to a command string or {cmd, staged?, extensions?, paths?, timeout?, cwd?}';
    }
  }
  return null;
}

export function gateWorktreeSymlinksProblem(value) {
  if (!Array.isArray(value) || !value.every(isSafeRelativePath)) {
    return 'gates.worktreeSymlinks must be a list of relative repository paths';
  }
  return null;
}

export function gateFiltersProblem(value) {
  if (!isObject(value)) return 'gates.filters must map gate names to {paths?, extensions?}';
  for (const [name, filter] of Object.entries(value)) {
    if (name === '' || !isObject(filter) || !hasOnlyAllowedKeys(filter, FILTER_KEYS)) {
      return 'gates.filters must map gate names to {paths?, extensions?}';
    }
    if (filter.paths === undefined && filter.extensions === undefined) {
      return `gates.filters["${name}"] must declare paths or extensions`;
    }
    if (filter.paths !== undefined && (!isNameList(filter.paths) || filter.paths.length === 0)) {
      return `gates.filters["${name}"].paths must be a non-empty list of path globs`;
    }
    if (filter.extensions !== undefined && (!isNameList(filter.extensions) || filter.extensions.length === 0)) {
      return `gates.filters["${name}"].extensions must be a non-empty list of extensions`;
    }
  }
  return null;
}

export function gateProfilesProblem(value) {
  if (!isObject(value)) return 'gates.profiles must map profile names to {preCommit?, prePush?, failFast?, concurrency?}';
  for (const [name, profile] of Object.entries(value)) {
    if (name === '' || !isObject(profile) || !hasOnlyAllowedKeys(profile, PROFILE_KEYS)) {
      return 'gates.profiles must map profile names to {preCommit?, prePush?, failFast?, concurrency?}';
    }
    if (profile.preCommit !== undefined && !isNameList(profile.preCommit)) {
      return `gates.profiles["${name}"].preCommit must be a list of gate names`;
    }
    if (profile.prePush !== undefined && !isNameList(profile.prePush)) {
      return `gates.profiles["${name}"].prePush must be a list of gate names`;
    }
    if (profile.failFast !== undefined && typeof profile.failFast !== 'boolean') {
      return `gates.profiles["${name}"].failFast must be a boolean`;
    }
    if (profile.concurrency !== undefined && (!isPositiveInt(profile.concurrency) || profile.concurrency > 64)) {
      return `gates.profiles["${name}"].concurrency must be a positive integer up to 64`;
    }
  }
  return null;
}

export function protectedPathsProblem(value) {
  if (!Array.isArray(value) || !value.every((item) => isNonEmptyString(item) && !item.includes('..') && !item.startsWith('/'))) {
    return 'agentHooks.protectedPaths must be a list of relative repository path globs';
  }
  return null;
}

function validMatchField(field) {
  return isNonEmptyString(field) || (isNameList(field) && field.length > 0);
}

export function blockedCommandsProblem(value) {
  if (!Array.isArray(value)) {
    return 'agentHooks.blockedCommands must list {id, match: {bin?, sub?, flag?, argPattern?}, action?, reason, adr?}';
  }
  for (const entry of value) {
    if (!isObject(entry) || !hasOnlyAllowedKeys(entry, BLOCKED_CMD_KEYS)) {
      return 'agentHooks.blockedCommands must list {id, match: {bin?, sub?, flag?, argPattern?}, action?, reason, adr?}';
    }
    if (!isNonEmptyString(entry.id) || !isNonEmptyString(entry.reason)) {
      return 'agentHooks.blockedCommands entries must have non-empty id and reason';
    }
    if (entry.action !== undefined && entry.action !== 'deny' && entry.action !== 'warn') {
      return `agentHooks.blockedCommands["${entry.id}"].action must be "deny" or "warn"`;
    }
    if (entry.adr !== undefined && !isNonEmptyString(entry.adr)) {
      return `agentHooks.blockedCommands["${entry.id}"].adr must be a non-empty string`;
    }
    const match = entry.match;
    if (!isObject(match) || !hasOnlyAllowedKeys(match, MATCH_KEYS)) {
      return `agentHooks.blockedCommands["${entry.id}"].match must be an object with bin, sub, flag, or argPattern`;
    }
    const hasMatcher = match.bin !== undefined || match.sub !== undefined || match.flag !== undefined || match.argPattern !== undefined;
    if (!hasMatcher) {
      return `agentHooks.blockedCommands["${entry.id}"].match must specify at least one of bin, sub, flag, argPattern`;
    }
    if (match.bin !== undefined && !validMatchField(match.bin)) {
      return `agentHooks.blockedCommands["${entry.id}"].match.bin must be a non-empty string or list of strings`;
    }
    if (match.sub !== undefined && !validMatchField(match.sub)) {
      return `agentHooks.blockedCommands["${entry.id}"].match.sub must be a non-empty string or list of strings`;
    }
    if (match.flag !== undefined && !validMatchField(match.flag)) {
      return `agentHooks.blockedCommands["${entry.id}"].match.flag must be a non-empty string or list of strings`;
    }
    if (match.argPattern !== undefined) {
      if (!isNonEmptyString(match.argPattern)) {
        return `agentHooks.blockedCommands["${entry.id}"].match.argPattern must be a non-empty regex string`;
      }
      try {
        new RegExp(match.argPattern);
      } catch {
        return `agentHooks.blockedCommands["${entry.id}"].match.argPattern is not a valid regular expression`;
      }
    }
  }
  return null;
}

export function agentHookPoliciesProblem(value) {
  if (!isObject(value)) return 'agentHooks.policies must map policy ids to "deny", "warn", or "off"';
  for (const [id, mode] of Object.entries(value)) {
    if (id === '' || (mode !== 'deny' && mode !== 'warn' && mode !== 'off')) {
      return 'agentHooks.policies must map policy ids to "deny", "warn", or "off"';
    }
  }
  return null;
}

function booleanFlagObjectProblem(value, allowed, label) {
  if (!isObject(value) || !hasOnlyAllowedKeys(value, allowed)) {
    return `${label} must be an object with keys from: ${[...allowed].join(', ')}`;
  }
  for (const [key, val] of Object.entries(value)) {
    if (!allowed.has(key)) continue;
    if (typeof val !== 'boolean') return `${label}.${key} must be a boolean`;
  }
  return null;
}

export const agentHooksPromptProblem = (value) =>
  booleanFlagObjectProblem(value, PROMPT_KEYS, 'agentHooks.prompt');

export const agentHooksPostEditProblem = (value) =>
  booleanFlagObjectProblem(value, POST_EDIT_KEYS, 'agentHooks.postEdit');

export function watchGatesProblem(value) {
  return isStringList(value) && value.every((item) => item !== '')
    ? null
    : 'watch.gates must be a list of gate names';
}
