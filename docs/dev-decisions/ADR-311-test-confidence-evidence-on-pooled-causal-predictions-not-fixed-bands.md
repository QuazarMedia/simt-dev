---
simt-affects: ["src/brief/conformal.mjs", "src/index/cord-calibrate.mjs", "src/index/confidence-evidence.mjs", "src/index/causal-pool.mjs", "src/index/calibrate.mjs", "src/index/ranker.mjs", "src/index/training.mjs", "scripts/qualify-receipt.mjs"]
simt-supersedes: [{ adr: "ADR-294", ruling: 3, source: "dev", digest: "sha256:8e58395996645452367ff4225fd7557af23c44f7026fefc8538a6b3dabdd049e" }]
---
# ADR-311 — Test confidence evidence on pooled causal predictions, not fixed bands

Status: accepted · 2026-12-13 · supersedes dev:ADR-294 ruling 3

## Context

Confidence, the split-conformal prediction set that switches a brief to `deep`, `balanced` or
`breadth`, is served only when the stored conformal state carries evidence. dev:ADR-294 ruling 3
set that evidence as fixed bands on a holdout of about 90 commits: candidate ECE at most 0.025,
top-1 ECE at most 0.040 and coverage in 0.88 to 0.94, the threshold fitted on half the holdout
and its coverage measured on the other half. Review 0006 (RV13) found that no model can pass
them at that size:

- **Binning noise alone breaks the top-1 limit.** Ten equal-width bins on 90 commits give an ECE
  of about 0.094 for a model that is perfectly calibrated. It passes 0.040 in 1.8% of trials.
- **Coverage is a coin toss at 45 and 45.** A split-conformal threshold fitted on 45 commits has
  a coverage that varies by 0.063 (one standard error) before the 45 evaluation commits add their
  own noise, so a perfect fit lands in 0.88 to 0.94 about 42% of the time.
- **Together they pass under 1% of the time.** On the 288-base internal panel rebuilt at the
  reviewed baseline, confidence was active on 0 of 288 bases: `top1-ece` on 121,
  `coverage-out-of-band + top1-ece` on 161, `coverage-out-of-band` on 4 and all three on 2. A
  typical refused base had top-1 ECE 0.0946, candidate ECE 0.0042 and coverage 0.922 at 45 commits.

The commits a learner sees are not only the holdout. The calibration already fits each of the
four training folds after the first on the folds before it (dev:ADR-308 ruling 1), which pooled
with the holdout is 258 commits on a repository of this one's history (four folds of 42 and 90).
What was missing was a test that a calibrated model passes and a miscalibrated one does not.

## Ruling

1. **Pool the causal out-of-fold predictions.** The sample is the training folds after the first
   and the holdout. A commit in fold `f` is predicted by the PAV curves of the fit on the folds
   before `f` and a CORD calibrator fitted (Platt-margin fit, recent-block recalibration, `alphaT`)
   on the out-of-fold rows of the folds before `f`. The holdout is predicted by the stored
   calibration, which no holdout commit informed. No prediction is made by a model that saw its
   own commit or a later one; `test/confidence-evidence.test.mjs` flips the labels of every commit
   from the fourth fold on and shows every earlier prediction unchanged. A commit is one unit in
   each test, whatever its number of views (dev:ADR-294 ruling 1). A fold with fewer than ten
   commits of out-of-fold rows before it is skipped (`src/index/causal-pool.mjs`).

