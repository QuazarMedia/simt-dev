# Plan 0028, CL02: what the composite leak was worth

Run on 2026-12-25. **`+role-projection` has no proven gain over `full-v3` at the corrected base:**
+0.0067 coverage, 95% interval −0.0167 to +0.0308, over 200 tasks in six repositories. Milestone M6
of the v6 research note depends on that gain, and this run does not show it. It had none on these
tasks with the leak either (+0.0075, −0.0192 to +0.0354), so this run does not say whether the
+0.0716 that the note quotes from the sealed simt-social panel came from the leak.

- **The leak inflated every arm's coverage, `v3` included.** `full-v3` reads 0.479 at the old base
  and 0.304 at the new one.
- **It did not measurably inflate any arm's gain over `v3`.** All three paired intervals span zero.
- **`full-v4` and `full-v5` keep a gain above zero at the new base:** +0.034 and +0.070.

## What was run

- **Repositories:** simt-echo at `60c2f1d1`, simt-dev at `3ba142e6`, and the pins of plan 0027:
  httpx `e347fb5e`, hono `602ee776`, bubbletea `5fa60155`, fastify `683453c4`. simt-social was not
  used (dev:ADR-317 ruling 2).
- **Tasks:** `mineV4Corpus` with 220 held-out commits and up to 40 composites, under the rule of
  slice CL01: the base is the parent of the oldest quoted commit. The old version of each task is
  the same prompt and gold, indexed at the parent of the newest quoted commit.
- **Harness:** `scripts/qualify-retrieval.mjs` at `abecab33`, `--strata real-composite`, package
  decisions frozen at `35bca1de`, Node 26.7.0, no dense ranking. `+role-projection` is registered
  in the `v4` suite only, so each manifest ran twice: `v4` for that arm and `v5` for `full-v4` and
  `full-v5`. `full-v3` agreed between the two on every task.
- **Figure:** `minSubtaskCoverage@2048`. Intervals are 95% percentile bootstraps over commit units
  (one per task), 10,000 resamples, fixed seed, every task with equal weight. The plan was written
  before the first scoring run and was not changed.

### The tasks

| Repository | Mined | Dropped | Scored | Clauses | Leaked, old base | Leaked, new base |
| --- | --- | --- | --- | --- | --- | --- |
| simt-echo | 25 | 1 | 24 | 65 | 41 | 0 |
| simt-dev | 27 | 4 | 23 | 58 | 35 | 0 |
| httpx | 40 | 0 | 40 | 119 | 79 | 0 |
| hono | 40 | 0 | 40 | 119 | 79 | 0 |
| bubbletea | 33 | 0 | 33 | 93 | 60 | 0 |
| fastify | 40 | 0 | 40 | 119 | 79 | 0 |
| **All** | 205 | 5 | 200 | 573 | 373 | 0 |

A dropped task has a gold file that does not exist at the old base. "Leaked" means that the quoted
commit is the indexed base or an ancestor of it, checked with `git merge-base --is-ancestor`. At the
old base that is every clause after the first in every task, and no first clause.

## Pooled, 200 tasks

Mean coverage:

| Arm | Old base | New base | Old minus new (interval) |
| --- | --- | --- | --- |
| `full-v3` | 0.4792 | 0.3042 | +0.175 (+0.134 to +0.219) |
| `+role-projection` | 0.4867 | 0.3108 | +0.176 (+0.132 to +0.222) |
| `full-v4` | 0.5400 | 0.3383 | +0.202 (+0.158 to +0.247) |
| `full-v5` | 0.5446 | 0.3737 | +0.171 (+0.123 to +0.220) |

Gain over `full-v3`, and what the leak was worth to it (the paired difference of the two gains):

| Arm | Gain, old base | Gain, new base | Old gain minus new |
| --- | --- | --- | --- |
| `+role-projection` | +0.0075 (−0.0192 to +0.0354) | +0.0067 (−0.0167 to +0.0308) | +0.0008 (−0.0225 to +0.0233) |
| `full-v4` | +0.0608 (+0.0246 to +0.0992) | +0.0342 (+0.0067 to +0.0638) | +0.0267 (−0.0083 to +0.0625) |
| `full-v5` | +0.0654 (+0.0271 to +0.1050) | +0.0696 (+0.0379 to +0.1029) | −0.0042 (−0.0446 to +0.0358) |

