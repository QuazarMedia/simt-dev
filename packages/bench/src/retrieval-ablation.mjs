import {
  DEFAULT_BOOTSTRAP_SAMPLES, DEFAULT_BOOTSTRAP_SEED, MIN_PAIRD_TASKS, createRng, mean, pairedMeanCi,
} from '../../../src/measure/stats.mjs';
import {
  COMMIT_DENSE_LEVER, COMMIT_KEYWORDS_LEVER, KEEP_LEAD_LEVER, V4_LEVERS, V4_DEFAULT_LEVERS, V5_ONLY_LEVERS, V5_DEFAULT_LEVERS,
} from '../../../src/index/retrieval-mode.mjs';
import { cmp } from '../../../src/util/sort.mjs';
import {
  MARGIN_FLOOR, MARGIN_POLICY, MINIMUM_EFFECT, PRIMARY_ENDPOINTS, gatePower, stratumMargin, summarizeLedgerUnits, unitOf,
} from './retrieval-contract.mjs';
import { PLAIN_WORDS_STRATUM, publicRetrievalTask } from './multitask-corpus.mjs';
import { attributeDisplacement, leaveOneOutRestoration, renderSevereLedgerRows } from './retrieval-attribution.mjs';
import {
  gradeGovernance, gradeImpact, gradePacket, gradeRanking, PACKET_BUDGETS, summarizeRetrieval,
  renderRetrievalSummary,
} from './retrieval-metrics.mjs';

const BASELINE = 'baseline-v1';
const FEATURES = ['bm25f-ident', 'guarded-prf', 'directional-graph', 'symbol-bind', 'decompose', 'submodular-pack', 'cochange', 'governance'];
// Track A levers are the Wave-1 surgical v2 fixes; the candidate is v2 plus
// every one of them. Track B levers are the v3 research innovations (plan 0006).
const TRACK_A = ['anchor-fix', 'kind-notest', 'bm25f-bf', 'intent-project', 'fair-pack'];
const TRACK_B = ['commit-ir', 'pmi-thesaurus', 'qpp-fusion', 'sdm-constructs', 'hits-walk', 'nash-pack'];
const arms = new Map([
  [BASELINE, []],
  ...FEATURES.map((feature) => [`+${feature}`, [feature]]),
  ['full-v2', FEATURES],
  ...TRACK_A.map((feature) => [`+${feature}`, [feature]]),
  ['v2-candidate', [...FEATURES, ...TRACK_A]],
  ...TRACK_B.map((feature) => [`+${feature}`, [feature]]),
  ['full-v3', [...FEATURES, ...TRACK_A, ...TRACK_B]],
]);

export const RETRIEVAL_ARMS = Object.freeze([...arms.keys()]);
export const V4_NON_INFERIORITY_MARGIN = MARGIN_FLOOR;
export const V4_BH_Q = 0.05;
export const V4_LEDGER_SEVERE_DROP = 0.25;
export const V4_LEDGER_MAX_SEVERE_SHARE = 0.03; // of commits (dev:ADR-307)
export const SATURATED_STRATA = Object.freeze([
  'vocabulary-gap', 'zero-overlap-symptom', 'error-literal', 'scale-50k', 'impact-governance',
]);
const SATURATED_SET = new Set(SATURATED_STRATA);
export const V4_TARGETED_STRATA = Object.freeze([
  'lexical-heldout', 'identifier-masked', 'verbose-body', 'real-composite',
]);
const V4_TARGETED_SET = new Set(V4_TARGETED_STRATA);

const v4Features = [...FEATURES, ...TRACK_A, ...TRACK_B, ...V4_DEFAULT_LEVERS];
const v5Features = [...FEATURES, ...TRACK_A, ...TRACK_B, ...V5_DEFAULT_LEVERS];
const DENSE_FEATURE = 'dense-calibrated';
const v4Arms = new Map([
  ['full-v3', [...FEATURES, ...TRACK_A, ...TRACK_B]],
  ...V4_LEVERS.map((lever) => [`+${lever}`, [...FEATURES, ...TRACK_A, ...TRACK_B, lever]]),
  ['full-v4', v4Features],
  ['full-v4+dense', [...v4Features, DENSE_FEATURE]],
  ['full-v4-unconditional', [...FEATURES, ...TRACK_A, ...TRACK_B, ...V4_DEFAULT_LEVERS]],
  ...V4_DEFAULT_LEVERS.map((lever) => [
    `full-v4-no-${lever}`,
    [...FEATURES, ...TRACK_A, ...TRACK_B, ...V4_DEFAULT_LEVERS.filter((l) => l !== lever)],
  ]),
]);
// Plan 0026: which vectors a ranking reads, one arm each. Named on request only, so that a default
// run keeps its arms and gates.
const v3Features = [...FEATURES, ...TRACK_A, ...TRACK_B];
const commitVectorArms = [
  ['full-v3+dense', [...v3Features, DENSE_FEATURE]],
  ['full-v3+commit-dense', [...v3Features, COMMIT_DENSE_LEVER]],
  ['full-v3+commit-dense+dense', [...v3Features, COMMIT_DENSE_LEVER, DENSE_FEATURE]],
  ['full-v3+commit-keywords', [...v3Features, COMMIT_KEYWORDS_LEVER]],
  ['full-v3+commit-keywords+keep-lead', [...v3Features, COMMIT_KEYWORDS_LEVER, KEEP_LEAD_LEVER]],
  ['full-v4+commit-dense', [...v4Features, COMMIT_DENSE_LEVER]],
  ['full-v5+commit-dense', [...v5Features, COMMIT_DENSE_LEVER]],
];
const ON_REQUEST_ARMS = new Set(['full-v5-no-ccae', ...commitVectorArms.map(([name]) => name)]);
const v5Arms = new Map([
  ['full-v3', [...FEATURES, ...TRACK_A, ...TRACK_B]],
  ['full-v4', v4Features],
  ['full-v4+dense', [...v4Features, DENSE_FEATURE]],
  ...V5_ONLY_LEVERS.map((lever) => [`+${lever}`, [...FEATURES, ...TRACK_A, ...TRACK_B, lever]]),
  ['full-v5', v5Features],
  ['full-v5+dense', [...v5Features, DENSE_FEATURE]],
  ['full-v5+ccae', [...v5Features, 'ccae']],
  ['full-v5-no-ccae', v5Features],
  ...V5_DEFAULT_LEVERS.map((lever) => [
    `full-v5-no-${lever}`,
    [...FEATURES, ...TRACK_A, ...TRACK_B, ...V5_DEFAULT_LEVERS.filter((l) => l !== lever)],
  ]),
  ...commitVectorArms,
]);
export const V4_RETRIEVAL_ARMS = Object.freeze([...v4Arms.keys()].filter((name) => name !== 'full-v4-unconditional'));
export const V5_RETRIEVAL_ARMS = Object.freeze([...v5Arms.keys()].filter((name) => !ON_REQUEST_ARMS.has(name)));

