import { createRng } from '../measure/stats.mjs';
import { groupCommitViews, meanByCommit, temporalViews } from './learning-views.mjs';

/** One-sided level of every gain test: MRR superiority and R@10 non-inferiority each spend all of it. */
export const ADOPTION_ALPHA = 0.025;
export const BOOTSTRAP_DRAWS = 10000;
/** A fit may not lose more than this much Recall@10 on average and still be called non-inferior. */
export const R10_MARGIN = 0.025;
/** dev:ADR-307's cap on commits that lose 0.25 reciprocal rank, now bounded from above. */
export const SEVERE_DROP = -0.25;
export const SEVERE_CAP = 0.03;
export const SEVERE_TAIL = 0.05;
/** A shrunk ranker may not be worse than the v3 order by more than this much MRR. */
export const V3_MARGIN = 0.005;
export const ROLLING_FOLDS = 5;

const BOOTSTRAP_SEED = 0x51a70007;
const INDEX_CACHE_ENTRIES = 3;
const INDEX_CACHE_MAX_CELLS = 8e6;
const indexCache = new Map();

const round6 = (v) => Math.round(v * 1e6) / 1e6;

/**
 * The resampled commit indices depend only on `(n, draws)`, so a repeated size reuses them; a
 * pool too large to hold is regenerated from the same seed and gives the same draws.
 */
function resampleIndices(n, draws) {
  const key = `${n}:${draws}`;
  const hit = indexCache.get(key);
  if (hit) return hit;
  if (n * draws > INDEX_CACHE_MAX_CELLS) return null;
  const rng = createRng(BOOTSTRAP_SEED);
  const idx = new (n < 65536 ? Uint16Array : Uint32Array)(n * draws);
  for (let k = 0; k < idx.length; k += 1) idx[k] = Math.floor(rng() * n);
  if (indexCache.size >= INDEX_CACHE_ENTRIES) indexCache.delete(indexCache.keys().next().value);
  indexCache.set(key, idx);
  return idx;
}

/**
 * Sorted bootstrap means of each column, resampling commits once per draw and applying the same
 * draw to every column. A mod-2^32 LCG's low bits cycle, so `state % n` made every resample a
 * permutation when n was a power of two; the shared generator and `floor(u * n)` do not.
 */
export function bootstrapMeans(columns, draws = BOOTSTRAP_DRAWS) {
  const n = columns[0]?.length ?? 0;
  const out = columns.map(() => new Float64Array(draws));
  if (n === 0) return out;
  const cached = resampleIndices(n, draws);
  const rng = cached ? null : createRng(BOOTSTRAP_SEED);
  const row = cached ? null : new Uint32Array(n);
  for (let b = 0; b < draws; b += 1) {
    let picks;
    if (cached) {
      picks = cached.subarray(b * n, (b + 1) * n);
    } else {
      for (let i = 0; i < n; i += 1) row[i] = Math.floor(rng() * n);
      picks = row;
    }
    for (let c = 0; c < columns.length; c += 1) {
      const col = columns[c];
      let sum = 0;
      for (let i = 0; i < n; i += 1) sum += col[picks[i]];
      out[c][b] = sum / n;
    }
  }
  for (const means of out) means.sort();
  return out;
}

export const lowerBound = (sorted, tail = ADOPTION_ALPHA) => (sorted.length ? sorted[Math.floor(tail * sorted.length)] : 0);
export const upperBound = (sorted, tail = SEVERE_TAIL) => (sorted.length
  ? sorted[Math.min(sorted.length - 1, Math.floor((1 - tail) * sorted.length))]
  : 0);

const average = (values) => (values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0);

/**
 * Every statistic the adoption decision reads for one shrinkage arm, from one bootstrap.
 * Columns hold one value per commit: `mrr` and the Recall@10 column are the changes against the
 * order served without the learned state, `severe` the share of that commit's views that lose 0.25
 * reciprocal rank, `vsV3` the MRR change against the v3 order when it is a separate comparison.
 */
