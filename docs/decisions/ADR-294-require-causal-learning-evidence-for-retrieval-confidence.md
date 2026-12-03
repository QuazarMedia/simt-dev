---
simt-affects: ["src/index/calibrate.mjs", "src/index/cord-calibrate.mjs", "src/index/ranker.mjs", "src/index/ranker-guard.mjs", "src/brief/conformal.mjs"]
simt-supersedes: [{ adr: "ADR-290", ruling: 4, kind: "superseded", digest: "sha256:3b31a9e0c7932deff9c172bb4ff8aeea2a068a355a7b15556bd981dd0a05ccea" }]
---
# ADR-294 — Require causal learning evidence for retrieval confidence

Status: accepted · 2026-12-03

## Context

Training folds used later folds to fit calibration and file precision priors. Subject and body views also entered some tests as independent observations. The eight-base replay with those defects corrected still missed the historical top-1 calibration target for both modes on both corpora. [Historical evidence](../research/evidence/0016-s04-historical-calibration.md)

## Ruling

1. **Fit and assess learning on whole commits in chronological order.** Learn out-of-fold channel curves and precision priors from preceding folds. Select PAV shrinkage inside the training window. Weight or resample each commit once across its recorded views. Use commit-level paired tests for ranker acceptance and allocate the confidence-test tail across the nonzero residual tiers.

2. **Fit CORD with smooth recent-block shrinkage and preserve rank order.** Use preceding commit groups for the prior and increase the influence of the recent block as evidence of drift increases.

3. **Enable confidence on new state only with independent coverage evidence.** Fit the conformal threshold and measure its coverage on disjoint commit groups. Require at least ten commits in each group, candidate ECE at most 0.025, top-1 ECE at most 0.040 and coverage in the range 0.88–0.94. Use ordinary brief packing when this evidence is inadequate. Legacy state follows its existing reader until reindexing refits it.

## Consequences

- v4 and v5 remain opt-in under ADR-291. Q04 in Plan 0016 retains historical qualification as a prerequisite for the paired dense study and final requalification.