export function retrievalArmFeatures(suite, name) {
  const registry = suite === 'v5' ? v5Arms : suite === 'v4' ? v4Arms : arms;
  if (!registry.has(name)) throw new Error(`unknown retrieval arm: ${name}`);
  return [...registry.get(name)];
}

/**
 * Deterministic paired bootstrap non-inferiority & superiority check (R03); dev:ADR-306 sets the margin.
 */
export function nonInferior(deltas, {
  margin = V4_NON_INFERIORITY_MARGIN,
  samples = DEFAULT_BOOTSTRAP_SAMPLES,
  seed = DEFAULT_BOOTSTRAP_SEED,
} = {}) {
  if (!Array.isArray(deltas) || deltas.length === 0) return null;
  if (!(margin >= 0)) throw new Error('non-inferiority margin must be non-negative');
  const estimate = pairedMeanCi(deltas, { samples, seed });
  const center = mean(deltas);
  let belowMargin = 0;
  let belowZero = 0;
  if (deltas.every((v) => v === deltas[0])) {
    belowMargin = center <= -margin ? samples : 0;
    belowZero = center <= 0 ? samples : 0;
  } else {
    const rng = createRng(seed);
    for (let iter = 0; iter < samples; iter += 1) {
      let sum = 0;
      for (let i = 0; i < deltas.length; i += 1) {
        sum += deltas[Math.floor(rng() * deltas.length)];
      }
      const m = sum / deltas.length;
      if (m <= -margin) belowMargin += 1;
      if (m <= 0) belowZero += 1;
    }
  }
  const pNonInferior = (belowMargin + 1) / (samples + 1);
  const pSuperior = (belowZero + 1) / (samples + 1);
  return {
    mean: estimate.mean,
    ci95: estimate.ci95,
    lowerBound: estimate.ci95[0],
    margin,
    nonInferior: estimate.ci95[0] + 1e-12 >= -margin,
    superior: estimate.ci95[0] > 1e-12,
    pNonInferior,
    pSuperior,
  };
}

/**
 * Benjamini-Hochberg step-up FDR control at level `q` (R03), over the gated family dev:ADR-306 names.
 */
export function benjaminiHochberg(pValues, { q = V4_BH_Q } = {}) {
  if (!Array.isArray(pValues)) throw new Error('pValues must be an array');
  const m = pValues.length;
  if (m === 0) return { q, results: [] };
  const indexed = pValues.map((p, index) => {
    const val = Number.isFinite(p) ? Math.min(1, Math.max(0, p)) : 1;
    return { index, pValue: val };
  }).sort((a, b) => a.pValue - b.pValue || a.index - b.index);
  const qValues = new Array(m);
  let runningMin = 1;
  for (let k = m - 1; k >= 0; k -= 1) {
    const raw = Math.min(1, (m / (k + 1)) * indexed[k].pValue);
    runningMin = Math.min(runningMin, raw);
    qValues[k] = runningMin;
  }
  const results = new Array(m);
  for (let k = 0; k < m; k += 1) {
    const { index, pValue } = indexed[k];
    results[index] = {
      index,
      rank: k + 1,
      pValue,
      qValue: qValues[k],
      rejected: qValues[k] <= q,
    };
  }
  return { q, results };
}

export function primaryTaskScore(stratum, metrics) {
  if (!metrics) return null;
  if (Number.isFinite(metrics.reciprocalRank)) return metrics.reciprocalRank;
  if (Number.isFinite(metrics['minSubtaskCoverage@2048'])) return metrics['minSubtaskCoverage@2048'];
  if (Number.isFinite(metrics.precisionAt10)) return metrics.precisionAt10;
  return null;
}

