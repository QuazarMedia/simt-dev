import {
  cordScaleProbabilities,
  extractTop1Features,
  predictTop1Cord,
} from '../index/calibrate.mjs';
import { groupCommitViews } from '../index/learning-views.mjs';
import { readSqliteRows } from '../index/persist.mjs';
import { cmp } from '../util/sort.mjs';

export const CONFORMAL_STATE_KEY = 'conformal_v4';
export const CONFORMAL_V5_STATE_KEY = 'conformal_v5';
export const CONFORMAL_EVIDENCE_VERSION = 4;
/** The last version judged by fixed bands: coverage 0.88-0.94, equal-width ECE at most 0.040 and 0.025 (dev:ADR-294). */
export const CONFORMAL_BANDS_VERSION = 3;
export const DEFAULT_CONFORMAL_ALPHA = 0.1;

/**
 * The levels of the evidence test dev:ADR-311 sets, simulated in `test/confidence-sim.mjs`.
 * `src/index/confidence-evidence.mjs` runs the tests; a stored verdict is re-derived against these.
 */
export const CONFIDENCE_GATE = Object.freeze({
  /** Upper-tail level of each calibration test: a calibrated model fails it 5% of the time. */
  calibrationLevel: 0.05,
  /** Two-sided level of the coverage test. */
  coverageLevel: 0.05,
  /** Top-1: a debiased ECE above this is too large to serve, whatever its p-value. Candidates: the upper bound on it may not exceed theirs. */
  top1Tolerance: 0.04,
  candidateTolerance: 0.02,
  /** Pooled commits below this cannot tell a 0.05 miscalibration from noise: the candidate bound fails a model 0.05 too high 80% of the time from about 210. */
  minCommits: 210,
  /** Each side of the conformal split needs this many commits. */
  minGroup: 10,
  candidateBins: 10,
  minTop1Bins: 3,
  maxTop1Bins: 10,
  top1CommitsPerBin: 40,
  draws: 1000,
  biasDraws: 200,
  seed: 0x51a70311,
});

const Z_TWO_SIDED = new Map([[0.1, 1.644854], [0.05, 1.959964], [0.01, 2.575829]]);

export function conformalKeyForMode(mode = 'v4') {
  return mode === 'v5' ? CONFORMAL_V5_STATE_KEY : CONFORMAL_STATE_KEY;
}

const round4 = (v) => Math.round(v * 1e4) / 1e4;
const round6 = (v) => Math.round(v * 1e6) / 1e6;
const clamp01 = (v) => Math.min(1, Math.max(0, v));

/**
 * Split-conformal calibration over held-out examples:
 * non-conformity score s_i = 1 - max_{d in positives} P_CORD(d).
 * Threshold tau_hat is the ceil((n + 1) * (1 - alpha)) / n quantile.
 */
export function fitConformalThreshold(holdoutExamples, {
  alpha = DEFAULT_CONFORMAL_ALPHA,
  getCandidateProb = null,
  top1Ece = null,
  cord = null,
} = {}) {
  const eligible = (holdoutExamples ?? []).filter((ex) => ex.positives?.length);
  const views = eligible.map((ex) => {
    const positives = new Set(ex.positives);
    let bestGold = 0;
    for (const cand of ex.candidates ?? []) {
      if (cand.inStage1 === false || !positives.has(cand.path)) continue;
      const p = getCandidateProb ? getCandidateProb(cand, ex) : (cand.prob ?? 0);
      if (p > bestGold) bestGold = p;
    }
    return round6(clamp01(1 - bestGold));
  });
  // Weight each view by 1 / viewsInCommit so every commit contributes unit mass
  // while stage-1 unreachable views still count honestly as score = 1 (miss).
  const groups = groupCommitViews(eligible);
  const entries = [];
  for (const group of groups) {
    const weight = 1 / group.length;
    for (const index of group) entries.push({ score: views[index], weight });
  }
  const n = groups.length;
  if (n === 0) {
    return {
      version: 2,
      alpha,
      tau: 1,
      threshold: 0,
      sampleCount: 0,
      coverage: 1,
      ...(top1Ece !== null ? { top1Ece } : {}),
      ...(cord !== null ? { cord } : {}),
    };
  }
  entries.sort((a, b) => a.score - b.score || a.weight - b.weight);
  const target = Math.min(n, Math.max(1, Math.ceil((n + 1) * (1 - alpha))));
  let acc = 0;
  let tau = 1;
  for (const entry of entries) {
    acc += entry.weight;
    if (acc >= target - 1e-9) {
      tau = round6(entry.score);
      break;
    }
  }
  let covered = 0;
  for (const entry of entries) {
    if (entry.score <= tau + 1e-12) covered += entry.weight;
  }

  return {
    version: 2,
    alpha,
    tau,
    threshold: round6(clamp01(1 - tau)),
    sampleCount: n,
    coverage: round4(covered / n),
    ...(top1Ece !== null ? { top1Ece } : {}),
    ...(cord !== null ? { cord } : {}),
  };
}

