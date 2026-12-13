import {
  CONFIDENCE_GATE, DEFAULT_CONFORMAL_ALPHA, coverageTest, evaluateConformalCoverage, fitConformalThreshold,
} from '../brief/conformal.mjs';
import { createRng } from '../measure/stats.mjs';
import { groupCommitViews } from './learning-views.mjs';

/*
 * Whether confidence may be served (dev:ADR-311). Top-1 calibration is tested against labels
 * resampled from the model's own probabilities, so a model that is calibrated passes at the stated
 * level whatever the number of commits. Candidate calibration is a test of size: an upper bound on
 * its debiased ECE from resampled commits must be within tolerance, because thousands of candidate
 * rows make any exact-calibration test refuse every real model. Coverage is tested against the
 * interval a split conformal fit of that size has around its nominal level.
 */

const round6 = (v) => Math.round(v * 1e6) / 1e6;

/** Bin of each row when rows ordered by probability are cut into bins of equal total weight. */
function equalMassBins(probs, weights, bins) {
  const order = Array.from(probs.keys()).sort((a, b) => probs[a] - probs[b] || a - b);
  const total = weights.reduce((sum, w) => sum + w, 0);
  const assigned = new Int32Array(probs.length);
  let before = 0;
  for (const i of order) {
    assigned[i] = Math.min(bins - 1, Math.floor(((before + weights[i] / 2) / total) * bins));
    before += weights[i];
  }
  return assigned;
}

function binnedEce(assigned, bins, probs, outcomes, weights) {
  const mass = new Float64Array(bins);
  const probSum = new Float64Array(bins);
  const outcomeSum = new Float64Array(bins);
  let total = 0;
  for (let i = 0; i < probs.length; i += 1) {
    const b = assigned[i];
    mass[b] += weights[i];
    probSum[b] += weights[i] * probs[i];
    outcomeSum[b] += weights[i] * outcomes[i];
    total += weights[i];
  }
  let ece = 0;
  for (let b = 0; b < bins; b += 1) if (mass[b] > 0) ece += Math.abs(outcomeSum[b] - probSum[b]) / total;
  return ece;
}

/**
 * Equal-mass ECE of `rows` ({ p, y, w } columns), its mean under outcomes resampled from `p`
 * (the bias binning noise adds to a model that is calibrated), the debiased difference, and the
 * share of resampled ECEs at least as large as the observed one (Brocker and Smith's consistency
 * resampling). Bins depend only on `p`, so every resample is cut at the same places.
 */
export function calibrationTest({ p, y, w }, { bins, draws = CONFIDENCE_GATE.draws, seed = CONFIDENCE_GATE.seed } = {}) {
  const assigned = equalMassBins(p, w, bins);
  const observed = binnedEce(assigned, bins, p, y, w);
  const rng = createRng(seed);
  const resampled = new Float64Array(p.length);
  let sum = 0;
  let atLeast = 0;
  for (let d = 0; d < draws; d += 1) {
    for (let i = 0; i < p.length; i += 1) resampled[i] = rng() < p[i] ? 1 : 0;
    const ece = binnedEce(assigned, bins, p, resampled, w);
    sum += ece;
    if (ece >= observed - 1e-12) atLeast += 1;
  }
  const expected = sum / draws;
  return {
    bins,
    ece: round6(observed),
    expected: round6(expected),
    debiased: round6(observed - expected),
    pValue: round6((1 + atLeast) / (draws + 1)),
  };
}

/**
 * An upper confidence bound on the debiased equal-mass ECE of rows that belong to commits: the
 * debiased estimate plus how far the 1 - level quantile of the ECE sits above its mean when whole
 * commits are resampled with replacement, so labels that move together within a commit are not
 * counted as independent. The bias is the mean ECE of outcomes redrawn from `p`, as in
 * `calibrationTest`; it is measured once on the sample and not on each resample.
 */