2. **Test top-1 calibration by resampling, and candidate calibration by size.**
   - *Top-1.* The statistic is the equal-mass ECE: rows ordered by probability, cut into bins of
     equal weight. Its null distribution is the same statistic with every outcome redrawn as
     Bernoulli(p) over the same bins (consistency resampling, Brocker and Smith), 1,000 draws from
     the seeded generator `createRng` (`src/measure/stats.mjs`). The test reports the observed
     ECE, the mean of the resampled ECE (the bias binning adds to a calibrated model), their
     difference (the debiased ECE) and the share of resamples at least as large (the p-value). It
     passes when the p-value is at least 0.05 and the debiased ECE is at most 0.040 (dev:ADR-294's
     limit, now on a bias-free estimate). One row per commit (the mean top-1 probability and hit
     over its views), `round(commits / 40)` bins from 3 to 10. About 258 rows: the test cannot
     detect a deviation smaller than noise, which is what a gate needs.
   - *Candidates.* The same equal-mass debiased ECE (10 bins, every candidate of every view, each
     view weighing one over its commit's views), but passing is a statement about size: the
     one-sided 95% **upper bound** on the debiased ECE must be at most **0.02**. The bound is the
     debiased estimate plus the distance from the mean to the 95th percentile of the ECE over
     1,000 resamples of whole commits (seeded `createRng`), so labels that move together within a
     commit are not counted as independent; the bias is the mean ECE of 200 outcomes redrawn from
     `p`, measured once. A candidate p-value is not used (see Rejected).
   - *Why 0.02.* The 0.025 of dev:ADR-294 left a model 0.05 too high (candidate ECE 0.029, as the
     clip at zero halves the shift of small probabilities) passing 39% to 54% of the time at 258
     commits, below the bar; 0.02 fails it 83% to 91% (ruling 5). 0.015 would fail a calibrated
     model 27% of the time at 90 commits and most v5 panel bases, whose debiased candidate ECE has
     median 0.0099 and maximum 0.0167.

3. **Test coverage against the interval a split fit of that size has.** The threshold is fitted on
   the earlier half of the pooled commits and its coverage measured on the later half, whole
   commits, as before but causally and on 129 and 129 commits where it was 45 and 45. Its coverage
   given the fit is Beta(k, n + 1 - k) with `k = ceil((n + 1)(1 - alpha))` and the evaluation adds
   binomial noise, so the standard error is `sqrt(alpha (1 - alpha) (1 / m + 1 / (n + 2)))`, 0.0372
   at 129 and 129. The test passes when the two-sided 95% interval around the measured coverage
   contains `k / (n + 1)`. At 45 and 45 the interval is 0.123 either side, which is the reason the
   fixed window could not hold. The threshold served is the one that was measured, fitted on the
   earlier half; the evidence is about that threshold and no other.

4. **A floor of 210 pooled commits and 10 on each side of the split.** Below the floor the gate
   records `insufficient-commits` and the state still carries the threshold and coverage it fitted,
   so a receipt can show them. With the candidate bound at 0.02 a model 0.05 too high fails 76%,
   80%, 86% and 91% of the time at 120, 150, 180 and 210 commits with independent labels (70%, 73%,
   79% and 82% with shock 0.5; 200 series), so 210 is the smallest size tried at which ruling 5's
   bar holds for both. A repository that pools fewer commits does
   not get confidence. Every panel base pools 258.

5. **The bar, by simulation (`test/confidence-sim.mjs`).** A calibrated model passes the joint
   gate at least 80% of the time at the pooled size; a model off by 0.05 fails at least 80% of the
   time. The simulated model has a Beta(4, 2.2) top-1 probability (mean 0.65, the prior hit rate
   of the typical refused base) and eleven further candidates whose probabilities fall away from it
   in logit steps of 2 or more; every label is drawn from the true chance. "Too high" is a true
   chance of `p - 0.05`, "too low" `p + 0.05`, both clipped to 0.001 to 0.999, and "overconfident"
   a true logit of 0.6 times the stated one. "Shock" adds to the logit of every candidate of a
   commit one normal draw of that spread, so a commit's labels move together. 1,000 series each
   (`CONFIDENCE_SIM_SERIES`); pass rates of the joint gate:

   | Model (true ECE: top-1 / candidates) | Old gate, 90 | Old gate, 258 | New, 210 | New, 258 | New, 258, shock 0.5 | New, 258, shock 1.0 |
   | --- | --- | --- | --- | --- | --- | --- |
   | Calibrated (0 / 0) | 0.0% | 5.7% | 90.8% | 94.0% | 90.6% | 59.6% |
   | Probabilities 0.05 too high (0.050 / 0.029) | 0.0% | 0.4% | 12.3% | 9.0% | 17.4% | 32.9% |
   | Probabilities 0.05 too low (0.050 / 0.050) | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |
   | Overconfident, logit slope 0.6 (0.066 / 0.069) | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% | 0.0% |

   At 210 with shock 0.5: calibrated 90.4%, too high 19.5%. The old gate at 90 is the holdout
   alone (45 and 45); at 258 it is the same bands on the pooled views.

   A shock of 0.5 (commit-level odds off by about a third either way) keeps the bar. A shock of
   1.0 does not: a calibrated model passes 59.6%. That model is not calibrated per commit (its
   odds are wrong by a factor of 2.7 either way), so the gate is right to doubt it, but the bar is
   claimed to a shock of 0.5 and not beyond.

   What fails a miscalibrated model is the candidate bound. The top-1 test alone, one probability
   per commit, cannot: with one candidate per commit the gate passes a model 0.05 too high 66% and
   one 0.05 too low 74% of the time at 258 commits. A mean shift of 0.05 over 258 hit rates of
   about 0.65 is 1.7 standard errors (0.030), so no test passing a calibrated model 90% of the
   time can fail it 80% of the time; it would take about 410 commits. The gate relies on the
   candidate rows of each commit; with three per commit the model 0.05 too high fails only 67%
   of the time at 258 commits. The stage-1 pools training builds hold up to 120.

6. **Stored state is judged by its version.** `CONFORMAL_EVIDENCE_VERSION` is 4. A version-4 state
   records `evidence` (`pass`, `reasons`, `commits`, `coverage`, `top1` with its p-value, `candidates`
   with its upper bound, each with its statistics), `top1Ece` and `candidateEce` (the debiased values) and `empirical`; it is
   served only when `conformalEvidenceFailures` re-derives a pass from those statistics against
   the current `CONFIDENCE_GATE`, so a state that claims a pass it does not show is refused.
   A **version-3** state keeps dev:ADR-294's fixed bands (candidate ECE 0.025, top-1 ECE 0.040,
   coverage 0.88 to 0.94, ten commits a side): it was fitted under them and no laxer rule may read
   it, so it does not fall to the version-2 allowance of 0.05. A version-2 state keeps its
   `top1Ece <= 0.05` rule and a version-1 state its adoption rule, unchanged. `LEARNING_VERSION`
   is 4, so every stored learned state refits at the next `simt index` and the version-3 states,
   which the old gate almost never passed, are replaced by version-4 ones.