function classifyLedgerReason(v3Rr, v4Rr, delta) {
  if (delta > 0) return 'rank-improved';
  if (delta === 0) return 'unchanged';
  if (v3Rr > 0 && v4Rr === 0) return 'gold-dropped';
  if (delta <= -V4_LEDGER_SEVERE_DROP) return 'regression-severe';
  if (v3Rr === 1 && v4Rr < 1) return 'top1-displaced';
  return 'regression-minor';
}

/**
 * Per-task regression ledger comparing candidate vs baseline RR (R03). A severe row names the
 * channel that lifted the wrong top-1 above the best gold file inside the candidate's own fusion
 * (`displacing*`, in the unit the fusion reports), and, when the caller re-ranked it, the levers
 * whose removal alone restores the baseline score (`counterfactual`). Severe rows are also counted per
 * unit (`units` maps a task id to its commit), so a commit scored in several strata counts once (ADR-306).
 */
export function buildRegressionLedger(baselineRows, candidateRows, {
  baselineObs = null,
  candidateObs = null,
  gold = null,
  counterfactuals = null,
  severeDrop = V4_LEDGER_SEVERE_DROP,
  units = null,
  samples = DEFAULT_BOOTSTRAP_SAMPLES,
  seed = DEFAULT_BOOTSTRAP_SEED,
} = {}) {
  const baseMap = new Map(baselineRows.map((row) => [row.id, row]));
  const rows = [];
  for (const cand of [...candidateRows].sort((a, b) => cmp(a.id, b.id))) {
    const base = baseMap.get(cand.id);
    if (!base) continue;
    const v3Rr = primaryTaskScore(cand.stratum, base.metrics);
    const v4Rr = primaryTaskScore(cand.stratum, cand.metrics);
    if (!Number.isFinite(v3Rr) || !Number.isFinite(v4Rr)) continue;
    const delta = Math.round((v4Rr - v3Rr) * 1e6) / 1e6;
    const bObs = baselineObs?.[cand.id] ?? null;
    const cObs = candidateObs?.[cand.id] ?? null;
    const top1Path = cObs?.ranking?.[0] ?? null;
    const v3Top1Path = bObs?.ranking?.[0] ?? null;
    const displacement = attributeDisplacement(cObs, top1Path, gold?.[cand.id]?.files);
    const reasonCode = classifyLedgerReason(v3Rr, v4Rr, delta);
    const severe = delta <= -severeDrop;
    const severeGain = delta >= severeDrop;
    const lostRank1 = v3Rr === 1 && v4Rr < 1;
    const counterfactual = severe
      ? counterfactuals?.get(cand.id) ?? { status: 'not-computed', reason: 'the run did not re-rank severe rows' }
      : null;
    rows.push({
      id: cand.id,
      unit: unitOf(units, cand.id),
      stratum: cand.stratum,
      v3Rr: Math.round(v3Rr * 1e6) / 1e6,
      v4Rr: Math.round(v4Rr * 1e6) / 1e6,
      delta,
      v3Top1Path,
      top1Path,
      displacingChannel: displacement?.channel ?? null,
      displacingDelta: displacement?.delta ?? null,
      displacingUnit: displacement?.unit ?? null,
      goldPath: displacement?.goldPath ?? null,
      goldContributionRecorded: displacement?.goldContributionRecorded ?? null,
      counterfactual,
      reasonCode,
      severe,
      severeGain,
      lostRank1,
    });
  }
  const severeCount = rows.filter((r) => r.severe).length;
  const lostRank1Saturated = rows.filter((r) => r.lostRank1 && SATURATED_SET.has(r.stratum));
  const byStratumRaw = {};
  const byDisplacingChannelRaw = {};
  const byRestoringLeverRaw = {};
  for (const r of rows) {
    const entry = (byStratumRaw[r.stratum] ??= {
      total: 0,
      severeCount: 0,
      severeShare: 0,
      lostRank1Count: 0,
      displacingChannels: {},
    });
    entry.total += 1;
    if (r.lostRank1) entry.lostRank1Count += 1;
    if (r.severe) {
      entry.severeCount += 1;
      const ch = r.displacingChannel ?? (r.top1Path && r.top1Path !== r.v3Top1Path ? 'displaced-unknown' : 'same-top1');
      entry.displacingChannels[ch] = (entry.displacingChannels[ch] ?? 0) + 1;
      byDisplacingChannelRaw[ch] = (byDisplacingChannelRaw[ch] ?? 0) + 1;
      const cf = r.counterfactual;
      for (const key of cf.status !== 'computed' ? [cf.status] : (cf.restoredBy.length ? cf.restoredBy : ['no-single-lever'])) {
        byRestoringLeverRaw[key] = (byRestoringLeverRaw[key] ?? 0) + 1;
      }
    }
  }
  const sortObj = (obj) => Object.fromEntries(Object.entries(obj).sort(([a], [b]) => cmp(a, b)));
  const byStratum = sortObj(Object.fromEntries(
    Object.entries(byStratumRaw).map(([stratum, s]) => [stratum, {
      total: s.total,
      severeCount: s.severeCount,
      severeShare: s.total > 0 ? s.severeCount / s.total : 0,
      lostRank1Count: s.lostRank1Count,
      displacingChannels: sortObj(s.displacingChannels),
    }]),
  ));
  const byDisplacingChannel = sortObj(byDisplacingChannelRaw);
  const byRestoringLever = sortObj(byRestoringLeverRaw);
  return {
    total: rows.length,
    severeCount,
    severeShare: rows.length > 0 ? severeCount / rows.length : 0,
    ...summarizeLedgerUnits(rows, { samples, seed }),
    lostRank1SaturatedCount: lostRank1Saturated.length,
    byStratum,
    byDisplacingChannel,
    byRestoringLever,
    rows,
  };
}

