// The file-length policy, read once.
//
// It was written three times: the check read `warn` and `error`, the post-edit hook read
// `warn`, `review` and `max` (the last two are not keys the manifest has) and matched an
// exclusion by exact path, and the schema demanded both tiers although ADR-300 says a tier
// the manifest does not name is the default. A repository with `error: 600` was told one
// thing by each (ADR-320).

import { isUnder, normalisePath } from '../text/paths.mjs';

/** ADR-300: the review trigger and the hard ceiling a manifest that names neither gets. */
export const FILE_LINES_DEFAULTS = Object.freeze({ warn: 800, error: 1000 });

const KEYS = ['warn', 'error', 'excludeTextFiles', 'exclude'];
const TEXT_EXTENSIONS = new Set(['.md', '.txt', '.doc', '.docx', '.rst', '.adoc', '.tex']);

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isTier = (value) => Number.isInteger(value) && value > 0;
const isEntry = (value) => typeof value === 'string' && value !== '';

function isTextFile(path) {
  const dot = path.lastIndexOf('.');
  return dot !== -1 && TEXT_EXTENSIONS.has(path.slice(dot).toLowerCase());
}

/**
 * What is wrong with a `limits.fileLines` value, as a sentence, or null.
 *
 * The block may name one tier or neither; the pair that results is what must be ordered, so
 * `{ warn: 1200 }` is refused because it leaves the default ceiling of 1000 below its own
 * review trigger, and `{ exclude: [...] }` alone is valid.
 */
export function fileLinesProblem(value) {
  if (!isObject(value)) return 'limits.fileLines must be an object of warn, error, excludeTextFiles and exclude';
  const stray = Object.keys(value).find((key) => !KEYS.includes(key));
  if (stray !== undefined) return `limits.fileLines.${stray} is not a key (known: ${KEYS.join(', ')})`;
  for (const key of ['warn', 'error']) {
    if (key in value && !isTier(value[key])) return `limits.fileLines.${key} must be a positive integer`;
  }
  if ('exclude' in value && !(Array.isArray(value.exclude) && value.exclude.every(isEntry))) {
    return 'limits.fileLines.exclude must be a list of paths';
  }
  if ('excludeTextFiles' in value && typeof value.excludeTextFiles !== 'boolean') {
    return 'limits.fileLines.excludeTextFiles must be true or false';
  }
  const named = ['warn', 'error'].filter((key) => key in value);
  if (named.length === 2) {
    return value.error >= value.warn ? null : 'limits.fileLines must be {warn, error} with error >= warn';
  }
  if (named[0] === 'warn' && value.warn > FILE_LINES_DEFAULTS.error) {
    return `limits.fileLines.warn is ${value.warn}, above the default ceiling of ${FILE_LINES_DEFAULTS.error}; name limits.fileLines.error to raise it`;
  }
  if (named[0] === 'error' && value.error < FILE_LINES_DEFAULTS.warn) {
    return `limits.fileLines.error is ${value.error}, below the default review trigger of ${FILE_LINES_DEFAULTS.warn}; name limits.fileLines.warn to lower it`;
  }
  return null;
}

/**
 * The policy a manifest declares, with the default for anything it does not name.
 *
 * A part that cannot be read is the default rather than a throw: `check` reports the
 * manifest's own problems, and a reader of the policy must still answer. The review trigger
 * is held at or below the ceiling for the same reason, so an inverted pair a manifest got
 * past the schema with can never make `verdict` skip the tier it was meant to reach.
 */
export function readFileLinesPolicy(manifest) {
  const block = isObject(manifest?.limits?.fileLines) ? manifest.limits.fileLines : {};
  const error = isTier(block.error) ? block.error : FILE_LINES_DEFAULTS.error;
  const warn = Math.min(isTier(block.warn) ? block.warn : FILE_LINES_DEFAULTS.warn, error);
  const exclude = Array.isArray(block.exclude) ? block.exclude.filter(isEntry) : [];
  const prefixes = exclude.map(normalisePath).filter(Boolean);
  const textFiles = block.excludeTextFiles === true;
  return {
    warn,
    error,
    exclude,
    /** `'error'` above the ceiling, `'warn'` above the trigger, otherwise null. */
    verdict: (lines) => (lines > error ? 'error' : lines > warn ? 'warn' : null),
    /**
     * Whether a file is outside the policy: a vendored dependency, a path the manifest
     * excludes (a file or a directory, however it is written), a text file by extension when
     * the manifest says so, or a file that is generated, which the caller knows from the text.
     */
    exempt: (path, facts = {}) =>
      path.split('/').includes('node_modules') ||
      prefixes.some((prefix) => isUnder(path, prefix)) ||
      (textFiles && isTextFile(path)) ||
      facts.generated === true,
  };
}

/** The `exclude` entries, as written, that name none of `paths`: they exempt nothing. */
export function unusedExcludes(policy, paths) {
  return policy.exclude.filter((entry) => {
    const prefix = normalisePath(entry);
    return prefix === '' || !paths.some((path) => isUnder(path, prefix));
  });
}
