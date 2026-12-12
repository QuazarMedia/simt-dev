import { armStatistics, bootstrapMeans, lowerBound, selectArm, upperBound } from '../src/index/adoption-guard.mjs';
import { createRng } from '../src/measure/stats.mjs';

/**
 * Per-commit reciprocal-rank changes of the commits a learned state moved, as the adoption guards
 * saw them on a cold `simt index` of this repository (258 pooled commits, v4 and v5 calibration
 * and the v5 ranker): [change rounded to 0.02, commits]. About 25% of commits move; the rest are 0.
 * A change of at most -0.25 is a severe loss (dev:ADR-307).
 */
export const MOVED = Object.freeze({
  gain: [[0.02, 38], [0.04, 12], [0.06, 6], [0.08, 20], [0.1, 2], [0.12, 8], [0.16, 3], [0.24, 1],
    [0.26, 23], [0.28, 1], [0.34, 8], [0.36, 1], [0.38, 1], [0.5, 1], [0.58, 1]],
  loss: [[-0.24, 1], [-0.22, 1], [-0.16, 1], [-0.12, 4], [-0.1, 2], [-0.08, 27], [-0.06, 12], [-0.04, 23], [-0.02, 77]],
  severe: [[-0.5, 2], [-0.42, 1], [-0.37, 1], [-0.35, 1], [-0.33, 6], [-0.29, 1], [-0.25, 40]],
});

const total = (pool) => pool.reduce((a, [, c]) => a + c, 0);
const poolMean = (pool) => pool.reduce((a, [v, c]) => a + v * c, 0) / total(pool);

function drawFrom(pool, u) {
  let target = u * total(pool);
  for (const [value, count] of pool) {
    target -= count;
    if (target < 0) return value;
  }
  return pool.at(-1)[0];
}

function normal(rng) {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
}

const toColumns = (dm, r10) => ({
  mrr: dm,
  r10,
  severe: dm.map((v) => Number(v <= -0.25)),
});

/**
 * Commits whose learned state truly gains `meanMrr` reciprocal rank on average. The moved commits
 * are resampled from `MOVED`; `severeRate` and `lossRate` fix how many lose, and the share that
 * gain is solved so the mean is exact. Recall@10 does not change on average, with spread `r10Sd`.
 */
export function simulateGain(rng, n, { meanMrr = 0.04, severeRate = 0.01, lossRate = 0.1, r10Sd = 0.085, r10Mean = 0 } = {}) {
  const gainRate = (meanMrr - lossRate * poolMean(MOVED.loss) - severeRate * poolMean(MOVED.severe)) / poolMean(MOVED.gain);
  const dm = Array.from({ length: n }, () => {
    const u = rng();
    if (u < severeRate) return drawFrom(MOVED.severe, rng());
    if (u < severeRate + lossRate) return drawFrom(MOVED.loss, rng());
    if (u < severeRate + lossRate + gainRate) return drawFrom(MOVED.gain, rng());
    return 0;
  });
  return toColumns(dm, Array.from({ length: n }, () => r10Mean + r10Sd * normal(rng)));
}

/**
 * Commits whose learned state is noise: a quarter move, by a resampled magnitude, up or down with
 * equal chance. `severeFree` drops magnitudes of 0.25 and over, which leaves the MRR and Recall@10
 * tests as the only protection.
 */
export function simulateNoise(rng, n, { movedRate = 0.25, severeFree = false, r10Sd = 0.085 } = {}) {
  const magnitudes = [...MOVED.gain, ...MOVED.loss.map(([v, c]) => [-v, c]), ...(severeFree ? [] : MOVED.severe.map(([v, c]) => [-v, c]))]
    .filter(([v]) => !severeFree || v < 0.25);
  const dm = Array.from({ length: n }, () => {
    if (rng() >= movedRate) return 0;
    const magnitude = drawFrom(magnitudes, rng());
    return rng() < 0.5 ? magnitude : -magnitude;
  });
  return toColumns(dm, Array.from({ length: n }, () => r10Sd * normal(rng)));
}

/** The shipped decision on one series of commits (`eta` 1): adopted or not. */
export function newGuardAdopts(columns, { margin }) {
  const [mrr, r10, severe] = bootstrapMeans([columns.mrr, columns.r10, columns.severe]);
  return lowerBound(mrr) > 0 && lowerBound(r10) >= -margin && upperBound(severe) <= 0.03;
}

/**
 * The guards this replaces, on the 90-commit holdout alone with 2,000 draws. Calibration adopted
 * when severe <= 0.015, MRR lower bound >= -0.002 and R@10 lower bound >= 0. The ranker adopted
 * when, per eta, the MRR lower bound at tail 0.025 / (2 * etas) was positive with R@10 >= -0.005.
 */
