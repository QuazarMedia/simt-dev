---
simt-affects: ["src/index/adoption-guard.mjs", "src/index/calibrate.mjs", "src/index/calibration-adoption.mjs", "src/index/ranker-guard.mjs"]
simt-supersedes: [{ adr: "ADR-275", ruling: 3, source: "dev", digest: "sha256:0814278bd10da1384a8c11672a79b3ccadf41cca54c1c1bf6d9e007abc0b521b" }, { adr: "ADR-294", ruling: 1, kind: "narrowed", source: "dev", digest: "sha256:8e58395996645452367ff4225fd7557af23c44f7026fefc8538a6b3dabdd049e" }]
---
# ADR-308 — Adoption guards have the power to accept real gains

Status: accepted · 2026-12-11 · supersedes dev:ADR-275 ruling 3 · narrows dev:ADR-294 ruling 1

## Context

Learned per-repository state (v4 and v5 calibration, the ranker, v5 family weights) is fitted at
index time and served only when held-out guards pass. dev:ADR-275 ruling 3 required
`LB95(ΔMRR) > 0` with at most 2% severe regressions; dev:ADR-294 ruling 1 added a commit-level
test whose tail is divided across the residual tiers. Review 0006 (RV10) found that the guards
almost never pass, even for a real gain:

- **One test cannot be passed.** Calibration needed `deltaR10Lower95 >= 0`. At a true Recall@10
  change of zero that is a 2.5% test, so calibration adopted on 0 of 287 bases although its MRR
  lower bound was positive on 190.
- **The sample is too small.** The holdout is about 90 commits. The severe-loss budget of 1.5%
  allowed one commit, and the tail `0.025 / (2 × 5)` for ten tests left the ranker 15% power at a
  gain of 0.04.
- **It tested what it did not need to.** Calibration was adopted for being no worse in MRR and
  R@10, so noise with no effect was adopted every time the order did not change.

On a cold `simt index` of this repository the guards see 258 commits once the training folds are
pooled with the holdout, 25% of them moved by a learned state, with a spread of 0.07 to 0.09 in
reciprocal rank and 0.024 (ranker) to 0.085 (calibration) in Recall@10. Every learned state here
has a negative mean ΔMRR, so none is adopted, which is the correct answer for this history. The
same index is what the simulation below resamples (`MOVED` in `test/adoption-sim.mjs`).

## Ruling

1. **Judge the state on pooled rolling-origin folds and the holdout.** The training commits fall
   in five chronological folds. For each fold `f` after the first, a fit on the folds before `f`
   is judged on `f`, whole commits only (dev:ADR-294 ruling 1). Those per-commit changes, pooled
   with the holdout's under the fit that is stored, are the sample: 258 commits where the
   holdout alone gave 90. Calibration reuses the out-of-fold fits it already makes. The
   ranker adds four fits, on 20, 40, 60 and 80% of the training commits. Nothing a fit has
   seen is later than what it is judged on, and a commit is never fit and judged by one model.
   The five folds are the out-of-fold blocks training already assigns (`OOF_FOLD_COUNT` in
   `src/index/training.mjs`), so no fold is added.

2. **Correct the shrinkage arms for testing all of them, and adopt the largest that passes.**
   Every arm is tested: MRR superiority (`lower(ΔMRR) > 0`) and Recall@10 non-inferiority
   (`lower(ΔR@10) >= -0.025`), each at a one-sided level of α / k with α = 0.025 and k the
   number of arms (Bonferroni; k = 5 for the ranker, 1 for calibration, which is unchanged).
   Each arm then passes noise at most α / k of the time and the family at most α. The largest
   arm that passes both tests and is eligible (ruling 3) is adopted. Holm was not used: with
   the arms this correlated it would add little, and the ranker's power is already 100% in the
   simulation below.