Composite tasks share older commits, so they are not independent. A bootstrap over blocks of four
consecutive tasks gives, at the new base, −0.022 to +0.040 for `+role-projection`, +0.003 to +0.070
for `full-v4` and +0.034 to +0.111 for `full-v5`. No reading changes.

Severe losses and gains against `full-v3`, by the contract's rule (a change of 0.25 or more, counted
per commit; the cap is 3% of commits):

| Arm | Losses, old base | Losses, new base | Gains, old base | Gains, new base |
| --- | --- | --- | --- | --- |
| `+role-projection` | 8 (4.0%) | 6 (3.0%) | 10 | 7 |
| `full-v4` | 10 (5.0%) | 7 (3.5%) | 26 | 19 |
| `full-v5` | 12 (6.0%) | 3 (1.5%) | 33 | 30 |

## By repository

Gain over `full-v3`, old base then new base. These are descriptive: no correction is made for the
number of intervals.

| Repository (tasks) | `+role-projection` | `full-v4` | `full-v5` |
| --- | --- | --- | --- |
| simt-echo (24), old | +0.028 (0.000 to +0.083) | +0.094 (+0.017 to +0.188) | +0.076 (+0.010 to +0.156) |
| simt-echo, new | −0.021 (−0.063 to 0.000) | 0.000 (0.000 to 0.000) | +0.063 (+0.010 to +0.125) |
| simt-dev (23), old | −0.011 (−0.065 to +0.033) | +0.029 (−0.051 to +0.109) | −0.004 (−0.080 to +0.076) |
| simt-dev, new | +0.011 (0.000 to +0.033) | +0.022 (−0.033 to +0.087) | +0.080 (+0.011 to +0.181) |
| httpx (40), old | −0.054 (−0.138 to +0.008) | +0.085 (+0.013 to +0.173) | +0.054 (−0.042 to +0.154) |
| httpx, new | −0.035 (−0.119 to +0.044) | +0.004 (−0.079 to +0.088) | +0.083 (−0.023 to +0.190) |
| hono (40), old | +0.050 (−0.013 to +0.138) | +0.075 (0.000 to +0.175) | +0.075 (−0.013 to +0.175) |
| hono, new | +0.033 (0.000 to +0.092) | +0.067 (0.000 to +0.150) | +0.042 (0.000 to +0.108) |
| bubbletea (33), old | −0.023 (−0.083 to +0.028) | −0.015 (−0.116 to +0.081) | +0.020 (−0.068 to +0.106) |
| bubbletea, new | −0.010 (−0.035 to +0.010) | +0.046 (−0.010 to +0.106) | +0.058 (−0.010 to +0.144) |
| fastify (40), old | +0.050 (0.000 to +0.113) | +0.083 (−0.004 to +0.183) | +0.138 (+0.042 to +0.242) |
| fastify, new | +0.050 (0.000 to +0.113) | +0.050 (−0.013 to +0.125) | +0.092 (+0.029 to +0.167) |

`full-v3` coverage, old base then new base:

| simt-echo | simt-dev | httpx | hono | bubbletea | fastify |
| --- | --- | --- | --- | --- | --- |
| 0.368 → 0.163 | 0.486 → 0.272 | 0.352 → 0.215 | 0.463 → 0.275 | 0.634 → 0.442 | 0.558 → 0.413 |

## Limits

- **The two bases differ in more than the leaked commits.** The new base is an older tree, and the
  index, its history channels and its learned state are built from that tree. "Old minus new" is
  the effect of moving the base, which includes the leak and cannot be separated from it here.
- **This is not the panel the +0.0716 came from.** A different result on other repositories is not
  a measurement of that panel with the leak removed. That panel is closed to `v4` and `v5`.
- **The run can miss a small gain.** The interval for `+role-projection` reaches +0.031, so a gain
  of the contract's minimum effect, 0.03, is not ruled out.
- **The arm is `v4`'s ranking path with one lever.** M6 proposes role projection over `v3`'s ranking
  inside a mode that does not exist yet.
- **The severe-loss shares are of composite commits alone.** The contract's cap is read over a whole
  panel, every stratum together.
- **Two of the six repositories are this project's own.**
- **No multiplicity correction** over arms or repositories.
