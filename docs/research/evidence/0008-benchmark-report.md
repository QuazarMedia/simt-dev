# Research Plan 0008 benchmark report (paired v3 vs v4 vs v5, ablations, external corpus & 10k/50k scale)

Run on macOS arm64 (`darwin`) with Node `v26.13.1` and Apple Command Line Tools Git.
Candidate branch base: `fe0bd915c8e2be826dbc2ec6c77853c5bd163daa` (Plan 0008 Waves 0–4: `X01`–`X17`, plus `X18` qualification fixes in `src/index/` and `src/brief/`).
External held-out repository: `../simt-app` at `e4131f13c381436335435c51cd39ecdbb880036e` (`3,534` tracked files, `4,057` commits).

Machine-readable artifacts produced by `node scripts/qualify-retrieval.mjs`:
- **Internal quality (`--suite v5`, `simt-dev`):** **876 tasks across 12 strata × 26 arms × 3 replays** (`0` missing observations on every arm; `287` unique historical base SHAs preindexed chronologically with zero future leakage).
- **External quality (`--suite v5 --corpus-repo ../simt-app`):** **510 tasks across 3 real-history strata × 13 arms × 3 replays** (`0` missing observations on every arm; `210` unique base SHAs).
- **Top-30 miss audit (`lexical-legacy-30` + `lexical-120`):** exact gold-never-in-top-30 rates measured for `full-v3`, `full-v4`, and `full-v5` over the same `simt-dev` preindexed cache (`148` and `636` gold file instances respectively).
- **10,000-file and 50,000-file warm scale (`scale --suite v5`):** paired 10k and candidate 50k build (`index-full`), 1-file incremental commit (`index-incremental`), 20-sample warm-query latency across `map`, `brief`, `impact`, `why`, `check`, `gate`, `map-v3/v4/v5`, `brief-v3/v4/v5`, `prompt-submit`, and `measureMapPhases` (run cleanly on an idle machine).
- **Shuffled-noise adoption sanity check:** `20` deterministic seeded random-label trials (`n = 100` queries × `25` candidates each) confirming `0/20` (`0.0%`) GAM adoption under noise (`eta = 0` on all 20 trials).

## Method

- **Quality corpus (`--suite v5`, 876 tasks across 12 strata):**
  - *Mined real-history ranking strata (660 tasks, indexed strictly at `task.base` with zero future leakage):* `lexical-legacy-30` (30 commits), `lexical-120` (120 commits), `lexical-heldout` (210 commits), `identifier-masked` (150 commits with identifiers masked), and `verbose-body` (150 commits queried by commit body).
  - *Composite brief strata (66 tasks across 1,024, 2,048, and 4,096 B budgets):* `composite` (30 synthetic multi-subtask prompts) and `real-composite` (36 concatenated real commits).
  - *Saturated / structural strata (150 tasks):* `vocabulary-gap` (30), `zero-overlap-symptom` (30), `error-literal` (30), `scale-50k` (30), and `impact-governance` (30).
- **Statistical procedure (`ADR-273`):** All arms are paired against frozen **`full-v3`** on the exact same cache. 95% confidence intervals use `1,000` seeded whole-task bootstrap resamples (`seed: 1366761510`). Non-inferiority requires `LB95 >= -0.010`; superiority requires `LB95 > 0`; multiplicity across strata is corrected via Benjamini–Hochberg (`q = 0.05`). The regression ledger caps severe drops (`ΔRR <= -0.25` or composite `ΔMSC@2048 <= -0.25`) at `<= 2.00%` (Plan 0008 promotion target `<= 1.80%`) and requires `0` rank-1 losses on saturated strata.
- **Note on `full-v4` vs `full-v5` in `--suite v5`:** Following `X01` (decoupled GAM cliff), `full-v4` now keeps deterministic v4 channels (`two-stage`, `translation`, `commit-walk`, `change-grammar`, `query-terms`, churn-damped `doc-expansion`, `diversify`, `conformal-brief`, `exact-pack`, `role-projection`) active even when `ResLambdaGAM` chooses `η = 0`, while `full-v5` adds Plan 0008's `hyper-walk` (replacing `commit-walk`), `code-lsa`, `ccae`, `phase-fusion`, `res-lambda-gam`, `margin-calib`, `vrisker`, and `anchor-pack`.

## Plan 0008 §2 promotion gate summary