// Promotion bars (plan 0006 §2): zero quality regression against the v1
// baseline plus the absolute composite coverage and warm 10k-file latency bars.
export const PROMOTION_GATE_BARS = Object.freeze({
  zeroRegression: Object.freeze([
    { strata: ['lexical'], metric: 'recallAt10', name: 'zero lexical Recall@10 regression' },
    { strata: ['lexical', 'vocabulary-gap'], metric: 'reciprocalRank', name: 'zero lexical/vocab-gap MRR regression' },
  ]),
  minSubtaskCoverage: Object.freeze({ floor: 0.85 }),
  latency: Object.freeze([
    { command: 'map', p50Ms: 80 },
    { command: 'why', p50Ms: 15 },
  ]),
  latencyCount: Object.freeze(10_000),
});

const passesNonInferiority = (row) => row.nonInferior === true && (row.bhNonInferiorRejected ?? true);

/**
 * The bar of dev:ADR-318 ruling 3 for one arm of a v4 or v5 report: the gain on plain-words
 * prompts, no other stratum below its margin, and severe-loss commits within the cap.
 */
export function evaluatePlainWordsBar(report, armName) {
  const arm = report.arms.find(({ name }) => name === armName);
  if (!arm) throw new Error(`retrieval report has no arm: ${armName}`);
  const primary = arm.comparisons.filter((row) => row.primary);
  const measured = (row) => row !== undefined && row.verdict !== 'incomplete' && row.favorableDelta !== null;
  const gate = (name, row, value, pass) => ({
    gate: name, value, verdict: !measured(row) ? 'unmeasured' : pass ? 'pass' : 'fail',
  });
  const plain = primary.find((row) => row.stratum === PLAIN_WORDS_STRATUM);
  const share = arm.ledger?.lossUnitShare ?? null;
  const maxShare = report.ledgerMaxSevereShare ?? V4_LEDGER_MAX_SEVERE_SHARE;
  const gates = [
    gate(`plain-words gain >= ${MINIMUM_EFFECT}`, plain, plain?.favorableDelta ?? null, plain?.favorableDelta >= MINIMUM_EFFECT),
    gate('plain-words 95% lower bound > 0', plain, plain?.ci95?.[0] ?? null, plain?.superior === true),
    ...primary.filter((row) => row !== plain)
      .map((row) => gate(`non-inferior ${row.stratum}`, row, row.ci95?.[0] ?? null, passesNonInferiority(row))),
    {
      gate: `severe-loss commits <= ${maxShare * 100}%`,
      value: share,
      verdict: share === null || !arm.ledger.total ? 'unmeasured' : share <= maxShare ? 'pass' : 'fail',
    },
  ];
  return { gates, cleared: gates.every(({ verdict }) => verdict === 'pass') };
}

const PLAIN_WORDS_REFERENCE = 'full-v3';

/**
 * The dev:ADR-318 decision over one or more runs of the same arms. `candidate` must clear the bar,
 * beat every control on plain-words prompts with an interval above 0, and score higher on average
 * than `shipped`. Missing one control only leaves the decision to the owner (ruling 7).
 */
export async function decidePlainWords(runs, { suite, candidate, controls, shipped }) {
  const tasks = runs.flatMap((run) => run.tasks);
  if (new Set(tasks.map(({ id }) => id)).size !== tasks.length) throw new Error('two runs share a task');
  const pooled = {
    tasks,
    gold: Object.assign({}, ...runs.map((run) => run.gold)),
    observations: Object.fromEntries(Object.keys(runs[0].observations).map((arm) => [
      arm, Object.assign({}, ...runs.map((run) => run.observations[arm])),
    ])),
  };
  const replay = (baselineArm, selected) => replayRetrievalAblation(pooled, { suite, baselineArm, selected });
  const report = await replay(PLAIN_WORDS_REFERENCE, Object.keys(pooled.observations));
  const bar = evaluatePlainWordsBar(report, candidate);
  const versus = async (other) => {
    const arm = (await replay(other, [candidate])).arms.find(({ name }) => name === candidate);
    const { favorableDelta, ci95 } = arm.comparisons.find((row) => row.primary && row.stratum === PLAIN_WORDS_STRATUM);
    return { arm: other, delta: favorableDelta, ci95 };
  };
  const againstControls = [];
  for (const control of controls) {
    const row = await versus(control);
    againstControls.push({ ...row, pass: row.ci95?.[0] > 0 });
  }
  const againstShipped = await versus(shipped);
  againstShipped.pass = againstShipped.delta > 0;
  const beaten = againstControls.filter(({ pass }) => pass).length;
  const verdict = !bar.cleared || !againstShipped.pass || beaten === 0 ? 'no-go'
    : beaten === controls.length ? 'go' : 'owner-decides';
  return { verdict, candidate, bar, againstControls, againstShipped, report };
}

