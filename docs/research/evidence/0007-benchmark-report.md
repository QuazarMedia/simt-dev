# Research Plan 0007 benchmark report (paired v3 vs v4, ablations, external corpus & 10k/50k scale)

Run on macOS arm64 (`darwin`) with Node `v26.13.1` and Apple Command Line Tools Git.
The candidate and pinned history root was `9bde8586f7e912a7463127618852e4733673488a` (Plan 0007 Waves 0–4: `R01`–`R19`, `R25`, `R26`, plus R20 diagnostic fixes in `src/index/` and `src/brief/`).
Machine-readable artifacts produced by `node scripts/qualify-retrieval.mjs`:
- `quality.json` (`--suite v4`): **876 tasks across 12 strata × 29 arms × 3 replays** (0 missing observations on every arm).
- `unconditional.json` (`--suite v4 --arms full-v3,full-v4-unconditional`): **876 tasks × 2 arms × 3 replays** measuring the effect of forcing GAM/calibration adoption when the R12 guard refuses it.
- `scale.json` (`--suite v4`): **10,000-file paired** and **50,000-file candidate** build, incremental reindex, and 20-sample warm-query latency benchmarks (run cleanly with no competing CPU jobs).
- `external-simt-app.json` (`--suite v4 --corpus-repo ../simt-app --strata lexical-heldout,identifier-masked,verbose-body --arms full-v3,full-v4,full-v4-no-gam-ranker,full-v4-unconditional`): **510 tasks across 3 real-history strata** on an independent 3,534-file repository.

## Method

- **Quality corpus (`--suite v4`, 876 tasks across 12 strata):**
  - *Mined real-history ranking strata (660 tasks, indexed strictly at `task.base` with zero future leakage):* `lexical-legacy-30` (30 commits from `8c38faf`), `lexical-120` (120 commits from `b5c9ad15`), `lexical-heldout` (210 commits after the training cut), `identifier-masked` (150 real commits with identifiers masked), and `verbose-body` (150 real commits queried by commit body).
  - *Composite brief strata (66 tasks across 1,024, 2,048, and 4,096 B budgets):* `composite` (30 synthetic multi-subtask prompts) and `real-composite` (36 concatenated real commits).
  - *Saturated / structural strata (150 tasks):* `vocabulary-gap` (30), `zero-overlap-symptom` (30), `error-literal` (30), `scale-50k` (30), and `impact-governance` (30).
- **Statistical procedure (`R03`, `ADR-273`):** All arms are paired against frozen **`full-v3`** on the same v8 cache. 95% confidence intervals use `1,000` seeded whole-task bootstrap resamples (`seed: 1366761510`). Non-inferiority requires `LB95 >= -0.010`; superiority requires `LB95 > 0`; multiplicity across strata is corrected via Benjamini–Hochberg (`q = 0.05`). The regression ledger caps severe drops (`ΔRR <= -0.25` or composite `ΔMSC@2048 <= -0.25`) at `<= 2%` of tasks and requires `0` rank-1 losses on saturated strata.
- **Note on guarded adoption in `full-v4`:** In `src/index/map-v2.mjs`, when `retrieval === 'v4'` runs without an explicit lever subset (`full-v4`) and the stored R12 adoption check refused adoption (`adopted: 0`), `rankMapV2` delegates back to `retrieval: 'v3'`. Across all 287 unique `simt-dev` base SHAs, R12 refused adoption (`278` `regression-budget-exceeded`, `9` `no-significant-gain`). Because the benchmark runner preloads the v8 FTS bundle (`history_terms`/`anchor_terms` from `R09`) before calling `rankMapV2`, `full-v4`'s ranking rows reflect v3 scoring over the v8 FTS bundle plus brief-level `exact-pack` / `role-projection` / `conformal-brief` on composite strata. Single-lever (`+lever`) and ranking leave-one-out arms (notably `full-v4-no-gam-ranker`) pass an explicit `v4Levers` subset, exercising all active v4 evidence channels directly. Both guarded `full-v4`, unguarded `full-v4-no-gam-ranker`, and forced-GAM `full-v4-unconditional` are reported below so every effect is transparent.

## Plan 0007 §2 promotion gate summary

