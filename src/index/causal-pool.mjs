import { CONFIDENCE_GATE } from '../brief/conformal.mjs';
import {
  cordScaleProbabilities, extractTop1Features, predictTop1Cord, scoreExampleCandidates,
} from './calibrate.mjs';
import { fitCordAlphaT, fitPlattMarginLogistic, recalibrateRecentBlock } from './cord-calibrate.mjs';
import { groupCommitViews, temporalViews } from './learning-views.mjs';

/** The CORD top-1 calibrator `rows` (out-of-fold rows of earlier commits) would have produced. */
function fitCordOn(rows) {
  const recalibrated = recalibrateRecentBlock(rows, fitPlattMarginLogistic(rows, { l2: null }));
  const alphaRows = recalibrated.recentRows?.length >= 12 ? recalibrated.recentRows : rows;
  return { weights: recalibrated.weights, alphaT: fitCordAlphaT(alphaRows, recalibrated.weights) };
}

function viewsFor(examples, pav, cord) {
  return examples.map((ex) => {
    const sorted = scoreExampleCandidates(ex, pav);
    const top1 = predictTop1Cord(cord?.weights, extractTop1Features(sorted));
    const probs = cordScaleProbabilities(sorted.map((s) => s.score), top1, cord?.alphaT ?? 1);
    return {
      sha: ex.sha,
      positives: ex.positives,
      candidates: sorted.map((s, i) => ({ path: s.path, prob: probs[i], label: s.label })),
    };
  });
}

/**
 * The calibrated probability of every candidate of every commit after the first training fold, each
 * from a model fitted only on commits before the fold it sits in: the PAV curves of the fold's own
 * out-of-fold fit and a CORD calibrator fitted on the out-of-fold rows of the folds before it. The
 * holdout is predicted by the stored calibration, which no holdout commit informed. `folds` is what
 * `fitChannelCalibration` collected (`causal`) and `rolling` the per-fold examples it paired with them.
 */
export function causalPooledViews({ folds, rolling, holdout, calibration }) {
  const withPav = folds.filter((fold) => fold.pav);
  const pooled = [];
  for (const [k, entry] of rolling.entries()) {
    const earlier = folds.filter((fold) => fold.fold < withPav[k].fold).flatMap((fold) => fold.rows);
    if (groupCommitViews(earlier).length < CONFIDENCE_GATE.minGroup) continue;
    pooled.push(...viewsFor(entry.examples, withPav[k].pav, fitCordOn(earlier)));
  }
  pooled.push(...viewsFor(temporalViews(holdout).flat(), calibration, calibration.cord));
  return pooled;
}