/**
 * Evaluate the promotion gate bars over an ablation report and optional scale rows.
 * Every bar yields a row with a `pass`, `fail` or `unmeasured` verdict; the run
 * clears only when every row is a pass, so a missing measurement never hides
 * behind a green line.
 */
export function evaluateRetrievalGates(report, scale = null) {
  const gates = [];
  if (report?.suite === 'v4' || report?.suite === 'v5') {
    const q = report.bhQ ?? V4_BH_Q;
    const maxSevereShare = report.ledgerMaxSevereShare ?? V4_LEDGER_MAX_SEVERE_SHARE;
    const pct = `${(maxSevereShare * 100).toFixed(0)}%`;
    const unmeasured = (row) => row.favorableDelta === null;
    for (const arm of report.arms) {
      if (arm.name === (report.baselineArm ?? 'full-v3')) continue;
      for (const row of arm.comparisons ?? []) {
        if (PRIMARY_ENDPOINTS[row.stratum] !== row.metric) continue;
        const margin = row.margin ?? MARGIN_FLOOR;
        const passNi = passesNonInferiority(row);
        gates.push({
          arm: arm.name,
          gate: `non-inferior (margin=${margin.toFixed(3)}, q=${q}) ${row.stratum}:${row.metric}`,
          value: row.ci95?.[0] ?? row.favorableDelta ?? null,
          margin,
          power: row.power?.nonInferior ?? null,
          verdict: unmeasured(row) ? 'unmeasured' : passNi ? 'pass' : 'fail',
        });
        if (V4_TARGETED_SET.has(row.stratum)) {
          const passSup = row.superior === true && (row.bhSuperiorRejected ?? true);
          gates.push({
            arm: arm.name,
            gate: `superior (q=${q}) ${row.stratum}:${row.metric}`,
            value: row.ci95?.[0] ?? row.favorableDelta ?? null,
            margin: null,
            power: row.power?.superior ?? null,
            verdict: unmeasured(row) ? 'unmeasured' : passSup ? 'pass' : 'fail',
          });
        }
      }
      if (arm.ledger) {
        const empty = arm.ledger.total === 0;
        gates.push({
          arm: arm.name,
          gate: `severe-loss units <= ${pct} of units`,
          value: arm.ledger.lossUnitShare,
          margin: null,
          power: null,
          verdict: empty ? 'unmeasured' : arm.ledger.lossUnitShare <= maxSevereShare ? 'pass' : 'fail',
        });
        gates.push({
          arm: arm.name,
          gate: 'net harm upper 95% bound <= 0',
          value: arm.ledger.netHarmUpper95,
          margin: null,
          power: null,
          verdict: empty ? 'unmeasured' : arm.ledger.netHarmUpper95 <= 0 ? 'pass' : 'fail',
        });
        gates.push({
          arm: arm.name,
          gate: 'saturated strata rank-1 preservation',
          value: arm.ledger.lostRank1SaturatedCount,
          margin: null,
          power: null,
          verdict: empty ? 'unmeasured' : arm.ledger.lostRank1SaturatedCount === 0 ? 'pass' : 'fail',
        });
      }
    }
    return { gates, cleared: gates.length > 0 && gates.every(({ verdict }) => verdict === 'pass') };
  }
  if (report) {
    for (const arm of report.arms) {
      if (arm.name === BASELINE) continue;
      for (const row of arm.comparisons) {
        const spec = PROMOTION_GATE_BARS.zeroRegression.find(({ strata, metric }) => strata.includes(row.stratum) && metric === row.metric);
        if (!spec) continue;
        const value = row.favorableDelta;
        gates.push({ arm: arm.name, gate: spec.name, value, verdict: value === null ? 'unmeasured' : value >= 0 ? 'pass' : 'fail' });
      }
      const composite = arm.summary.find(({ stratum }) => stratum === 'composite');
      for (const [name, { value }] of Object.entries(composite?.metrics ?? {})) {
        if (!name.startsWith('minSubtaskCoverage@')) continue;
        const floor = PROMOTION_GATE_BARS.minSubtaskCoverage.floor;
        gates.push({ arm: arm.name, gate: `${name} >= ${floor}`, value, verdict: value === null ? 'unmeasured' : value >= floor ? 'pass' : 'fail' });
      }
    }
  }
  if (scale) {
    for (const row of scale) {
      if (row.count !== PROMOTION_GATE_BARS.latencyCount) continue;
      const bar = PROMOTION_GATE_BARS.latency.find(({ command }) => command === row.command);
      if (!bar) continue;
      const value = row.candidate?.p50Ms ?? null;
      gates.push({
        arm: 'scale', gate: `warm ${row.count} ${row.command} p50 <= ${bar.p50Ms} ms`, value,
        verdict: value === null ? 'unmeasured' : value <= bar.p50Ms ? 'pass' : 'fail',
      });
    }
  }
  return { gates, cleared: gates.length > 0 && gates.every(({ verdict }) => verdict === 'pass') };
}