| Metric / bar (§2) | Frozen `full-v3` | Guarded `full-v4` | `full-v4-no-gam-ranker` | `full-v4-unconditional` | §2 gate target | Verdict (`full-v4`) |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| `lexical-legacy-30` Recall@10 / MRR | `0.3924 / 0.5128` | `0.3924 / 0.5103` | `0.4165 / 0.5396` | `0.3511 / 0.4469` | `>= 0.480 / >= 0.600` | **MISS** (non-inferior; below promotion bar) |
| `lexical-120` Recall@10 / MRR | `0.5484 / 0.6048` | `0.5531 / 0.5949` | `0.6142 / 0.6095` | `0.3912 / 0.4551` | `>= 0.620 / >= 0.660` | **MISS** (`no-gam` R@10 `0.614` approaches `0.620`) |
| Gold never in top 30 (`legacy-30` / `120`) | `53.38% / 36.64%` | `54.05% / 37.42%` | **`42.57% / 30.82%`** | — | `<= 38% / <= 25%` | **MISS** (`no-gam` drops misses by `-10.8 / -5.8 pts`) |
| Expansion activation (`legacy-30 / 120 / heldout`) | `0.0% / 0.0% / 1.0%` | `0.0% / 0.0% / 1.0%` | **`100% / 97.5% / 98.1%`** | — | `>= 30%` | **MISS** under guard (**PASS** when unguarded) |
| `lexical-heldout` Recall@10 / MRR (`n=210`) | `0.7338 / 0.7088` | `0.7344 / 0.6963` | `0.7654 / 0.7071` | `0.6242 / 0.5975` | superior both, `Δ >= +0.06` R@10 | **MISS** (`no-gam` R@10 `+0.0316`, `qSup=0.0295`) |
| `identifier-masked` MRR (`n=150`) | `0.2312` | `0.2325` | **`0.2770`** (`+0.0458`) | `0.1949` | superior, `Δ >= +0.10` | **MISS** (`+commit-walk` hits `+0.0955`) |
| `verbose-body` MRR (`n=150`) | `0.5919` | `0.5933` | **`0.6828`** (`+0.0909`) | `0.5677` | superior (`q <= 0.05`) | **MISS** under guard (**PASS** in `no-gam`, `qSup=0.0081`) |
| `real-composite` `MSC@2048` (`n=36`) | `0.1968` | `0.1458` | `0.2014` | `0.1458` | superior, `Δ >= +0.10` | **MISS** (`+commit-walk` `+0.0741`; `role-projection` regresses) |
| Synthetic `composite` `MSC@1024 / @2048` (`n=30`) | `1.0000 / 1.0000` | `0.7000 / 1.0000` | `0.6667 / 1.0000` | `0.7000 / 1.0000` | `>= 0.933 / >= 0.967` | **MISS** at `@1024` (`+exact-pack` regression); **PASS** at `@2048` |
| Saturated strata (`vocab`, `zero-overlap`, `error`, `50k`, `impact-gov`) | `1.000` (`0.667` gov) | `1.000` (`0.667` gov) | `1.000` (`0.667` gov) | `1.000` (`0.667` gov) | non-inferior, `0` rank-1 drops | **PASS** (`0` rank-1 drops across all 29 arms) |
| Per-task regression ledger (`severe <= 2%`) | — | **`1.48%`** (`13/876`) | `3.65%` (`32/876`) | `14.84%` (`130/876`) | `<= 2.00%` | **PASS** (`full-v4` clears; `no-gam` & `uncond` fail) |
| Calibration ECE (held-out candidate / top-1, 287 bases) | n/a | `0.0128` / `0.0960` | `0.0128` / `0.0960` | `0.0128` / `0.0960` | `<= 0.05` (`P(top-1)`) | **PARTIAL** (candidate ECE `0.0128 <= 0.05`; top-1 ECE `0.0960`) |
| Conformal set coverage (`α = 0.1`, 287 bases) | n/a | **`0.9385`** (mean `0.9407`) | **`0.9385`** | **`0.9385`** | `[0.87, 0.95]` | **PASS** (within band on both `simt-dev` & `simt-app`) |
| Guarded adoption fallback | — | Refused on 287/287 bases | bypassed | forced | blocks bad GAM | **PASS** (prevented `-0.15` MRR / `14.8%` severe drop) |
| Warm p50 `map` at 10k / 50k files | `65.65 / 204.76 ms` | `81.21 / 241.46 ms` | — | — | `<= 90 / <= 180 ms` | **PASS** at 10k; **MISS** at 50k (`+61.5 ms` over bar) |
| Warm p50 `brief` at 10k / 50k files | `101.02 / 415.67 ms` | `105.53 / 416.43 ms` | — | — | `<= 120 / <= 260 ms` | **PASS** at 10k; **MISS** at 50k (`+156.4 ms` over bar) |
| `prompt-submit` p95 at 50k | — | `506.11 ms` | — | — | `<= 300 ms` | **MISS** (improved from `580.11 ms` in Plan 0006) |
| `index-full` at 50k (incl. v4 training) | — | **`26.72 s`** | — | — | `<= 45 s` | **PASS** |
| `index-incremental` (1-file commit at 50k) | — | **`1.998 s`** | — | — | `<= 2.0 s` | **PASS** (borderline; `1998.0 ms`) |

**Overall §2 promotion decision:** **Do NOT promote `v4` to default in R23.** Keep `v3` as the default retrieval mode and ship **`--retrieval v4`** as an opt-in mode on the schema-v8 cache, preserving `--retrieval v3|v2|v1` zero-rebuild rollback.

## Paired comparisons vs frozen `full-v3` (with 95% CI & BH `q`-values)

### Core arms (`full-v4`, `full-v4-no-gam-ranker`, `full-v4-unconditional`)

