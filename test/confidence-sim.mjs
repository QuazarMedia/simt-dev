import { evaluateConformalCoverage, fitConformalThreshold } from '../src/brief/conformal.mjs';
import { assessConfidence } from '../src/index/confidence-evidence.mjs';
import { expectedCalibrationError } from '../src/index/calibrate.mjs';
import { createRng } from '../src/measure/stats.mjs';

const clip = (v) => Math.min(0.999, Math.max(0.001, v));
const logit = (p) => Math.log(p / (1 - p));
const sigmoid = (z) => 1 / (1 + Math.exp(-z));

function normal(rng) {
  return Math.sqrt(-2 * Math.log(1 - rng())) * Math.cos(2 * Math.PI * rng());
}

/** Gamma(shape >= 1) by Marsaglia-Tsang; enough for the Beta draw of a top-1 probability. */
function gamma(rng, shape) {
  const d = shape - 1 / 3;
  const c = 1 / Math.sqrt(9 * d);
  for (;;) {
    const x = normal(rng);
    const v = (1 + c * x) ** 3;
    if (v > 0 && Math.log(1 - rng()) < 0.5 * x * x + d - d * v + d * Math.log(v)) return d * v;
  }
}

const beta = (rng, a, b) => {
  const x = gamma(rng, a);
  return x / (x + gamma(rng, b));
};

/**
 * Misspecifications of a model whose stated probability is `p`: the true chance of the event.
 * `shift` adds a constant, `slope` scales the logit (below 1 the model is overconfident).
 */
export const MODELS = Object.freeze({
  calibrated: (p) => p,
  tooHigh: (p) => clip(p - 0.05),
  tooLow: (p) => clip(p + 0.05),
  overconfident: (p) => sigmoid(0.6 * logit(p)),
});

/**
 * Commits of a retrieval model: the top-1 probability is Beta(`a`, `b`), the following candidates
 * fall away from it in logit steps of at least 2. Every candidate's label is drawn from `truth(p)`,
 * moved in the logit by one normal draw of spread `shock` shared by the commit's candidates.
 */
export function simulateViews(rng, commits, truth, { a = 4, b = 2.2, candidates = 12, shock = 0 } = {}) {
  const views = [];
  for (let c = 0; c < commits; c += 1) {
    const top = Math.min(0.97, Math.max(0.05, beta(rng, a, b)));
    const row = [{ path: 'p0', prob: top }];
    for (let i = 1; i < candidates; i += 1) {
      row.push({ path: `p${i}`, prob: sigmoid(logit(top) - (2 + 0.4 * (i - 1) + 0.5 * Math.abs(normal(rng)))) });
    }
    // A shared shock moves every candidate's chance of this commit together, as co-occurring positives do.
    const common = shock * normal(rng);
    const chance = (prob) => (shock ? sigmoid(logit(clip(truth(prob))) + common) : truth(prob));
    const labelled = row.map((cand) => ({ ...cand, label: rng() < chance(cand.prob) ? 1 : 0 }));
    views.push({ sha: `c${c}`, positives: labelled.filter((x) => x.label).map((x) => x.path), candidates: labelled });
  }
  return views;
}

/** The gate dev:ADR-294 ruling 3 set, on the same pooled views: the first half fits tau, the rest measures it. */
export function oldGatePasses(views) {
  const split = Math.ceil(views.length / 2);
  const fitted = fitConformalThreshold(views.slice(0, split));
  const evaluation = evaluateConformalCoverage(views.slice(split), fitted.tau);
  const top1 = views.map((v) => v.candidates[0]);
  const all = views.flatMap((v) => v.candidates);
  const top1Ece = expectedCalibrationError(top1.map((c) => c.prob), top1.map((c) => c.label));
  const candidateEce = expectedCalibrationError(all.map((c) => c.prob), all.map((c) => c.label));
  return fitted.sampleCount >= 10 && evaluation.total >= 10
    && evaluation.coverage >= 0.88 && evaluation.coverage <= 0.94
    && top1Ece <= 0.04 && candidateEce <= 0.025;
}

export const newGatePasses = (views) => assessConfidence(views).pass;

export function passRate(model, commits, gate, series, seed, shape) {
  const rng = createRng(seed);
  let passed = 0;
  for (let s = 0; s < series; s += 1) if (gate(simulateViews(rng, commits, model, shape))) passed += 1;
  return passed / series;
}
