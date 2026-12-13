/*
 * What is served after adoption (dev:ADR-312, dev:ADR-314). Every adoption and evidence decision is made on
 * models fitted on the training folds and judged on the holdout. The holdout is the newest
 * commits, so a model that stops there never learns from them. A component is refit on every fold
 * only when nothing served was measured against its exact fit.
 */

/** The examples with the holdout joined to the training folds as one newer fold. */
export function allFoldsExamples(examples) {
  if (!examples.some((ex) => ex.fold === 'holdout')) return null;
  const newest = examples.reduce((max, ex) => Math.max(max, ex.oofFold ?? -1), -1) + 1;
  return examples.map((ex) => (ex.fold === 'holdout' ? { ...ex, fold: 'train', oofFold: newest } : ex));
}

/**
 * Which adopted components are refit on all folds. The GAM ranker and the family weights are
 * fitted from stage-1 scores, never through the calibration. The calibration is the model the
 * conformal threshold was measured against: refitting it would serve a threshold with no
 * evidence, so it is refit only when confidence is not served.
 */
export function servedRefitPlan({ rankerAdopted, calibrationAdopted, confidenceServed }) {
  return {
    ranker: Boolean(rankerAdopted),
    calibration: Boolean(calibrationAdopted) && !confidenceServed,
  };
}

/**
 * The ranker adoption to serve. The ranker is fitted and judged on stage-1 scores, and v4 replaces
 * its stage-1 fusion with the calibrated fusion once calibration is adopted: a ranker served there
 * would reorder a list on another scale than the one the guard judged it on. v5 fuses by phase and
 * never swaps the calibrated list in. The judged statistics are kept so the refusal can be read.
 */
export function servedRankerAdoption(adoption, { mode, calibrationAdopted }) {
  if (mode !== 'v4' || !calibrationAdopted || !adoption.adopted) return adoption;
  return { ...adoption, adopted: 0, judgedEta: adoption.eta, eta: 0, reason: 'calibrated-base-unjudged' };
}

/**
 * The calibration and ranker to serve: the causal fits, each replaced by a refit on every fold
 * where `plan` says so. A refit keeps the causal calibration's metrics, which are the evidence
 * that was gathered; its own would be measured on commits it was fitted on.
 */
export function servedModels(examples, causal, plan, { fitCalibration, fitRanker }) {
  const joined = allFoldsExamples(examples);
  if (!joined) return causal;
  return {
    calibration: plan.calibration
      ? { ...fitCalibration(joined), metrics: causal.calibration.metrics, fittedOn: 'all-folds' }
      : causal.calibration,
    ranker: plan.ranker ? { ...fitRanker(joined), fittedOn: 'all-folds' } : causal.ranker,
  };
}