| Arm | Stratum | Metric | `full-v3` | Candidate | Favorable Δ | 95% CI | BH `q_NI` | BH `q_Sup` |
| --- | --- | --- | ---: | ---: | ---: | --- | ---: | ---: |
| `full-v4` | `lexical-legacy-30` | `recallAt10` / `reciprocalRank` | `0.3924 / 0.5128` | `0.3924 / 0.5103` | `0.0000 / -0.0025` | `[0.000, 0.000]` / `[-0.007, 0.000]` | `0.0015 / 0.0015` | `1.0000 / 1.0000` |
| `full-v4` | `lexical-120` | `recallAt10` / `reciprocalRank` | `0.5484 / 0.6048` | `0.5531 / 0.5949` | `+0.0047 / -0.0099` | `[-0.004, +0.015]` / `[-0.034, +0.011]` | `0.0015 / 0.5531` | `1.0000 / 1.0000` |
| `full-v4` | `lexical-heldout` | `recallAt10` / `reciprocalRank` | `0.7338 / 0.7088` | `0.7344 / 0.6963` | `+0.0006 / -0.0126` | `[-0.003, +0.005]` / `[-0.024, -0.002]` | `0.0015 / 0.7022` | `1.0000 / 1.0000` |
| `full-v4` | `identifier-masked` | `recallAt10` / `reciprocalRank` | `0.3768 / 0.2312` | `0.3769 / 0.2325` | `+0.0001 / +0.0013` | `[-0.021, +0.020]` / `[-0.016, +0.014]` | `0.2060 / 0.1216` | `1.0000 / 1.0000` |
| `full-v4` | `verbose-body` | `recallAt10` / `reciprocalRank` | `0.7166 / 0.5919` | `0.7166 / 0.5933` | `0.0000 / +0.0014` | `[-0.003, +0.003]` / `[-0.012, +0.014]` | `0.0015 / 0.0607` | `1.0000 / 1.0000` |
| `full-v4` | `composite` | `MSC@1024` / `MSC@2048` | `1.0000 / 1.0000` | `0.7000 / 1.0000` | `-0.3000 / 0.0000` | `[-0.467, -0.133]` / `[0.000, 0.000]` | `1.0000 / 0.0015` | `1.0000 / 1.0000` |
| `full-v4` | `real-composite` | `MSC@1024` / `MSC@2048` | `0.0995 / 0.1968` | `0.0579 / 0.1458` | `-0.0417 / -0.0509` | `[-0.134, +0.032]` / `[-0.116, 0.000]` | `0.7998 / 0.9552` | `1.0000 / 1.0000` |
| `full-v4-no-gam-ranker` | `lexical-legacy-30` | `recallAt10` / `reciprocalRank` | `0.3924 / 0.5128` | `0.4165 / 0.5396` | `+0.0241 / +0.0269` | `[-0.016, +0.062]` / `[-0.013, +0.073]` | `0.0517 / 0.0429` | `0.3418 / 0.3418` |
| `full-v4-no-gam-ranker` | `lexical-120` | `recallAt10` / `reciprocalRank` | `0.5484 / 0.6048` | **`0.6142`** / `0.6095` | **`+0.0658`** / `+0.0048` | `[+0.028, +0.107]` / `[-0.038, +0.050]` | `0.0014 / 0.2814` | **`0.0081`** / `1.0000` |
| `full-v4-no-gam-ranker` | `lexical-heldout` | `recallAt10` / `reciprocalRank` | `0.7338 / 0.7088` | **`0.7654`** / `0.7071` | **`+0.0316`** / `-0.0018` | `[+0.006, +0.058]` / `[-0.029, +0.027]` | `0.0014 / 0.2989` | **`0.0295`** / `1.0000` |
| `full-v4-no-gam-ranker` | `identifier-masked` | `recallAt10` / `reciprocalRank` | `0.3768 / 0.2312` | **`0.4284 / 0.2770`** | **`+0.0516 / +0.0458`** | `[+0.012, +0.095]` / `[+0.015, +0.076]` | `0.0014 / 0.0014` | **`0.0144 / 0.0081`** |
| `full-v4-no-gam-ranker` | `verbose-body` | `recallAt10` / `reciprocalRank` | `0.7166 / 0.5919` | **`0.7998 / 0.6828`** | **`+0.0832 / +0.0909`** | `[+0.049, +0.121]` / `[+0.056, +0.128]` | `0.0014 / 0.0014` | **`0.0081 / 0.0081`** |
| `full-v4-no-gam-ranker` | `real-composite` | `MSC@1024` / `MSC@2048` | `0.0995 / 0.1968` | `0.0556 / 0.2014` | `-0.0440 / +0.0046` | `[-0.157, +0.076]` / `[-0.079, +0.088]` | `0.7405 / 0.3701` | `1.0000 / 1.0000` |
| `full-v4-unconditional` | `lexical-legacy-30` | `recallAt10` / `reciprocalRank` | `0.3924 / 0.5128` | `0.3511 / 0.4469` | `-0.0414 / -0.0658` | — | `> 0.05` | `1.0000 / 1.0000` |
| `full-v4-unconditional` | `lexical-120` | `recallAt10` / `reciprocalRank` | `0.5484 / 0.6048` | `0.3912 / 0.4551` | `-0.1572 / -0.1497` | — | `> 0.05` | `1.0000 / 1.0000` |
| `full-v4-unconditional` | `lexical-heldout` | `recallAt10` / `reciprocalRank` | `0.7338 / 0.7088` | `0.6242 / 0.5975` | `-0.1096 / -0.1113` | — | `> 0.05` | `1.0000 / 1.0000` |
| `full-v4-unconditional` | `identifier-masked` | `recallAt10` / `reciprocalRank` | `0.3768 / 0.2312` | `0.2630 / 0.1949` | `-0.1138 / -0.0363` | — | `> 0.05` | `1.0000 / 1.0000` |
| `full-v4-unconditional` | `verbose-body` | `recallAt10` / `reciprocalRank` | `0.7166 / 0.5919` | `0.6082 / 0.5677` | `-0.1084 / -0.0242` | — | `> 0.05` | `1.0000 / 1.0000` |

## Single-lever ablations (`+lever` on top of `full-v3`)

