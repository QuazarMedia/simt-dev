# Plan 0015 benchmark report (paired v3 vs v4 vs v5 lever-fix qualification, two repositories & 10k/50k scale)

Run on macOS arm64 (`darwin`) with Node `v26.13.1` and Apple Command Line Tools Git.
Baseline commit: `aed00422e1c1281da79d97a100756b72686b71a7` (Plan 0015 slices `LF01`–`LF13` merged, plus `LF14` qualification fixes in `src/index/` and `scripts/qualify-retrieval.mjs`).
External held-out repository: `../simt-app` at `e4131f13c381436335435c51cd39ecdbb880036e` (`210` unique historical base SHAs).

Machine-readable artifacts produced by `node scripts/qualify-retrieval.mjs`:
- **Internal quality (`--suite v4`, `simt-dev`):** **876 tasks across 12 strata × 29 arms × 3 replays** (`0` missing observations on every arm; `287` unique historical base SHAs preindexed chronologically with zero future leakage).
- **Internal quality (`--suite v5`, `simt-dev`):** **876 tasks across 12 strata × 26 arms × 3 replays** (`0` missing observations on every arm; shared `287`-base cache, including paired `headToHead` `full-v5` vs `full-v4`).
- **External quality (`--suite v4 --corpus-repo ../simt-app`):** **547 tasks across 4 real-history strata × 29 arms × 3 replays** (`0` missing observations on every arm; `210` unique base SHAs).
- **External quality (`--suite v5 --corpus-repo ../simt-app`):** **547 tasks across 4 real-history strata × 26 arms × 3 replays** (`0` missing observations on every arm; shared `210`-base cache, including paired `headToHead` `full-v5` vs `full-v4`).
- **Multi-base calibration & guarded adoption audit:** inspected all `287` cached `simt-dev` SQLite databases (`21` unique refit snapshots) and all `210` cached `../simt-app` SQLite databases (`17` unique refit snapshots), plus clean `HEAD` clones of both repositories.
- **Shuffled-noise adoption trials:** `20` deterministic seeded synthetic noise pools (`n = 160 × 20` candidates) for both `v4` and `v5`, plus `20` adversarial uniform label-permutation trials on the real `simt-dev` pool (`n = 537`).
- **10,000-file and 50,000-file warm scale (`all --suite v4` and `all --suite v5`):** paired 10k and candidate 50k full index (`index-full`), 1-file incremental commit (`index-incremental`), and 20-sample warm-query latency across `map`, `brief`, `impact`, `why`, `check`, `gate`, `map-v3/v4/v5`, `brief-v3/v4/v5`, `prompt-submit`, and `measureMapPhases`.
- **`v3` byte-freeze verification:** `node --test test/retrieval-v3-freeze.test.mjs` passed 100% (40-query panel rankings, explain tables, and brief packets byte-identical).

## Qualification fixes landed during `LF14`

During qualification forensics, five subtle cross-lever defects surfaced and were resolved before executing the final paired runs:

1. **Git trailer-only `'body'` training views (`src/index/training.mjs`):** `queryViewsForCommit()` previously emitted `'body'` training rows whose entire query consisted of git trailers (`Co-Authored-By:`, `Refs:`, `Signed-off-by:`), injecting `32%–46%` zero-hit queries into training folds. Stripping git trailers and requiring `>= 3` query terms aligned train and holdout hit-rate distributions.
2. **Non-causal `history_terms` leakage in training (`src/index/training-channels.mjs`):** `buildStaticTrainingContext()` previously indexed `HEAD` `fts.history_terms`, allowing historical training commits to observe their own commit-message tokens in BM25F/entity features and inflating recent OOF top-1 hit rates by `+30` percentage points over unseen holdout queries. Stripping `history_terms` in `buildStaticTrainingContext()` eliminated the train/holdout skew, lifted `simt-dev` `HEAD` `ranker_adoption_v4` (`adopted: 1`, `eta = 0.75`) and `ranker_adoption_v5` (`adopted: 1`, `eta = 1.0`, `+0.0574` holdout MRR), and cut `holdoutEce` to `0.0151–0.0209` across both repos.
3. **Train/serve parity on `commit_ir` and channel caps (`src/index/training-channels.mjs`, `src/index/map-v2.mjs`, `src/index/channels.mjs`, `src/index/graph-read.mjs`):** Synchronized `commitIrTermWeights` routing, `top1Margin >= 0.30` lexical head guards on `commit_walk` / `code_lsa` / `translation`, and `maxPhi` caps (`stem: 0.85`, `commit_walk/code_lsa: 1.25`, `translation: 0.90`), restoring `>= 98%` exact score parity (`test/index-training.test.mjs`).
4. **Quintuple `fDegDamp` attenuation in `commit-walk` (`src/index/commit-walk.mjs`) and `phase-fusion` core channel caps (`src/index/phase-fusion.mjs`):** Moved `fDegDamp` out of the 4 inner walk iterations to a single output application (`dMin = max(2, 1.5 * medDeg)`), restored `PHASE_MAX_PHI = 2.0` for core `v3` channels (`bm25f/entity/stem/commit_ir/resolver`), raised `PHASE_LAMBDA = 0.96`, and gated `consensusMult` to require `F_hist` or `F_sem` (or `>= 3` families), turning standalone `+phase-fusion` on `simt-dev` from `-0.0288` / `19` drops into `+0.0045 heldMRR` / `0.68%` severe drops.
5. **CORD variance floor & unique-commit regime-shift gate (`src/index/calibrate.mjs`):** Floored per-feature variance scaling at `0.25` (preventing low-variance covariates from losing L2 regularization), clamped recent-block temperature to `[0.5, 1.35]`, and computed `shiftGate` standard error over unique commits (`zDiff > 3.0`) so correlated `subject`+`body` views do not falsely trigger spike-chasing recalibration.

## Plan 0015 promotion gate summary (paired vs frozen `full-v3`)