/** Measure empirical split-conformal coverage on an evaluation fold. */
export function evaluateConformalCoverage(examples, tau, getCandidateProb = null) {
  const threshold = clamp01(1 - tau);
  const eligible = (examples ?? []).filter((ex) => ex.positives?.length);
  const group = groupCommitViews(eligible);
  const total = group.length;
  const hits = eligible.map((ex) => {
    const positives = new Set(ex.positives);
    return (ex.candidates ?? []).some((cand) => cand.inStage1 !== false && positives.has(cand.path)
      && (getCandidateProb ? getCandidateProb(cand, ex) : (cand.prob ?? 0)) >= threshold - 1e-12);
  });
  let covered = 0;
  for (const indices of group) {
    let groupHits = 0;
    for (const index of indices) {
      if (hits[index]) groupHits += 1;
    }
    covered += groupHits / indices.length;
  }
  return {
    total,
    covered: round4(covered),
    coverage: total > 0 ? round4(covered / total) : 1,
  };
}

function calibratedProbForRow(row, maxScore) {
  if (typeof row?.prob === 'number' && Number.isFinite(row.prob)) return clamp01(row.prob);
  if (typeof row?.calibratedProbability === 'number' && Number.isFinite(row.calibratedProbability)) {
    return clamp01(row.calibratedProbability);
  }
  const s = typeof row?.rank === 'number' ? row.rank : (row?.score ?? 0);
  if (!(maxScore > 0)) return 0;
  return clamp01(s / maxScore);
}

/**
 * Whether `covered` of `total` evaluation commits is compatible with the coverage a split
 * conformal threshold fitted on `fitCommits` commits has: its conditional coverage is
 * Beta(k, n + 1 - k) with k = ceil((n + 1)(1 - alpha)), and the evaluation adds binomial noise,
 * so the standard error is sqrt(alpha (1 - alpha) (1 / total + 1 / (n + 2))). It passes when the
 * interval around the measured coverage contains that mean.
 */
export function coverageTest({ covered, total, fitCommits }, { alpha = DEFAULT_CONFORMAL_ALPHA, level = CONFIDENCE_GATE.coverageLevel } = {}) {
  const k = Math.min(fitCommits, Math.ceil((fitCommits + 1) * (1 - alpha)));
  const nominal = k / (fitCommits + 1);
  const se = Math.sqrt(alpha * (1 - alpha) * (1 / total + 1 / (fitCommits + 2)));
  const coverage = covered / total;
  const half = (Z_TWO_SIDED.get(level) ?? Z_TWO_SIDED.get(0.05)) * se;
  return {
    coverage: round4(coverage),
    nominal: round4(nominal),
    lower: round4(coverage - half),
    upper: round4(coverage + half),
    pass: coverage - half <= nominal && nominal <= coverage + half,
  };
}

const calibrationFails = (test, tolerance, gate) => !(test && test.pValue >= gate.calibrationLevel && test.debiased <= tolerance);

/**
 * Why `state` does not carry confidence evidence, empty when it does. A version-4 state is judged
 * on the statistics it recorded, re-derived against `CONFIDENCE_GATE` so a state that claims a pass
 * it does not show is refused; older states keep the fixed bands they were fitted under.
 */
export function conformalEvidenceFailures(state, gate = CONFIDENCE_GATE) {
  const failed = [];
  if (!(state?.sampleCount >= gate.minGroup)) failed.push('sample-count');
  if (!(state?.empirical?.total >= gate.minGroup)) failed.push('empirical-total');
  if (state?.version >= CONFORMAL_EVIDENCE_VERSION) {
    const e = state.evidence;
    if (!(e?.commits >= gate.minCommits)) failed.push('pooled-commits');
    if (state.empirical?.total >= gate.minGroup
      && !coverageTest({ ...state.empirical, fitCommits: state.sampleCount }, { alpha: state.alpha, level: gate.coverageLevel }).pass) failed.push('coverage');
    if (calibrationFails(e?.top1, gate.top1Tolerance, gate)) failed.push('top1-ece');
    if (!(e?.candidates?.upper <= gate.candidateTolerance)) failed.push('candidate-ece');
    return failed;
  }
  const coverage = state?.empirical?.coverage;
  if (state?.empirical?.total >= gate.minGroup && !(coverage >= 0.88 && coverage <= 0.94)) failed.push('coverage-out-of-band');
  if (!(typeof state?.top1Ece === 'number' && state.top1Ece >= 0 && state.top1Ece <= 0.040)) failed.push('top1-ece');
  if (!(typeof state?.candidateEce === 'number' && state.candidateEce >= 0 && state.candidateEce <= 0.025)) failed.push('candidate-ece');
  return failed;
}