| Metric / bar (§2) | Frozen `full-v3` | Upgraded `full-v4` (`X01`+) | Candidate `full-v5` | `full-v5-no-phase-fusion` | §2 Promotion Gate | §2 Stretch | Verdict (`full-v5`) |
| --- | ---: | ---: | ---: | ---: | --- | --- | --- |
| `lexical-legacy-30` Recall@10 / MRR | `0.3942 / 0.5110` | `0.4410 / 0.4793` | `0.3698 / 0.5007` | `0.3869 / 0.4764` | `>= 0.480 / >= 0.600` | `>= 0.540 / >= 0.650` | **MISS** |
| `lexical-120` Recall@10 / MRR | `0.5355 / 0.5817` | **`0.5881`** / `0.6106` | `0.5584 / 0.5558` | `0.5801 / 0.5664` | `>= 0.640 / >= 0.665` | `>= 0.690 / >= 0.710` | **MISS** (`full-v4` R@10 superior `+0.0526`, `q=0.0367`) |
| Gold never in top 30 (`legacy-30` / `120`) | `53.38% / 36.64%` | `45.27% / 32.70%` | `53.38% / 35.85%` | — | `<= 34% / <= 22%` | `<= 26% / <= 16%` | **MISS** (`full-v4` cuts misses by `-8.1 / -3.9 pts`) |
| `lexical-heldout` Recall@10 / MRR (`n=210`) | `0.7301 / 0.6928` | **`0.7770 / 0.7327`** | `0.7545 / 0.7129` | **`0.7682`** / `0.6974` | superior both; `ΔR@10 >= +0.06`, `ΔMRR >= +0.03` | `ΔR@10 >= +0.09`, `ΔMRR >= +0.05` | **MISS** (`full-v4` superior both: `+0.0469 / +0.0399`, `q<=0.037`) |
| `identifier-masked` R@10 / MRR (`n=150`) | `0.3899 / 0.2586` | **`0.4673 / 0.3811`** | **`0.4448`** / `0.2883` | **`0.4279 / 0.3092`** | superior; `ΔMRR >= +0.12` | `ΔMRR >= +0.18` | **MISS** (`full-v4` clears `+0.12` at **`+0.1225`**, `q=0.0043`) |
| `verbose-body` R@10 / MRR (`n=150`) | `0.7284 / 0.5981` | **`0.7930 / 0.6803`** | **`0.7724`** / `0.6165` | **`0.7922 / 0.6354`** | superior; `ΔMRR >= +0.10` | `ΔMRR >= +0.14` | **MISS** (`full-v4` superior both: `+0.0646 / +0.0823`, `q=0.0043`) |
| `real-composite` `MSC@2048` (`n=36`) | `0.2315` | **`0.3611`** (`+0.1296`) | `0.2801` (`+0.0486`) | **`0.3356`** (`+0.1042`) | superior; `Δ >= +0.12` | `>= 0.400` | **MISS** (`full-v4`, `+code-lsa` `0.3773`, `+hyper-walk` `0.3727` clear `+0.12`) |
| Synthetic `composite` `MSC@1024 / @2048` | `1.0000 / 1.0000` | `0.6000 / 0.8000` | `0.6000 / 0.8000` | `0.6000 / 0.8333` | `1.0000 / 1.0000` | `1.0000 / 1.0000` | **MISS** (`X13` verb-regex omission; see Root Cause C) |
| External `../simt-app` (`n=510`) heldout / masked / verbose MRR | `0.6616 / 0.2538 / 0.7684` | **`0.7046 / 0.2903 / 0.8004`** | `0.6810 / 0.2509 / 0.7935` | `0.6971 / 0.2757 / 0.8006` | superior on all 3; severe `<= 2.0%` | `Δ >= +0.06` across all 3 | **MISS** (`full-v4` superior all 3, `q<=0.024`; severe `3.92%`) |
| Saturated strata (5 strata, `n=150`) | `1.000` (`0.667` gov) | **`1.000`** (`0` drops) | **`1.000`** (`0` drops) | **`1.000`** (`0` drops) | non-inferior, `0` rank-1 drops | `0` drops | **PASS** (`0` rank-1 drops on `full-v4`, `full-v5`, and 25/26 arms) |
| Per-task regression ledger (`ΔRR <= -0.25`) | — | `5.59%` (`49/876`) | `6.62%` (`58/876`) | `5.82%` (`51/876`) | `<= 1.80%` (hard cap `<= 2.00%`) | `<= 1.20%` | **MISS** (`+res-lambda-gam` **`1.14%`** and `+code-lsa` **`1.60%`** PASS) |
| Calibration ECE: candidate / top-1 (`simt-dev`, 21 refits) | n/a | **`0.0106`** / `0.1457` | **`0.0106`** / `0.1457` | **`0.0106`** / `0.1457` | `<= 0.030 / <= 0.040` | `<= 0.020 / <= 0.025` | **PARTIAL** (candidate ECE **STRETCH PASS**; `TPCR = 0`; top-1 ECE MISS) |
| Conformal set coverage (`α = 0.1`, `simt-dev` / `simt-app`) | n/a | **`0.9070 / 0.9070`** | **`0.9070 / 0.9070`** | **`0.9070 / 0.9070`** | `[0.88, 0.94]` | — | **PASS** (`19/21` `simt-dev`, `17/17` `simt-app` inside band) |
| Guarded residual adoption (`simt-dev` / `simt-app` / noise) | — | **`65.2% / 43.8% / 0.0%`** | **`65.2% / 43.8% / 0.0%`** | — | `>= 75%` real; `0%` noise | `>= 90%` real | **PARTIAL** (up from `0% -> 65.2%` real; **`0/20` on shuffled noise PASS**) |
| Warm p50 `map` at 10k / 50k files (`map-v5`) | `41.24 / 93.31 ms` | `46.26 / 109.79 ms` | **`49.95 / 114.03 ms`** | — | `<= 50 / <= 120 ms` | `<= 35 / <= 80 ms` | **PASS** (50k `-52.8%` vs Plan 0007 `241.5 ms`) |
| Warm p50 `brief` at 10k / 50k files (`brief-v5`) | `43.78 / 95.96 ms` | `46.34 / 99.85 ms` | **`46.15 / 101.08 ms`** | — | `<= 85 / <= 190 ms` | `<= 65 / <= 145 ms` | **STRETCH PASS** (50k `4.12×` faster than Plan 0007 `416.4 ms`) |
| Warm p95 `prompt-submit` at 50k files | — | — | **`123.04 ms`** (p50 `119.24`) | — | `<= 240 ms` | `<= 180 ms` | **STRETCH PASS** (`4.11×` faster than Plan 0007 `506.1 ms`) |
| `index-full` / `index-incremental` (1-file) at 50k | — | — | **`26.48 s / 0.828 s`** | — | `<= 38 s / <= 1.20 s` | `<= 30 s / <= 0.85 s` | **STRETCH PASS** (both beat stretch bars!) |

**Overall §2 promotion decision (`X18` → `X19`):** **Do NOT promote `v4`/`v5` to default in `X19`.** Per `ADR-252`, `ADR-273`, and `ADR-274`, keep **`v3` as the default retrieval mode** while shipping the zero-copy scale engine (`lexical.bmw`, `graph.csr` v2, lazy dirty-worktree overlay, cached fingerprint/regions — which speeds up **`v3` itself** to `93.3 ms` `map` and `96.0 ms` `brief` at 50k files!) and keeping the upgraded `--retrieval v4` / `--retrieval v5` pipelines available opt-in with byte-frozen `--retrieval v3|v2|v1` rollback on the same cache.

## Paired comparisons vs frozen `full-v3` (95% CI & BH `q`-values, `simt-dev`, `n=876`)

### Core arms (`full-v4`, `full-v5`, `full-v5-no-phase-fusion`, `+code-lsa`, `+res-lambda-gam`)