function gradeObservation(task, label, observation) {
  switch (task.stratum) {
    case 'lexical':
    case 'lexical-legacy-30':
    case 'lexical-120':
    case 'lexical-heldout':
    case 'identifier-masked':
    case 'verbose-body':
    case 'plain-words':
    case 'vocabulary-gap':
    case 'zero-overlap-symptom':
    case 'error-literal':
    case 'scale-50k':
      if (!Array.isArray(observation.ranking)) throw new Error(`ranking missing for ${task.id}`);
      return gradeRanking(observation.ranking, label.files);
    case 'composite':
    case 'real-composite':
      return Object.fromEntries(PACKET_BUDGETS.flatMap((budget) => {
        const grade = gradePacket(observation.packets?.[budget], label, budget);
        return [
          [`minSubtaskCoverage@${budget}`, grade.minSubtaskCoverage],
          [`meanSubtaskRecall@${budget}`, grade.meanSubtaskRecall],
          [`facetCompleteness@${budget}`, grade.facetCompleteness],
          [`budgetFit@${budget}`, Number(grade.fits)],
        ];
      }));
    case 'impact-governance': {
      const { impact, governance } = observation;
      if (!Array.isArray(impact) || !Array.isArray(governance)) throw new Error(`structural observations missing for ${task.id}`);
      const { precision, recall } = gradeGovernance(governance, label.governance);
      return { ...gradeImpact(impact, label.impact), governancePrecision: precision, governanceRecall: recall };
    }
    default:
      throw new Error(`unknown retrieval stratum: ${task.stratum}`);
  }
}

function compareRetrieval(summary, baselineRows, candidateRows, options) {
  const baseline = new Map(baselineRows.map((row) => [row.id, row.metrics]));
  const raw = summary.flatMap(({ stratum, metrics }) => Object.keys(metrics).map((metric) => {
    const lowerIsBetter = metric === 'hubNoiseRatio';
    const direction = lowerIsBetter ? -1 : 1;
    const deltas = [];
    let unpaired = 0;
    for (const { id, stratum: cohort, metrics: values } of candidateRows) {
      if (cohort !== stratum) continue;
      const before = baseline.get(id)?.[metric];
      const after = values[metric];
      if (Number.isFinite(before) && Number.isFinite(after)) deltas.push(direction * (after - before));
      else if (Number.isFinite(before) || Number.isFinite(after)) unpaired += 1;
    }
    const paired = deltas.length;
    const primary = PRIMARY_ENDPOINTS[stratum] === metric;
    const margin = primary ? stratumMargin(stratum, paired) : MARGIN_FLOOR;
    const ni = nonInferior(deltas, { ...options, margin });
    const ci95 = ni?.ci95 ?? null;
    let verdict = 'insufficient-tasks';
    if (unpaired > 0 || baselineRows.length !== options.taskCount || candidateRows.length !== options.taskCount) {
      verdict = 'incomplete';
    } else if (paired >= MIN_PAIRD_TASKS) {
      verdict = ci95[0] > 0 ? 'improved' : ci95[1] < 0 ? 'regressed' : 'inconclusive';
    }
    return {
      stratum,
      metric,
      primary,
      margin,
      power: primary ? {
        nonInferior: gatePower({ kind: 'non-inferior', stratum, n: paired, margin }),
        superior: V4_TARGETED_SET.has(stratum) ? gatePower({ kind: 'superior', stratum, n: paired, margin }) : null,
      } : null,
      paired,
      lowerIsBetter,
      favorableDelta: ni?.mean ?? null,
      ci95,
      verdict,
      nonInferior: ni?.nonInferior ?? null,
      superior: ni?.superior ?? null,
      pNonInferior: ni?.pNonInferior ?? null,
      pSuperior: ni?.pSuperior ?? null,
    };
  }));
  if (options.suite === 'v4' || options.suite === 'v5') {
    const q = options.bhQ ?? V4_BH_Q;
    for (const row of raw) {
      row.qNonInferior = null;
      row.bhNonInferiorRejected = null;
      row.qSuperior = null;
      row.bhSuperiorRejected = null;
    }
    // Rows outside a gated family carry null, so nothing reads them as corrected (ADR-306 ruling 2).
    const correct = (rows, pKey, qKey, rejectedKey) => {
      const { results } = benjaminiHochberg(rows.map((row) => row[pKey] ?? 1), { q });
      rows.forEach((row, i) => {
        row[qKey] = results[i].qValue;
        row[rejectedKey] = results[i].rejected;
      });
    };
    const primaryRows = raw.filter((row) => row.primary);
    correct(primaryRows, 'pNonInferior', 'qNonInferior', 'bhNonInferiorRejected');
    correct(primaryRows.filter((row) => V4_TARGETED_SET.has(row.stratum)), 'pSuperior', 'qSuperior', 'bhSuperiorRejected');
  }
  return raw;
}

