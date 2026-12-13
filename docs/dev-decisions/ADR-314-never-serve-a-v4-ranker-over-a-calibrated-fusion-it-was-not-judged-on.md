---
simt-affects: ["src/index/served-refit.mjs", "src/index/ranker.mjs"]
simt-supersedes: []
---
# ADR-314 — Never serve a v4 ranker over a calibrated fusion it was not judged on

Status: accepted · 2026-12-13

## Context

The GAM ranker is fitted on each candidate's stage-1 score. `buildTrainingExamples` sets
`baseScore` from the stage-1 fusion, and the adoption guard judges the ranker's reordering of that
list. `evaluateGamAdoption` receives the calibration but does not read it.

In v4, `rankMapV2` replaces the stage-1 fusion with the calibrated fusion once calibration is
adopted. `applyGamRanker` then reads the calibrated list's scores as the base. The ranker's margin
feature and its Δ_max are both computed from those scores, so the ranker would reorder a list on
another scale than the one it was judged on. That order has no evidence behind it, which is the
failure RV09 removed for the guard.

v5 fuses by phase and never swaps the calibrated list in, so it is unaffected.

On the internal panel (review 0006, RV42), v4 adopts calibration on 2 of 288 bases and refuses
the ranker on both. The defect is latent: it would decide what is served on any base where both
adopt.

## Ruling

1. **Refuse the combination.** In v4, when calibration is adopted, the ranker is not served,
   whatever its guard concluded. `servedRankerAdoption` (`src/index/served-refit.mjs`) records
   the refusal:
   - `adopted: 0` and `eta: 0`;
   - `reason: 'calibrated-base-unjudged'`;
   - the guard's own statistics, kept, with the judged η as `judgedEta`.
2. **Decide it when the state is fitted, not when a query is served.** The refusal is part of the
   stored adoption state, so the receipt, the explanation and the served order all agree. A
   refused ranker is not refit on all folds (dev:ADR-312), because nothing serves it.
3. **Refit stored state.** `LEARNING_VERSION` is 6, so stored state written before this record
   refits on the next index.

## Consequences

- No ranker is served over an order its guard did not judge.
- A repository that adopts v4 calibration gives up its v4 ranker until a ranker is fitted and
  judged over the calibrated fusion. On today's panel that is no base.
- v5 is unchanged.

## Rejected

- **Fit and judge the v4 ranker over the calibrated fusion.** Every training view would need the
  calibrated fusion, computed from a calibration fitted causally for each fold. That is a second
  training path for a combination no panel base reaches. Revisit if v4 calibration adoption becomes
  common.
- **Skip the ranker when a query is served.** The stored state would still say the ranker was
  adopted, and the receipt and `--explain` would report an order that is never served.
- **Serve the ranker over the stage-1 scores beside the calibrated order.** It would reorder
  candidates by margins taken from a list the user never sees. It also mixes two fusions in one
  ranking, which no guard judged either.