export function oldGuardAdopts(columns, { kind, etas = 5 }) {
  const tail = (a) => a.slice(-90);
  const mrr = tail(columns.mrr);
  const r10 = tail(columns.r10);
  const severe = tail(columns.severe);
  const rate = severe.reduce((a, b) => a + b, 0) / severe.length;
  const [mrrMeans, r10Means] = bootstrapMeans([mrr, r10], 2000);
  if (kind === 'calibration') {
    return rate <= 0.015 && lowerBound(mrrMeans) >= -0.002 && lowerBound(r10Means) >= 0;
  }
  const adjusted = 0.025 / (2 * etas);
  const gainOk = (lowerBound(mrrMeans, adjusted) > 0 && lowerBound(r10Means) >= -0.005)
    || (lowerBound(r10Means, adjusted) > 0 && lowerBound(mrrMeans) >= -0.005);
  return rate <= 0.015 && gainOk;
}

/** Share of `series` simulated series a guard adopts; the seed makes the figure reproducible. */
export function adoptionRate(make, adopts, series, seed) {
  let adopted = 0;
  for (let s = 0; s < series; s += 1) {
    if (adopts(make(createRng(seed + s * 7919)))) adopted += 1;
  }
  return adopted / series;
}

/**
 * Commits whose gold file ranks at random among eight candidates by a base score every candidate
 * shares the range of, so a reranker has room to help or to hurt, and whose features and channel
 * ranks are independent of the gold. Nothing learned from them can transfer. Seventy percent are
 * training commits in five contiguous out-of-fold blocks; the newest thirty percent are the holdout.
 */
export function makeHeadroomNoise(seed, count = 300) {
  const rng = createRng(seed);
  const trainCount = Math.floor(count * 0.7);
  return Array.from({ length: count }, (_, i) => {
    const train = i < trainCount;
    const goldIdx = Math.floor(rng() * 8);
    const candidates = Array.from({ length: 8 }, (_, c) => ({
      path: `src/mod-${c}.mjs`,
      label: c === goldIdx ? 1 : 0,
      inStage1: true,
      inV3Pool: true,
      baseScore: 1 + rng() * 1.5,
      channels: { bm25f: { rank: Math.floor(rng() * 8) + 1, score: rng() * 5 }, commit_walk: { rank: Math.floor(rng() * 8) + 1, score: rng() * 3 } },
      features: {
        kindPrior: rng() * 1.5, grammarConf: rng(), recency: rng(), commitCount: Math.floor(rng() * 50), keyConceptCoverage: rng(),
      },
    }));
    const order = [...candidates].sort((a, b) => b.baseScore - a.baseScore).map((c) => c.path);
    return {
      sha: `noise-${seed}-${i}`,
      chronoIdx: i,
      fold: train ? 'train' : 'holdout',
      oofFold: train ? Math.floor((i * 5) / trainCount) : null,
      positives: [`src/mod-${goldIdx}.mjs`],
      stage1Order: order,
      v3Order: order,
      candidates,
    };
  });
}

const ARM_ETAS = [1, 0.75, 0.5, 0.25, 0.125];

/** Arms of one ranker from a per-commit effect at full strength: eta scales it and the Recall@10 noise. */
function armsFrom(effect, r10) {
  return ARM_ETAS.map((eta) => {
    const mrr = effect(eta);
    return { eta, mrr, r10: r10.map((v) => eta * v), severe: mrr.map((v) => Number(v <= -0.25)) };
  });
}

/** A ranker whose gain scales with eta: the arms of `simulateGain` or `simulateNoise`. */
export function simulateLinearArms(columns) {
  return armsFrom((eta) => columns.mrr.map((v) => eta * v), columns.r10);
}

/**
 * A ranker that over-corrects: a commit it helps gains `eta * (1 - 1.07 * eta) * p`, so the
 * full-strength arm loses 0.01 on average while eta = 0.5 gains 0.035 and eta = 0.25 gains 0.028.
 * The gains `p` are resampled from `MOVED` on 60% of commits; every arm also carries the noise of
 * `simulateNoise`, scaled by eta, so a smaller arm is quieter as well as safer.
 */
export function simulateOvershoot(rng, n, { r10Sd = 0.024, moved = 0.6 } = {}) {
  const gainScale = 0.15 / (moved * poolMean(MOVED.gain));
  const p = Array.from({ length: n }, () => (rng() < moved ? gainScale * drawFrom(MOVED.gain, rng()) : 0));
  const noise = simulateNoise(rng, n, { r10Sd });
  return armsFrom((eta) => p.map((v, i) => eta * (1 - 1.07 * eta) * v + eta * noise.mrr[i]), noise.r10);
}

/** The rule this replaces: largest eta first, stop at the first failed test, then step down on severe losses. */
export function sequenceAdopts(arms, { margin }) {
  const entries = [...arms].sort((a, b) => b.eta - a.eta).map(({ eta, ...columns }) => ({ eta, ...armStatistics(columns, { margin }) }));
  const gaining = [];
  for (const entry of entries) {
    if (!entry.mrrPass || !entry.r10Pass) break;
    gaining.push(entry);
  }
  return gaining.some((entry) => entry.severePass && entry.v3Pass);
}

/** The shipped rule over arms. */
export const armsAdopt = (arms, { margin }) => Boolean(selectArm(arms, { margin }).selected);