| Arm | `legacy-30` R@10 / MRR | `lex-120` R@10 / MRR | `heldout` R@10 / MRR | `masked` R@10 / MRR | `verbose` R@10 / MRR | `comp` @1024 / @2048 | `real-comp` @2048 | Severe ledger |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `full-v3` (baseline) | `0.3924 / 0.5128` | `0.5484 / 0.6048` | `0.7338 / 0.7088` | `0.3768 / 0.2312` | `0.7166 / 0.5919` | `1.0000 / 1.0000` | `0.1968` | `0.00%` |
| `+two-stage` | `0.3881 / 0.5207` | `0.5461 / 0.6140` | `0.7323 / 0.7040` | `0.3489 / 0.2083` | `0.7272 / 0.6200` | `1.0000 / 1.0000` | `0.2361` | `1.60%` (`14/876`) |
| `+selective-expansion` | `0.3867 / 0.5010` | `0.5427 / 0.6059` | `0.7356 / 0.6966` | `0.3641 / 0.2384` | `0.7169 / 0.6021` | `1.0000 / 1.0000` | `0.1944` | `1.83%` (`16/876`) |
| `+translation` | `0.3841 / 0.5139` | `0.5401 / 0.5956` | `0.7323 / 0.7115` | `0.3701 / 0.2435` | `0.7302 / 0.5972` | `1.0000 / 1.0000` | `0.1829` | `0.68%` (`6/876`) |
| `+commit-walk` | `0.3855 / 0.5348` | **`0.5922 / 0.6231`** | **`0.7580 / 0.7239`** | **`0.4172 / 0.3267`** | **`0.7772 / 0.6506`** | `0.6000 / 0.8667` | **`0.2708`** | `3.31%` (`29/876`) |
| `+change-grammar` | `0.3940 / 0.5162` | `0.5616 / 0.6033` | `0.7503 / 0.7080` | `0.3576 / 0.2312` | `0.7207 / 0.5914` | `1.0000 / 1.0000` | `0.1968` | **`0.00%`** (`0/876`) |
| `+query-terms` | `0.3952 / 0.5111` | `0.5365 / 0.5954` | `0.7313 / 0.7042` | `0.3639 / 0.2356` | `0.7228 / 0.5947` | `1.0000 / 1.0000` | `0.2037` | `0.68%` (`6/876`) |
| `+doc-expansion` | `0.3924 / 0.5103` | `0.5531 / 0.5953` | `0.7344 / 0.6965` | `0.3753 / 0.2323` | `0.7166 / 0.5933` | `1.0000 / 1.0000` | `0.1968` | `1.14%` (`10/876`) |
| `+calibrated-fusion` | `0.3924 / 0.5128` | `0.5484 / 0.6048` | `0.7338 / 0.7088` | `0.3768 / 0.2312` | `0.7166 / 0.5919` | `1.0000 / 1.0000` | `0.1968` | `0.00%` (guard off) |
| `+gam-ranker` | `0.3924 / 0.5128` | `0.5484 / 0.6048` | `0.7338 / 0.7088` | `0.3768 / 0.2312` | `0.7166 / 0.5919` | `1.0000 / 1.0000` | `0.1968` | `0.00%` (guard off) |
| `+diversify` | `0.3924 / 0.5187` | `0.5388 / 0.6040` | `0.7337 / 0.7083` | `0.3757 / 0.2372` | `0.7155 / 0.5935` | `1.0000 / 1.0000` | `0.1968` | **`0.00%`** (`0/876`) |
| `+conformal-brief` | `0.3924 / 0.5128` | `0.5484 / 0.6048` | `0.7338 / 0.7088` | `0.3768 / 0.2312` | `0.7166 / 0.5919` | `1.0000 / 1.0000` | `0.1968` | **`0.00%`** (`0/876`) |
| `+exact-pack` | `0.3924 / 0.5128` | `0.5484 / 0.6048` | `0.7338 / 0.7088` | `0.3768 / 0.2312` | `0.7166 / 0.5919` | `0.7000 / 1.0000` | `0.1736` | `0.23%` (`2/876`) |
| `+role-projection` | `0.3924 / 0.5128` | `0.5484 / 0.6048` | `0.7338 / 0.7088` | `0.3768 / 0.2312` | `0.7166 / 0.5919` | `1.0000 / 1.0000` | `0.1690` | `0.11%` (`1/876`) |
| `+dense-calibrated`¹ | `0.3924 / 0.5128` | `0.5484 / 0.6048` | `0.7338 / 0.7088` | `0.3768 / 0.2312` | `0.7166 / 0.5919` | `1.0000 / 1.0000` | `0.1968` | `0.00%` (offline) |

¹ **Honest `+dense-calibrated` note (`R19`):** In the offline, zero-network qualification suite (`ADR-090`, `ADR-075`), no local embedding server is configured or running, so `embed: true` performs zero network/socket calls and zero vector reads, producing exact parity with `full-v3` (`Δ = 0.0000` on `identifier-masked`, `verbose-body`, and every other stratum). End-to-end calibrated cosine fusion when a local adapter is named is verified deterministically in `test/index-dense-calibrated.test.mjs`.

## Leave-one-out ablations (`full-v4-no-{lever}`)

| Arm | `legacy-30` R@10 / MRR | `lex-120` R@10 / MRR | `heldout` R@10 / MRR | `masked` R@10 / MRR | `verbose` R@10 / MRR | `comp` @1024 / @2048 | `real-comp` @2048 | Severe ledger |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `full-v4` (guarded) | `0.3924 / 0.5103` | `0.5531 / 0.5949` | `0.7344 / 0.6963` | `0.3769 / 0.2325` | `0.7166 / 0.5933` | `0.7000 / 1.0000` | `0.1458` | `1.48%` (`13/876`) |
| `full-v4-no-two-stage` | `0.3917 / 0.5350` | `0.6007 / 0.6201` | `0.7634 / 0.7246` | `0.4415 / 0.3100` | `0.7969 / 0.6709` | `0.6667 / 1.0000` | `0.2245` | `3.20%` (`28/876`) |
| `full-v4-no-selective-expansion` | `0.4137 / 0.5358` | `0.6103 / 0.6123` | `0.7736 / 0.7090` | `0.4241 / 0.2798` | `0.7992 / 0.6849` | `0.7000 / 1.0000` | `0.1782` | `4.00%` (`35/876`) |
| `full-v4-no-translation` | `0.4110 / 0.5383` | `0.6167 / 0.6026` | `0.7681 / 0.6999` | `0.4261 / 0.2778` | `0.7892 / 0.6777` | `0.7000 / 1.0000` | `0.2014` | `3.88%` (`34/876`) |
| `full-v4-no-commit-walk` | `0.4287 / 0.4990` | `0.5485 / 0.5898` | `0.7437 / 0.6936` | `0.3283 / 0.2089` | `0.7447 / 0.6226` | `0.6667 / 1.0000` | `0.1458` | `3.65%` (`32/876`) |
| `full-v4-no-change-grammar` | `0.3873 / 0.5377` | `0.6097 / 0.6093` | `0.7622 / 0.7069` | `0.4080 / 0.2776` | `0.7848 / 0.6830` | `0.6667 / 1.0000` | `0.2014` | `3.65%` (`32/876`) |
| `full-v4-no-query-terms` | `0.3834 / 0.5244` | `0.6219 / 0.6269` | `0.7733 / 0.7129` | `0.4340 / 0.2931` | `0.7975 / 0.6767` | `0.6667 / 1.0000` | `0.2014` | `3.42%` (`30/876`) |
| `full-v4-no-doc-expansion` | `0.4135 / 0.5401` | `0.6244 / 0.6149` | `0.7661 / 0.7112` | `0.4219 / 0.3095` | `0.7959 / 0.6753` | `0.6667 / 1.0000` | `0.1968` | `3.88%` (`34/876`) |
| `full-v4-no-calibrated-fusion` | `0.4165 / 0.5396` | `0.6142 / 0.6095` | `0.7654 / 0.7071` | `0.4284 / 0.2770` | `0.7998 / 0.6828` | `0.6667 / 1.0000` | `0.2014` | `3.65%` (`32/876`) |
| `full-v4-no-gam-ranker` | `0.4165 / 0.5396` | `0.6142 / 0.6095` | `0.7654 / 0.7071` | `0.4284 / 0.2770` | `0.7998 / 0.6828` | `0.6667 / 1.0000` | `0.2014` | `3.65%` (`32/876`) |
| `full-v4-no-diversify` | `0.4115 / 0.5345` | `0.6079 / 0.6104` | `0.7665 / 0.7072` | `0.4299 / 0.2743` | `0.8054 / 0.6827` | `0.6667 / 1.0000` | `0.2014` | `3.65%` (`32/876`) |
| `full-v4-no-conformal-brief` | `0.3924 / 0.5103` | `0.5531 / 0.5949` | `0.7344 / 0.6963` | `0.3769 / 0.2325` | `0.7166 / 0.5933` | `0.7000 / 1.0000` | `0.1458` | `1.48%` (`13/876`) |
| `full-v4-no-exact-pack` | `0.3924 / 0.5103` | `0.5531 / 0.5949` | `0.7344 / 0.6963` | `0.3769 / 0.2325` | `0.7166 / 0.5933` | **`1.0000 / 1.0000`** | `0.2014` | `1.26%` (`11/876`) |
| `full-v4-no-role-projection` | `0.3924 / 0.5103` | `0.5531 / 0.5949` | `0.7344 / 0.6963` | `0.3769 / 0.2325` | `0.7166 / 0.5933` | `0.6667 / 1.0000` | **`0.2361`** | `1.14%` (`10/876`) |