export async function runRetrievalAblation({
  tasks, gold, files = {}, evaluate, selected = RETRIEVAL_ARMS,
  samples = DEFAULT_BOOTSTRAP_SAMPLES, seed = DEFAULT_BOOTSTRAP_SEED,
  suite = 'v2', baselineArm = (suite === 'v4' || suite === 'v5') ? 'full-v3' : BASELINE,
  bhQ = V4_BH_Q, determinismIds = null,
}) {
  if (!Array.isArray(tasks) || tasks.length === 0 || !gold || typeof evaluate !== 'function') {
    throw new Error('retrieval ablation requires public tasks, gold and a local evaluator');
  }
  if (!Number.isSafeInteger(samples) || samples < 1) throw new Error('bootstrap samples must be a positive integer');
  const isV4Suite = suite === 'v4' || suite === 'v5';
  const armRegistry = suite === 'v5' ? v5Arms : suite === 'v4' ? v4Arms : arms;
  const armList = suite === 'v5' ? [...v5Arms.keys()] : suite === 'v4' ? [...v4Arms.keys()] : RETRIEVAL_ARMS;
  for (const name of selected) if (!armRegistry.has(name)) throw new Error(`unknown retrieval arm: ${name}`);
  const taskOrder = [...tasks].sort((a, b) => cmp(a.id, b.id));
  const ids = new Set();
  for (const { id } of taskOrder) {
    if (typeof id !== 'string' || ids.has(id) || !Object.hasOwn(gold, id)) throw new Error(`invalid paired task ID: ${id}`);
    ids.add(id);
  }
  const entries = Object.entries(files).sort(([a], [b]) => cmp(a, b));
  const ordered = Object.freeze(Object.fromEntries(entries));
  const permuted = Object.freeze(Object.fromEntries([...entries].reverse()));
  const chosen = armList.filter((arm) => arm === baselineArm || selected.includes(arm));
  const rowsByArm = new Map(chosen.map((name) => [name, []]));
  const obsByArm = new Map(chosen.map((name) => [name, {}]));
  const checked = determinismIds ? new Set(determinismIds) : null;
  const verify = async (name, task, first) => {
    const options = { arm: name, features: Object.freeze([...armRegistry.get(name)]), budgets: PACKET_BUDGETS };
    const descriptor = publicRetrievalTask(task);
    const bytes = JSON.stringify(first);
    const repeat = await evaluate({ ...options, task: structuredClone(descriptor), files: ordered });
    const reordered = await evaluate({ ...options, task: structuredClone(descriptor), files: permuted });
    if (bytes !== JSON.stringify(repeat) || bytes !== JSON.stringify(reordered)) {
      throw new Error(`non-deterministic retrieval: ${name} on ${task.id}`);
    }
  };
  for (const task of taskOrder) {
    const descriptor = publicRetrievalTask(task);
    for (const name of chosen) {
      const options = { arm: name, features: Object.freeze([...armRegistry.get(name)]), budgets: PACKET_BUDGETS };
      const first = await evaluate({ ...options, task: structuredClone(descriptor), files: ordered });
      if (!checked || checked.has(task.id)) await verify(name, task, first);
      if (first != null) {
        obsByArm.get(name)[task.id] = first;
        rowsByArm.get(name).push({ id: task.id, stratum: task.stratum, metrics: gradeObservation(task, gold[task.id], first) });
      }
    }
  }
  if (checked && isV4Suite) {
    // A severe row is the one a regression verdict hangs on, so a sampled-out task that turns out
    // severe is repeated now that the ledger can name it.
    const pairs = [...chosen.filter((name) => name !== baselineArm).map((name) => [baselineArm, name]),
      ...(suite === 'v5' && chosen.includes('full-v4') && chosen.includes('full-v5') ? [['full-v4', 'full-v5']] : [])];
    const severeIds = new Set();
    for (const [base, candidate] of pairs) {
      const ledger = buildRegressionLedger(rowsByArm.get(base), rowsByArm.get(candidate),
        { baselineObs: obsByArm.get(base), candidateObs: obsByArm.get(candidate), gold });
      for (const row of ledger.rows) if (row.severe && !checked.has(row.id)) severeIds.add(row.id);
    }
    for (const task of taskOrder) {
      if (!severeIds.has(task.id)) continue;
      for (const name of chosen) await verify(name, task, obsByArm.get(name)[task.id] ?? null);
    }
  }
  const baselineRows = rowsByArm.get(baselineArm);
  const baselineObs = obsByArm.get(baselineArm);
  const taskById = new Map(taskOrder.map((task) => [task.id, task]));
  const units = new Map(taskOrder.map((task) => [task.id, task.sha ?? task.id]));
  const leverObservations = new Map();
  // A lever arm is observed once even when two ledgers (against v3 and against v4) both ask for it.
  const observeLever = async ({ arm, features }, task) => {
    const key = `${arm}\0${task.id}`;
    if (!leverObservations.has(key)) {
      leverObservations.set(key, await evaluate({
        arm, features: Object.freeze([...features]), budgets: PACKET_BUDGETS,
        task: structuredClone(publicRetrievalTask(task)), files: ordered,
      }));
    }
    return leverObservations.get(key);
  };
  const ledgerFor = async (candidateArm, baseRows, candidateRows, baseObs) => {
    const inputs = { baselineObs: baseObs, candidateObs: obsByArm.get(candidateArm), gold, units, samples, seed };
    const severe = buildRegressionLedger(baseRows, candidateRows, inputs).rows
      .filter((row) => row.severe)
      .map((row) => ({ task: taskById.get(row.id), target: row.v3Rr }));
    if (severe.length === 0) return buildRegressionLedger(baseRows, candidateRows, inputs);
    const counterfactuals = await leaveOneOutRestoration({
      arm: candidateArm,
      baseFeatures: [...FEATURES, ...TRACK_A, ...TRACK_B],
      severe,
      observe: observeLever,
      score: (task, observation) => primaryTaskScore(task.stratum, gradeObservation(task, gold[task.id], observation)),
    });
    return buildRegressionLedger(baseRows, candidateRows, { ...inputs, counterfactuals });
  };
  const results = [];
  for (const name of chosen) {
    const rows = rowsByArm.get(name);
    const summary = summarizeRetrieval(rows);
    const isBase = name === baselineArm;
    const denseByTask = Object.fromEntries(Object.entries(obsByArm.get(name))
      .filter(([, value]) => value.dense)
      .map(([id, value]) => [id, value.dense]));
    results.push({
      name,
      observed: rows.length,
      missing: taskOrder.length - rows.length,
      ...(Object.keys(denseByTask).length ? { denseByTask } : {}),
      summary,
      comparisons: isBase ? [] : compareRetrieval(summary, baselineRows, rows, {
        samples, seed, taskCount: taskOrder.length, suite, bhQ,
      }),
      ...(isV4Suite && !isBase ? { ledger: await ledgerFor(name, baselineRows, rows, baselineObs) } : {}),
    });
  }
  const headToHead = suite === 'v5' && chosen.includes('full-v4') && chosen.includes('full-v5')
    && (rowsByArm.get('full-v4')?.length ?? 0) > 0 && (rowsByArm.get('full-v5')?.length ?? 0) > 0
    ? {
      baselineArm: 'full-v4',
      candidateArm: 'full-v5',
      comparisons: compareRetrieval(
        summarizeRetrieval(rowsByArm.get('full-v5')),
        rowsByArm.get('full-v4'),
        rowsByArm.get('full-v5'),
        { samples, seed, taskCount: taskOrder.length, suite, bhQ },
      ),
      ledger: await ledgerFor('full-v5', rowsByArm.get('full-v4'), rowsByArm.get('full-v5'), obsByArm.get('full-v4')),
    }
    : null;
  return {
    tasks: taskOrder.length,
    samples,
    seed,
    ...(isV4Suite ? { suite, baselineArm, marginPolicy: MARGIN_POLICY, bhQ } : {}),
    ...(headToHead ? { headToHead } : {}),
    arms: results,
  };
}