7. **A receipt shows why.** `conformalEvidenceFailures` names every failed statistic
   (`pooled-commits`, `coverage`, `top1-ece`, `candidate-ece`, `sample-count`, `empirical-total`)
   and `scripts/qualify-receipt.mjs` records them as the decision's reason, replacing the
   `coverage-out-of-band` and `evidence-bands-met` strings for a version-4 state.

## Consequences

- The first version of this record tested candidates for exact calibration (a p-value at 0.05). The
  cold rebuild of the 288-base panel adopted confidence on 0 of 288 in both modes, and the
  candidate p-value was 0.000999 on every base although the debiased candidate ECE was 0.0015 to
  0.014, inside the tolerance. With about 50,000 candidate rows a base, resampling expects an ECE
  of about 0.0007 and detects any real miscalibration however small, and it treats a commit's
  candidates as independent labels. Its top-1 test worked (p-value median 0.41 for v4, 0.56 for v5)
  and is unchanged. Coverage refused 150 v4 and 111 v5 bases (measured coverage 0.78 / 0.92 / 0.99 at
  q10 / q50 / q90) and is unchanged, as a forward-in-time result about the served threshold.
- The cold rebuild of the panel with the size test turned confidence on for 119 of 288 bases in
  v4 and 168 in v5, where the first version turned it on for none.
  - **The candidate test passed every base that pooled 258 commits.** The one base refused on
    it pooled fewer than the floor.
  - **Coverage refused the most:** 131 bases in v4 and 109 in v5 on coverage alone. Top-1
    refused 18 and 8 on its own, and both refused 19 and 2.
  - **No graded result moved.** The gates are unchanged: v4 16 of 19, v5 19 of 19 with 14
    severe-loss commits (2.97%). None of the 876 graded tasks changed its result, including the
    20 of 36 real-composite tasks on bases where v5 confidence is now on.
- Confidence turns on for a calibrated model in 91% to 94% of simulated series, at 210 to 258
  commits with independent or moderately shared labels. It stays on for a model 0.05 out in either
  direction in at most 20%.
- Every stored learned state refits at the next `simt index` (`LEARNING_VERSION` 3 to 4).
- Repositories pooling fewer than 210 commits get no confidence.
- `holdoutEce` and `holdoutTop1Ece` in the calibration metrics are unchanged; they describe the
  calibrator and no longer gate confidence.
- On the panel's synthetic fixture (103 pooled commits) confidence stays off, below the floor, so
  composite coverage is unchanged at 30 of 30.

## Rejected

- **A consistency-resampling p-value for the candidates.** It tests whether the model is exactly
  calibrated, and 50,000 rows detect a miscalibration of 0.003. It refused all 288 panel bases at
  debiased ECE 0.003 to 0.014 with p-value 0.000999. The gate needs to know that the error is
  smaller than the tolerance, so the candidate test is an upper bound on its size.
- **A wider fixed window and a looser ECE limit.** The plug-in top-1 ECE of a calibrated model at 90
  commits is about 0.094 with a spread of its own, and a model off by 0.05 moves it by less than that
  spread, so a limit loose enough for the first passes the second.
- **Plug-in equal-width ECE with a larger sample.** It reaches 63% at 600 commits for a
  calibrated model and still carries the bias; the debiased equal-mass statistic does not.
- **Fitting the threshold on all pooled commits and serving that.** It would be a better
  threshold, but the coverage measured would be of another one. The evidence is about the
  threshold served.
- **A top-1 test sized to the bar on its own.** It needs 410 to 560 commits, more than the
  258 a base pools.
- **Reading version-3 states through the version-2 branch.** It would let a state with top-1 ECE
  0.045 through, which dev:ADR-294 refused.