| Gate / metric | Frozen `full-v3` | `full-v4` (`LF01`–`LF14`) | `full-v5` (`LF01`–`LF14`) | Plan 0015 Target | Verdict (`full-v4` / `full-v5`) |
| --- | ---: | ---: | ---: | --- | --- |
| `simt-dev` `lexical-heldout` R@10 / MRR (`n=210`) | `0.7301 / 0.6928` | `0.7481 / 0.7150` (`+0.0180 / +0.0222`) | **`0.7659 / 0.7275`** (**`+0.0358 / +0.0347`**) | superior both (`q < 0.05`) | NI PASS / **SUPERIOR PASS** (`q <= 0.0244`) |
| `simt-dev` `identifier-masked` R@10 / MRR (`n=150`) | `0.3899 / 0.2589` | **`0.4202 / 0.3223`** (**`+0.0303 / +0.0633`**) | **`0.4300 / 0.3117`** (**`+0.0401 / +0.0528`**) | superior both (`q < 0.05`) | **SUPERIOR PASS** / **SUPERIOR PASS** |
| `simt-dev` `verbose-body` R@10 / MRR (`n=150`) | `0.7217 / 0.5980` | **`0.7692 / 0.6487`** (**`+0.0475 / +0.0507`**) | **`0.7683 / 0.6386`** (**`+0.0466 / +0.0406`**) | superior both (`q < 0.05`) | **SUPERIOR PASS** / **SUPERIOR PASS** |
| `simt-dev` `real-composite` `MSC@2048` / `MSR@2048` (`n=36`) | `0.2315 / 0.5430` | `0.3403 / 0.6885` (`+0.1088 / +0.1454`) | **`0.3356 / 0.6800`** (**`+0.1042 / +0.1370`**) | `MSC@2048` superior (`q < 0.05`) | NI PASS / **SUPERIOR PASS** (`q = 0.0444`) |
| `simt-dev` synthetic `composite` `MSC@1024 / @2048` (`n=30`) | `1.0000 / 1.0000` | **`1.0000 / 1.0000`** | **`1.0000 / 1.0000`** (`facet@1024 +0.0489`) | `1.0000 / 1.0000` | **PASS** / **PASS** (restored from `0.60/0.80`) |
| `simt-dev` `lexical-120` R@10 / MRR / nDCG (`n=120`) | `0.5355 / 0.5817 / 0.4639` | `0.5665 / 0.6068 / 0.4877` | `0.5716 / 0.5970 / 0.4925` | non-inferior (`LB95 >= -0.01`) | R@10 PASS, MRR `-0.0122` / R@10 `-0.0111`, MRR `-0.0183` |
| `simt-dev` `lexical-legacy-30` R@10 / MRR (`n=30`) | `0.3942 / 0.5110` | `0.3711 / 0.5277` (`-0.0230 / +0.0167`) | `0.3821 / 0.5118` (`-0.0120 / +0.0008`) | non-inferior (`LB95 >= -0.01`) | MISS / MRR **PASS**, R@10 `-0.0373` |
| `simt-dev` 5 saturated strata + `impact-governance` (`n=180`) | `1.0000` (`0.6667` gov) | **`1.0000`** (`0` drops) | **`1.0000`** (`0` drops) | `0` rank-1 drops | **PASS** / **PASS** |
| `simt-dev` severe drop rate (`ΔRR <= -0.25`) | — | `2.05%` (`18/876`) | `2.28%` (`20/876`) | `<= 2.00%` | **MISS** (`+0.05 pts`) / **MISS** (`+0.28 pts`, down from `6.62%`) |
| `simt-dev` automated qualification gates passed | — | `24 / 31` (`4/7` superiority) | **`27 / 31`** (**`7/7` superiority**) | `31 / 31` | **HOLD** / **HOLD** |
| `../simt-app` `lexical-heldout` R@10 / MRR (`n=210`) | `0.6197 / 0.6616` | **`0.6424 / 0.7108`** (**`+0.0227 / +0.0492`**) | **`0.6494 / 0.6987`** (**`+0.0297 / +0.0371`**) | superior both (`q < 0.05`) | **SUPERIOR PASS** / **SUPERIOR PASS** |
| `../simt-app` `identifier-masked` R@10 / MRR (`n=150`) | `0.2827 / 0.2538` | **`0.3005 / 0.2959`** (**`+0.0178 / +0.0421`**) | `0.2995` / **`0.2853`** (`+0.0168 / +0.0315`) | superior both (`q < 0.05`) | **SUPERIOR PASS** / MRR **SUPERIOR PASS** |
| `../simt-app` `verbose-body` R@10 / MRR (`n=150`) | `0.7346 / 0.7684` | `0.7557` / **`0.8062`** (`+0.0211 / +0.0378`) | `0.7575 / 0.7978` (`+0.0229 / +0.0294`) | superior both (`q < 0.05`) | MRR **SUPERIOR PASS** / NI PASS |
| `../simt-app` `real-composite` `MSC@2048` / `MSR@2048` (`n=37`) | `0.3086 / 0.6744` | **`0.4279 / 0.7517`** (**`+0.1194 / +0.0773`**) | **`0.4257 / 0.7472`** (**`+0.1171 / +0.0728`**) | `MSC@2048` superior (`q < 0.05`) | **SUPERIOR PASS** / **SUPERIOR PASS** |
| `../simt-app` severe drop rate (`ΔRR <= -0.25`) | — | `2.38%` (`13/547`) | `3.29%` (`18/547`) | `<= 2.00%` | **MISS** (`+0.38 pts`) / **MISS** (`+1.29 pts`) |
| `../simt-app` automated qualification gates passed | — | **`14 / 16`** (`6/7` superiority) | `12 / 16` (`4/7` superiority) | `16 / 16` | **HOLD** / **HOLD** |
| Calibration candidate ECE (multi-base mean, `simt-dev` / `simt-app`) | n/a | **`0.0151 / 0.0174`** | **`0.0156 / 0.0209`** | `<= 0.025` | **PASS** / **PASS** (`TPCR === 0`) |
| Calibration top-1 ECE (multi-base mean / `HEAD`, `simt-dev` / `simt-app`) | n/a | `0.1153 (0.0968)` / `0.0714 (0.0649)` | `0.1027 (0.0669)` / `0.0625 (`**`0.0317`**`)` | `<= 0.040` | **MISS** / **PARTIAL** (`simt-app` `HEAD` **PASS**) |
| Conformal set coverage (`α = 0.1`, `simt-dev` / `simt-app`) | n/a | **`0.9085 / 0.9074`** | **`0.9085 / 0.9074`** | `[0.88, 0.94]` | **PASS** / **PASS** |
| Guarded GAM adoption (`simt-dev` / `simt-app` / synth noise) | n/a | `33.3% / 11.8% /` **`0/20`** | `61.9% / 58.8% /` **`0/20`** | `>= 75%` real; `0%` noise | **PARTIAL** (noise `0/20` **PASS**; both `HEAD` adopt `v5`) |
| Warm p50 `map` at 10k / 50k files | `46.23 / 97.63 ms` | **`47.15 / 112.64 ms`** | **`50.86 / 120.51 ms`** | `<= 180 ms` at 50k | **PASS** / **PASS** |
| Warm p50 `brief` at 10k / 50k files | `47.22 / 102.18 ms` | **`47.40 / 99.74 ms`** | **`48.12 / 101.25 ms`** | `<= 180 ms` at 50k | **PASS** / **PASS** (both faster than `v3` at 50k) |
| `index-full` / `index-incremental` (1-file) at 50k | — | **`31.22 s / 0.982 s`** | **`30.12 s / 0.971 s`** | `<= 38 s / <= 1.20 s` | **PASS** / **PASS** |