3. **Severe losses and v3 are an eligibility screen on a passing arm.** An arm is eligible
   when the one-sided 95% upper bound of the per-commit share of views that lose 0.25
   reciprocal rank is at most 0.03 (dev:ADR-307's cap) and its MRR is not worse than v3 by more
   than 0.005 at the lower bound. The screen only chooses among arms that passed their own
   corrected tests, so it cannot add a false adoption: each arm's pass is already bounded.
   A gaining arm that loses too many commits steps down to a smaller one. (Screening before
   testing is the rule that adopted noise for 4 of 40 series; here the order is the other way.)

4. **The R@10 margin is 0.025.** It is the smallest of 0.020, 0.025 and 0.030 at which the guard
   keeps 80% power for calibration, whose Recall@10 spread is the wider (0.085). At 0.020
   power is 79.2% and at 0.025 it is 81.7% (3,000 series, 1% severe-loss rate); 0.030 adds about
   one point more (600 series). It sits inside dev:ADR-306's 0.010 to 0.050 range.

5. **The bootstrap draws 10,000 resamples of commits** from the shared seeded generator
   (`createRng` in `src/measure/stats.mjs`, seed `0x51a70007`), the same draws for every
   column, so that a series gives the same decision and the same stored bytes. The one-sided
   2.5th percentile bounds a gain and the 95th bounds the severe share. The resampled
   indices depend only on the number of commits, so a repeated size reuses them.

6. **Figures.** Simulated from the moved-commit spread this repository's index shows, at 258
   commits and 3,000 series; a real gain has a true ΔMRR of 0.04, no change in Recall@10 on
   average, and a severe-loss rate of 1% (a third of the cap) or 0.5%:

   | Guard | Power at 1% severe | Power at 0.5% severe | Noise adopted | Noise adopted, no severe losses |
   | --- | --- | --- | --- | --- |
   | New, calibration spread | 82.2% | 97.4% | 1.3% | 2.8% |
   | New, ranker spread | 82.4% | 97.6% | 1.3% | 2.8% |
   | Old calibration (90 commits) | 2.3% | 3.1% | 0.1% | 0.4% |
   | Old ranker (90 commits) | 37.4% | 47.0% | 0.5% | 0.4% |

   The five ranker arms, 1,000 series each (`test/adoption-sim.mjs`; the over-correcting
   ranker gains `η(1 − 1.07η)` per helped commit, so η = 1 loses 0.010 on average, η = 0.5 gains
   0.035 and η = 0.25 gains 0.028):

   | Scenario | Fixed sequence, largest η first | Corrected arms (this ruling) |
   | --- | --- | --- |
   | (a) real gain 0.04, ranker spread | 100% | 100% |
   | (b) over-correcting ranker | 0.0% | 100% |
   | (c) noise | 2.5% | 0.7% |
   | (c) noise, no severe losses | 2.6% | 0.5% |

   Power is limited by the severe-loss bound, not by the gain: a true severe share of 1% leaves
   an upper bound under 3% for about 83% of series at 258 commits. The last column removes
   the severe-loss bound, so only the two gain tests protect; its 2.8% is the percentile
   bootstrap on 258 commits, three quarters of them unmoved. Its size is 2.8% ± 0.3% against a
   2.5% target, a little over. It is accepted because the severe-loss bound is part of the guard
   and no real learned state is free of severe losses (the realistic-noise column is 1.3%),
   and because tightening the gain tests would give up power that the severe bound already
   limits. `test/adoption-power.test.mjs` asserts at most 3.0% on 3,000 seeded series.

   On the real learners with headroom noise (gold ranks at random, 300 series, v5):
   calibration adopted 0 against 300 for the old guard, the ranker 4 against 13, and family
   weights 3 against 7 (1.0%, the old 2.3%). Family weights are still confirmed on the holdout
   alone, so rule 7 shares the level.

7. **Family weights are confirmed at α / 10.** `tuneFamilyWeights` compares ten weightings
   (two mixes of five corners) and confirms one on the 90-commit holdout. At the full level
   12 of 300 noise series were adopted (4.0%). The tail is divided by the number of
   weightings compared, 0.0025; dividing by 2 gave 6 of 300 and by 10 gave 3 of 300. Where
   a strong signal exists (every commit has a history channel that places gold first and a
   lexical trap) all 60 of 60 series are adopted at every divisor, and a partial signal
   adopted 21 of 60 at every divisor, so the correction cost no measured power. Weak mixes
   (history signal in 10 to 40% of commits) were adopted in under 6% of series at every
   divisor, which is how little the candidate weightings move the order, not the guard. RV11
   replaces this correction when it selects on an inner fold.

## Consequences

- A calibration is adopted only for a measured gain. The old guard adopted any calibration that
  left the order unchanged, so on unchanged-order histories `adopted` falls from 1 to 0.
- The ranker's and calibration's adoption records gain `evaluatedCommits`, `severeDropUpper95`
  and, on a failure, `failedTest`. `holdoutCount` still counts the holdout alone. The records no
  longer carry `gainTail` or the adjusted bounds.
- The ranker's fitting work triples: the full fit plus four on 20 to 80% of the commits. On a
  cold `simt index` of this repository the fitting step goes from 6.8 s to 15.6 s, and the
  whole run from 60.7 s to 65.2 s. It runs only when
  history changes by 25 commits, and the training sample is capped at 300 commits, so it does
  not grow with the repository: the warm 50k `index-full` of dev:ADR-291 does not refit.
- `evaluateCalibrationAdoption` moves to `src/index/calibration-adoption.mjs`, which takes
  `calibrate.mjs` below its warning size.
- v5 family weights use the same decision on the holdout alone at the corrected level of
  rule 7: 1.0% of noise series adopted them against 2.3% before. RV11 moves their selection to an
  inner fold and the confirmation to a pooled sample.
- The ranker adopts the largest `eta` that gains on its own corrected tests and is eligible, so a
  shrunk arm is adopted where the full-strength one over-corrects.
- `test/adoption-power.test.mjs` reproduces the figures; `ADOPTION_SIM_SERIES=3000` gives the
  table above. Nothing here has been run on the 287-base internal panel. The panel's adoption
  per mode, for RV02's report, needs that rebuild.

## Rejected

- **Keep `deltaR10Lower95 >= 0`.** At no true change it passes 2.5% of the time.
- **Divide the tail across arms and both endpoints on the holdout alone.** That was the old
  guard: a tail of 0.0025 at 90 commits left 15% power. The correction now runs across the
  arms only, on 258 commits, at 0.005.
- **Skip arms that fail a safety screen, and test the next.** It chooses an arm by a statistic
  that depends on the sign of the gain: 4 of 40 noise series were adopted.
- **Test the arms as a fixed sequence, largest `eta` first, stopping at the first failure.**
  A draft of this record ruled it. A cold rebuild of the 288-base internal panel with it
  showed that every ranker adoption was at `eta = 1` (1 of 288 for v4, 37 of 288 for v5) and
  that every rejection was the `eta = 1` arm failing MRR superiority. In 49 v4 and 78 v5 bases a
  smaller arm passed both tests and was eligible, and the sequence never tested it. Its
  assumption, that a gain at a small arm implies one at `eta = 1`, does not hold where the
  full-strength ranker over-corrects (scenario (b): 0% against 100%).
- **Test from the smallest `eta` upward.** A small arm moves few commits (the v5 ranker at
  `eta = 0.125` moved 13 of 258), so its first test has little power and the sequence rarely
  reaches the arm that gains.
- **Count the severe-loss share at the point estimate.** Three severe commits in 258 passes and
  four fail by the bound; 1.5% of 90 allowed one and the point estimate hides the other.
- **More folds.** Ten folds would pool 9 of 10 training commits instead of 4 of 5, about 20
  more commits, for more than twice the ranker fits. Power at 258 commits already meets the bar.