Key ablation findings:
1. **`+commit-walk` (`R06`) is the dominant evidence channel.** Removing `commit-walk` from the unguarded v4 stack (`full-v4-no-gam-ranker` vs `full-v4-no-commit-walk`) costs `-0.0657` R@10 on `lexical-120`, `-0.0217` R@10 on `lexical-heldout`, `-0.1001` R@10 / `-0.0681` MRR on `identifier-masked`, `-0.0551` R@10 / `-0.0602` MRR on `verbose-body`, and `-0.0556` `MSC@2048` on `real-composite`. Its trade-off is higher rank-1 volatility (`3.31%` severe drops, including 4 synthetic `composite` tasks where 2-hop commit walk displaced a direct subtask anchor).
2. **`+change-grammar` (`R07`) is a zero-regression recall gain.** Standalone `+change-grammar` improves `lexical-120` R@10 (`+0.0132`) and `lexical-heldout` R@10 (`+0.0165`) with **`0/876` (`0.00%`) severe drops**; removing it from the v4 stack loses `-0.0292` R@10 on `lexical-legacy-30`, `-0.0204` R@10 on `identifier-masked`, and `-0.0150` R@10 on `verbose-body`.
3. **`+exact-pack` (`R15`) regresses tight `@1024` composite coverage (`1.0000 -> 0.7000`) while holding `@2048` (`1.0000`).** Removing `exact-pack` (`full-v4-no-exact-pack`) restores `composite@1024` to `1.0000` and lifts `real-composite@2048` from `0.1458` to `0.2014`. On tight 1,024 B budgets where `FILES` and `TESTS` compete with `SUBTASKS` framing, the exact DP maximizes covered subtask bits using whichever single facet line is cheapest rather than preserving the high-weight anchor items `nash` selects.
4. **`+role-projection` (`R16`) regresses `real-composite` (`0.1968 -> 0.1690` standalone; removing it lifts `full-v4` `0.1458 -> 0.2361`).** Mined template instantiations inject candidate test/doc paths that displace actual code gold files inside tight `real-composite` budgets.

### Composite & real-composite breakdown by byte budget

| Stratum | Arm | `MSC@1024` | `MSC@2048` | `MSC@4096` | `MSR@2048` | `FC@2048` |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `composite` | `full-v3` | `1.0000` | `1.0000` | `1.0000` | `1.0000` | `0.9056` |
| `composite` | `+exact-pack` | `0.7000` | `1.0000` | `1.0000` | `1.0000` | `0.9056` |
| `composite` | `full-v4` | `0.7000` | `1.0000` | `1.0000` | `1.0000` | `0.9056` |
| `composite` | `full-v4-no-exact-pack` | **`1.0000`** | `1.0000` | `1.0000` | `1.0000` | `0.9044` |
| `real-composite` | `full-v3` | `0.0995` | `0.1968` | `0.1968` | `0.5222` | `0.8611` |
| `real-composite` | `+two-stage` | `0.1065` | `0.2361` | `0.2361` | `0.5432` | `0.8611` |
| `real-composite` | `+commit-walk` | **`0.1273`** | **`0.2708`** | **`0.2801`** | **`0.5685`** | `0.8611` |
| `real-composite` | `full-v4` | `0.0579` | `0.1458` | `0.1898` | `0.4983` | `0.8611` |
| `real-composite` | `full-v4-no-role-projection` | `0.1111` | `0.2361` | `0.2546` | `0.5685` | `0.8611` |

## Per-task regression ledger (`full-v4` vs `full-v3`)

- **Total severe drops (`full-v4`):** **`13 / 876` (`1.48%`, PASS `<= 2.00%`)**, with **`0` saturated rank-1 losses**.
- By comparison: `full-v4-no-gam-ranker` has `32 / 876` (`3.65%`, FAIL), `+commit-walk` has `29 / 876` (`3.31%`, FAIL), and `full-v4-unconditional` has `130 / 876` (`14.84%`, FAIL).

Every severe drop in `full-v4` is accounted for below:

| Task ID | Stratum | `full-v3` | `full-v4` | Δ | Top-1 shift (`v3` → `v4`) | Root cause |
| --- | --- | ---: | ---: | ---: | --- | --- |
| `heldout-2841ecf9056a` / `sample120-2841ecf9056a` | `heldout` / `lex-120` | `1.000` | `0.500` | `-0.500` | `src/index/live.mjs` → `src/index/persist.mjs` | `R09` `history_terms` / `anchor_terms` in preloaded v8 BM25F bundle lifted co-edited neighbor above gold (appears in both `heldout` and `120` samples). |
| `heldout-621578ca42c4` / `sample120-621578ca42c4` | `heldout` / `lex-120` | `1.000` | `0.500` | `-0.500` | `src/studio/public/app.js` → `src/studio/public/shell.css` | Same `R09` v8 FTS expansion fields boosted companion CSS file via shared commit subjects (paired task in both samples). |
| `heldout-ca997baa0898` / `sample120-ca997baa0898` | `heldout` / `lex-120` | `1.000` | `0.500` | `-0.500` | `docs/plans/0007-studio-local-dashboard.md` → `src/studio/public/control.js` | `R09` `anchor_terms` from plan references promoted implementation JS above the edited plan doc (paired task in both samples). |
| `heldout-f80194e763a0` | `heldout` | `1.000` | `0.200` | `-0.800` | `docs/plans/0006-local-work-and-knowledge.md` → `docs/reviews/0005-production-readiness.md` | `R09` `history_terms` on frequently updated review doc outranked target plan doc. |
| `masked-19f6858262f4` | `masked` | `1.000` | `0.045` | `-0.955` | `src/commands/slice.mjs` → `src/commands/work.mjs` | Masked query had no literal identifier; `R09` `history_terms` favored sibling command with denser historical mentions. |
| `sample120-15f5c1d9cbb3` | `lex-120` | `1.000` | `0.333` | `-0.667` | `src/commands/help.mjs` → `src/agenthooks/render.mjs` | `R09` `anchor_terms` boosted `render.mjs` on generic CLI rendering vocabulary. |
| `verbose-6c16a100690a` | `verbose` | `1.000` | `0.333` | `-0.667` | `src/index/map.mjs` → `src/commands/help.mjs` | `R09` `history_terms` on verbose commit body promoted `help.mjs` over `map.mjs`. |
| `real-composite-005` | `real-composite` | `0.333` | `0.000` | `-0.333` | gold dropped at `2048 B` | `R15` `exact-pack` + `R16` `role-projection` crowded out one subtask's gold path. |
| `real-composite-008` | `real-composite` | `0.500` | `0.000` | `-0.500` | gold dropped at `2048 B` | Same `R15` + `R16` budget contention at `2048 B`. |
| `real-composite-036` | `real-composite` | `1.000` | `0.000` | `-1.000` | gold dropped at `2048 B` | Same `R15` + `R16` budget contention at `2048 B`. |

## External repository qualification (`--corpus-repo`)

Sibling repositories checked for `loadV4Corpus` eligibility (`>= 220` untangled first-parent commits):
- `simt-ui` (72 untangled commits), `simt-space` (96), and `simt-api` (42) were below the 220-commit floor (on small histories, guarded v4 falls back to v3 by design).
- **`../simt-app`** (3,534 tracked files, >4,000 commits) qualified with **510 ranking tasks** (`210` `lexical-heldout`, `150` `identifier-masked`, `150` `verbose-body`, `210` unique base SHAs, `0` missing observations).

Across all 210 `../simt-app` base SHAs, `learning_state` reproduced the same calibration and guarding properties seen on `simt-dev`:
- `ranker_adoption_v4`: refused on `210/210` bases (`regression-budget-exceeded`).
- `holdoutEce`: mean `0.0106`, median `0.0114` (`<= 0.05` **PASS**).
- `conformalCoverage` (`α = 0.1`): mean `0.9230`, median `0.9218` (inside `[0.87, 0.95]` **PASS**).

| Arm (`../simt-app`, `n=510`) | Stratum | `full-v3` R@10 / MRR | Candidate R@10 / MRR | Δ R@10 (95% CI, `q_Sup`) | Δ MRR (95% CI, `q_Sup`) | Severe ledger |
| --- | --- | ---: | ---: | --- | --- | ---: |
| `full-v4` (guarded) | `lexical-heldout` | `0.6301 / 0.6781` | `0.6354 / 0.6776` | `+0.0053` (`[+0.0001, +0.0115]`, `0.0659`) | `-0.0005` (`[-0.0082, +0.0073]`, `0.6486`) | **`0.78%`** (`4/510`) |
| `full-v4` (guarded) | `identifier-masked` | `0.2638 / 0.2375` | **`0.2761`** / `0.2382` | **`+0.0123`** (`[+0.0019, +0.0306]`, **`0.0420`**) | `+0.0007` (`[-0.0042, +0.0057]`, `0.5574`) | — |
| `full-v4` (guarded) | `verbose-body` | `0.7281 / 0.7775` | `0.7265 / 0.7740` | `-0.0017` (`[-0.0050, 0.0000]`, `1.0000`) | `-0.0035` (`[-0.0114, +0.0021]`, `0.9438`) | — |
| `full-v4-no-gam-ranker` | `lexical-heldout` | `0.6301 / 0.6781` | **`0.6748 / 0.6978`** | **`+0.0446`** (`[+0.0144, +0.0723]`, **`0.0030`**) | `+0.0197` (`[-0.0102, +0.0513]`, `0.0919`) | `4.71%` (`24/510`) |
| `full-v4-no-gam-ranker` | `identifier-masked` | `0.2638 / 0.2375` | **`0.3113 / 0.2823`** | **`+0.0475`** (`[+0.0252, +0.0729]`, **`0.0030`**) | **`+0.0448`** (`[+0.0126, +0.0794]`, **`0.0048`**) | — |
| `full-v4-no-gam-ranker` | `verbose-body` | `0.7281 / 0.7775` | **`0.7564 / 0.8017`** | `+0.0283` (`[-0.0051, +0.0640]`, `0.0626`) | `+0.0242` (`[-0.0078, +0.0589]`, `0.0919`) | — |
| `full-v4-unconditional` | `lexical-heldout` | `0.6301 / 0.6781` | `0.5556 / 0.6406` | `-0.0745` (`[-0.1137, -0.0324]`, `1.0000`) | `-0.0375` (`[-0.0758, +0.0032]`, `1.0000`) | `11.96%` (`61/510`) |
| `full-v4-unconditional` | `identifier-masked` | `0.2638 / 0.2375` | `0.2556 / 0.2497` | `-0.0082` (`[-0.0387, +0.0265]`, `1.0000`) | `+0.0122` (`[-0.0282, +0.0505]`, `1.0000`) | — |
| `full-v4-unconditional` | `verbose-body` | `0.7281 / 0.7775` | `0.6157 / 0.7614` | `-0.1124` (`[-0.1498, -0.0761]`, `1.0000`) | `-0.0161` (`[-0.0595, +0.0301]`, `1.0000`) | — |