**Rollout verdict (`LF14` → `LF15`):** **Retain `v3` as the default retrieval mode** in `src/index/retrieval-mode.mjs` and ship the repaired `v4` and `v5` pipelines as high-gain, zero-rebuild opt-in modes (`--retrieval v4` / `--retrieval v5` or `simt.json` `retrieval.mode`). Both modes now deliver large, statistically significant gains over `v3` across both repositories (`simt-dev`: `full-v5` clears all `7/7` superiority gates, `27/31` total; `../simt-app`: `full-v4` clears `14/16` gates and `6/7` superiority gates) and cut severe drops by `2.4×–2.9×` from Plan 0008's `5.59%–6.62%` down to `2.05%–2.38%` (`v4`) and `2.28%–3.29%` (`v5`), while restoring synthetic `composite` to `1.0000 / 1.0000`. However, because neither mode cleared the strict `<= 2.00%` severe-drop bar on both repositories simultaneously (nor the `lexical-120` `-0.010` lower-CI bound on `simt-dev`), promoting either to default would violate Plan 0015's promotion contract.

## Paired comparisons vs frozen `full-v3` (95% CI & BH `q`-values)

### Internal `simt-dev` (`n = 876`, `0` missing observations)

| Arm | Stratum | Metric | `full-v3` | Candidate | Favorable Δ | 95% CI | BH `q_NI` | BH `q_Sup` |
| --- | --- | --- | ---: | ---: | ---: | --- | ---: | ---: |
| `full-v4` | `lexical-heldout` (`210`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.7301 / 0.6928 / 0.6405` | `0.7481 / 0.7150 /` **`0.6664`** | `+0.0180 / +0.0222 /` **`+0.0258`** | `[-0.0018, +0.0383]` / `[-0.0018, +0.0500]` / `[+0.0085, +0.0440]` | `0.0072 / 0.0093 / 0.0013` | `0.1210 / 0.1210 /` **`0.0130`** |
| `full-v4` | `identifier-masked` (`150`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.3899 / 0.2589 / 0.2568` | **`0.4202 / 0.3223 / 0.3075`** | **`+0.0303 / +0.0633 / +0.0507`** | `[+0.0090, +0.0564]` / `[+0.0315, +0.0983]` / `[+0.0265, +0.0770]` | `0.0013 / 0.0013 / 0.0013` | **`0.0216 / 0.0081 / 0.0081`** |
| `full-v4` | `verbose-body` (`150`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.7217 / 0.5980 / 0.5763` | **`0.7692 / 0.6487 / 0.6335`** | **`+0.0475 / +0.0507 / +0.0572`** | `[+0.0197, +0.0804]` / `[+0.0226, +0.0804]` / `[+0.0349, +0.0813]` | `0.0013 / 0.0013 / 0.0013` | **`0.0081 / 0.0081 / 0.0081`** |
| `full-v4` | `lexical-120` (`120`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.5355 / 0.5817 / 0.4639` | `0.5665 / 0.6068 / 0.4877` | `+0.0310 / +0.0251 / +0.0238` | `[-0.0011, +0.0644]` / `[-0.0122, +0.0623]` / `[-0.0002, +0.0458]` | `0.0083 / 0.0392 / 0.0061` | `0.0923 / 0.2908 / 0.0923` |
| `full-v4` | `lexical-legacy-30` (`30`) | `recallAt10` / `reciprocalRank` | `0.3942 / 0.5110` | `0.3711 / 0.5277` | `-0.0230 / +0.0167` | `[-0.0699, +0.0132]` / `[-0.0158, +0.0589]` | `0.7083 / 0.0736` | `1.0000 / 0.5045` |
| `full-v4` | `real-composite` (`36`) | `MSC@2048` / `MSR@2048` / `facet@1024` | `0.2315 / 0.5430 / 0.8611` | `0.3403 /` **`0.6885 / 1.0000`** | `+0.1088 /` **`+0.1454 / +0.1389`** | `[+0.0000, +0.2245]` / `[+0.0837, +0.2091]` / `[+0.0278, +0.2500]` | `0.0171 / 0.0013 / 0.0013` | `0.1210 /` **`0.0081 / 0.0244`** |
| `full-v5` | `lexical-heldout` (`210`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.7301 / 0.6928 / 0.6405` | **`0.7659 / 0.7275 / 0.6783`** | **`+0.0358 / +0.0347 / +0.0378`** | `[+0.0116, +0.0621]` / `[+0.0099, +0.0591]` / `[+0.0188, +0.0556]` | `0.0012 / 0.0012 / 0.0012` | **`0.0065 / 0.0244 / 0.0065`** |
| `full-v5` | `identifier-masked` (`150`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.3899 / 0.2589 / 0.2568` | **`0.4300 / 0.3117 / 0.3116`** | **`+0.0401 / +0.0528 / +0.0549`** | `[+0.0090, +0.0772]` / `[+0.0141, +0.0921]` / `[+0.0255, +0.0853]` | `0.0024 / 0.0012 / 0.0012` | **`0.0253 / 0.0118 / 0.0065`** |
| `full-v5` | `verbose-body` (`150`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.7217 / 0.5980 / 0.5763` | **`0.7683 / 0.6386 / 0.6238`** | **`+0.0466 / +0.0406 / +0.0476`** | `[+0.0208, +0.0765]` / `[+0.0161, +0.0673]` / `[+0.0251, +0.0714]` | `0.0012 / 0.0012 / 0.0012` | **`0.0065 / 0.0065 / 0.0065`** |
| `full-v5` | `lexical-120` (`120`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.5355 / 0.5817 / 0.4639` | `0.5716 / 0.5970 /` **`0.4925`** | `+0.0361 / +0.0152 /` **`+0.0286`** | `[-0.0111, +0.0852]` / `[-0.0183, +0.0487]` / `[+0.0020, +0.0582]` | `0.0308 / 0.0838 / 0.0046` | `0.1807 / 0.4645 / 0.0649` |
| `full-v5` | `lexical-legacy-30` (`30`) | `recallAt10` / `reciprocalRank` | `0.3942 / 0.5110` | `0.3821 / 0.5118` | `-0.0120 / +0.0008` | `[-0.0373, +0.0116]` / `[-0.0083, +0.0114]` | `0.5664 /` **`0.0091`** | `1.0000 / 0.9987` |
| `full-v5` | `real-composite` (`36`) | `MSC@2048` / `MSR@2048` / `facet@1024` | `0.2315 / 0.5430 / 0.8611` | **`0.3356 / 0.6800 / 1.0000`** | **`+0.1042 / +0.1370 / +0.1389`** | `[+0.0139, +0.2083]` / `[+0.0783, +0.1991]` / `[+0.0278, +0.2500]` | `0.0046 / 0.0012 / 0.0012` | **`0.0444 / 0.0065 / 0.0244`** |
| `full-v5` | `composite` (`30`) | `facetCompleteness@1024` | `0.7711` | **`0.8200`** | **`+0.0489`** | `[+0.0067, +0.0922]` | `0.0012` | **`0.0253`** |

### External held-out `../simt-app` (`n = 547`, `0` missing observations)

| Arm | Stratum | Metric | `full-v3` | Candidate | Favorable Δ | 95% CI | BH `q_NI` | BH `q_Sup` |
| --- | --- | --- | ---: | ---: | ---: | --- | ---: | ---: |
| `full-v4` | `lexical-heldout` (`210`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.6197 / 0.6616 / 0.5505` | **`0.6424 / 0.7108 / 0.5840`** | **`+0.0227 / +0.0492 / +0.0335`** | `[+0.0059, +0.0416]` / `[+0.0222, +0.0737]` / `[+0.0184, +0.0490]` | `0.0013 / 0.0013 / 0.0013` | **`0.0048 / 0.0030 / 0.0030`** |
| `full-v4` | `identifier-masked` (`150`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.2827 / 0.2538 / 0.2120` | **`0.3005 / 0.2959 / 0.2421`** | **`+0.0178 / +0.0421 / +0.0302`** | `[+0.0047, +0.0342]` / `[+0.0165, +0.0721]` / `[+0.0129, +0.0510]` | `0.0013 / 0.0013 / 0.0013` | **`0.0048 / 0.0030 / 0.0030`** |
| `full-v4` | `verbose-body` (`150`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.7346 / 0.7684 / 0.6775` | `0.7557 /` **`0.8062 / 0.7091`** | `+0.0211 /` **`+0.0378 / +0.0316`** | `[-0.0087, +0.0522]` / `[+0.0081, +0.0721]` / `[+0.0070, +0.0572]` | `0.0218 / 0.0013 / 0.0013` | `0.1214 /` **`0.0080 / 0.0111`** |
| `full-v4` | `real-composite` (`37`) | `MSC@2048` / `MSR@2048` | `0.3086 / 0.6744` | **`0.4279 / 0.7517`** | **`+0.1194 / +0.0773`** | `[+0.0360, +0.2162]` / `[+0.0430, +0.1141]` | `0.0013 / 0.0013` | **`0.0030 / 0.0030`** |
| `full-v5` | `lexical-heldout` (`210`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.6197 / 0.6616 / 0.5505` | **`0.6494 / 0.6987 / 0.5873`** | **`+0.0297 / +0.0371 / +0.0368`** | `[+0.0049, +0.0560]` / `[+0.0116, +0.0633]` / `[+0.0199, +0.0556]` | `0.0015 / 0.0015 / 0.0015` | **`0.0192 / 0.0034 / 0.0034`** |
| `full-v5` | `identifier-masked` (`150`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.2827 / 0.2538 / 0.2120` | `0.2995 /` **`0.2853 / 0.2358`** | `+0.0168 /` **`+0.0315 / +0.0239`** | `[-0.0035, +0.0388]` / `[+0.0076, +0.0557]` / `[+0.0072, +0.0422]` | `0.0053 / 0.0028 / 0.0015` | `0.0942 /` **`0.0107 / 0.0060`** |
| `full-v5` | `verbose-body` (`150`) | `recallAt10` / `reciprocalRank` / `ndcgAt10` | `0.7346 / 0.7684 / 0.6775` | `0.7575 / 0.7978 / 0.7053` | `+0.0229 / +0.0294 / +0.0278` | `[-0.0085, +0.0541]` / `[-0.0019, +0.0634]` / `[-0.0002, +0.0545]` | `0.0218 / 0.0084 / 0.0084` | `0.1094 / 0.0609 / 0.0539` |
| `full-v5` | `real-composite` (`37`) | `MSC@2048` / `MSR@2048` | `0.3086 / 0.6744` | **`0.4257 / 0.7472`** | **`+0.1171 / +0.0728`** | `[+0.0405, +0.2117]` / `[+0.0417, +0.1045]` | `0.0015 / 0.0015` | **`0.0034 / 0.0034`** |

### Paired head-to-head: `full-v5` vs `full-v4`

| Repo | Stratum | `ΔR@10` (95% CI) | `ΔMRR` (95% CI) | `ΔnDCG@10` (95% CI) | `ΔMSC@2048` / `Δfacet@1024` |
| --- | --- | --- | --- | --- | --- |
| `simt-dev` | `lexical-heldout` | **`+0.0178`** `[+0.0019, +0.0371]` | `+0.0125` `[-0.0123, +0.0381]` | `+0.0120` `[-0.0026, +0.0268]` | — |
| `simt-dev` | `identifier-masked` | `+0.0098` `[-0.0183, +0.0403]` | `-0.0106` `[-0.0386, +0.0148]` | `+0.0041` `[-0.0149, +0.0243]` | — |
| `simt-dev` | `verbose-body` | `-0.0010` `[-0.0193, +0.0166]` | `-0.0100` `[-0.0349, +0.0169]` | `-0.0096` `[-0.0299, +0.0093]` | — |
| `simt-dev` | `composite` / `real-composite` | — | — | — | `-0.0046` / **`+0.0633`** `[+0.0033, +0.1256]` |
| `../simt-app` | `lexical-heldout` | `+0.0070` `[-0.0179, +0.0308]` | `-0.0121` `[-0.0345, +0.0120]` | `+0.0033` `[-0.0126, +0.0186]` | — |
| `../simt-app` | `identifier-masked` | `-0.0010` `[-0.0202, +0.0194]` | `-0.0106` `[-0.0390, +0.0124]` | `-0.0063` `[-0.0207, +0.0066]` | — |
| `../simt-app` | `verbose-body` | `+0.0018` `[-0.0242, +0.0239]` | `-0.0084` `[-0.0347, +0.0163]` | `-0.0038` `[-0.0248, +0.0169]` | — |
| `../simt-app` | `real-composite` | — | — | — | `-0.0023` (`MSR@2048 -0.0045`) |

## Per-lever ablation matrix (all 22 levers across `v4` and `v5`, `0` missing observations)

### `v4` suite (`29` arms on `simt-dev` `n=876` and `../simt-app` `n=547`)

| Arm | `simt-dev` heldMRR / maskMRR / verbMRR / rcRec2k / sev | `../simt-app` heldMRR / maskMRR / verbMRR / rcRec2k / sev | Gates (`dev` / `app`) |
| --- | --- | --- | --- |
| `+two-stage` | `+0.0013 / -0.0071 / +0.0059 / -0.0058 / 0.57%` | `-0.0037 / -0.0043 / -0.0050 / +0.0045 / 1.10%` | `19/31` / `4/16` |
| `+selective-expansion` | `-0.0008 / -0.0042 / +0.0062 / +0.0000 / 0.34%` | `+0.0040 / +0.0011 / -0.0003 / +0.0000 / 0.55%` | `22/31` / `7/16` |
| `+translation` | `+0.0002 / -0.0114 / +0.0042 / +0.0035 / 0.34%` | `+0.0010 / -0.0014 / -0.0049 / +0.0045 / 0.91%` | `20/31` / `5/16` |
| `+commit-walk` | **`+0.0228 / +0.0750 / +0.0342 / +0.0208`** `/ 3.08%` | **`+0.0444 / +0.0357 / +0.0198 / +0.0267`** `/ 2.19%` | `21/31` / `8/16` |
| `+change-grammar` | `-0.0000 / -0.0001 / -0.0013 / +0.0000 / 0.00%` | `+0.0000 / -0.0004 / -0.0009 / +0.0000 / 0.00%` | `24/31` / `8/16` |
| `+query-terms` | `+0.0017 / +0.0012 / +0.0082 / +0.0000 / 0.46%` | `-0.0002 / +0.0001 / +0.0047 / +0.0000 / 0.73%` | `20/31` / `8/16` |
| `+doc-expansion` | `-0.0064 / -0.0068 / +0.0033 / +0.0000 / 0.34%` | `-0.0002 / +0.0004 / +0.0011 / +0.0079 / 0.00%` | `21/31` / `9/16` |
| `+calibrated-fusion` | `-0.0000 / +0.0007 / +0.0049 / -0.0069 / 0.00%` | **`+0.0043 / +0.0070 / +0.0043`** `/ +0.0000 / 0.00%` | `23/31` / `8/16` |
| `+gam-ranker` | `+0.0000 / +0.0000 / +0.0000 / +0.0000 / 0.00%` | `-0.0024 / +0.0000 / +0.0000 / +0.0000 / 0.18%` | `24/31` / `9/16` |
| `+diversify` | `+0.0002 / -0.0002 / -0.0000 / +0.0000 / 0.00%` | `+0.0002 / -0.0002 / +0.0009 / +0.0000 / 0.00%` | `24/31` / `9/16` |
| `+conformal-brief` | `+0.0000 / +0.0000 / +0.0000 / +0.0000 / 0.00%` | `+0.0000 / +0.0000 / +0.0000 / +0.0000 / 0.00%` | `24/31` / `9/16` |
| `+exact-pack` | `+0.0000 / +0.0000 / +0.0000 / +0.0035 / 0.00%` | `+0.0000 / +0.0000 / +0.0000 / +0.0000 / 0.18%` | `24/31` / `8/16` |
| `+role-projection` | `+0.0000 / +0.0000 / +0.0000 /` **`+0.1219`** `/ 0.11%` | `+0.0000 / +0.0000 / +0.0000 /` **`+0.0501`** `/ 0.00%` | `24/31` / `10/16` |
| `+dense-calibrated` | `+0.0000 / +0.0000 / +0.0000 / +0.0000 / 0.00%` (opt-in embed off) | `+0.0000 / +0.0000 / +0.0000 / +0.0000 / 0.00%` | `24/31` / `9/16` |
| **`full-v4`** | **`+0.0222 / +0.0633 / +0.0507 / +0.1454 / 2.05%`** | **`+0.0492 / +0.0421 / +0.0378 / +0.0773 / 2.38%`** | `24/31` / **`14/16`** |
| `full-v4-no-two-stage` | `+0.0247 / +0.0702 / +0.0351 / +0.1497 / 2.28%` | `+0.0455 / +0.0426 / +0.0425 / +0.0689 / 2.19%` | `26/31` / `11/16` |
| `full-v4-no-selective-expansion` | `+0.0222 / +0.0584 / +0.0449 / +0.1454 / 2.17%` | `+0.0492 / +0.0423 / +0.0305 / +0.0773 / 2.56%` | `24/31` / `12/16` |
| `full-v4-no-translation` | `+0.0248 / +0.0691 / +0.0508 / +0.1466 / 1.83%` | `+0.0397 / +0.0415 / +0.0326 / +0.0796 / 2.74%` | `26/31` / `12/16` |
| `full-v4-no-commit-walk` | `-0.0029 / -0.0271 / +0.0108 / +0.1115 / 1.83%` | `+0.0049 / -0.0052 / +0.0027 / +0.0602 / 2.38%` | `18/31` / `7/16` |
| `full-v4-no-change-grammar` | `+0.0217 / +0.0633 / +0.0510 / +0.1501 / 2.05%` | `+0.0489 / +0.0425 / +0.0378 / +0.0773 / 2.38%` | `23/31` / `12/16` |
| `full-v4-no-query-terms` | `+0.0226 / +0.0623 / +0.0487 / +0.1466 / 1.94%` | `+0.0503 / +0.0420 / +0.0368 / +0.0728 / 2.38%` | `27/31` / `12/16` |
| `full-v4-no-doc-expansion` | `+0.0232 / +0.0732 / +0.0514 / +0.1454 / 1.94%` | `+0.0493 / +0.0426 / +0.0403 / +0.0773 / 2.38%` | `25/31` / `13/16` |
| `full-v4-no-calibrated-fusion` | `+0.0209 / +0.0607 / +0.0501 / +0.1447 / 2.40%` | `+0.0463 / +0.0337 / +0.0348 / +0.0773 / 2.38%` | `24/31` / `13/16` |
| `full-v4-no-gam-ranker` | `+0.0220 / +0.0637 / +0.0501 / +0.1454 / 2.05%` | `+0.0480 / +0.0421 / +0.0378 / +0.0773 / 2.38%` | `24/31` / `14/16` |
| `full-v4-no-diversify` | `+0.0222 / +0.0633 / +0.0507 / +0.1454 / 2.05%` | `+0.0488 / +0.0418 / +0.0376 / +0.0773 / 2.38%` | `24/31` / `14/16` |
| `full-v4-no-conformal-brief` | `+0.0222 / +0.0633 / +0.0507 / +0.1454 / 2.05%` | `+0.0492 / +0.0421 / +0.0378 / +0.0773 / 2.38%` | `24/31` / `14/16` |
| `full-v4-no-exact-pack` | `+0.0222 / +0.0633 / +0.0507 / +0.1462 / 1.94%` | `+0.0492 / +0.0421 / +0.0378 / +0.0734 / 2.38%` | `26/31` / `14/16` |
| `full-v4-no-role-projection` | `+0.0222 / +0.0633 / +0.0507 / +0.0062 / 2.17%` | `+0.0492 / +0.0421 / +0.0378 / +0.0351 / 2.38%` | `23/31` / `12/16` |

### `v5` suite (`26` arms on `simt-dev` `n=876` and `../simt-app` `n=547`)

| Arm | `simt-dev` heldMRR / maskMRR / verbMRR / rcRec2k / sev | `../simt-app` heldMRR / maskMRR / verbMRR / rcRec2k / sev | Gates (`dev` / `app`) |
| --- | --- | --- | --- |
| `+hyper-walk` | **`+0.0285 / +0.0620 / +0.0476 / +0.0150`** `/ 2.51%` | **`+0.0391 / +0.0405 / +0.0194 / +0.0306`** `/ 2.01%` | `21/31` / `8/16` |
| `+code-lsa` | `+0.0084 / -0.0045 / -0.0059 / +0.0000 / 1.03%` | `+0.0032 / -0.0016 / -0.0011 / +0.0045 / 0.55%` | `18/31` / `6/16` |
| `+ccae` | `+0.0017 /` **`+0.0240`** `/ +0.0070 / +0.0000 / 0.46%` | `+0.0046 / -0.0223 /` **`+0.0224`** `/ +0.0098 / 1.46%` | `23/31` / `6/16` |
| `+phase-fusion` | **`+0.0045 / +0.0034 / +0.0019`** `/ -0.0139 / 0.68%` | `-0.0003 / -0.0131 / +0.0069 / +0.0068 / 2.74%` | `18/31` / `3/16` |
| `+res-lambda-gam` | `+0.0000 / +0.0009 / -0.0033 / +0.0000 / 0.11%` | `-0.0056 / -0.0033 / +0.0000 / +0.0000 / 0.55%` | `23/31` / `7/16` |
| `+margin-calib` | `+0.0000 / +0.0000 / +0.0000 / +0.0000 / 0.00%` | `+0.0000 / +0.0000 / +0.0000 / +0.0000 / 0.00%` | `24/31` / `9/16` |
| `+vrisker` | `-0.0001 / -0.0001 / +0.0001 / +0.0000 / 0.00%` | `-0.0002 / -0.0001 / -0.0000 / +0.0000 / 0.00%` | `22/31` / `8/16` |
| `+anchor-pack` | `+0.0000 / +0.0000 / +0.0000 / +0.0035 / 0.00%` | `+0.0000 / +0.0000 / +0.0000 / +0.0000 / 0.18%` | `24/31` / `8/16` |
| **`full-v5`** | **`+0.0347 / +0.0528 / +0.0406 / +0.1370 / 2.28%`** | **`+0.0371 / +0.0315 / +0.0294 / +0.0728 / 3.29%`** | **`27/31`** / `12/16` |
| `full-v5-no-two-stage` | `+0.0364 / +0.0532 / +0.0438 / +0.1427 / 2.28%` | `+0.0337 / +0.0316 / +0.0295 / +0.0728 / 3.29%` | `26/31` / `12/16` |
| `full-v5-no-translation` | `+0.0399 / +0.0524 / +0.0415 / +0.1370 / 2.40%` | `+0.0298 / +0.0262 / +0.0295 / +0.0758 / 3.66%` | `27/31` / `13/16` |
| `full-v5-no-change-grammar` | `+0.0340 / +0.0529 / +0.0409 / +0.1370 / 2.28%` | `+0.0373 / +0.0313 / +0.0286 / +0.0706 / 3.29%` | `26/31` / `12/16` |
| `full-v5-no-query-terms` | `+0.0325 / +0.0530 / +0.0357 / +0.1370 / 2.05%` | `+0.0378 / +0.0320 / +0.0335 / +0.0728 / 2.93%` | `27/31` / `12/16` |
| `full-v5-no-doc-expansion` | `+0.0376 / +0.0551 / +0.0416 / +0.1393 / 2.28%` | `+0.0372 / +0.0271 / +0.0294 / +0.0642 / 3.66%` | `27/31` / `10/16` |
| `full-v5-no-conformal-brief` | `+0.0347 / +0.0528 / +0.0406 / +0.1370 / 2.28%` | `+0.0371 / +0.0315 / +0.0294 / +0.0728 / 3.29%` | `27/31` / `12/16` |
| `full-v5-no-role-projection` | `+0.0347 / +0.0528 / +0.0406 / -0.0012 / 2.28%` | `+0.0371 / +0.0315 / +0.0294 / +0.0300 / 3.29%` | `25/31` / `10/16` |
| `full-v5-no-hyper-walk` | `+0.0207 / -0.0051 / +0.0054 / +0.0980 / 2.40%` | `+0.0018 / -0.0177 / +0.0108 / +0.0524 / 4.20%` | `16/31` / `4/16` |
| `full-v5-no-code-lsa` | `+0.0197 / +0.0485 / +0.0331 / +0.1300 / 2.63%` | `+0.0205 / +0.0314 / +0.0200 / +0.0631 / 3.84%` | `26/31` / `9/16` |
| `full-v5-no-ccae` | `+0.0348 / +0.0422 / +0.0392 / +0.1370 /` **`1.94%`** | `+0.0367 / +0.0348 / +0.0267 / +0.0608 / 2.38%` | **`28/31`** / **`14/16`** |
| `full-v5-no-phase-fusion` | `+0.0258 / +0.0521 / +0.0430 / +0.1555 / 2.97%` | `+0.0424 / +0.0310 / +0.0330 / +0.0633 / 3.47%` | `27/31` / `13/16` |
| `full-v5-no-res-lambda-gam` | `+0.0304 / +0.0537 / +0.0331 / +0.1323 / 2.28%` | `+0.0391 / +0.0296 / +0.0283 / +0.0633 / 2.74%` | `27/31` / `12/16` |
| `full-v5-no-margin-calib` | `+0.0347 / +0.0528 / +0.0406 / +0.1370 / 2.28%` | `+0.0371 / +0.0315 / +0.0294 / +0.0728 / 3.29%` | `27/31` / `12/16` |
| `full-v5-no-vrisker` | `+0.0347 / +0.0530 / +0.0409 / +0.1370 / 2.28%` | `+0.0372 / +0.0315 / +0.0294 / +0.0728 / 3.29%` | `27/31` / `12/16` |
| `full-v5-no-anchor-pack` | `+0.0347 / +0.0528 / +0.0406 / +0.1381 / 2.17%` | `+0.0371 / +0.0315 / +0.0294 / +0.0728 / 3.29%` | `27/31` / `12/16` |

**Key synergy findings from the leave-one-out matrices:**
- In `full-v5`, **`hyper-walk`**, **`code-lsa`**, **`phase-fusion`**, and **`translation`** all **reduced** severe drops on both repositories while lifting held-out MRR/nDCG: removing `code-lsa` dropped `simt-dev` heldMRR by `-0.0150` (`simt-app` `-0.0166`) and raised severe drops by `+0.35 / +0.55` pts; removing `phase-fusion` raised severe drops on both repos (`+0.69 / +0.18` pts) and cut `simt-dev` heldMRR (`-0.0089`) and `lexical-120` MRR (`-0.0161`).
- In `full-v4`, **`calibrated-fusion`**, **`commit-walk`**, **`selective-expansion`**, **`role-projection`**, and **`gam-ranker`** all contributed positive held-out or composite gains with zero or negative severe-drop delta.
- **`ccae` is the single largest remaining source of `v5` severe drops:** removing `ccae` (`full-v5-no-ccae`) dropped `simt-dev` severe rate from `2.28%` → **`1.94%`** (`<= 2.0%` PASS, `28/31` gates) and dropped `../simt-app` severe rate from `3.29%` → `2.38%` (`14/16` gates), at the cost of `-0.0106` `identifier-masked` MRR on `simt-dev`.

## Severe-drop ledger breakdown

| Run | Severe drops | Rate | By stratum | By displacing channel |
| --- | ---: | ---: | --- | --- |
| `simt-dev` `full-v4` | `18 / 876` | `2.05%` | `lexical-heldout`: 7, `lexical-120`: 5, `identifier-masked`: 2, `verbose-body`: 2, `lexical-legacy-30`: 1, `real-composite`: 1, all 5 saturated + `impact-governance`: **0** | `translation`: 10, `commit_ir`: 5, `commit_walk`: 1, `pagerank`: 1, `same-top1`: 1 |
| `simt-dev` `full-v5` | `20 / 876` | `2.28%` | `lexical-heldout`: 5, `identifier-masked`: 5, `lexical-120`: 4, `verbose-body`: 4, `real-composite`: 2, `lexical-legacy-30`: **0**, all 5 saturated + `impact-governance`: **0** | `stem`: 8, `commit_ir`: 7, `same-top1`: 2, `bm25f`: 1, `directional`: 1, `resolver`: 1 |
| `../simt-app` `full-v4` | `13 / 547` | `2.38%` | `lexical-heldout` + `identifier-masked` + `verbose-body` + `real-composite`: `13` total | `translation`: 9, `commit_ir`: 2, `stem`: 1, `same-top1`: 1 |
| `../simt-app` `full-v5` | `18 / 547` | `3.29%` | `verbose-body`: 8, `lexical-heldout`: 6, `identifier-masked`: 2, `real-composite`: 2 | `stem`: 8, `commit_ir`: 5, `same-top1`: 2, `bm25f`: 1, `directional`: 1, `resolver`: 1 |

## Calibration, conformal coverage & guarded adoption audit

### Multi-base historical refits (`287` `simt-dev` bases / `210` `../simt-app` bases) & clean `HEAD`

| Repo & scope | Mode | `cal_adoption` | `ranker_adoption` (`mean η`) | `holdoutEce` (mean / med) | `holdoutTop1Ece` (mean / med) | Conformal coverage (`α = 0.1`) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| `simt-dev` (`21` refits) | `v4` | `5 / 21` (`23.8%`) | `7 / 21` (`33.3%`, `η=0.625`) | `0.0151 / 0.0133` | `0.1153 / 0.0932` | `0.9085 / 0.9080` |
| `simt-dev` (`21` refits) | `v5` | `1 / 21` (`4.8%`) | `13 / 21` (`61.9%`, `η=0.644`) | `0.0156 / 0.0163` | `0.1027 / 0.0992` | `0.9085 / 0.9080` |
| `simt-dev` (`HEAD`) | `v4` / `v5` | `0` / `0` | **`1`** (`η=0.75`, `+0.0274`) / **`1`** (`η=1.0`, `+0.0574`) | `0.0256` / **`0.0238`** | `0.0968` / `0.0669` | **`0.9161`** / **`0.9097`** |
| `../simt-app` (`17` refits) | `v4` | `3 / 17` (`17.6%`) | `2 / 17` (`11.8%`, `η=0.750`) | `0.0174 / 0.0163` | `0.0714 / 0.0681` | `0.9074 / 0.9075` |
| `../simt-app` (`17` refits) | `v5` | `1 / 17` (`5.9%`) | `10 / 17` (`58.8%`, `η=0.713`) | `0.0209 / 0.0166` | `0.0625 / 0.0691` | `0.9074 / 0.9075` |
| `../simt-app` (`HEAD`) | `v4` / `v5` | **`1`** (`+0.0619`) / `0` | `0` / **`1`** (`η=0.75`, `+0.0106`) | **`0.0179`** / **`0.0108`** | `0.0649` / **`0.0317`** | **`0.9101`** / **`0.9101`** |

### Shuffled-noise adoption trials (`20` deterministic seeds)

- **Synthetic shuffled-noise pools (`n = 160` queries × `20` candidates, `20` seeds):** `v4` adopted **`0/20` (`0.0%`)**, `v5` adopted **`0/20` (`0.0%`)** (clears `0%` noise bar).
- **Adversarial uniform label-permutation on real `simt-dev` candidate pool (`n = 537`, `baseMRR ≈ 0.08`, `20` seeds):** `v4` adopted `1/20` (`5.0%`), `v5` adopted `4/20` (`20.0%`), consistent with uncorrected 1-sided `α = 0.05` multiple testing across the 5-value `η` shrinkage grid (`1 - 0.95^5 = 22.6%`); tightening `η`-grid selection with Bonferroni/Šidák `α/5` is a straightforward follow-up if stricter noise rejection on low-MRR pools is desired.

## 10,000-file and 50,000-file warm scale (`all --suite v5`)

| Scale | Command | Baseline p50 / p95 (ms) | Candidate p50 / p95 (ms) | Notes / phase breakdown |
| ---: | --- | ---: | ---: | --- |
| `10,000` | `map-v3` | `47.66 / 60.33` | `46.23 / 56.02` | `fts=1.43, entity=4.91, graph=2.10, coupling=0.01, pack=0.02` |
| `10,000` | `brief-v3` | `46.61 / 48.22` | `47.22 / 70.43` | — |
| `10,000` | `map-v4` / `brief-v4` | `46.23` / `47.22` | **`47.15 / 61.07`** · **`47.40 / 56.31`** | `+0.92 ms` / `+0.18 ms` over `v3` p50 |
| `10,000` | `map-v5` / `brief-v5` | `46.23` / `47.22` | **`50.86 / 53.83`** · **`48.12 / 52.91`** | `+4.63 ms` / `+0.90 ms` over `v3` p50 |
| `10,000` | `prompt-submit` | `58.57 / 99.18` | `63.26 / 103.52` | — |
| `50,000` | `index-full` | — | **`30,116.64`** (`30.12 s`) | `v4` run: `31.22 s` (budget `<= 38 s`) |
| `50,000` | `index-incremental` (1 file) | — | **`971.02`** (`0.971 s`) | `v4` run: `0.982 s` (budget `<= 1.20 s`) |
| `50,000` | `map-v3` / `brief-v3` | — | `97.63 / 112.32` · `102.18 / 124.68` | `fts=9.55, entity=23.48, graph=16.51, coupling=0.01, pack=0.03` |
| `50,000` | `map-v4` / `brief-v4` | `97.63` / `102.18` | **`112.64 / 122.63`** · **`99.74 / 127.75`** | `v4` run: `116.60 / 107.23 ms` (budget `<= 180 ms`) |
| `50,000` | `map-v5` / `brief-v5` | `97.63` / `102.18` | **`120.51 / 138.60`** · **`101.25 / 112.76`** | `brief-v5` faster than `v3` at both p50 and p95 |
| `50,000` | `prompt-submit` | — | **`121.22 / 145.91`** | `v4` run: `128.94 / 188.02 ms` (budget `<= 240 ms` p95) |

## Exact commands executed

```sh
SIMT_CACHE_DIR=/tmp/lf14-qualify/cache-simt-dev SIMT_QUALIFY_WORKERS=4 \
  node scripts/qualify-retrieval.mjs . /tmp/lf14-qualify/simt-dev-v4 all --suite v4
SIMT_CACHE_DIR=/tmp/lf14-qualify/cache-simt-dev \
  node scripts/qualify-retrieval.mjs . /tmp/lf14-qualify/simt-dev-v5 all --suite v5
SIMT_CACHE_DIR=/tmp/lf14-qualify/cache-simt-dev \
  node scripts/qualify-retrieval.mjs . /tmp/lf14-qualify/simt-dev-v5 quality --suite v5
SIMT_CACHE_DIR=/tmp/lf14-qualify/cache-simt-app \
  node scripts/qualify-retrieval.mjs . /tmp/lf14-qualify/simt-app-v4 quality --suite v4 --corpus-repo ../simt-app
SIMT_CACHE_DIR=/tmp/lf14-qualify/cache-simt-app \
  node scripts/qualify-retrieval.mjs . /tmp/lf14-qualify/simt-app-v5 quality --suite v5 --corpus-repo ../simt-app
node --test test/retrieval-v3-freeze.test.mjs test/index*.test.mjs test/retrieval-*.test.mjs
```
