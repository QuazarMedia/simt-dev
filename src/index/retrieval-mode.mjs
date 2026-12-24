export const RETRIEVAL_MODES = Object.freeze(['v1', 'v2', 'v3', 'v4', 'v5']);

export const V4_LEVERS = Object.freeze([
  'two-stage',
  'selective-expansion',
  'translation',
  'commit-walk',
  'change-grammar',
  'query-terms',
  'doc-expansion',
  'calibrated-fusion',
  'gam-ranker',
  'diversify',
  'conformal-brief',
  'exact-pack',
  'role-projection',
  'dense-calibrated',
  'family-pooling',
]);

export const V4_DEFAULT_LEVERS = Object.freeze(V4_LEVERS.filter((l) => l !== 'dense-calibrated'));

export const V5_BASE_LEVERS = Object.freeze([
  'two-stage',
  'translation',
  'change-grammar',
  'query-terms',
  'doc-expansion',
  'conformal-brief',
  'role-projection',
]);

export const V5_ONLY_LEVERS = Object.freeze([
  'hyper-walk',
  'code-lsa',
  'ccae',
  'phase-fusion',
  'res-lambda-gam',
  'vrisker',
  'anchor-pack',
]);

export const V5_DEFAULT_LEVERS = Object.freeze([...V5_BASE_LEVERS, ...V5_ONLY_LEVERS.filter((lever) => lever !== 'ccae')]);

export const ALL_LEVERS = Object.freeze([...V4_LEVERS, ...V5_ONLY_LEVERS]);

// Benchmark arms only, outside the lever lists so that no default or per-lever arm gains them.
// `commit-dense` selects the commit vectors as `dense-calibrated` selects the file vectors;
// `commit-keywords` is the no-model control for them, and `keep-lead` holds that control to the
// guard the commit vectors carry (dev:ADR-318).
export const COMMIT_DENSE_LEVER = 'commit-dense';
export const COMMIT_KEYWORDS_LEVER = 'commit-keywords';
export const KEEP_LEAD_LEVER = 'keep-lead';

const RETRIEVAL_MODE_SET = new Set(RETRIEVAL_MODES);

export function retrievalMode(value) {
  if (value === undefined) return 'v3';
  return RETRIEVAL_MODE_SET.has(value) ? value : null;
}

export function isModernRetrieval(value) {
  return value === 'v2' || value === 'v3' || value === 'v4' || value === 'v5';
}

export function isV3OrHigher(value) {
  return value === 'v3' || value === 'v4' || value === 'v5';
}

export function isV4OrHigher(value) {
  return value === 'v4' || value === 'v5';
}

export function isV5(value) {
  return value === 'v5';
}

export function resolveRetrievalLevers(retrieval, explicitLevers = null) {
  if (!isV4OrHigher(retrieval)) return new Set();
  if (Array.isArray(explicitLevers)) return new Set(explicitLevers);
  if (retrieval === 'v5') return new Set(V5_DEFAULT_LEVERS);
  return new Set(V4_DEFAULT_LEVERS);
}