The external repository confirms both halves of the internal result: (1) forcing GAM adoption unconditionally causes severe regression (`11.96%` severe drops), validating the R12 guard; and (2) the unguarded v4 evidence channels generalize out-of-repo (`+0.0446` R@10 on `lexical-heldout` and `+0.0475` R@10 / `+0.0448` MRR on `identifier-masked`, both BH `q <= 0.005`), but still exceed the `2%` severe-drop ceiling (`4.71%`).

## 10,000-file and 50,000-file warm scale (`scale.json`)

Measured cleanly on an idle machine (20 warm samples after 1 priming run; `index-full` and `index-incremental` measured once at 50k):

| Files | Surface | Baseline (`v3` / prior) p50 ms | Candidate p50 ms | Candidate p95 ms | §2 target | Verdict |
| ---: | --- | ---: | ---: | ---: | ---: | --- |
| 10,000 | `map` (v2) | `70.38` | `67.56` | `75.55` | — | — |
| 10,000 | `map-v3` | `70.38` | **`65.65`** | `70.69` | `<= 90 ms` | **PASS** (down from `85.88 ms` in Plan 0006) |
| 10,000 | `map-v4` | `65.65` (`map-v3`) | **`81.21`** | `85.59` | `<= 90 ms` | **PASS** |
| 10,000 | `brief` (v2) | `99.64` | `99.38` | `113.54` | — | — |
| 10,000 | `brief-v3` | `99.64` | `101.02` | `104.53` | `<= 120 ms` | **PASS** |
| 10,000 | `brief-v4` | `101.02` (`brief-v3`) | **`105.53`** | `116.64` | `<= 120 ms` | **PASS** |
| 10,000 | `impact` / `why` | `167.45 / 16.52` | `165.84 / 16.67` | `184.14 / 18.66` | — | — |
| 10,000 | `check` / `gate` | `287.47 / 294.81` | `312.79 / 409.91` | `320.35 / 437.88` | — | — |
| 10,000 | `prompt-submit` | `148.34` | `144.81` | `149.72` | — | — |
| 50,000 | `index-full` (incl. v4 training) | — | **`26716.75`** (`26.72 s`) | `26716.75` | `<= 45 s` | **PASS** |
| 50,000 | `index-incremental` (1-file commit) | — | **`1998.03`** (`1.998 s`) | `1998.03` | `<= 2.0 s` | **PASS** |
| 50,000 | `map` (v2) | — | `195.05` | `213.07` | — | — |
| 50,000 | `map-v3` | — | `204.76` | `214.32` | `<= 180 ms` | **MISS** (down `-31.6%` from `299.52 ms` in Plan 0006) |
| 50,000 | `map-v4` | `204.76` (`map-v3`) | `241.46` | `258.99` | `<= 180 ms` | **MISS** |
| 50,000 | `brief` (v2) | — | `402.66` | `440.76` | — | — |
| 50,000 | `brief-v3` | — | `415.67` | `447.26` | `<= 260 ms` | **MISS** (down `-20.2%` from `520.98 ms` in Plan 0006) |
| 50,000 | `brief-v4` | `415.67` (`brief-v3`) | `416.43` | `431.29` | `<= 260 ms` | **MISS** |
| 50,000 | `impact` / `why` | — | `745.11 / 32.36` | `764.48 / 37.13` | — | — |
| 50,000 | `check` / `gate` | — | `840.28 / 1060.32` | `904.06 / 1131.44` | — | — |
| 50,000 | `prompt-submit` | — | `491.87` | `506.11` | p95 `<= 300 ms` | **MISS** (down from `580.11 ms`) |

`map` phase medians (`measureMapPhases`):
- At 10k files: `{ ftsMs: 34.46, entityMs: 72.41, graphMs: 15.81, couplingMs: 71.25, packMs: 0.06 }` (improved from `{ 36.84, 94.64, 16.32, 72.68, 0.06 }` in Plan 0006).
- At 50k files: `{ ftsMs: 192.73, entityMs: 410.86, graphMs: 107.99, couplingMs: 388.03, packMs: 0.06 }` (improved from `{ 235.39, 572.05, 130.08, 398.98, 0.06 }` in Plan 0006; remaining gap to the 180 ms 50k `map` bar is SQLite FTS + entity/coupling lookup overhead at 50k rows).

## Honest per-lever verdicts (`R20` → `R23`)