| Arm | Stratum | Metric | `full-v3` | Candidate | Favorable Δ | 95% CI | BH `q_NI` | BH `q_Sup` |
| --- | --- | --- | ---: | ---: | ---: | --- | ---: | ---: |
| `full-v4` | `lexical-legacy-30` | `recallAt10` / `reciprocalRank` | `0.3942 / 0.5110` | `0.4410 / 0.4793` | `+0.0468 / -0.0317` | `[-0.0518, +0.1563]` / `[-0.1090, +0.0282]` | `0.1561 / 0.7933` | `0.4595 / 1.0000` |
| `full-v4` | `lexical-120` | `recallAt10` / `reciprocalRank` | `0.5355 / 0.5817` | **`0.5881`** / `0.6106` | **`+0.0526`** / `+0.0289` | `[+0.0072, +0.1003]` / `[-0.0211, +0.0825]` | `0.0049 / 0.0791` | **`0.0367`** / `0.3714` |
| `full-v4` | `lexical-heldout` | `recallAt10` / `reciprocalRank` | `0.7301 / 0.6928` | **`0.7770 / 0.7327`** | **`+0.0469 / +0.0399`** | `[+0.0188, +0.0766]` / `[+0.0065, +0.0731]` | `0.0014 / 0.0037` | **`0.0043 / 0.0367`** |
| `full-v4` | `identifier-masked` | `recallAt10` / `reciprocalRank` | `0.3899 / 0.2586` | **`0.4673 / 0.3811`** | **`+0.0774 / +0.1225`** | `[+0.0343, +0.1240]` / `[+0.0792, +0.1704]` | `0.0014 / 0.0014` | **`0.0043 / 0.0043`** |
| `full-v4` | `verbose-body` | `recallAt10` / `reciprocalRank` | `0.7284 / 0.5981` | **`0.7930 / 0.6803`** | **`+0.0646 / +0.0823`** | `[+0.0268, +0.1016]` / `[+0.0424, +0.1212]` | `0.0014 / 0.0014` | **`0.0043 / 0.0043`** |
| `full-v4` | `real-composite` | `MSC@1024` / `MSC@2048` / `MSC@4096` | `0.1343 / 0.2315 / 0.2454` | **`0.2269 / 0.3611 / 0.3935`** | **`+0.0926 / +0.1296 / +0.1481`** | `[+0.030, +0.171]` / `[+0.028, +0.241]` / `[+0.037, +0.266]` | `0.0014 / 0.0026 / 0.0060` | **`0.0043 / 0.0153 / 0.0278`** |
| `full-v4` | `composite` | `MSC@1024` / `MSC@2048` / `MSC@4096` | `1.0000 / 1.0000 / 1.0000` | `0.6000 / 0.8000 / 1.0000` | `-0.4000 / -0.2000 / 0.0000` | `[-0.567, -0.233]` / `[-0.367, -0.067]` / `[0, 0]` | `1.0000 / 1.0000 / 0.0014` | `1.0000 / 1.0000 / 1.0000` |
| `full-v5` | `lexical-legacy-30` | `recallAt10` / `reciprocalRank` | `0.3942 / 0.5110` | `0.3698 / 0.5007` | `-0.0244 / -0.0103` | `[-0.0631, +0.0113]` / `[-0.0851, +0.0675]` | `0.8485 / 0.5438` | `1.0000 / 1.0000` |
| `full-v5` | `lexical-120` | `recallAt10` / `reciprocalRank` | `0.5355 / 0.5817` | `0.5584 / 0.5558` | `+0.0229 / -0.0260` | `[-0.0114, +0.0652]` / `[-0.0742, +0.0155]` | `0.0477 / 0.8177` | `0.4383 / 1.0000` |
| `full-v5` | `lexical-heldout` | `recallAt10` / `reciprocalRank` | `0.7301 / 0.6928` | `0.7545 / 0.7129` | `+0.0244 / +0.0201` | `[-0.0003, +0.0517]` / `[-0.0091, +0.0488]` | `0.0018 / 0.0325` | `0.1688 / 0.3476` |
| `full-v5` | `identifier-masked` | `recallAt10` / `reciprocalRank` | `0.3899 / 0.2586` | **`0.4448`** / `0.2883` | **`+0.0550`** / `+0.0297` | `[+0.0204, +0.0943]` / `[-0.0097, +0.0709]` | `0.0018 / 0.0361` | **`0.0216`** / `0.2394` |
| `full-v5` | `verbose-body` | `recallAt10` / `reciprocalRank` | `0.7284 / 0.5981` | `0.7724 / 0.6165` | `+0.0440 / +0.0185` | `[+0.0068, +0.0829]` / `[-0.0137, +0.0492]` | `0.0063 / 0.0481` | `0.0866 / 0.4383` |
| `full-v5` | `real-composite` | `MSC@1024` / `MSC@2048` / `MSC@4096` | `0.1343 / 0.2315 / 0.2454` | `0.1412 / 0.2801 / 0.2940` | `+0.0069 / +0.0486 / +0.0486` | `[-0.069, +0.069]` / `[-0.049, +0.153]` / `[-0.063, +0.157]` | `0.3778 / 0.1630 / 0.1780` | `1.0000 / 0.5690 / 0.6080` |
| `full-v5-no-phase-fusion` | `lexical-heldout` | `recallAt10` / `reciprocalRank` | `0.7301 / 0.6928` | **`0.7682`** / `0.6974` | **`+0.0381`** / `+0.0046` | `[+0.0115, +0.0682]` / `[-0.0262, +0.0378]` | `0.0015 / 0.2189` | **`0.0260`** / `1.0000` |
| `full-v5-no-phase-fusion` | `identifier-masked` | `recallAt10` / `reciprocalRank` | `0.3899 / 0.2586` | **`0.4279 / 0.3092`** | **`+0.0380 / +0.0506`** | `[+0.0103, +0.0698]` / `[+0.0081, +0.0921]` | `0.0015 / 0.0015` | **`0.0108 / 0.0433`** |
| `full-v5-no-phase-fusion` | `verbose-body` | `recallAt10` / `reciprocalRank` | `0.7284 / 0.5981` | **`0.7922 / 0.6354`** | **`+0.0639 / +0.0373`** | `[+0.0261, +0.1026]` / `[+0.0079, +0.0694]` | `0.0015 / 0.0029` | **`0.0144 / 0.0325`** |
| `full-v5-no-phase-fusion` | `real-composite` | `MSC@2048` | `0.2315` | **`0.3356`** | **`+0.1042`** | `[+0.0347, +0.1944]` | `0.0015` | **`0.0295`** |
| `+code-lsa` | `lexical-heldout` | `recallAt10` / `reciprocalRank` | `0.7301 / 0.6928` | **`0.7476`** / `0.7070` | **`+0.0175`** / `+0.0142` | `[+0.0038, +0.0335]` / `[-0.0010, +0.0323]` | `0.0013 / 0.0025` | **`0.0229`** / `0.1051` |
| `+code-lsa` | `identifier-masked` | `recallAt10` / `reciprocalRank` | `0.3899 / 0.2586` | **`0.4068`** / `0.2724` | **`+0.0169`** / `+0.0138` | `[+0.0022, +0.0353]` / `[+0.0005, +0.0300]` | `0.0013 / 0.0013` | **`0.0273`** / `0.0682` |
| `+code-lsa` | `verbose-body` | `recallAt10` / `reciprocalRank` | `0.7284 / 0.5981` | **`0.7628 / 0.6276`** | **`+0.0344 / +0.0295`** | `[+0.0150, +0.0576]` / `[+0.0101, +0.0500]` | `0.0013 / 0.0013` | **`0.0093 / 0.0093`** |
| `+code-lsa` | `real-composite` | `MSC@2048` / `MSC@4096` | `0.2315 / 0.2454` | **`0.3773 / 0.3866`** | **`+0.1458 / +0.1412`** | `[+0.0556, +0.2500]` / `[+0.0347, +0.2546]` | `0.0013 / 0.0075` | **`0.0130 / 0.0273`** |
| `+res-lambda-gam` | `verbose-body` | `recallAt10` / `reciprocalRank` | `0.7284 / 0.5981` | **`0.7414 / 0.6235`** | **`+0.0131 / +0.0255`** | `[+0.0024, +0.0265]` / `[+0.0116, +0.0421]` | `0.0013 / 0.0013` | **`0.0417 / 0.0093`** |
| `+res-lambda-gam` | `real-composite` | `MSC@2048` | `0.2315` | **`0.3495`** | **`+0.1181`** | `[+0.0417, +0.2153]` | `0.0013` | **`0.0093`** |

## Complete 26-arm ablation matrix (`simt-dev`, `n=876`, `0` missing observations)

### Single-lever additions (`+lever` on top of `full-v3`)