export function calibrationBound({ p, y, w, commit }, {
  bins, commits, draws = CONFIDENCE_GATE.draws, biasDraws = CONFIDENCE_GATE.biasDraws,
  level = CONFIDENCE_GATE.calibrationLevel, seed = CONFIDENCE_GATE.seed,
} = {}) {
  const assigned = equalMassBins(p, w, bins);
  const observed = binnedEce(assigned, bins, p, y, w);
  const rng = createRng(seed);
  const redrawn = new Float64Array(p.length);
  let bias = 0;
  for (let d = 0; d < biasDraws; d += 1) {
    for (let i = 0; i < p.length; i += 1) redrawn[i] = rng() < p[i] ? 1 : 0;
    bias += binnedEce(assigned, bins, p, redrawn, w) / biasDraws;
  }
  const stride = bins * 3;
  const sums = new Float64Array(commits * stride);
  for (let i = 0; i < p.length; i += 1) {
    const at = commit[i] * stride + assigned[i] * 3;
    sums[at] += w[i];
    sums[at + 1] += w[i] * p[i];
    sums[at + 2] += w[i] * y[i];
  }
  const eces = new Float64Array(draws);
  const acc = new Float64Array(stride);
  for (let d = 0; d < draws; d += 1) {
    acc.fill(0);
    for (let c = 0; c < commits; c += 1) {
      const from = Math.floor(rng() * commits) * stride;
      for (let k = 0; k < stride; k += 1) acc[k] += sums[from + k];
    }
    let total = 0;
    let gap = 0;
    for (let b = 0; b < bins; b += 1) {
      total += acc[b * 3];
      gap += Math.abs(acc[b * 3 + 2] - acc[b * 3 + 1]);
    }
    eces[d] = total > 0 ? gap / total : 0;
  }
  eces.sort();
  const mean = eces.reduce((sum, v) => sum + v, 0) / draws;
  const debiased = observed - bias;
  return {
    bins,
    ece: round6(observed),
    expected: round6(bias),
    debiased: round6(debiased),
    upper: round6(debiased + (eces[Math.min(draws - 1, Math.floor((1 - level) * draws))] - mean)),
    level,
  };
}

/** One row per commit for top-1: the commit-mean probability and hit, so a commit counts once. */
function top1Rows(views) {
  const p = [];
  const y = [];
  for (const group of groupCommitViews(views)) {
    let prob = 0;
    let hit = 0;
    let n = 0;
    for (const index of group) {
      const top = views[index].candidates?.[0];
      if (!top) continue;
      prob += top.prob;
      hit += top.label ? 1 : 0;
      n += 1;
    }
    if (n) {
      p.push(prob / n);
      y.push(hit / n);
    }
  }
  return { p, y, w: p.map(() => 1) };
}

/** One row per candidate of each view, each view weighing 1 / (views of its commit). */
function candidateRows(views) {
  const p = [];
  const y = [];
  const w = [];
  const commit = [];
  for (const [commitIndex, group] of groupCommitViews(views).entries()) {
    for (const index of group) {
      for (const cand of views[index].candidates ?? []) {
        p.push(cand.prob);
        y.push(cand.label ? 1 : 0);
        w.push(1 / group.length);
        commit.push(commitIndex);
      }
    }
  }
  return { p, y, w, commit };
}

/**
 * Judge pooled out-of-fold views, chronological, each `{ sha, positives, candidates: [{ path,
 * prob, label }] }` with the model's own probability on every candidate and the top-1 first.
 * The conformal threshold is fitted on the earlier half of the commits and its coverage measured
 * on the later half. Returns the verdict, why it failed, every statistic it read, and the
 * threshold and coverage it measured, which are what is served when it passes.
 */
export function assessConfidence(views, { alpha = DEFAULT_CONFORMAL_ALPHA, gate = CONFIDENCE_GATE } = {}) {
  const groups = groupCommitViews(views);
  const commits = groups.length;
  const split = Math.ceil(commits / 2);
  const pick = (part) => part.flatMap((group) => group.map((i) => views[i]));
  const conformal = fitConformalThreshold(pick(groups.slice(0, split)), { alpha });
  const empirical = evaluateConformalCoverage(pick(groups.slice(split)), conformal.tau);
  const stats = { commits };
  const result = (reasons) => ({ pass: reasons.length === 0, reasons, stats, conformal, empirical });
  if (commits < gate.minCommits || conformal.sampleCount < gate.minGroup || empirical.total < gate.minGroup) {
    return result(['insufficient-commits']);
  }

  const reasons = [];
  stats.coverage = coverageTest({ covered: empirical.covered, total: empirical.total, fitCommits: conformal.sampleCount }, { alpha, level: gate.coverageLevel });
  if (!stats.coverage.pass) reasons.push('coverage');
  const top = top1Rows(views);
  const bins = Math.max(gate.minTop1Bins, Math.min(gate.maxTop1Bins, Math.round(top.p.length / gate.top1CommitsPerBin)));
  stats.top1 = calibrationTest(top, { bins, draws: gate.draws, seed: gate.seed });
  if (stats.top1.pValue < gate.calibrationLevel || stats.top1.debiased > gate.top1Tolerance) reasons.push('top1-ece');
  stats.candidates = calibrationBound(candidateRows(views), { bins: gate.candidateBins, commits, seed: gate.seed + 1 });
  if (!(stats.candidates.upper <= gate.candidateTolerance)) reasons.push('candidate-ece');
  return result(reasons);
}