export function armStatistics({ mrr, r10, severe, vsV3 = null }, { draws = BOOTSTRAP_DRAWS, margin = R10_MARGIN, alpha = ADOPTION_ALPHA } = {}) {
  const columns = vsV3 ? [mrr, r10, severe, vsV3] : [mrr, r10, severe];
  const [mrrMeans, r10Means, severeMeans, vsV3Means] = bootstrapMeans(columns, draws);
  const stats = {
    commits: mrr.length,
    deltaMrrMean: round6(average(mrr)),
    deltaMrrLower95: round6(lowerBound(mrrMeans, alpha)),
    deltaR10Mean: round6(average(r10)),
    deltaR10Lower95: round6(lowerBound(r10Means, alpha)),
    severeDropRate: round6(average(severe)),
    severeDropUpper95: round6(upperBound(severeMeans)),
    ...(vsV3 ? { deltaMrrVsV3Lower95: round6(lowerBound(vsV3Means)) } : {}),
  };
  stats.mrrPass = stats.deltaMrrLower95 > 0;
  stats.r10Pass = stats.deltaR10Lower95 >= -margin;
  stats.severePass = stats.severeDropUpper95 <= SEVERE_CAP;
  stats.v3Pass = !vsV3 || stats.deltaMrrVsV3Lower95 >= -V3_MARGIN;
  return stats;
}

/**
 * Adoption over shrinkage arms. Every arm is tested, MRR superiority and Recall@10
 * non-inferiority, each at a one-sided level of `alpha / k` for the `k` arms (Bonferroni), so no
 * arm passes noise more than `alpha / k` of the time and the family passes it at most `alpha`.
 * The largest arm that passes both tests and is eligible is adopted. Eligible means the
 * severe-loss upper bound is within the cap and the arm is not worse than v3. Choosing among
 * passing arms by eligibility cannot add false adoptions: each arm's pass is already bounded.
 * A caller that has already shared the level across its own candidates passes `alpha` divided
 * by them; a single arm is `k = 1`.
 */
export function selectArm(arms, { alpha = ADOPTION_ALPHA, ...opts } = {}) {
  const tail = alpha / Math.max(1, arms.length);
  const entries = [...arms]
    .sort((a, b) => b.eta - a.eta)
    .map(({ eta, ...columns }) => {
      const stats = armStatistics(columns, { ...opts, alpha: tail });
      return { eta, ...stats, eligible: stats.severePass && stats.v3Pass, tested: true };
    });
  const gaining = entries.filter((entry) => entry.mrrPass && entry.r10Pass);
  const selected = gaining.find((entry) => entry.eligible) ?? null;
  const [largest] = entries;
  let failedTest = null;
  if (!selected && !gaining.length && largest) failedTest = largest.mrrPass ? 'r10' : 'mrr';
  let reason = 'adopted';
  if (!selected) reason = gaining.length ? 'regression-budget-exceeded' : 'no-significant-gain';
  return { selected, entries, failedTest, reason };
}

/** Whole commits, chronological: the commit-level mean of per-view values, in the order given. */
export function perCommit(examples, values) {
  return meanByCommit(groupCommitViews(examples), values);
}

/** Fold of each chronological commit group: the recorded `oofFold`, else five equal blocks. */
export function commitFolds(groups, folds = ROLLING_FOLDS) {
  return groups.map((group, i) => group.find((ex) => ex.oofFold != null)?.oofFold ?? Math.floor((i * folds) / groups.length));
}

/**
 * Rolling-origin splits of the training commits: fold `f` is evaluated by a fit on the folds
 * before it, for every `f` after the first. A split carries only earlier examples to fit on,
 * so nothing a fit sees is later than what it is judged on.
 */
export function rollingOriginSplits(examples) {
  const groups = temporalViews(examples.filter((ex) => ex.fold === 'train'));
  const folds = commitFolds(groups);
  const ids = [...new Set(folds)].sort((a, b) => a - b);
  return ids.slice(1).map((f) => ({
    fold: f,
    fit: groups.filter((_, i) => folds[i] < f).flat(),
    evaluate: groups.filter((_, i) => folds[i] === f).flat(),
  }));
}