| Lever | Verdict | Evidence basis |
| --- | --- | --- |
| `R25` — Two-stage candidate generation & channel registry | **Keep in `--retrieval v4` (opt-in)** | Lifts `verbose-body` MRR (`+0.0280`, `qSup=0.0325`) and `real-composite` `MSC@2048` (`+0.0394`) with `1.60%` severe drops, and enables deep candidate recall in the full stack (`-10.8 / -5.8 pts` top-30 miss drop), but drops `identifier-masked` standalone (`-0.0229` MRR). |
| `R26` — Selective, graded query expansion | **Keep in `--retrieval v4` (opt-in)** | Unblocks real-query expansion (`0% -> 98%` activation on `lexical-heldout` in unguarded stack) with `1.83%` severe drops (`<= 2%`), lifting `verbose-body` MRR (`+0.0101`) and `identifier-masked` MRR (`+0.0072`), while trailing slightly on `lexical-heldout` MRR (`-0.0123`). |
| `R05` — Hunk-aligned IBM Model 1 translation | **Keep in `--retrieval v4` (opt-in)** | Low regression (`0.68%` severe drops), improves `identifier-masked` MRR (`+0.0123`) and `verbose-body` R@10 (`+0.0136`), neutral on `lexical-heldout`. |
| `R06` — Commit click-graph walk with restart | **Keep in `--retrieval v4` (opt-in); tighten head guard before default** | Strongest single-lever lift across real strata (`lexical-120` R@10 `+0.0438`, `lexical-heldout` R@10 `+0.0243`, `identifier-masked` MRR `+0.0955`, `verbose-body` MRR `+0.0586`, `real-composite` `+0.0741`), validated out-of-repo on `simt-app`, but causes `3.31%` severe drops (`> 2%`) and `-0.1333` on synthetic `composite@2048`. |
| `R07` — Role-level change-set grammar | **Promote-ready (zero regression); keep in v4** | `0/876` (`0.00%`) severe drops; lifts `lexical-120` R@10 (`+0.0132`) and `lexical-heldout` R@10 (`+0.0165`) while preserving MRR (`-0.0008`). |
| `R08` — Key-concept query term weighting | **Keep in `--retrieval v4` (opt-in)** | Low regression (`0.68%` severe drops), slight lift on `verbose-body` (`+0.0062` R@10) and `real-composite` (`+0.0069`), slight drag on `lexical-120` (`-0.0119` R@10). |
| `R09` — `history_terms` & `anchor_terms` expansion fields | **Keep in `--retrieval v4` (opt-in)** | Low regression (`1.14%` severe drops), neutral/slight R@10 gain on `lexical-120` (`+0.0047`), responsible for the 10 ranking-stratum severe drops when preloaded under fallback; keep gated to `v4`. |
| `R10` / `R11` — Self-supervised training & calibrated log-odds fusion | **Keep in `--retrieval v4` (opt-in)** | Achieves candidate held-out ECE `0.0128` (`simt-dev`) / `0.0114` (`simt-app`) (`<= 0.05`), but top-1 ECE (`0.0960`) remains above `0.05` and fusion remains guarded behind R12 adoption. |
| `R12` — Guarded monotone GAM ranker | **Guard validated; keep opt-in (do not promote)** | Refused adoption on `287/287` `simt-dev` and `210/210` `simt-app` bases; forcing it unconditionally (`full-v4-unconditional`) degraded R@10 by `-0.11` to `-0.16` and drove severe drops to `14.84%` / `11.96%`. The guard worked exactly as designed. |
| `R13` — Protected-head xQuAD diversification | **Promote-ready (zero regression); keep in v4** | `0/876` (`0.00%`) severe drops; slight MRR gain on `identifier-masked` (`+0.0060`, `qSup=0.0325`) and `lexical-legacy-30` (`+0.0060`) with rank 1–3 protection intact. |
| `R14` — Conformal retrieval sets & `brief` confidence | **Keep in `--retrieval v4` (opt-in)** | Empirical held-out coverage `0.9385` (`simt-dev`) and `0.9218` (`simt-app`) cleanly inside `[0.87, 0.95]`, with `0/876` regressions on `composite` / `real-composite` (`+conformal-brief`). |
| `R15` — Exact leximin knapsack packer | **Keep opt-in (`v4` only; needs `@1024` facet-priority fix)** | Preserves `1.0000` at `composite@2048`, but drops `composite@1024` (`1.0000 -> 0.7000`) and `real-composite@2048` (`0.1968 -> 0.1736`) relative to Nash packing on tight budgets. |
| `R16` — v4 per-subtask role projection | **Keep opt-in (`v4` only; needs precision gating)** | Neutral on synthetic `composite` (`1.0000 / 1.0000`), but drops `real-composite@2048` (`0.1968 -> 0.1690`; removing it raises `full-v4` `0.1458 -> 0.2361`). |
| `R17` / `R18` — CSR graph snapshot & SQLite entity directory | **Already shipped in index v8** | Reduced 50k `map-v3` `-31.6%` (`299.5 -> 204.8 ms`), 50k `brief-v3` `-20.2%` (`521.0 -> 415.7 ms`), 50k `entityMs` `-28.2%` (`572.1 -> 410.9 ms`), and kept 50k `index-full` at `26.72 s` (`<= 45 s`); further 50k warm-query work is still needed to clear `180 ms` / `260 ms`. |
| `R19` — Optional local dense channel | **Keep explicit opt-in (`--embed` + named local adapter)** | Offline zero-socket no-op confirmed (`0.00%` drift across all 876 tasks); adapter-present calibration verified by unit tests (`ADR-090`, `ADR-075`). |
| **Rollout decision (`P1`, `R23`)** | **Keep `v3` as default; ship `--retrieval v4` opt-in** | `full-v4` fails §2 superiority gates on `lexical-legacy-30`, `lexical-120`, `lexical-heldout`, `identifier-masked`, `verbose-body`, `composite@1024`, and `real-composite`, as well as 50k warm latency bars (`241.5 vs 180 ms`, `416.4 vs 260 ms`, `506.1 vs 300 ms`). Per `ADR-252` and `ADR-273`, `v3` stays default and `--retrieval v4` ships opt-in with `--retrieval v3|v2|v1` rollback on the same schema-v8 cache. |

## Reproduce

```sh
SIMT_CACHE_DIR=/tmp/r20_simt_cache node scripts/qualify-retrieval.mjs . /tmp/r20_qual quality --suite v4
SIMT_CACHE_DIR=/tmp/r20_simt_cache node scripts/qualify-retrieval.mjs . /tmp/r20_uncond quality --suite v4 --arms full-v3,full-v4-unconditional
node scripts/qualify-retrieval.mjs . /tmp/r20_scale scale --suite v4
SIMT_CACHE_DIR=/tmp/r20_ext_app_cache node scripts/qualify-retrieval.mjs . /tmp/r20_ext_app quality --suite v4 --corpus-repo ../simt-app --strata lexical-heldout,identifier-masked,verbose-body --arms full-v3,full-v4,full-v4-no-gam-ranker,full-v4-unconditional
```