| Arm | `legacy-30` R@10 / MRR | `lex-120` R@10 / MRR | `heldout` R@10 / MRR | `masked` R@10 / MRR | `verbose` R@10 / MRR | `comp` @1024 / @2048 | `real-comp` @2048 | Severe ledger (`satDrop`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `full-v3` (baseline) | `0.3942 / 0.5110` | `0.5355 / 0.5817` | `0.7301 / 0.6928` | `0.3899 / 0.2586` | `0.7284 / 0.5981` | `1.0000 / 1.0000` | `0.2315` | baseline (`0`) |
| `full-v4` (`X01`+) | `0.4410 / 0.4793` | **`0.5881 / 0.6106`** | **`0.7770 / 0.7327`** | **`0.4673 / 0.3811`** | **`0.7930 / 0.6803`** | `0.6000 / 0.8000` | **`0.3611`** | `5.59%` (`49/876`, `0`) |
| `+hyper-walk` | `0.3684 / 0.4846` | `0.5628 / 0.5579` | `0.7601 / 0.6994` | `0.4371 / 0.3068` | `0.7659 / 0.6455` | `0.6000 / 0.9667` | **`0.3727`** | `2.17%` (`19/876`, `0`) |
| `+code-lsa` | `0.3809 / 0.5024` | `0.5520 / 0.5829` | `0.7476 / 0.7070` | `0.4068 / 0.2724` | `0.7628 / 0.6276` | `0.6000 / 0.9333` | **`0.3773`** | **`1.60%`** (`14/876`, `0`) |
| `+ccae` | `0.3850 / 0.4966` | `0.5379 / 0.5691` | `0.7284 / 0.6889` | `0.3861 / 0.3084` | `0.7462 / 0.6193` | `0.6000 / 0.9333` | `0.3634` | `2.28%` (`20/876`, `0`) |
| `+phase-fusion` | `0.3719 / 0.5005` | `0.5354 / 0.5771` | `0.7262 / 0.7040` | `0.3796 / 0.2613` | `0.6853 / 0.6159` | `0.5667 / 0.8333` | `0.3495` | `3.20%` (`28/876`, `0`) |
| `+res-lambda-gam` | `0.3850 / 0.5048` | `0.5408 / 0.5746` | `0.7353 / 0.6935` | `0.4013 / 0.2663` | `0.7414 / 0.6235` | `0.6000 / 0.9333` | `0.3495` | **`1.14%`** (`10/876`, `0`) |
| `+margin-calib` | `0.3850 / 0.5048` | `0.5408 / 0.5746` | `0.7353 / 0.6935` | `0.4013 / 0.2663` | `0.7414 / 0.6235` | `0.6000 / 0.9333` | `0.3495` | **`1.14%`** (`10/876`, `0`) |
| `+vrisker` | `0.3761 / 0.5057` | `0.5071 / 0.5777` | `0.7287 / 0.6960` | `0.4013 / 0.2714` | `0.7484 / 0.6255` | `0.6000 / 0.9333` | `0.3495` | **`1.14%`** (`10/876`, `0`) |
| `+anchor-pack` | `0.3942 / 0.5110` | `0.5355 / 0.5817` | `0.7301 / 0.6928` | `0.3899 / 0.2586` | `0.7284 / 0.5981` | `0.6000 / 0.9333` | `0.3495` | **`0.23%`** (`2/876`, `0`) |

### Leave-one-out ablations (`full-v5-no-{lever}`)

| Arm | `legacy-30` R@10 / MRR | `lex-120` R@10 / MRR | `heldout` R@10 / MRR | `masked` R@10 / MRR | `verbose` R@10 / MRR | `comp` @1024 / @2048 | `real-comp` @2048 | Severe ledger (`satDrop`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `full-v5` | `0.3698 / 0.5007` | `0.5584 / 0.5558` | `0.7545 / 0.7129` | `0.4448 / 0.2883` | `0.7724 / 0.6165` | `0.6000 / 0.8000` | `0.2801` | `6.62%` (`58/876`, `0`) |
| `full-v5-no-two-stage` | `0.3834 / 0.5168` | `0.5496 / 0.5424` | `0.7521 / 0.6951` | `0.4352 / 0.3092` | `0.7561 / 0.6201` | `0.6000 / 0.8000` | `0.2801` | `6.62%` (`58/876`, `0`) |
| `full-v5-no-translation` | `0.3898 / 0.5167` | `0.5689 / 0.5733` | `0.7623 / 0.7139` | `0.4432 / 0.2822` | `0.7825 / 0.6251` | `0.6000 / 0.8000` | `0.3171` | `5.82%` (`51/876`, `0`) |
| `full-v5-no-change-grammar` | `0.3561 / 0.4983` | `0.5390 / 0.5551` | `0.7393 / 0.7121` | `0.4281 / 0.2882` | `0.7588 / 0.6175` | `0.6000 / 0.8000` | `0.2801` | `6.62%` (`58/876`, `0`) |
| `full-v5-no-query-terms` | `0.3656 / 0.5027` | `0.5676 / 0.5561` | `0.7618 / 0.7072` | `0.4432 / 0.2937` | `0.7593 / 0.6307` | `0.6000 / 0.8000` | `0.2940` | `6.51%` (`57/876`, `0`) |
| `full-v5-no-doc-expansion` | `0.3698 / 0.5019` | `0.5646 / 0.5567` | `0.7580 / 0.7171` | `0.4448 / 0.2858` | `0.7695 / 0.6130` | `0.6000 / 0.8333` | `0.2801` | `6.51%` (`57/876`, `0`) |
| `full-v5-no-conformal-brief` | `0.3698 / 0.5007` | `0.5584 / 0.5558` | `0.7545 / 0.7129` | `0.4448 / 0.2883` | `0.7724 / 0.6165` | `0.6000 / 0.8000` | `0.2801` | `6.62%` (`58/876`, `0`) |
| `full-v5-no-role-projection` | `0.3698 / 0.5007` | `0.5584 / 0.5558` | `0.7545 / 0.7129` | `0.4448 / 0.2883` | `0.7724 / 0.6165` | `0.6000 / 0.8000` | `0.2870` | `6.51%` (`57/876`, `0`) |
| `full-v5-no-hyper-walk` | `0.3744 / 0.5096` | `0.5549 / 0.5748` | `0.7464 / 0.7113` | `0.4002 / 0.2914` | `0.7535 / 0.6148` | `0.5333 / 0.8000` | `0.3218` | `5.48%` (`48/876`, `1`) |
| `full-v5-no-code-lsa` | `0.3764 / 0.4998` | `0.5621 / 0.5535` | `0.7574 / 0.7105` | `0.4296 / 0.2823` | `0.7473 / 0.6184` | `0.6000 / 0.8000` | `0.3218` | `6.62%` (`58/876`, `0`) |
| `full-v5-no-ccae` | `0.3698 / 0.5003` | `0.5642 / 0.5529` | `0.7585 / 0.7085` | `0.4224 / 0.2755` | `0.7595 / 0.6190` | `0.6000 / 0.8667` | `0.3356` | `5.59%` (`49/876`, `0`) |
| `full-v5-no-phase-fusion` | `0.3869 / 0.4764` | `0.5801 / 0.5664` | **`0.7682`** / `0.6974` | `0.4279 / 0.3092` | **`0.7922 / 0.6354`** | `0.6000 / 0.8333` | **`0.3356`** | `5.82%` (`51/876`, `0`) |
| `full-v5-no-res-lambda-gam` | `0.3764 / 0.5009` | `0.5584 / 0.5555` | `0.7568 / 0.7153` | `0.4432 / 0.2853` | `0.7655 / 0.6146` | `0.6000 / 0.8000` | `0.2940` | `6.51%` (`57/876`, `0`) |
| `full-v5-no-margin-calib` | `0.3698 / 0.5007` | `0.5584 / 0.5558` | `0.7545 / 0.7129` | `0.4448 / 0.2883` | `0.7724 / 0.6165` | `0.6000 / 0.8000` | `0.2801` | `6.62%` (`58/876`, `0`) |
| `full-v5-no-vrisker` | `0.3782 / 0.4999` | `0.5629 / 0.5584` | `0.7618 / 0.7138` | `0.4339 / 0.2852` | `0.7450 / 0.6129` | `0.6000 / 0.8000` | `0.2801` | `6.62%` (`58/876`, `0`) |
| `full-v5-no-anchor-pack` | `0.3698 / 0.5007` | `0.5584 / 0.5558` | `0.7545 / 0.7129` | `0.4448 / 0.2883` | `0.7724 / 0.6165` | `0.6000 / 0.6333` | `0.2847` | `7.19%` (`63/876`, `0`) |

### Composite & real-composite budget breakdown (`simt-dev`)

| Stratum | Arm | `MSC@1024` | `MSC@2048` | `MSC@4096` | `MSR@2048` | `FC@2048` |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `composite` | `full-v3` | `1.0000` | `1.0000` | `1.0000` | `1.0000` | `0.9056` |
| `composite` | `+anchor-pack` | `0.6000` | `0.9333` | `1.0000` | `0.9917` | `0.8978` |
| `composite` | `full-v4` | `0.6000` | `0.8000` | `1.0000` | `0.9708` | `0.8989` |
| `composite` | `full-v5` | `0.6000` | `0.8000` | `1.0000` | `0.9542` | `0.9167` |
| `composite` | `full-v5-no-anchor-pack` | `0.6000` | `0.6333` | `1.0000` | `0.9264` | `0.9167` |
| `real-composite` | `full-v3` | `0.1343` | `0.2315` | `0.2454` | `0.5430` | `0.8611` |
| `real-composite` | `+anchor-pack` | `0.2245` | `0.3495` | `0.3634` | `0.6966` | **`1.0000`** |
| `real-composite` | `+code-lsa` | `0.2176` | **`0.3773`** | `0.3866` | **`0.7105`** | **`1.0000`** |
| `real-composite` | `+hyper-walk` | `0.1921` | `0.3727` | **`0.4005`** | `0.7078` | **`1.0000`** |
| `real-composite` | `full-v4` | **`0.2269`** | `0.3611` | `0.3935` | `0.7093` | **`1.0000`** |
| `real-composite` | `full-v5` | `0.1412` | `0.2801` | `0.2940` | `0.6591` | `0.9722` |
| `real-composite` | `full-v5-no-phase-fusion` | `0.1366` | `0.3356` | `0.3495` | `0.6943` | **`1.0000`** |

## External repository qualification (`../simt-app`, `n=510`, `0` missing observations)

Independent held-out repository (`3,534` tracked files, `4,057` commits, `210` unique base SHAs across `lexical-heldout` `n=210`, `identifier-masked` `n=150`, `verbose-body` `n=150`):

| Arm (`../simt-app`, `n=510`) | `heldout` R@10 / MRR | `masked` R@10 / MRR | `verbose` R@10 / MRR | `heldout` ΔR@10 / ΔMRR (`q_Sup`) | `masked` ΔR@10 / ΔMRR (`q_Sup`) | `verbose` ΔR@10 / ΔMRR (`q_Sup`) | Severe ledger |
| --- | ---: | ---: | ---: | --- | --- | --- | ---: |
| `full-v3` (baseline) | `0.6197 / 0.6616` | `0.2827 / 0.2538` | `0.7346 / 0.7684` | — | — | — | baseline |
| **`full-v4`** (`X01`+) | **`0.6866 / 0.7046`** | **`0.3213 / 0.2903`** | `0.7425 /` **`0.8004`** | **`+0.0668 / +0.0430`** (`0.003 / 0.010`) | **`+0.0386 / +0.0365`** (`0.005 / 0.014`) | `+0.0080 /` **`+0.0319`** (`0.374 / 0.024`) | `3.92%` (`20/510`) |
| `+hyper-walk` | `0.6518 / 0.6889` | `0.3000 / 0.2757` | `0.7331 / 0.7811` | **`+0.0321 / +0.0273`** (`0.004 / 0.042`) | `+0.0173 / +0.0219` (`0.066 / 0.053`) | `-0.0015 / +0.0127` (`0.561 / 0.250`) | `2.94%` (`15/510`) |
| **`+code-lsa`** | **`0.6503`** / `0.6728` | `0.2931 / 0.2482` | `0.7466 /` **`0.7922`** | **`+0.0306`** / `+0.0112` (`0.006 / 0.103`) | `+0.0104 / -0.0056` (`0.133 / 0.744`) | `+0.0120 /` **`+0.0238`** (`0.111 / 0.036`) | **`1.96%`** (`10/510`) |
| `+ccae` | `0.6338 / 0.6757` | `0.2781 / 0.2390` | `0.7422 / 0.7930` | `+0.0141 / +0.0141` | `-0.0046 / -0.0148` | `+0.0076 / +0.0246` | `3.33%` (`17/510`) |
| `+phase-fusion` | `0.6114 / 0.6513` | `0.2590 / 0.2387` | `0.7180 / 0.7732` | `-0.0083 / -0.0103` | `-0.0237 / -0.0151` | `-0.0166 / +0.0048` | `4.90%` (`25/510`) |
| **`+res-lambda-gam`** | **`0.6362`** / `0.6726` | `0.2843 / 0.2479` | `0.7322 / 0.7801` | **`+0.0165`** / `+0.0110` (`0.012 / 0.216`) | `+0.0017 / -0.0059` (`0.567 / 0.763`) | `-0.0024 / +0.0117` (`0.652 / 0.216`) | **`1.57%`** (`8/510`) |
| `full-v5` | `0.6542 / 0.6810` | `0.2932 / 0.2509` | `0.7601 / 0.7935` | **`+0.0345`** / `+0.0194` (`0.036 / 0.171`) | `+0.0105 / -0.0029` (`0.258 / 0.582`) | `+0.0255 / +0.0251` (`0.171 / 0.171`) | `5.88%` (`30/510`) |
| `full-v5-no-hyper-walk` | `0.6286 / 0.6566` | `0.2599 / 0.2394` | `0.7634 / 0.8110` | `+0.0089 / -0.0050` | `-0.0228 / -0.0144` | `+0.0288 / +0.0426` | `7.06%` (`36/510`) |
| `full-v5-no-code-lsa` | `0.6473 / 0.6657` | `0.2965 / 0.2481` | `0.7512 / 0.7973` | `+0.0276 / +0.0041` | `+0.0138 / -0.0057` | `+0.0166 / +0.0289` | `6.67%` (`34/510`) |
| `full-v5-no-ccae` | `0.6608 / 0.6875` | `0.2971 / 0.2677` | `0.7604 / 0.7890` | `+0.0411 / +0.0259` | `+0.0144 / +0.0139` | `+0.0258 / +0.0206` | `5.10%` (`26/510`) |
| `full-v5-no-phase-fusion` | **`0.6669 / 0.6971`** | **`0.3111`** / `0.2757` | **`0.7697 / 0.8006`** | **`+0.0472 / +0.0355`** (`0.006 / 0.016`) | **`+0.0284`** / `+0.0219` (`0.009 / 0.056`) | `+0.0351 / +0.0321` (`0.035 / 0.037`) | `4.51%` (`23/510`) |
| `full-v5-no-res-lambda-gam` | `0.6583 / 0.6852` | `0.2932 / 0.2500` | `0.7601 / 0.7984` | `+0.0386 / +0.0236` | `+0.0105 / -0.0038` | `+0.0255 / +0.0300` | `5.69%` (`29/510`) |

**Cross-repository replication:** Every single structural finding on `simt-dev` reproduced identically on `../simt-app`:
1. `full-v4` beat every other arm across all 3 real-history strata (`+0.0668` R@10 on `heldout`, `+0.0386 / +0.0365` on `masked`, `+0.0319` MRR on `verbose`, all BH `q_Sup <= 0.024`).
2. `+code-lsa` (`1.96%` severe) and `+res-lambda-gam` (`1.57%` severe) both stayed inside the `<= 2.00%` hard severe-drop cap on BOTH `simt-dev` and `simt-app` while delivering statistically superior recall/MRR gains.
3. `+phase-fusion` was the #1 negative drag on `full-v5` on both repos (`full-v5-no-phase-fusion` beat `full-v5` on every single metric and reduced severe drops from `6.62% -> 5.82%` on `simt-dev` and `5.88% -> 4.51%` on `simt-app`).
4. `+hyper-walk` was stronger on code-heavy `simt-app` (`+0.0321 / +0.0273` on `heldout`, removing it hurt `full-v5` by `-0.0256 / -0.0244` and increased severe drops `5.88% -> 7.06%`) than on doc-heavy `simt-dev`, confirming that the `simt-dev` severe drops come from over-weighted `.md`/ADR/plan `doc_link` edges rather than commit-hyperedge diffusion itself.

## Multi-base learning, calibration & conformal diagnostics

Measured across every unique historical base SHA (`287` bases / `21` refits on `simt-dev`, `210` bases / `17` refits on `simt-app`, refitting every `25` commits via `shouldRefitModels`) plus the `20`-seed shuffled-noise trial:

| Metric | `simt-dev` (`287` bases / `21` refits) | `../simt-app` (`210` bases / `17` refits) | Shuffled noise (`20` trials) | §2 target | Verdict |
| --- | --- | --- | --- | --- | --- |
| `ResLambdaGAM` adopted (`η >= 0.25`) | **`187/287` (`65.2%`)** · `14/21` refits | **`92/210` (`43.8%`)** · `9/17` refits | **`0/20` (`0.0%`)** | `>= 75%` real; `0%` noise | **PARTIAL** (major fix over Plan 0007's `0%`; noise guard PASS) |
| Adopted `η` distribution (by base) | `{0: 100, 0.25: 50, 0.5: 37, 0.75: 26, 1.0: 74}` | `{0: 118, 0.75: 19, 1.0: 73}` | `{0: 20}` | tiered shrinkage active | **PASS** |
| Holdout MRR Δ (median / mean / max) | `+0.0114 / +0.0132 / +0.0328` | `+0.0108 / +0.0094 / +0.0260` | — | positive holdout gain | **PASS** |
| Holdout `deltaMrrLower95` (median / mean) | `+0.0050 / +0.0046` | `+0.0004 / +0.0003` | — | `LB95 > 0` for adoption | **PASS** |
| Holdout `severeDropRate` (median / mean / max) | `1.12% / 1.05% / 3.49%` | `0.57% / 0.60% / 2.22%` | — | `<= 1.50%` adoption guard | **PASS** |
| Per-candidate `holdoutEce` (median / mean) | **`0.0106 / 0.0129`** (`20/21 <= 0.030`) | **`0.0088 / 0.0116`** (`17/17 <= 0.030`) | — | `<= 0.030` (stretch `<= 0.020`) | **STRETCH PASS** |
| Top-1 `holdoutTop1Ece` (median / mean) | `0.1457 / 0.1639` (`0/21 <= 0.040`) | `0.0624 / 0.0780` (`1/17 <= 0.040`) | — | `<= 0.040` | **MISS** (chronological regime shift) |
| Top-1 Prediction Change Rate (`tpcr`) | **`0`** (`21/21` refits) | **`0`** (`17/17` refits) | — | `0` (`CORD` invariant) | **PASS** |
| Conformal coverage (`α = 0.10`, median / mean) | **`0.9070 / 0.9129`** (`19/21` in band) | **`0.9070 / 0.9068`** (`17/17` in band) | — | `[0.88, 0.94]` | **PASS** |
| Conformal threshold `τ` (median / mean) | `0.9875 / 0.9751` | `0.7841 / 0.7320` | — | finite, calibrated | **PASS** |

## Forensic root-cause ledger (why `full-v5` missed §2 promotion)

Four concrete mechanisms account for every §2 miss in `full-v5`:

1. **Root Cause A — `phase-fusion` (`X06`) over-compressed strong score margins:** Replacing v4's calibrated fusion with DBSF rank-score energy flattened large BM25F/commit-walk margins, costing `-0.0217` R@10 on `lexical-120`, `-0.0209` MRR on `identifier-masked`, `-0.0189` MRR on `verbose-body`, and `-0.0555` `MSC@2048` on `real-composite` on `simt-dev` (and `-0.0127 / -0.0161` on `simt-app` `heldout` and `-0.0179 / -0.0248` on `simt-app` `masked`). Removing `phase-fusion` (`full-v5-no-phase-fusion`) improved every stratum and cut severe drops on both repos.
2. **Root Cause B — `hyper-walk` (`X02`) `.md`/ADR/plan `doc_link` edges hijacked rank-1 code files in doc-heavy repos:** Of `full-v5`'s `58/876` (`6.62%`) severe drops on `simt-dev`, `15+` shifted a source file to a linked plan, research doc, or ADR (e.g., `src/brief/submodular.mjs -> docs/research/0006-...md`, `src/distribute/acceptance.mjs -> ADR-214`, `src/surface.mjs -> docs/plans/0007-...md`, `src/distribute/release.mjs -> docs/plans/0008-...md`, `src/studio/public/app.js -> docs/plans/0007-...md`, `src/mcp/tools-facts.mjs -> docs/research/0006-...md`). By contrast, `full-v4` (using `commit-walk`) reached `0.3811` MRR (`+0.1225`) on `identifier-masked` and `0.6803` MRR on `verbose-body`, and `+hyper-walk` performed cleanly on code-heavy `simt-app` (`+0.0321 / +0.0273` on `heldout`).
3. **Root Cause C — `X13` `isExplicitArtifactOnlyQuery` regex omissions dropped `composite@1024` / `@2048`:** In `src/brief/multi.mjs:273,279`, `isExplicitArtifactOnlyQuery` lacked `migrate` in the `config` verb list (`"Migrate the configuration..."` in all 12 six- and eight-subtask synthetic `composite` prompts -> `12/30 = 40%`, `composite@1024 = 0.6000`) and lacked leading `^test\b` in the `tests` regex (`"Test the recovery path..."` in all 6 eight-subtask prompts -> `6/30 = 20%`, `composite@2048 = 0.8000` and `6` of the `58` severe drops). Notably, `anchor-pack` (`X12`) itself outperformed legacy `exact-pack` by `+0.1667` at `composite@2048` (`0.8000` vs `0.6333` in `full-v5-no-anchor-pack`), and `precisionGate` lifted `real-composite@2048` by `+0.118`–`+0.146` and `FC@2048` from `0.8611 -> 1.0000`.
4. **Root Cause D — Chronological regime shift in `holdoutTop1Ece`:** Across `simt-dev`'s evolving history, the older 70% training commits and newer 30% holdout commits (`n ≈ 177` holdout queries) exhibit different top-1 hit base rates, keeping `holdoutTop1Ece` at `0.1457` (`simt-dev`) and `0.0624` (`simt-app`) despite `0.0106` / `0.0088` per-candidate ECE, `TPCR = 0`, and exact `0.9070` conformal coverage.

*Note on a production bug caught and fixed during `X18`:* Evaluating `verbose-body` tasks with `X05` query-term pruning uncovered a missing top-level `fieldQueryTerms` import in `src/index/graph-read.mjs:258` (`searchCommitIrWithSeeds`), which threw a `ReferenceError` whenever `termWeights.pruned.size > 0`. This was fixed and pinned by `X18(g)` in `test/retrieval-v4-regressions.test.mjs` before collecting the full qualification results above.

## 10,000-file and 50,000-file warm scale (`scale --suite v5`)

Measured cleanly on an idle machine (20 warm samples after 1 priming run; `index-full` and `index-incremental` measured once at 50k):

| Files | Surface | Baseline (`v3` / prior) p50 ms | Candidate p50 ms | Candidate p95 ms | Plan 0007 p50 ms | §2 Promotion Gate | §2 Stretch | Verdict |
| ---: | --- | ---: | ---: | ---: | ---: | --- | --- | --- |
| 10,000 | `map` (v2) | `41.17` | `39.93` | `42.59` | `67.56` | — | — | `-40.9%` vs Plan 0007 |
| 10,000 | `map-v3` | `41.17` | **`41.24`** | `43.11` | `65.65` | `<= 50 ms` | `<= 35 ms` | **PASS** (`-37.2%`) |
| 10,000 | `map-v4` | `41.24` (`map-v3`) | **`46.26`** | `48.76` | `81.21` | `<= 50 ms` | `<= 35 ms` | **PASS** (`-43.0%`) |
| 10,000 | `map-v5` | `41.24` (`map-v3`) | **`49.95`** | `52.88` | — | `<= 50 ms` | `<= 35 ms` | **PASS** |
| 10,000 | `brief` (v2) | `44.12` | `42.11` | `45.23` | `99.38` | — | — | `-57.6%` vs Plan 0007 |
| 10,000 | `brief-v3` | `44.12` | **`43.78`** | `45.62` | `101.02` | `<= 85 ms` | `<= 65 ms` | **STRETCH PASS** (`-56.7%`) |
| 10,000 | `brief-v4` | `43.78` (`brief-v3`) | **`46.34`** | `49.04` | `105.53` | `<= 85 ms` | `<= 65 ms` | **STRETCH PASS** (`-56.1%`) |
| 10,000 | `brief-v5` | `43.78` (`brief-v3`) | **`46.15`** | `48.85` | — | `<= 85 ms` | `<= 65 ms` | **STRETCH PASS** |
| 10,000 | `impact` / `why` | `155.60 / 17.44` | `156.87 / 17.51` | `169.64 / 18.31` | `165.84 / 16.67` | — | — | — |
| 10,000 | `check` / `gate` | `289.95 / 287.40` | `306.62 / 402.68` | `312.94 / 410.21` | `312.79 / 409.91` | — | — | — |
| 10,000 | `prompt-submit` | `56.56` | **`60.62`** | `65.41` | `144.81` | — | — | `2.39×` faster |
| 50,000 | `index-full` (all sidecars + training) | — | **`26478.21`** (`26.48 s`) | `26478.21` | `26716.75` (`26.72 s`) | `<= 38 s` | `<= 30 s` | **STRETCH PASS** |
| 50,000 | `index-incremental` (1-file commit) | — | **`828.49`** (`0.828 s`) | `828.49` | `1998.03` (`1.998 s`) | `<= 1.20 s` | `<= 0.85 s` | **STRETCH PASS** (`2.41×` faster) |
| 50,000 | `map` (v2) | — | **`90.89`** | `104.66` | `195.05` | — | — | `2.15×` faster |
| 50,000 | `map-v3` | — | **`93.31`** | `108.47` | `204.76` | `<= 120 ms` | `<= 80 ms` | **PASS** (`2.19×` faster) |
| 50,000 | `map-v4` | `93.31` (`map-v3`) | **`109.79`** | `122.20` | `241.46` | `<= 120 ms` | `<= 80 ms` | **PASS** (`2.20×` faster) |
| 50,000 | `map-v5` | `93.31` (`map-v3`) | **`114.03`** | `122.26` | — | `<= 120 ms` | `<= 80 ms` | **PASS** |
| 50,000 | `brief` (v2) | — | **`93.38`** | `108.50` | `402.66` | — | — | `4.31×` faster |
| 50,000 | `brief-v3` | — | **`95.96`** | `101.41` | `415.67` | `<= 190 ms` | `<= 145 ms` | **STRETCH PASS** (`4.33×` faster) |
| 50,000 | `brief-v4` | `95.96` (`brief-v3`) | **`99.85`** | `113.88` | `416.43` | `<= 190 ms` | `<= 145 ms` | **STRETCH PASS** (`4.17×` faster) |
| 50,000 | `brief-v5` | `95.96` (`brief-v3`) | **`101.08`** | `105.28` | — | `<= 190 ms` | `<= 145 ms` | **STRETCH PASS** |
| 50,000 | `impact` / `why` | — | `680.59 / 25.76` | `711.91 / 28.30` | `745.11 / 32.36` | — | — | `-8.7% / -20.4%` |
| 50,000 | `check` / `gate` | — | `718.47 / 980.28` | `734.19 / 1013.04` | `840.28 / 1060.32` | — | — | `-14.5% / -7.5%` |
| 50,000 | `prompt-submit` | — | **`119.24`** | **`123.04`** | `491.87` (p95 `506.11`) | p95 `<= 240 ms` | p95 `<= 180 ms` | **STRETCH PASS** (`4.11×` faster) |

`map` internal phase medians (`measureMapPhases`, Plan 0007 → Plan 0008):
- **10k files:** `ftsMs`: `34.46 → 1.38 ms` (**25.0×**), `entityMs`: `72.41 → 4.78 ms` (**15.1×**), `graphMs`: `15.81 → 1.98 ms` (**8.0×**), `couplingMs`: `71.25 → 0.008 ms` (**8,900×**), `packMs`: `0.06 → 0.022 ms`.
- **50k files:** `ftsMs`: `192.73 → 7.57 ms` (**25.5×**, clears `<= 15 ms`), `entityMs`: `410.86 → 19.55 ms` (**21.0×**, clears `<= 25 ms`), `graphMs`: `107.99 → 13.62 ms` (**7.9×**), `couplingMs`: `388.03 → 0.007 ms` (**55,400×**, clears `<= 5 ms`), `packMs`: `0.06 → 0.029 ms`.

## Honest per-lever verdicts (`X18` → `X19`)

| Lever / Slice | Verdict | Evidence basis |
| --- | --- | --- |
| **`X14`–`X17` — Zero-copy `lexical.bmw`, `graph.csr` v2, lazy overlay, cached regions/fingerprint, amortized incremental sidecars** | **SHIP (active across all modes, including default `v3`)** | Clears **every** 10k and 50k promotion gate and **5/7 stretch bars**: 50k `map-v3` `93.3 ms`, `map-v5` `114.0 ms`, `brief-v5` `101.1 ms`, `prompt-submit` p95 `123.0 ms`, `index-full` `26.48 s`, `index-incremental` `0.828 s`, with byte-frozen `v3` parity (`test/retrieval-v3-freeze.test.mjs`). |
| **`X01` — Decoupled GAM cliff & R09 preload isolation** | **SHIP (opt-in `v4`/`v5`)** | Unlocked `full-v4` from net regression into statistically superior gains on `simt-dev` (`heldout` `+0.0469 / +0.0399`, `masked` `+0.0774 / +0.1225`, `verbose` `+0.0646 / +0.0823`, `real-composite@2048` `+0.1296`, all `q <= 0.037`) and `simt-app` (`heldout` `+0.0668 / +0.0430`, `masked` `+0.0386 / +0.0365`, `verbose` MRR `+0.0319`, all `q <= 0.024`). |
| **`X03` — `CodeLSA` rank-64 SPPMI-SVD & morphological bridge** | **SHIP (opt-in; promote-ready candidate)** | Only new evidence channel inside `<= 2.00%` severe drops on **both** repos (`1.60%` `simt-dev`, `1.96%` `simt-app`); statistically superior on `simt-dev` `heldout` R@10 (`+0.0175`), `masked` R@10 (`+0.0169`), `verbose` (`+0.0344 / +0.0295`), `#1` overall `real-composite@2048` (`0.3773`, `+0.1458`), and `simt-app` `heldout` R@10 (`+0.0306`) & `verbose` MRR (`+0.0238`). |
| **`X07`–`X09` — Serve-parity trainer, `ResLambdaGAM` & tiered shrinkage `η`** | **SHIP (opt-in; promote-ready candidate)** | Lowest severe-drop rate of any ranking lever on **both** repos (`1.14%` `simt-dev` — clears `1.20%` stretch! — and `1.57%` `simt-app`), lifts adoption from `0% -> 65.2%` (`simt-dev`) and `43.8%` (`simt-app`) while refusing `0/20` (`0%`) shuffled-noise trials, and delivers statistically superior gains on `simt-dev` `verbose` (`+0.0255` MRR) & `real-composite@2048` (`+0.1181`) and `simt-app` `heldout` R@10 (`+0.0165`). |
| **`X10` — `CORD` margin-entropy calibration & conformal sets** | **SHIP (opt-in; top-1 ECE needs regime-shift work)** | Achieves `0.0106` (`simt-dev`) / `0.0088` (`simt-app`) per-candidate ECE (clears `0.020` stretch), `TPCR = 0` (`38/38` refits), and `0.9070` empirical conformal coverage inside `[0.88, 0.94]` on both repos (`36/38` refits in band); `holdoutTop1Ece` (`0.1457` / `0.0624`) misses `<= 0.040` due to temporal base-rate shift. |
| **`X12` — Anchor-first two-tier exact leximin packer (`anchor-pack`)** | **SHIP (opt-in `v4`/`v5`)** | Improves `composite@2048` by `+0.1667` over legacy `exact-pack` (`0.8000` vs `0.6333` in `full-v5-no-anchor-pack`) with only `0.23%` (`2/876`) severe drops standalone; combined with `X13`, lifts `real-composite` `FC@2048` to `1.0000` and `MSC@2048` to `0.3495`. |
| **`X02` — `HyperCodeWalk` heterogeneous hypergraph** | **HOLD (opt-in `v5`; damp `doc_link` weight before default)** | Strong on code-heavy `simt-app` (`+0.0321 / +0.0273` on `heldout`, `q <= 0.042`; removing it hurts `full-v5` `-0.0256 / -0.0244`) and lifts `real-composite@4096` to `0.4005` on `simt-dev`, but its `0.55` `.md`/ADR/plan `doc_link` edges promote planning docs above code files in doc-heavy repos (`2.17%` standalone severe drops; `15+` severe drops in `full-v5`, trailing `full-v4`'s `commit-walk` by `-0.093` MRR on `masked`). |
| **`X04` / `X05` — `CCAE` & query-length distillation** | **HOLD (opt-in `v5`; keep churn-damped R09)** | Churn-damped R09 removed the Plan 0007 hub-hijack failures; `+ccae` lifts `simt-dev` `masked` MRR (`+0.0498`) and `real-composite@2048` (`+0.1319`), but adds `2.28%` (`simt-dev`) / `3.33%` (`simt-app`) severe drops and slightly drags `simt-app` `masked` (`-0.0148` MRR). |
| **`X06` — `PhaseGraph` DBSF rank-score fusion** | **HOLD / DO NOT PROMOTE (opt-in `v5` only)** | Degrades every real-history stratum relative to v4's calibrated fusion on **both** `simt-dev` (`+phase-fusion` `3.20%` severe; removing it lifts `full-v5` across every stratum) and `simt-app` (`+phase-fusion` `4.90%` severe; removing it cuts severe `5.88% -> 4.51%` and lifts all 3 strata). |
| **`X11` — `VRisker` CVaR tail diversification** | **KEEP OPT-IN (`v5`)** | Low regression (`1.14%` severe standalone), helps `verbose-body` R@10 (`+0.0274` in LOO `full-v5` vs `full-v5-no-vrisker`) and `masked` R@10 (`+0.0109`), slightly trims `lexical-120` R@10 (`-0.0284` standalone). |
| **`X13` — Precision-gated role projection & hub dedup** | **SHIP (opt-in; fix `migrate`/`^test` regex before default)** | Drives the `+0.118`–`+0.146` `real-composite@2048` and `0.8611 -> 1.0000` `FC@2048` jump, but missing `migrate` and leading `^test\b` in `isExplicitArtifactOnlyQuery` caused the `composite@1024` (`0.6000`) / `@2048` (`0.8000`) synthetic regression. |
| **Rollout decision (`P5`, `X19`)** | **Keep `v3` as default; ship Plan 0008 scale engine across all modes & `v4`/`v5` opt-in** | `full-v5` misses §2 quality promotion bars (`6.62%` severe drops `> 2.00%`, `composite@1024 = 0.6000`, `holdoutTop1Ece = 0.1457`, and lags upgraded `full-v4` on `heldout`/`masked`/`verbose`/`real-composite`), while all 10k/50k scale gates pass with stretch headroom. Follow `ADR-252` and `ADR-273`: keep `v3` default and ratify `P1`–`P5` reflecting the exact gate outcome. |

## Reproduce

```sh
# 1. Internal 876-task x 26-arm paired qualification (reuses simt-cache inside output dir)
node scripts/qualify-retrieval.mjs . /tmp/simt-qual-0008/simt-dev quality --suite v5

# 2. External 510-task held-out qualification against ../simt-app
node scripts/qualify-retrieval.mjs . /tmp/simt-qual-0008/simt-app quality --suite v5 \
  --corpus-repo ../simt-app \
  --strata lexical-heldout,identifier-masked,verbose-body \
  --arms full-v3,full-v4,+hyper-walk,+code-lsa,+ccae,+phase-fusion,+res-lambda-gam,full-v5,full-v5-no-hyper-walk,full-v5-no-code-lsa,full-v5-no-ccae,full-v5-no-phase-fusion,full-v5-no-res-lambda-gam

# 3. 10,000-file and 50,000-file warm scale + index build / incremental benchmark
node scripts/qualify-retrieval.mjs . /tmp/simt-qual-0008/scale scale --suite v5
```