/** A replay grades previously observed engine output without loading an agent harness. */
export function replayRetrievalAblation({ tasks, gold, files, observations }, { selected, suite, baselineArm } = {}) {
  if (!observations || typeof observations !== 'object' || Array.isArray(observations)) {
    throw new Error('retrieval replay requires observations keyed by arm and task ID');
  }
  return runRetrievalAblation({
    tasks, gold, files, selected, suite, baselineArm,
    evaluate: ({ task, arm }) => observations[arm]?.[task.id] ?? null,
  });
}

export function renderRetrievalAblation(report, scale = null) {
  const lines = [
    `Retrieval ablation over ${report.tasks} tasks and ${report.samples} bootstrap resamples`,
    '',
    '| Arm | Observed | Missing |',
    '| --- | ---: | ---: |',
  ];
  for (const arm of report.arms) lines.push(`| ${arm.name} | ${arm.observed} | ${arm.missing} |`);
  lines.push('', '| Arm | Stratum | Metric | Paired | Favorable delta | 95% CI | Verdict |',
    '| --- | --- | --- | ---: | ---: | --- | --- |');
  const number = (value) => value === null ? '—' : value.toFixed(6);
  for (const arm of report.arms) {
    for (const row of arm.comparisons) {
      const { stratum, metric, paired, favorableDelta, ci95, verdict } = row;
      const interval = ci95?.map(number).join(' to ') ?? '—';
      lines.push(`| ${arm.name} | ${stratum} | ${metric} | ${paired} | ${number(favorableDelta)} | ${interval} | ${verdict} |`);
    }
  }
  const baseline = report.arms.find(({ name }) => name === (report.baselineArm ?? BASELINE));
  if (baseline?.summary.length) lines.push('', 'Baseline scores', '', renderRetrievalSummary(baseline.summary));
  lines.push(...renderSevereLedgerRows(report.arms));
  const { gates, cleared } = evaluateRetrievalGates(report, scale);
  if (gates.length) {
    // Only the v4 and v5 contract sizes its gates, so only its table carries a margin and a power.
    const sized = gates.some((gate) => Object.hasOwn(gate, 'power'));
    const cell = (value, digits) => (value === null || value === undefined ? '—' : value.toFixed(digits));
    lines.push('', `Promotion gates — ${cleared ? 'CLEARED' : 'NOT CLEARED'}`, '',
      sized ? '| Arm | Gate | Value | Margin | Power | Verdict |' : '| Arm | Gate | Value | Verdict |',
      sized ? '| --- | --- | ---: | ---: | ---: | --- |' : '| --- | --- | ---: | --- |');
    for (const { arm, gate, value, margin, power, verdict } of gates) {
      lines.push(sized
        ? `| ${arm} | ${gate} | ${cell(value, 6)} | ${cell(margin, 3)} | ${cell(power, 2)} | ${verdict} |`
        : `| ${arm} | ${gate} | ${cell(value, 6)} | ${verdict} |`);
    }
  }
  return lines.join('\n');
}
