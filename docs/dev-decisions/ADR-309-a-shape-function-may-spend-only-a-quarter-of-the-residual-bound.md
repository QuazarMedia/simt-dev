---
simt-affects: ["src/index/ranker.mjs", "src/index/training.mjs"]
simt-supersedes: [{ adr: "ADR-287", ruling: 1, kind: "narrowed", source: "dev", digest: "sha256:89621159d1d5899fec873d7f8b3341c49a700b044cba98218f6cabae445af778" }]
---
# ADR-309 — A shape function may spend only a quarter of the residual bound

Status: accepted · 2026-12-12 · narrows dev:ADR-287 ruling 1

## Context

dev:ADR-287 ruling 1 trains `ResLambdaGAM` as a sum of twelve shape functions whose total is clamped
to `±Δ_max`. Review 0006 (RV40) found the sum can be spent by one function. On the qualification
panel's generated fixture repository the v5 ranker is adopted (ΔMRR +0.064, η = 1) since dev:ADR-308,
and it costs four synthetic composite prompts (`composite-010`, `-015`, `-019`, `-020`) their whole
coverage: on subtask 3 of `composite-010` the gold file (base 5.89) is served below a distractor
(base 4.97), both residuals at `±0.894`.

The cause is in the fit, not in the fixture. Boosting scores training candidates through the clamped
residual, so once a pool's residual is saturated the clamped score no longer moves and the gradient
does not shrink. Measured on the fixture's v5 fit (96 training commits):

| Rounds | Largest table entry | `hyperWalk2Hop` bin 0 | Training candidates beyond `Δ_max` |
| --- | --- | --- | --- |
| 5 | 0.50 | −0.12 | 86.6% |
| 20 | 2.03 | −1.36 | 99.6% |
| 40 | 4.00 | −2.98 | 99.6% |
| 120 | 4.00 | −4.00 | 99.9% |

The ±4 entries are `projectMonotone`'s table limit, and they are reached because nothing in the
fit resists a function that separates the training positives. "No commit-walk evidence" is such a
function on this history: bins above 0 hold 44 positives against 948 negatives (4.4%), and bin 0 holds 57 positives
against 7,013 negatives (0.8%). It is real signal on
training queries, and it is a proxy: a subtask clause shares no commit text with the history, so the
gold file's walk score is 0. Support does not separate the two cases (bin 0 has the most support of
any bin), and training and serving compute the feature the same way (`test/index-training-parity.test.mjs`
and the `LF11` parity test pass), so there is no train and serve skew to fix.

## Ruling

1. **One shape function may contribute at most `0.25 · Δ_max` of a pool's residual, in either sign.**
   The bound applies to each function's table entry for the candidate's bin, in the pool's own
   `Δ_max`, before the twelve are summed and clamped to `±Δ_max` as in dev:ADR-287. At least four
   functions must agree to spend the whole bound, and no feature's absence can, alone, move a
   candidate by more than half of it relative to a candidate that has the feature.
   `GAM_FUNCTION_SHARE` in `src/index/ranker.mjs` holds the constant.

2. **Training applies the same bound the server does.** `fitMonotoneGam` scores each candidate with
   the bounded contributions, so the lambda weights and the fit see what is served. Tables still
   store the learned entry; `scoreGamCandidate` reports it as `value` and the bounded amount as
   `applied`.

3. **The constant is 0.25.** Measured on the fixture (`full-v5` composite grading, 30 tasks, and the
   fixture's ranker adoption for v4 and v5):

   | Share | Composite coverage below 1 | v4 ΔMRR (lower bound) | v5 ΔMRR (lower bound) |
   | --- | --- | --- | --- |
   | none (dev:ADR-287) | 4 tasks | 0.167 (0.084) | 0.064 (0.020) |
   | 1 | 4 tasks | 0.207 (0.113) | 0.020 (0.006) |
   | 0.5 | 4 tasks | 0.207 (0.113) | 0.057 (0.014) |
   | **0.25** | **none** | **0.207 (0.113)** | **0.055 (0.011)** |
   | 0.125 | none | 0.145 (0.068) | not adopted |

   0.25 is the largest of the shares tried that restores the four tasks, and the largest at which
   the v5 ranker is still adopted. It keeps 86% of the unbounded v5 gain and raises v4.

   The share was chosen on the four tasks the internal panel's composite gate grades, after they
   had been seen. That gate therefore cannot test it. The panel's real-base strata, which played
   no part in the choice, and RV26's fresh sealed panel can.

4. **A refit is required.** `LEARNING_VERSION` rises to 3, so every stored ranker is refitted under
   the bound at the next index, not served with ±4 tables clipped after the fact.

## Consequences

- The residual a single absent or present feature can add to a candidate is at most a quarter of
  `Δ_max`, so a pair separated by a larger base gap cannot be reordered by one function. A pair of
  files decided by one strong feature moves less than it did; several agreeing features move it as
  before.
- On a cold index of this repository, no learned state is adopted before or after; the ranker's
  lower bound of ΔMRR rises from −0.0075 to −0.0001 (v4) and from −0.0070 to −0.0060 (v5), so RV10's
  finding that every learned state here has a negative mean ΔMRR is unchanged.
- The fit is unchanged in what drives it: a function that separates the training positives still
  runs its table entries to the ±4 limit. The bound makes that harmless rather than impossible,
  since each served contribution saturates at `±0.25 · Δ_max`, but table magnitudes beyond the
  bound carry no further meaning.
- Hand-built models in tests that rely on one function to carry the whole lift now spread it over
  four (`test/index-ranker.test.mjs`, `test/index-res-lambda-gam.test.mjs`).
- Explain output's `gamContribs` entries gain an `applied` field next to `value`.

## Rejected

- **A lower table limit than ±4.** A fixed limit of 0.25 passes the composite tasks and keeps v5 ΔMRR
  at 0.064, but 0.35 fails two tasks and 0.5 and 1 fail four, so the result depends on where a score
  scale happens to fall; `Δ_max` scales with each pool's spread and a fixed limit does not.
- **Shrinking an entry by its support.** The entry that did the harm is the best supported one.
- **Pinning the "absent" bin to zero.** It names a feature and a bin where the defect is a property
  of every function, and the other functions saturate the same way (`bm25fVsHistBalance`,
  `churnNormalizedRecency`).
- **A train and serve fix for `hyperWalk2Hop`.** There is no skew: both sides use one extraction
  (`LF11` parity test, `test/index-training-parity.test.mjs`).