export const hasConformalEvidence = (state) => conformalEvidenceFailures(state).length === 0;

/**
 * Form the conformal prediction set `{ d : P_CORD(d) >= 1 - tau }` and select the
 * confidence-adaptive brief mode (`deep` for 1-2 files, `breadth` for > 6, else `balanced`).
 */
export function conformalPredictionSet(ranked, conformalState) {
  const list = Array.isArray(ranked) ? ranked : [];
  const alpha = conformalState?.alpha ?? DEFAULT_CONFORMAL_ALPHA;
  const tau = conformalState?.tau ?? 1;
  const threshold = clamp01(1 - tau);

  let scored;
  const hasExplicitProbs = list.some((r) => typeof r?.prob === 'number' || typeof r?.calibratedProbability === 'number');
  if (!hasExplicitProbs && list.length > 0 && conformalState?.cord?.weights) {
    const rawScores = list.map((r) => Number(r?.rank ?? r?.score ?? 0));
    const feat = extractTop1Features(list.map((r, i) => ({
      score: rawScores[i],
      familyCount: r?.familyConsensusCount ?? 0,
      tier1Anchor: r?.tier1Anchor ?? Boolean(r?.resolver),
      bm25fScore: r?.bm25fScore ?? r?.channels?.bm25f?.score ?? 0,
    })));
    const p1 = predictTop1Cord(conformalState.cord.weights, feat);
    const scaled = cordScaleProbabilities(rawScores, p1, conformalState.cord.alphaT);
    scored = list.map((row, i) => ({ ...row, prob: scaled[i] }));
  } else {
    const maxScore = list.reduce((m, r) => Math.max(m, r?.rank ?? r?.score ?? 0), 0);
    scored = list.map((row) => ({
      ...row,
      prob: round4(calibratedProbForRow(row, maxScore)),
    }));
  }

  const set = scored
    .filter((row) => row.prob >= threshold - 1e-12)
    .sort((a, b) => b.prob - a.prob || (b.rank ?? 0) - (a.rank ?? 0) || cmp(a.path, b.path));

  const setSize = set.length;
  const topProbability = round4(scored[0]?.prob ?? 0);
  const mode = setSize >= 1 && setSize <= 2 ? 'deep' : (setSize > 6 ? 'breadth' : 'balanced');

  return {
    set,
    setSize,
    alpha,
    tau,
    threshold: round6(threshold),
    topProbability,
    mode,
  };
}

/**
 * Load persisted split-conformal state independently of GAM adoption.
 * Reads `conformal_v5` for `mode: 'v5'` (falling back to `conformal_v4` on older caches)
 * and `conformal_v4` strictly for `mode: 'v4'`.
 */
export async function readConformalState(root, { mode = 'v4' } = {}) {
  if (!root) return null;
  const keys = mode === 'v5'
    ? [CONFORMAL_V5_STATE_KEY, 'ranker_adoption_v5', CONFORMAL_STATE_KEY, 'ranker_adoption_v4']
    : [CONFORMAL_STATE_KEY, 'ranker_adoption_v4'];
  const placeholders = keys.map(() => '?').join(', ');
  const { rows, error } = await readSqliteRows(
    root,
    `select key, value from learning_state where key in (${placeholders})`,
    keys,
    { legacySql: null },
  );
  if (error || !rows?.length) return null;
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const useV5 = mode === 'v5' && byKey.has(CONFORMAL_V5_STATE_KEY);
  const rawConf = useV5 ? byKey.get(CONFORMAL_V5_STATE_KEY) : byKey.get(CONFORMAL_STATE_KEY);
  const rawAdopt = useV5 ? byKey.get('ranker_adoption_v5') : byKey.get('ranker_adoption_v4');
  if (!rawConf) return null;
  try {
    const conf = JSON.parse(rawConf);
    if (!((conf?.sampleCount ?? 0) >= 10)) return null;
    if (conf.version >= CONFORMAL_BANDS_VERSION) return hasConformalEvidence(conf) ? conf : null;
    if ((conf.version ?? 1) >= 2) {
      if (conf.top1Ece != null && conf.top1Ece > 0.05) return null;
      return conf;
    }
    const adopt = rawAdopt ? JSON.parse(rawAdopt) : null;
    if (adopt && adopt.holdoutTop1Ece != null && adopt.holdoutTop1Ece <= 0.05) return conf;
    if (adopt && adopt.adopted !== 1 && adopt.adopted !== true) return null;
    return conf;
  } catch {
    return null;
  }
}
