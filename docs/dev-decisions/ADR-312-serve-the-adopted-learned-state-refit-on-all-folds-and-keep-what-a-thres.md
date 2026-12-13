---
simt-affects: ["src/index/served-refit.mjs", "src/index/ranker.mjs", "src/index/cord-calibrate.mjs", "src/index/calibrate.mjs", "src/index/training.mjs"]
simt-supersedes: []
---
# ADR-312 — Serve the adopted learned state refit on all folds, and keep what a threshold was measured on

Status: accepted · 2026-12-13

## Context

Every adoption and evidence decision is made on models fitted on the training folds and judged on
the holdout (dev:ADR-308, dev:ADR-311). The holdout is the newest 30% of the selected commits, so
a model served as it was judged never learns from them: on a repository of this one's history the
newest 90 commits inform no served state. Review 0006 (RV14) also found two defects in the CORD
recent-block recalibration that dev:ADR-294 ruling 2 governs:

- **The shrinkage was a step.** The prior weight of the recent block was `4R` (R is the block's
  own weight) up to a squared drift `z²` of 4 and `R / (1 + (z² - 3)²)` above it, `R / 2` at the
  step and under `R / 1000` by `z² = 40`.
- **Drift was measured in-sample.** The base model had been fitted on the recent fold, so it had
  absorbed the drift it was asked to detect. On a fixture whose hit rate falls from 0.86 to 0.36
  the held-out `z²` is 66.6; the in-sample measure of the same rows is smaller.

A non-finite probability had a third, quiet effect: `clampProb(NaN)` returned NaN, and an ECE that
dropped the row still counted its weight.

The served components feed one another, and a refit is only sound where it does not break a
measurement. In `fitModeLearning` (`src/index/ranker.mjs`):

| Component | Fitted on | Judged on | Reads another served component |
| --- | --- | --- | --- |
| PAV curves, CORD weights, `alphaT` | training folds | holdout and rolling folds (adoption); pooled causal predictions (confidence) | none |
| GAM ranker | training folds | rolling folds and holdout, at the adopted `eta` | none: its base score is the stage-1 score stored on each example, and `fitMonotoneGam` ignores its calibration argument |
| v5 family weights | training folds (the empirical corner) | holdout, one weighting out of ten | none |
| Conformal threshold `tau` | the earlier half of the pooled causal predictions | the later half | the calibration: `tau` applies to the probabilities its PAV curves and CORD calibrator produce |

## Ruling

1. **Shrink the recent block continuously.** The prior weight is `4R · B`, with `B = 1` while
   `z² ≤ 4` and `B = (4 / z²)²` beyond (`recentPriorShare`).
   - **Within noise.** Up to two standard errors of drift the prior stays whole, as the old step
     kept it.
   - **The edge.** At `z² = 4` the curve is continuous, where the step dropped from `4R` to `R / 2`.
   - **Real drift.** It equals `R` at `z² = 8`, and it falls as fast as the step's `1 / (1 + (z² - 3)²)`
     beyond.
   - **On the regime-shift fixture** (`test/index-cord-calib.test.mjs`, `z² = 66.5`, R = 72), the
     prior is 1.04 and the served holdout top-1 ECE is 0.036, against the 0.040 bar.

2. **Measure the drift on a model that never saw the recent fold.** The predictions whose mean is
   compared with the recent hit rate come from a Platt-margin fit on the earlier commits only. The
   recalibrated weights are still centred on the base fit passed in. The measure is recorded as
   `driftZ2` in the recalibration metadata.

3. **A probability that is not a finite number is an error.** `clampProb` throws
   `NonFiniteProbabilityError` for NaN, ±Infinity and anything that is not a number. It is the
   boundary every probability crosses (`sigmoid`, `logit`, ECE and the objectives).

4. **Refit what was adopted on every fold, where no measurement is tied to its fit.**
   After every adoption and evidence decision, on the causal fits, the holdout joins the training
   folds as one newer fold (`allFoldsExamples`) and:
   - the **GAM ranker** is refit when it was adopted, with the same rounds, learning rate and L2,
     and is served at the adopted `eta`;
   - the **calibration** (PAV curves, CORD weights, `alphaT`) is refit when it was adopted **and
     confidence is not served** (`conformalActive` false);
   - the **family weights** are not refit: the adopted weighting is one of ten fixed corners
     confirmed on the holdout, and refitting the empirical corner on the holdout it was confirmed
     on would drop the confirmation.
   A refit model carries `fittedOn: 'all-folds'`; the calibration keeps the causal `metrics`. The
   adoption verdicts, the conformal state and the evidence statistics are the causal ones, as
   dev:ADR-311 ruling 3 requires of `tau`. `fitModeLearning` returns the causal fits as `causal`.
   `LEARNING_VERSION` is 5: stored state refits once.

5. **Why serving a refit with the causal evidence is sound, and where it is not.** The ranker
   adoption is evidence about a procedure (the gain of a fit on the earlier folds over the later
   ones at `eta`), and the refit repeats that procedure on more commits with fixed hyperparameters.
   It reads no other served model, so nothing measured against its causal fit is invalidated. The
   guarantee is not exact: the refit is a different fit, and its `eta` was chosen for the causal
   one. The residual is bounded by the same function share (dev:ADR-309) that bounds any fit.
   The calibration is the model `tau` was measured on. A refit has no held-out commits, so a
   threshold served with it would carry no coverage evidence; where confidence is served, the
   calibration therefore stays the causal fit, and the newest fold informs the ranker only.

## Consequences

- An adopted ranker is served fitted on 100% of the selected commits rather than 70%. Where
  confidence is not served and calibration is adopted, calibration is too. No verdict changes.
- A base with confidence served has a calibration that does not learn from its newest 90
  commits. This is the price of a threshold with evidence.
- Indexing fits at most two more models per mode on a cold fit and none when state is reused.
- Reading `fittedOn` tells whether a stored model saw the holdout.
- Stored learned state at version 4 refits on the next index.
- **Measured on the internal panel** with a cold rebuild, against the state before this record:
  - the gates and severe-loss counts are unchanged in both modes;
  - seven real tasks moved, for a net gain;
  - adoption is unchanged except one confidence base per mode.

## Rejected

- **Refit the whole chain and keep the measured `tau`.** A threshold measured on one set of
  probabilities applied to another has no coverage statement; the evidence of dev:ADR-311 would
  describe a model that is not served.
- **Refit `tau` on all folds.** No commit is held out, so there is nothing to measure coverage on.
- **Refit the ranker only after re-judging it on the joined folds.** There is no commit left that
  the refit has not seen; the verdict would be in-sample.
- **`B = min(1, k / z²)`, as the review proposed.** It falls only as `1 / z²`, so no `k` keeps the
  prior whole within noise and also sheds it under a large shift.
  - **`k = 4` keeps the prior whole to two standard errors.** But it keeps `R / 4` at `z² = 66`,
    and the served top-1 ECE on the regime-shift fixture is 0.049 against the 0.040 bar.
  - **`k = 1` gives 0.060 there.**
  - **`k = 0.5` passes, at 0.037.** But it halves the prior at one standard error of drift. With no
    drift, the drift statistic passes 0.5 about half the time, so the prior would be shed on
    repositories that have not drifted.
- **Leave drift in-sample.** The step it feeds is gone, but the measure would still shrink toward
  the model that absorbed the drift.
- **Refit the family weights.** See ruling 4.
