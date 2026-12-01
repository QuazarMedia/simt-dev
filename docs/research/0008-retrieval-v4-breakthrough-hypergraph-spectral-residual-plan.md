# Plan 0008 — Retrieval v5: Hypergraph Diffusion, Spectral Latent Bridging, Risk-Sensitive Residual Ranking & Zero-Copy Block-Max Scale

Status: **in progress — 18 of 20 rows Complete (X01–X18)** · created 2026-11-29 · baseline `e01cace4`
Depends on: [plan 0007](0007-retrieval-v4-self-supervised-calibrated-set-aware-plan.md) (26/26 Complete · [benchmark report](evidence/0007-benchmark-report.md)), `ADR-252`, `ADR-268`, `ADR-272`, `ADR-273`, `ADR-274`, `ADR-275`, `ADR-276`, `ADR-277`, `ADR-278`.
Owner: **simt-dev**. Grounded in the full 29-arm paired Plan 0007 qualification report (`876` internal + `510` external `simt-app` tasks + 10k/50k scale), line-by-line source audit of `src/index/*.mjs` and `src/brief/*.mjs`, and primary 2024–2026 IR / SE localization literature.
Smallest independently valuable implementation slice: **X01**, which decouples the all-or-nothing GAM fallback cliff from the deterministic v4 evidence channels, fixes the `R09` field-leakage bug in preloaded fallback bundles, and pins every Plan 0007 regression in an automated diagnostic suite. Authoring this plan does not complete any slice.

**Why this plan exists.** Plan 0007 proved two decisive facts at once:
1. **Guarded `full-v4` lost to `v3` (`ADR-274` kept `v3` as default)** — not because v4's evidence signals failed, but because of **eight concrete architectural and mathematical defects** in how v4 fused, learned, guarded, expanded, packed, and indexed them.
2. **Even unguarded v4 (`full-v4-no-gam-ranker`) already crushed v3 on every hard real-history stratum** (`lexical-120` R@10 **`+0.0658`**, `identifier-masked` MRR **`+0.0458`**, `verbose-body` MRR **`+0.0909`**, external `simt-app` `lexical-heldout` R@10 **`+0.0446`**, `identifier-masked` MRR **`+0.0448`**, all BH `q <= 0.03`), while standalone `+commit-walk` hit **`+0.0955` MRR** on `identifier-masked` and **`+0.0741` `MSC@2048`** on `real-composite` — yet was dragged down by `3.65%` severe drops (`> 2%` ceiling), a broken GAM that crashed MRR by `-0.15`, broken tight-budget packing (`1.000 -> 0.700`), and SQLite FTS5 / CTE latency bottlenecks at 50,000 files (`241.5 ms` vs `180 ms`).

**The thesis of Plan 0008.** Fix every root cause structurally and push **zero-dependency, deterministic, POSIX-only local code retrieval** (`ADR-012`, `ADR-013`, `ADR-075`, `ADR-090`) to its theoretical ceiling through **six original algorithmic breakthroughs**:
1. **Decoupled Tiered Shrinkage + Bounded Residual Risk-Sensitive `LambdaLoss` Ranker (`ResLambdaGAM`)** over continuous **Distribution-Normalized Rank-Score Energy Fusion (`PhaseGraph` + DBSF)** — replacing coarse 16-bin score destruction and tail-dominated pairwise loss with top-heavy MRR `LambdaLoss` + $3\times$ asymmetric `RiskLoss` downside penalty and zero train/serve skew.
2. **Heterogeneous Repository Knowledge Hypergraph (`HyperCodeWalk`)** — unifying commit hyperedges (inverse-quadratic commit-size weighting), hunk-edited symbols, AST call/import edges, markdown/ADR governance links, and unseen `{x}` role-template bridges under symmetric degree-normalized ($D_F^{-\alpha}$) 2-hop residual diffusion (zero double-counting with `commit_ir`, zero hub black holes, making `.md`/docs gold files first-class reachable).
3. **Deterministic Zero-Dependency Spectral Latent Semantic Engine (`CodeLSA` + Morphological Subword Channel)** — closed-form deterministic Nyström/Block-Orthogonal Truncated SVD (`k = 64`, `Int8Array` quantized) over the repo's joint PPMI `(code + commit-prose) × file` matrix with inspectable top-3 bridge-concept explanations in `--explain`, bridging unseen vocabulary paraphrases (`identifier-masked`) without neural models or network calls.
4. **Cross-Channel Consensus-Anchored Expansion (`CCAE`) + `VRisker` CVaR Tail Diversification** — replacing self-referential BM25F RM3 drift and noisy high-weight `history_terms` with cross-retriever consensus expansion (seeding lexical expansion from `HyperCodeWalk ∪ Translation ∪ CodeLSA` when lexical margin is low) and CVaR worst-aspect tail re-ranking (`VRisker`, ranks `4..30`).
5. **Anchor-First Two-Tier Exact Leximin Submodular Packer + Precision-Gated Multi-Subtask Allocation** — protecting every subtask's primary gold `FILES` anchor in tight `1,024 B` budgets before optimizing 4-term submodular coverage + Nash welfare, and preventing grammar role-projection from overriding rank-1 code hits.
6. **Zero-Copy Binary Block-Max WAND/MaxScore Lexical Sidecar (`lexical.bmw`) + CSR v2 Entity Hash & Precomputed Conceptual Neighbors (`graph.csr` v2)** — eliminating SQLite FTS5 per-term scans and 4M-row `file_terms` CTE joins so 50,000-file warm `map` drops from `241.5 ms` to **`<= 90 ms`** (`2×` faster than the `180 ms` bar!) and `brief` drops from `416.4 ms` to **`<= 160 ms`**.

Every slice is concrete, directly implementable from this specification without open research spikes, preserves `--retrieval v3|v2|v1` byte-for-byte on the same cache (`SCHEMA_V = '8'`), and **introduces `--retrieval v5` as a distinct, first-class retrieval version** (`retrievalMode()` = `'v1'|'v2'|'v3'|'v4'|'v5'`). Rather than merging Plan 0008 into `--retrieval v4` (which created ambiguous `v4`/`v5` branching and lever leakage), `--retrieval v4` stays strictly bound to Plan 0007's lever set (with `X01`'s decoupled GAM fallback cliff and field-safe bundle fix), while `--retrieval v5` owns the Plan 0008 lever set (`V5_DEFAULT_LEVERS`) declared from one single source of truth in `src/index/retrieval-mode.mjs`. Learned JSON models store `"version": 2` under `learning_state`, new binary sidecars live alongside `index.sqlite` / `graph.csr` under `LOCAL_DIR` = `.simt/local/`, and default promotion happens strictly through the paired `ADR-273` gate in `X19`.

### Engineering Guardrails for Every Slice (Read Before Coding)

- **File-line hard ceiling (`limits.fileLines`, `simt check` fails at `> 1000` lines):** Several hot files are already near the 1,000-line ceiling (`src/index/map-v2.mjs` 944, `src/index/store.mjs` 950, `src/index/persist.mjs` 946, `scripts/qualify-retrieval.mjs` 901, `src/index/training.mjs` 826). Place ALL new algorithms in dedicated modules (`hyper-walk.mjs`, `code-lsa.mjs`, `morph.mjs`, `ccae.mjs`, `phase-fusion.mjs`, `bmw-index.mjs`, `csr-v2-sections.mjs`, `fingerprint-cache.mjs`) and keep edits to near-ceiling files net-neutral or net-negative via thin delegations.
- **Sidecar directory contract:** All local caches live under `LOCAL_DIR` (`src/state.mjs` -> `.simt/local/`): `index.sqlite`, `graph.csr`, `commit-graph.csr` (kept intact for existing `test/index-commit-walk.test.mjs` and `test/retrieval-v4-determinism.test.mjs` assertions), plus new `hyper.csr`, `latent.svd`, `lexical.bmw`, `lexical.delta`, and `fingerprint.json`. Every binary sidecar is written atomically via `.tmp.<pid>` + `rename` and falls back transparently to SQLite when missing or stale.
- **Frozen `v3` invariance (`ADR-274`):** `V3_BM25F_FIELDS`, `V3_BM25F_WEIGHTS`, and `--retrieval v3` code paths stay untouched; `test/retrieval-v3-freeze.test.mjs` must pass byte-identically on every slice.

---

## 1. Forensic Root-Cause Analysis: Why Plan 0007 v4 Lost to v3

Every failure in `docs/research/evidence/0007-benchmark-report.md` traces to **8 exact code-level mechanisms**:

| # | Observed Failure (`0007-benchmark-report.md`) | Exact Code Location | Root Cause | Fix Slice |
|---|---|---|---|---|
| **1** | Guarded `full-v4` lost `-0.0126` MRR on `lexical-heldout` and got `0%` expansion activation (`287/287` `simt-dev` and `210/210` `simt-app` bases refused) | `src/index/map-v2.mjs:505-514`, `src/index/ranker.mjs:380-396`, `scripts/qualify-retrieval.mjs` | **All-or-nothing GAM fallback + R09 bundle leakage.** When R12 refused adoption, `rankMapV2` fell all the way back to `retrieval: 'v3'`, throwing away every winning v4 channel (`commit-walk`, `change-grammar`, `two-stage`, `translation`, `selective-expansion`). Worse, the preloaded v8 FTS bundle (`history_terms`/`anchor_terms`) still leaked into the fallback v3 run, causing all 10 ranking severe drops (`13/876`) with zero v4 upside. | **X01**, **X09** |
| **2** | Forced GAM (`full-v4-unconditional`) crashed R@10 by `-0.11` to `-0.16` and drove `14.84%` (`simt-dev`) / `11.96%` (`simt-app`) severe drops | `src/index/ranker.mjs:62,188-277`, `src/index/training.mjs:465-795`, `src/index/calibrate.mjs:266-270,480-500` | **Four compounding LTR bugs:** (a) **Coarse 16-bin score collapse**: `binLinear(calibratedLogOdds, -6, 6, 16)` quantizes the primary score into `0.75`-nat buckets, causing top-3 candidates to tie and get scrambled by noisy `pathDepth`/`fileLength` bins; (b) **Severe train/serve skew**: `training.mjs` uses simplified mock scorers (`commit_ir` token overlap, 1-step unnormalized `commit_walk`, raw co-occurrence `translation`, no SDM/PRF/concept-map, 50-file biased pool vs 200+ serving pool); (c) **Tail-dominated unweighted pairwise loss**: 48 of 49 pairs are tail negatives (ranks 10–50), sacrificing MRR for tail AUC; (d) **Rank-only calibration** discards score gaps (`25.0 vs 2.1` looks identical to `6.1 vs 6.0`). | **X06**, **X07**, **X08**, **X09** |
| **3** | Top-1 ECE = `0.0960` (`> 0.05` target) while candidate ECE = `0.0128` (`<= 0.05`) | `src/index/calibrate.mjs:344-368` | **In-sample winner's curse + margin blindness.** `top1Calib` fits PAV on in-sample `fitTop1Pairs` (`~200` queries) using only scalar `bestZ`, ignoring logit margin `z_1 - z_2`, top-10 softmax entropy, and cross-channel consensus count. | **X10** |
| **4** | `+commit-walk` is the #1 signal (`+0.0955` masked MRR, `+0.0741` `real-composite`) yet has `3.31%` severe drops (`> 2%`) and breaks `composite` (`1.000 -> 0.600 @1024`) | `src/index/commit-walk.mjs:37,348-446`, `src/index/channels.mjs:105-108` | **Hub degree bias + `commit_ir` double-counting + flat size penalty.** 4 unnormalized power iterations converge toward stationary hub degree $\pi_f \propto d_f$; restart `r = 0.3` dumps mass back onto 1-hop `commit_ir` files while both channels run with uncapped `maxPhi = 2.0` + double CombMNZ; `1/log2(1 + len)` barely penalizes 12-file chore commits (`3.70` vs `1.58` for a 2-file fix). | **X02** |
| **5** | `R09` `history_terms` (`1.2`) & `anchor_terms` (`1.5`) caused all 10 ranking severe drops in `full-v4` | `src/index/bm25f.mjs:14-16`, `src/index/doc-expansion.mjs:115-152,294-309` | **Topic-magnet field hijacking + mismatched usefulness filter.** Short `history_terms` (`<= 48` tokens, `b = 0.50`) and `anchor_terms` (`<= 64`, `b = 0.50`) get higher length-normalized TF than 2,000-token source `body` (`1.0`, `b = 0.75`), with zero churn dampening. Worse, `syncDocExpansionInDb:294-309` supplies `baseScoresForCommit` as raw integer `file_terms` hit counts (`0..3`) and compares them against a BM25F `gain` (`~3.5`), rejecting a token only when `bNon > minGoldBefore` — letting 80-commit hubs (`work.mjs`, `control.js`, review docs) accumulate 48 unrelated tokens and hijack rank 1. | **X04** |
| **6** | `+selective-expansion` unblocked `98%` activation yet cost `-0.0123` MRR on `heldout` (`1.83%` severe drops); `+query-terms` cost `-0.0119` R@10 on `lexical-120` | `src/index/map-v2.mjs:609-646`, `src/index/query-terms.mjs:87-106` | **Self-referential RM3 query drift + short-query over-damping.** Expanding BM25F from BM25F's own top docs dilutes exact hits and reinforces wrong neighborhoods on masked queries. Meanwhile `query-terms` compresses short 6-word queries where every non-boilerplate token is essential. | **X04**, **X05** |
| **7** | `+exact-pack` dropped `composite@1024` `1.000 -> 0.700`; `+role-projection` dropped `real-composite@2048` `0.1968 -> 0.1690` | `src/brief/exact-pack.mjs:64-68,210-217`, `src/brief/submodular.mjs:217-244`, `src/brief/multi.mjs:218-229` | **Cheap-facet bit gaming + unconditional grammar prepending.** Unlike greedy `nash` (`submodular.mjs:217-244`), which explicitly allocates each subtask's best `FILES` anchor in Phase 1, `exact-pack` sets subtask bit `k` for ANY cheap `TESTS`/`SUBTASKS`/`COMMANDS`/`CAUTION` line — hitting `floor = K` while starving gold `FILES` anchors at `1,024 B` even after `render.mjs` shrinks `variants`. In `multi.mjs:222`, `projectWithGrammar` unconditionally prepends guessed grammar paths ahead of ranked files (`[...fromGrammar, ...fallback]`), pushing true code gold past `TOP_FILES = 3`. | **X12**, **X13** |
| **8** | 50k warm p50 `map-v4` `241.5 ms` (bar `<= 180`), `brief-v4` `416.4 ms` (bar `<= 260`), `prompt-submit` p95 `506.1 ms` (bar `<= 300`) | `src/index/store.mjs:629-643`, `src/index/persist.mjs:780-845`, `src/index/csr-view.mjs:139-560`, `src/index/lexical-store.mjs:89-155`, `src/index/live.mjs:218`, `src/brief/assemble.mjs:136-153,273,349,722` | **Six compounding 50k bottlenecks:** (a) SQLite FTS5 `1 + |terms|` scans (`ftsMs = 192.7 ms`); (b) every `readSqliteRows`/`readSqliteBatch` opens+closes SQLite **twice** (`storedVersion` in `resolveSqliteFile:793` + `openRead:829`), causing `14+` SQLite open/close cycles in `map-v4` and `30+` in `brief-v4` (plus an extra `nodes` scan in `query-terms.mjs:145`); (c) 5-CTE 4M-row `file_terms` join (`couplingMs = 388.0 ms`); (d) linear `O(N+S+E+SE)` scans in `csr-view.mjs` (`scanEntitySymbols`, `rankByFileGraph`, `seededSymbolStructure`, `importEdgesToTargets`, `symbolEntrypointsForPaths`) + 50,000 `CsrFileView` JS allocations in `live.mjs:218`; (e) `assemble.mjs:722` spawns `git grep -lF -- simt:begin` over all 50,000 files on EVERY `brief` and `prompt-submit` call (~80–120 ms!); (f) redundant `dirtyPaths` `git status` + uncached `fingerprint(root)` walk. | **X14**, **X15**, **X16**, **X17** |

---

## 2. Measurable Acceptance Bars (Plan 0008 Promotion & Stretch Targets)

All quality metrics are paired against **frozen `full-v3`** on the exact same cache (`ADR-273`, 1,000-resample seeded bootstrap, BH `q = 0.05`, non-inferiority `LB95 >= -0.010`, superiority `LB95 > 0`). Plan 0008 targets not only clearing every Plan 0007 §2 gate, but pushing every real-history and scale metric well into stretch territory:

| Metric / bar | Frozen `full-v3` | Plan 0007 `full-v4` | Plan 0007 `no-gam` | Plan 0008 Promotion Gate | Plan 0008 Stretch |
| --- | ---: | ---: | ---: | ---: | ---: |
| `lexical-legacy-30` Recall@10 / MRR | `0.3924 / 0.5128` | `0.3924 / 0.5103` | `0.4165 / 0.5396` | **`>= 0.480 / >= 0.600`** | `>= 0.540 / >= 0.650` |
| `lexical-120` Recall@10 / MRR | `0.5484 / 0.6048` | `0.5531 / 0.5949` | `0.6142 / 0.6095` | **`>= 0.640 / >= 0.665`** | `>= 0.690 / >= 0.710` |
| Gold never in top 30 (`legacy-30` / `120`) | `53.4% / 36.6%` | `54.1% / 37.4%` | `42.6% / 30.8%` | **`<= 34% / <= 22%`** | `<= 26% / <= 16%` |
| `lexical-heldout` Recall@10 / MRR (`n=210`) | `0.7338 / 0.7088` | `0.7344 / 0.6963` | `0.7654 / 0.7071` | **superior both; `ΔR@10 >= +0.06`, `ΔMRR >= +0.03`** | `ΔR@10 >= +0.09`, `ΔMRR >= +0.05` |
| `identifier-masked` R@10 / MRR (`n=150`) | `0.3768 / 0.2312` | `0.3769 / 0.2325` | `0.4284 / 0.2770` | **superior; `ΔMRR >= +0.12` (`>= 0.351`)** | `ΔMRR >= +0.18` (`>= 0.410`) |
| `verbose-body` R@10 / MRR (`n=150`) | `0.7166 / 0.5919` | `0.7166 / 0.5933` | `0.7998 / 0.6828` | **superior; `ΔMRR >= +0.10` (`>= 0.692`)** | `ΔMRR >= +0.14` (`>= 0.732`) |
| `real-composite` `MSC@2048` (`n=36`) | `0.1968` | `0.1458` | `0.2014` | **superior; `Δ >= +0.12` (`>= 0.317`)** | `>= 0.400` |
| Synthetic `composite` `MSC@1024 / @2048` | `1.0000 / 1.0000` | `0.7000 / 1.0000` | `0.6667 / 1.0000` | **`1.0000 / 1.0000`** | `1.0000 / 1.0000` |
| External `../simt-app` (`n=510`) heldout / masked / verbose | `0.630 / 0.238 / 0.778` | `0.635 / 0.238 / 0.774` | `0.675 / 0.282 / 0.802` | **superior on all 3; severe `<= 2.0%`** | `Δ >= +0.06` across all 3 |
| Saturated strata (5 strata, `n=150`) | `1.000` (`0.667` gov) | `1.000` | `1.000` | **non-inferior, `0` rank-1 drops** | `0` drops |
| Per-task regression ledger (`ΔRR <= -0.25`) | — | `1.48%` | `3.65%` | **`<= 1.80%`** (hard cap `<= 2.00%`) | `<= 1.20%` |
| Calibration ECE: candidate / **top-1** (`P(top-1)`) | n/a | `0.0128 / 0.0960` | `0.0128 / 0.0960` | **`<= 0.030 / <= 0.040`** | `<= 0.020 / <= 0.025` |
| Conformal set coverage (`α = 0.1`, internal + external) | n/a | `0.9385 / 0.9218` | `0.9385` | **within `[0.88, 0.94]`**, smaller mean set size | mean set size `-15%` |
| Guarded residual adoption rate (real vs noise history) | — | `0/287` real | bypassed | **adopted (`η >= 0.25`) on `>= 75%` real bases; `0%` on shuffled noise** | `>= 90%` real bases |
| Warm p50 `map` at 10k / 50k files | `65.7 / 204.8 ms` | `81.2 / 241.5 ms` | — | **`<= 50 / <= 120 ms`** (clears `180 ms` bar!) | `<= 35 / <= 80 ms` |
| Warm p50 `brief` at 10k / 50k files | `101.0 / 415.7 ms` | `105.5 / 416.4 ms` | — | **`<= 85 / <= 190 ms`** (clears `260 ms` bar!) | `<= 65 / <= 145 ms` |
| Warm p95 `prompt-submit` at 50k files | — | `506.1 ms` | — | **`<= 240 ms`** (clears `300 ms` bar!) | `<= 180 ms` |
| `index-full` / `index-incremental` (1-file) at 50k | — | `26.72 s / 1.998 s` | — | **`<= 38 s / <= 1.20 s`** | `<= 30 s / <= 0.85 s` |

---

## 3. Research Foundations (2024–2026 Cutting-Edge Literature Mapped to Zero-Dep Algorithms)

| Innovation | Primary Literature | Deterministic Zero-Dep Mechanism in Plan 0008 |
| --- | --- | --- |
| **Heterogeneous Repository Knowledge Hypergraph & Commit-Size Weighting** | *KGCompass* (`arXiv:2503.21710`, 89.7% of hint-free bugs localized via multi-hop repo-artifact + code-entity graph); *LocAgent* (`arXiv:2503.09089`, file/class/function/directory heterogeneous graph); *Hyper Co-Change Graph Centralities* (`arXiv:2604.01132`, commit-size-aware hyperedges); *Unseen Co-Changes* (IEEE COMPSAC '24, 7× prevalence of unseen co-changes); *GraphScent* (`arXiv:2611.17527`, static AST PPR alone trails BM25 — must seed with commit/semantic anchors); *Repository Memory* (`arXiv:2510.01003`) | **`HyperCodeWalk` (`X02`)**: Unified typed CSR hypergraph linking files, commits (weighted $2^{-\text{age}/H} \cdot |e|^{-1.5}$), hunk-edited symbols, AST imports/calls, markdown/ADR governance links, and unseen `{x}` grammar virtual edges. Runs symmetric degree-normalized ($D_F^{-0.65}$) 2-hop residual diffusion (subtracting 1-hop `commit_ir` mass so zero double-counting occurs). |
| **Zero-Dep Spectral Latent Semantics & Subword Bridging** | Deerwester et al. LSA; Halko, Martinsson & Tropp *Randomized / Deterministic Subspace Iteration* (SIAM Rev '11); Levy & Goldberg *PPMI-SVD Equivalence to Word2Vec* (NeurIPS '14); *SPLADE-Code* (`arXiv:2603.22008`, 65% of effective code-search weight comes from expansion/latent terms) | **`CodeLSA` (`X03`)**: Deterministic Block Orthogonal Iteration (`8` steps, fixed hash basis, Modified Gram-Schmidt QR, zero RNG) computing rank-64 Truncated SVD over the joint PPMI-weighted `(code + hunk-aligned commit prose) × file` matrix (`latent.svd`, `Int8Array` quantized) + character 4-gram/stem morphological matcher. Every hit emits its top-3 latent bridge terms in `--explain`. |
| **Cross-Retriever Consensus-Anchored Expansion** | *AgreRank* (`doi:10.1145/3805712.3809634`, sparse-dense consensus anchors suppress drift); *CE-QE* (`arXiv:2608.00452`, seed lexical expansion from an orthogonal retriever that lacks BM25's vocabulary-gap failure mode); *UAmsterdam TREC 2025 ToT* (`RM3` from BM25's own top docs degrades `-45%` on hard queries); *Doc2Query--* (ECIR '23) | **`CCAE` (`X04`)**: Never expand BM25F from BM25F's own uncertain top docs. Extract expansion tokens from **cross-channel consensus anchors** (`commit_walk ∪ translation ∪ CodeLSA`) weighted by `(1 - P_top1)` as an additive residual recall list. Damp `history_terms`/`anchor_terms` (`0.35/0.45`) with churn normalization $1/\sqrt{1 + c_f/10}$ and real BM25F margin gating. |
| **Distribution-Normalized Rank-Score Energy Fusion** | Bruch et al. *Analysis of Fusion Functions* (ACM TOIS `doi:10.1145/3596512`); *PhaseGraph* (`arXiv:2603.28886`, percentile-rank PIT energy + consensus boost); *Parameterized Rank-Score Mix* (`arXiv:2609.22770`, score-vs-rank mix beats pure RRF on 20/20 units); Qdrant DBSF ($\mu \pm 3\sigma$) | **`PhaseGraph` Energy Base Fusion (`X06`)**: Per-channel DBSF-clipped score + smoothed reciprocal rank mix $u_\theta(d) = \phi_\theta \cdot [\lambda_\theta \tilde{s}_\theta(d) + (1-\lambda_\theta)/(\kappa_\theta + r_\theta(d))]$, preserving continuous score margins while neutralizing outlier explosions and per-channel `maxPhi` imbalance. |
| **Top-Heavy Residual Risk-Sensitive Learning-to-Rank** | Wang et al. *The LambdaLoss Framework* (CIKM '18, `doi:10.1145/3269206.3271784`, MRR-discounted pair weights $|\frac{1}{r_p} - \frac{1}{r_n}|$); *RiskLoss* (IP&M 2025 `doi:10.1016/j.ipm.2025.104126`, differentiable downside risk over baseline); *Selective Query Processing* (`arXiv:2305.18311`); *RewardRank* (`arXiv:2508.14180`) | **`ResLambdaGAM` (`X08`, `X09`)**: Exact train/serve evaluator parity (`X07`), scoring $S = S_{\text{base}} + \eta \cdot \mathrm{clamp}_{[-\Delta, +\Delta]}(\sum f_j(\text{bin}_j))$. Zero-initialized monotone residual tables trained with MRR `LambdaLoss` × $3\times$ asymmetric `RiskLoss` downside weight; adopted via smooth tiered shrinkage $\eta \in \{0, 0.25, 0.5, 0.75, 1.0\}$ without ever disabling core channels. |
| **Prediction-Preserving Margin-Entropy Top-1 Calibration** | *CORD* (`arXiv:2609.01072`, zero Top-1 Prediction Change Rate post-hoc calibration); *ZAEC* (`arXiv:2608.05945`, entropy-anchored temperature scaling); *Core-Residual Calibration* (`arXiv:2607.03143`, uncertainty-scaled softmax); Angelopoulos et al. *Conformal Risk Control* (ICLR '24) | **Out-of-Fold Margin-Entropy Calibrator (`X10`)**: 5-fold temporal cross-fitted 3-feature Platt logistic calibrator over `(margin_{1,2}, entropy_10, channelConsensus_1)` + prediction-preserving temperature scaling. Brings top-1 ECE from `0.096 -> <= 0.035` and tightens conformal sets with `0` ranking movement. |
| **CVaR Risk-Minimizing Diversification** | *VRisk / VRisker* (`arXiv:2510.22681`, CVaR over least-served $\beta$-fraction of query intents with $(1-1/e)$ greedy guarantee) | **`VRisker` Tail Re-Ranker (`X11`)**: Replaces xQuAD over ranks `4..30` with CVaR Rockafellar–Uryasev greedy selection targeting the worst-served $\beta = 0.25$ fraction of `(key concepts, subsystems, grammar roles, code/doc/config roles)` with ranks `1..3` locked. |
| **Budgeted Submodular Anchor-First Context Packing** | *What Survives Into Context* (`arXiv:2607.00725`, 4-term `Rel + QueryCov + Repr + Div` budgeted submodular packer); *Decompose, Estimate, Select* (`arXiv:2610.40314`, multi-subtask nugget coverage matrix) | **Two-Tier Exact Leximin Submodular Packer (`X12`) & Precision-Gated Subtask Allocator (`X13`)**: Tier 1 maximizes subtasks with a primary `FILES` anchor covered (`composite@1024 -> 1.000`); Tier 2 maximizes all-facet subtask coverage; Tier 3 maximizes 4-term submodular + Nash welfare. Inter-subtask hub deduplication + protected-head grammar projection lifts `real-composite@2048`. |
| **Block-Max WAND / BMMS Binary Inverted Index** | Ding & Suel *Block-Max WAND* (SIGIR '11); Mallia et al. *PISA*; *RISE* (`arXiv:2606.07187`, double-windowed Block-Max MaxScore for `>= 5` terms, BMW for `<= 4` terms); Weaviate BMW (`10×` p50 speedup) | **`lexical.bmw` (`X14`) + `graph.csr` v2 (`X15`, `X16`)**: Binary delta/packed posting blocks (`blockSize = 128`) with `(maxDocId, maxImpact)` read via targeted `pread` (`< 64 KiB`), open-addressed FNV-1a entity hash table, precomputed top-16 conceptual neighbors, and zero-materialization CSR views. |

---

## 4. Target Architecture (v5 Pipeline)

```mermaid
flowchart LR
  subgraph Index["simt index (deterministic, zero-dep, incremental-safe)"]
    G[Git Blobs + Diff Hunks + AST + Governance] --> BMW["lexical.bmw (SIMTBMW1)<br/>Block-Max WAND/BMMS postings"]
    G --> CSR["graph.csr v2 (SIMTCSR2)<br/>Entity Hash + AST + Top-16 Coupling"]
    G --> HCG["hyper.csr (SIMTHCG1)<br/>Commits + Hunk Symbols + Docs/ADRs + Grammar"]
    G --> LSA["latent.svd (SIMTSVD1)<br/>Rank-64 PPMI Dual-View SVD (Int8)"]
    G --> TR["Unified Leakage-Free Trainer (X07)<br/>Exact Serve-Parity + OOF Cross-Fit"]
    TR --> RES["ResLambdaGAM (X08/X09)<br/>Tiered Shrinkage η ∈ {0..1}"]
    TR --> CAL["Margin-Entropy Top-1 Calib (X10)<br/>+ Conformal τ"]
  end

  subgraph Query["Warm Query Pipeline (50k target: map <= 90ms, brief <= 160ms)"]
    Q[Query + Q-Length Distillation X05] --> S1["Stage 1 Recall (Zero-Copy Sidecars)<br/>BMW BM25F · Entity Hash · HyperCodeWalk<br/>CodeLSA+Morph · Translation · CommitIR · Top-16 Coupling"]
    S1 --> CCAE["Consensus-Anchored Expansion X04<br/>Cross-Channel Anchors -> Residual Recall"]
    CCAE --> FUS["PhaseGraph DBSF Rank-Score Base Fusion X06"]
    FUS --> RLG["Bounded Residual ResLambdaGAM X08<br/>S = S_base + η·clamp(Σ f_j)"]
    RLG --> SET["Change-Grammar + VRisker CVaR Tail (4..30) X11"]
    SET --> CONF["CORD Top-1 Prob + Conformal Set X10"]
    CONF --> PACK["Anchor-First Two-Tier Leximin Submodular Pack X12/X13"]
  end
```

### Fallback & Zero-Regression Cascade (No All-or-Nothing Cliff!)
1. **Tier 0 (Full v5):** Core channels (`BMW BM25F`, `HyperCodeWalk`, `CodeLSA`, `Translation`, `Change-Grammar`, `CCAE`, `VRisker`) + `PhaseGraph` base fusion + `ResLambdaGAM` at adopted shrinkage $\eta \in \{0.25, 0.5, 0.75, 1.0\}$ + `CORD` calibration.
2. **Tier 1 (No-Residual Core v5 — when `ResLambdaGAM` finds $\eta = 0$, e.g. tiny `< 40` commit repo or noise history):** Identical v5 core channels + shipped `PhaseGraph` base fusion + `Change-Grammar` + `VRisker`. **Never falls back to v3 and never discards `HyperCodeWalk`/`CodeLSA`/`CCAE`!**
3. **Tier 2 (Missing Binary Sidecars / Schema v7):** Transparently falls back to SQLite tables (`fts`, `sources`, `nodes`, `commit_graph`) producing bit-for-bit equivalent rankings (slower only on 50k cold sidecar).
4. **Tier 3 (Explicit Rollback):** `--retrieval v4` (clean Plan 0007 lever set without v5-only levers) and `--retrieval v3|v2|v1` (`v3` **byte-identical** to `test/fixtures/retrieval-v3/freeze.json`) run on the exact same index (`ADR-274`).

---

## 5. Detailed Slice Specifications (Implementable Model-Ready Blueprints)

Every slice below specifies exact **files to create/edit**, **exact data structures and equations**, **edge cases & determinism constraints**, and **exact acceptance tests** so any engineer or model can implement it straight through without guesswork.

---

### Wave 0 — Structural Unblocking & Failure Pinning

### X01 — Decouple GAM fallback cliff, fix R09 preload leakage & pin Plan 0007 failure regressions (S, Lane: `rank`)

**Problem solved:** Root Cause #1. Today `src/index/map-v2.mjs:505-514` aborts ALL of v4 back to v3 when R12 refuses adoption, while `scripts/qualify-retrieval.mjs` preloads `BM25F_FIELDS` (including `history_terms`/`anchor_terms`) into the fallback v3 call.

**Exact implementation:**
1. **`src/index/map-v2.mjs` & `src/brief/assemble.mjs` & `src/index/store.mjs`**:
   - Remove the early `if (twoStage && leverSet === null && !(calibration?.adopted)) ... return rankMapV2(..., { retrieval: 'v3' })` delegation block (`src/index/map-v2.mjs:505-514`).
   - Instead, keep `twoStage` active for all deterministic v4 channels (`two-stage`, `selective-expansion`, `translation`, `commit-walk`, `change-grammar`, `query-terms`, `doc-expansion`, `diversify`), and gate **ONLY** `calibrated-fusion` on `loadedCalibration?.adopted` and `gam-ranker` on `loadedRanker?.adopted` (as lines `828` and `856` already do!).
   - Fix `preloadedBundle` field safety in ALL callers: tag bundles returned by `searchFtsBm25FBundle` (`src/index/store.mjs:687`) with `fields: activeFields`. In `map-v2.mjs:538`, only reuse `preloadedBundle` if `arraysEqual(preloadedBundle.fields, activeBm25Fields)`; otherwise re-score `preloadedBundle.rows` with `scoreFtsBm25F(preloadedBundle.rows, task, { fields: activeBm25Fields, stats: preloadedBundle.stats })` so v3 NEVER reads `history_terms`/`anchor_terms` from a v4 preloaded bundle. Also gate `assemble.mjs:293` on `(!effectiveV4Levers || effectiveV4Levers.includes('doc-expansion'))`.
2. **`packages/bench/src/retrieval-ablation.mjs` & `scripts/qualify-retrieval.mjs`**:
   - Define canonical version lever profiles (`V4_LEVERS`, `V4_DEFAULT_LEVERS`, `V5_ONLY_LEVERS`, `V5_DEFAULT_LEVERS`, `resolveRetrievalLevers`) in `src/index/retrieval-mode.mjs` as the single source of truth shared across `src/index/`, `src/brief/`, `packages/bench/`, and `scripts/qualify-retrieval.mjs`.
   - Add `V5_RETRIEVAL_ARMS` in `packages/bench/src/retrieval-ablation.mjs` (re-exported via `packages/bench/src/ablate.mjs`) and wire `--suite v5` in `scripts/qualify-retrieval.mjs` so `full-v5`, `full-v5-no-{lever}`, and `+<v5-lever>` execute explicitly with `retrieval: 'v5'` while `full-v4`, `full-v4-no-{lever}`, and `+<v4-lever>` execute cleanly with `retrieval: 'v4'`.
   - Ensure `preloadedBundle` for `full-v3` strictly uses `V3_BM25F_FIELDS`, and in `hookEvaluation` (`scripts/qualify-retrieval.mjs:731`) set `{ brief: { retrieval: 'v5' } }` when `--suite v5` is active so `prompt-submit` measures the candidate v5 engine rather than `v2`.
3. **`test/retrieval-v4-regressions.test.mjs`** (new):
   - Construct an isolated staged fixture (using `test/fixture.mjs`, `ADR-031`) pinning all 5 failure patterns from Plan 0007:
     (a) Refused GAM adoption must NOT disable `commit-walk` / `change-grammar` / `two-stage`;
     (b) `preloadedBundle` with v8 fields passed into `retrieval: 'v3'` must produce identical scores to `V3_BM25F_FIELDS`;
     (c) High-churn hub file in `history_terms` must not outrank direct code match;
     (d) 1,024 B 3-subtask composite must keep all 3 primary `FILES` anchors;
     (e) `role-projection` must not displace rank-1 code file on a non-artifact-only subtask.

**Acceptance checks:**
- `node --test test/retrieval-v4-regressions.test.mjs test/retrieval-v3-freeze.test.mjs test/index-ranker.test.mjs` — 100% pass.
- Note: subtests (c), (d), (e) are tagged as explicit failing-until-fixed or enabled as X04/X12/X13 land, OR assert the X01 invariants (a)+(b) immediately and export reusable fixture builders for X04/X12/X13! (Better: keep all assertions in `test/retrieval-v4-regressions.test.mjs` passing green at X01 for (a)+(b), and export `stagePlan0008RegressionFixture()` for X04/X12/X13 to add their green assertions as each lands.)

---

### Wave 1 — Cutting-Edge Evidence Channels & Signal Purification

### X02 — `HyperCodeWalk`: Heterogeneous Repository Knowledge Hypergraph & Degree-Normalized 2-Hop Residual Diffusion (L, Lane: `history`)

**Problem solved:** Root Cause #4 (`+commit-walk` hub dominance, `commit_ir` double-counting, flat commit-size penalty, `3.31%` severe drops, synthetic `composite` drop) + `0007-v3-failure-analysis.md` Finding #5 (**40/53 `.md` gold files unreachable**).

**Algorithm & exact math:**
1. **New module `src/index/hyper-walk.mjs`** (and binary sidecar `HYPER_CSR_FILE = join(LOCAL_DIR, 'hyper.csr')`, magic `SIMTHCG1`, 8-byte aligned typed arrays, fallback to SQLite `commit_graph` + `edges` + `governance_edges` + `change_grammar`; keep `COMMIT_CSR_FILE = join(LOCAL_DIR, 'commit-graph.csr')` intact for backward compatibility with `test/index-commit-walk.test.mjs` and `test/retrieval-v4-determinism.test.mjs`):
   - **Nodes:** Unified integer node space:
     - `[0 .. F-1]`: tracked files (sorted by `cmp(path)`).
     - `[F .. F+C-1]`: untangled commit hyperedges (all untangled commits already in `COCHANGE_WINDOW = 500` from `src/index/cochange.mjs:13` — zero extra git spawns!).
     - `[F+C .. F+C+S-1]`: top exported/hunk-edited symbols (those edited in `>= 1` commit hunk OR having `>= 1` call/import edge, capped at `8,192` symbols).
   - **Five typed weighted undirected/directed relations:**
     1. **Commit-Size-Aware Hyperedge (`commit <-> file`)**: For commit $c$ of age $a_c$ touching $m_c = |e_c|$ untangled live files ($2 \le m_c \le 25$; ignore single-file commits for co-change walk since they carry zero 2-hop signal):
        $$w_{\text{commit}}(c) = 2^{-a_c / 150} \cdot m_c^{-1.5}$$
        (Compare $m=2 \to 0.354$ vs $m=12 \to 0.024$: **14.7×** stronger weight for surgical 2-file commits vs 12-file chores, matching `arXiv:2604.01132`!)
     2. **Hunk-Edited Symbol Bridge (`commit <-> symbol <-> file`)**: Using the commit hunks already parsed by `R05` (`parseUnifiedHunks` + `enclosingSymbolName`), connect commit $c$ to the specific symbols edited in its hunks (weight $1.5 \cdot w_{\text{commit}}(c)$), and connect each symbol to its defining file and direct AST callers/callees (weight `0.60`, capped at top-12 callers/callees per symbol to prevent utility hubs).
     3. **Doc & ADR Governance Links (`doc/adr <-> code file`)**: From `doc_anchor_refs` (markdown `[label](target)` links already extracted by `R09`!) + `governance_edges` (`governs_path` for repository ADRs, NOT package baseline `simt:` ADRs!) + stem-matched doc siblings (`docs/**/foo.md <-> src/**/foo.mjs`), add bidirectional `doc_link` edges with weight `0.55`. **This directly makes `.md`/plan/guide/ADR gold files reachable in 1–2 hops from their code files!**
     4. **Unseen Co-Change Grammar Virtual Edges (`file <-> file`)**: For each mined `{x}` template rule in `change_grammar` (`support >= 3, confidence >= 0.45, lift >= 2.5`), materialize virtual edges between tracked file pairs `(a, b)` matching the template that have **never co-changed** (weight `0.40 * confidence`, capped at top-4 per file, per IEEE COMPSAC '24).
   - **Anti-Hub Symmetric Degree Normalization (`D_F^{-α}`):**
     - Compute weighted file degree $d_f = \sum_{e \ni f} w(e)$ (with floor $d_{\min} = \text{median}(d_f) \cdot 0.25$ so ultra-rare 1-commit files don't blow up!).
     - Transition probabilities during diffusion:
       - `Commit -> File`: $P_{c \to f} = \frac{d_f^{-\alpha}}{\sum_{f' \in c} d_{f'}^{-\alpha}}$ with $\alpha = 0.65$ (actively suppresses hub black holes like `store.mjs` and `package.json`!).
       - `File -> Commit/Doc/Symbol`: $P_{f \to v} = \frac{w(f, v)}{\sum_{v'} w(f, v')}$ with per-relation mixing probabilities: `0.55` commit hypergraph, `0.20` hunk-symbol/AST, `0.15` doc-governance, `0.10` grammar virtual edges (renormalized over relations present at node $f$).
   - **Multi-Seed Orthogonal Restart & Strict 1-Hop / 2-Hop Separation:**
     - Seed vector $s_0$ combines:
       - Top-15 `commit_ir` commits (weight `0.55`, normalized by commit score),
       - Top-8 `bm25f` files (weight `0.30`, ONLY when `bm25f` score > 0, weighted by softmax of top-8 scores),
       - Top-5 `translation` / `CodeLSA` files (weight `0.15`, when available).
     - Run **3 sparse power iterations** with restart $r = 0.35$.
     - **CRITICAL ANTI-DOUBLE-COUNTING STEP:** Record the pure 1-hop direct commit-seed file mass $p^{(1)}_f$ (from iteration 0 `commit_seed -> file`) separately from the multi-hop diffused mass $p^{(3)}_f$, and output the **hub-normalized residual score**:
       $$\text{score}_{\text{hyper}}(f) = \frac{\max\big(0,\; p^{(3)}_f - 0.55 \cdot p^{(1)}_f\big) + 0.25 \cdot p^{(1)}_f}{d_f^{0.35}}$$
       Wait: when a file is ONLY reached via 1-hop `commit_ir`, `commit_ir` already scores it; `hyper_walk` boosts files corroborated by **multi-hop hypergraph + symbol + doc/ADR + grammar paths**, while preventing double-counting!
     - Store top-2 witness path steps (`[{ kind, id, via }]`) per hit for `--explain`.
2. **Channel registration (`src/index/channels.mjs`)**:
   - Set `commit_walk` (backed by `HyperCodeWalk` when `hyper-walk` lever is on) `maxPhi: 1.0` (matching `directional` and `coupling`, fixing the uncapped `2.0` QPP explosion!) and default weight `0.60`.
   - **Synthetic/tiny-history guard:** When total untangled multi-file commits `< 15`, damp `hyper_walk` weight linearly by `min(1, multiFileCommits / 15)` (eliminates the synthetic `composite` fixture noise where 2-commit fixtures over-jumped across subtasks!).
   - **Meta-doc reachability (`0007-v3-failure-analysis.md` Finding #5):** `HyperCodeWalk` filters strictly by `allowPath` (NOT `!isMeta`), so linked `.md` guides/plans/ADRs are never dropped before fusion. In `src/index/map-v2.mjs:665-670` (under `isV4OrHigher(retrieval)`, preserving frozen `v3`!), remove the accidental double-application of `kindPrior` (`weighted = row.score * prior` followed by `(weighted / globalHigh) * prior` -> `prior^2`, which crushed meta-docs to `0.35^2 = 0.1225`!) and apply single-power `prior` cleanly.
3. **Persistence (`src/index/store.mjs`, `src/index/persist.mjs`)**:
   - Build and atomically write `HYPER_CSR_FILE` (`join(LOCAL_DIR, 'hyper.csr')`) during `reindex()` reusing the already-loaded `commitRecords`, `symbols`, `edges`, `doc_anchor_refs`, `governance_edges`, `change_grammar` (zero extra git spawns!).

**Acceptance checks (`test/index-hyper-walk.test.mjs`):**
- Unit proof: on a synthetic hub graph where `hub.mjs` appears in 40 commits and `target.mjs` shares 2 surgical commits with a seed, `HyperCodeWalk` ranks `target.mjs` strictly above `hub.mjs` (unlike old `commit-walk`).
- Unit proof: a markdown doc linked via `[guide](docs/foo.md)` or repo ADR `simt-affects` to a code file is surfaced in top-10 by `HyperCodeWalk` even with zero lexical overlap in the query.
- Unit proof: unseen `{x}` template partner (`src/commands/bar.mjs -> docs/commands/bar.md`) is reached with witness `kind: 'grammar_virtual'`.
- Latency: `<= 3.0 ms` warm p50 on 10,000 files and `<= 6.0 ms` on 50,000 files.
- `test/retrieval-v3-freeze.test.mjs` byte-identical.

---

### X03 — `CodeLSA` + Morphological Subword Bridge: Deterministic Zero-Dep Spectral Latent Semantic Channel (L, Lane: `latent`)

**Problem solved:** Vocabulary-gap ceiling on `identifier-masked` (`v3 MRR 0.231 -> no-gam 0.277`, needs `>= 0.351+`) where paraphrased concepts never co-occurred word-for-word in `translation_model`.

**Algorithm & exact math:**
1. **New module `src/index/code-lsa.mjs`** (binary sidecar `LATENT_SVD_FILE = join(LOCAL_DIR, 'latent.svd')`, magic `SIMTSVD1`, zero dependencies, pure `Float32Array` / `Int8Array`):
   - **Joint Dual-View Sparse Matrix $M \in \mathbb{R}^{V \times F}$** (built at `reindex()` from `fts` fielded terms + untangled commit subjects/bodies + hunk symbols):
     - Vocabulary selection: take up to $V_{\max} = 8,192$ terms with $2 \le \text{df}(t) \le \max(32, 0.35 \cdot F)$, ranked deterministically by $\text{df}(t) \cdot \text{idf}(t)^2$ (plus all non-stopword commit subject tokens with commit-df $\ge 2$). Sort vocabulary lexicographically (`cmp`) so indices are 100% order-invariant.
     - Cell weight $M_{t, f}$ = **Shifted Positive PMI (SPPMI)** (Levy & Goldberg, NeurIPS '14 — proven mathematically equivalent to Skip-Gram word embeddings!):
       $$\text{tf\_joint}(t, f) = 1.0 \cdot \ln(1 + \text{tf}_{\text{code}}(t, f)) + 1.5 \cdot \ln(1 + \text{tf}_{\text{commit}}(t, f))$$
       $$M_{t, f} = \max\!\left(0,\; \ln\!\frac{\text{tf\_joint}(t, f) \cdot W_{\text{total}}}{r_t \cdot c_f} - \ln(k_{\text{shift}})\right), \quad k_{\text{shift}} = 2$$
       where $r_t = \sum_f \text{tf\_joint}(t, f)$, $c_f = \sum_t \text{tf\_joint}(t, f)$, and each column $f$ is $L_2$-normalized (`||M_{:,f}||_2 = 1`) so long files cannot dominate!
   - **Deterministic Block Orthogonal Iteration (Truncated Rank-$k$ SVD, $k = \min(64, \lfloor V/4 \rfloor, \lfloor F/4 \rfloor)$):**
     - For repositories with $F > 2,500$ files, select $L = 2,500$ **landmark files** deterministically (sorted by highest commit churn + non-test code coverage + uniform stride across path-sorted files) so SVD compute stays `< 1.5 s` even at 50,000 files; then project ALL $F$ files via $V_{\text{all}} = M^T U_k \Sigma_k^{-1}$!
     - **Deterministic initialization** (NO `Math.random()`!): initialize $Q_0 \in \mathbb{R}^{V \times (k + 8)}$ using deterministic sinusoidal/hash orthogonalized columns: `Q0[t][j] = Math.sin((t + 1) * (j + 1) * 0.6180339887 + (t % 7))`, then run Modified Gram-Schmidt QR (`mgsQr`).
     - Run **8 iterations** of subspace power iteration:
       1. $Y = M (M^T Q)$ (computed via two sparse CSR passes — zero dense $V \times F$ allocation!)
       2. $Q \leftarrow \text{mgsQr}(Y)$
     - Form small $(k+8) \times (k+8)$ symmetric Gram matrix $B = (M^T Q)^T (M^T Q)$ and diagonalize via **Deterministic Cyclic Jacobi Eigenvalue Decomposition** (40 lines of pure JS, exact to `1e-10`, sorted by descending eigenvalue $\sigma_i^2$, canonical sign flip so largest-magnitude entry of each left singular vector $u_i$ is positive — **100% sign-deterministic!**).
     - Keep top-$k$ singular triplets $(U_k, \Sigma_k, V_k)$, L2-normalize each file row of $V_k \Sigma_k^{0.5}$ (Caron `p = 0.5` singular-value power scaling — empirically optimal in LSA/SPPMI!).
     - **Quantization:** Quantize each row of $U_k$ and $V_k$ to `Int8Array` (`scale = maxAbs / 127`, stored in a `Float32Array` per row) for 4× smaller RAM & cache footprint (`~3.4 MB` at 50k files, `~35 KB` on `simt-dev`).
   - **Query-Time Folding & Explainable Bridge Terms (`< 1 ms` at 10k, `< 4 ms` at 50k):**
     - Fold query terms $q$ (weighted by query-term IDF × `X05` concept weight): $z_q = \sum_{t \in q} w_t \cdot U_k[t, :]$, normalize $z_q \leftarrow z_q / \|z_q\|_2$.
     - Score every allowed file by cosine similarity $\cos(z_q, V_k[f, :])$, keep positive hits (`cos > 0.12`), top 80.
     - **Explainability (`AGENTS.md` compliance):** For top-10 returned files, compute contribution of candidate vocabulary terms $t \in \text{doc}(f) \setminus q$ as $c(t) = (U_k[t, :] \cdot z_q) \cdot \text{idf}(t)$ and attach top-3 `bridgeTerms: [{ term, score }]` to `--explain`!
2. **Morphological Subword 4-Gram Channel (`src/index/morph.mjs`, invoked inside `code-lsa` or alongside it):**
   - For query terms that have `df === 0` or low lexical match (`< 3` hits) — common in `identifier-masked` or inflected prose (`throttling` vs `throttle`, `authz` vs `auth`, `serialization` vs `serialize`) — compute normalized character 4-gram Jaccard / Dice overlap against the repository's sorted vocabulary (`V <= 8192` + symbol names), emit top-3 matched code tokens (`sim >= 0.45`, exact prefix/stem bonus `+0.15`), and fold them into both `CodeLSA` and sparse expansion!
3. **Channel registration (`src/index/channels.mjs`)**:
   - Register `{ id: 'code_lsa', weight: 0.75, maxPhi: 1.25, produce: (ctx) => ctx.codeLsaHits }`.
   - Also keep `code_lsa` eligible in `CALIBRATED_CHANNELS` (`X06`/`X08`).

**Acceptance checks (`test/index-code-lsa.test.mjs`):**
- Byte-determinism: building `latent.svd` twice and with shuffled input row order yields byte-identical `Buffer` (`Buffer.compare === 0`).
- Zero-overlap paraphrase test: on a staged repo where commit 1 says `"rate limit burst traffic"` touching `src/limiter.mjs` (`tokenBucket`, `throttle`) and commit 2 says `"throttle burst queue"` touching `src/queue.mjs`, querying `"rate limit queue"` (zero direct lexical overlap with `src/queue.mjs`!) ranks `src/queue.mjs` in top-3 via `CodeLSA` AND prints `bridgeTerms` in `--explain`.
- Morphological test: querying `"deserializing"` matches symbol `deserializePacket` (`sim >= 0.45`).
- Latency: fit `<= 400 ms` on `simt-dev` (`<= 2.0 s` on 50k files via 2,500 landmarks), warm query `<= 4.0 ms` at 50k files.
- `test/retrieval-v3-freeze.test.mjs` byte-identical.

---

### X04 — Cross-Channel Consensus-Anchored Expansion (`CCAE`) & Churn-Damped `R09` Fields (M, Lane: `query`)

**Problem solved:** Root Causes #5 & #6 (`R09` causing all 10 ranking severe drops via hub topic-magnets; `+selective-expansion` causing `-0.0123` MRR query drift on `heldout` by expanding BM25F from BM25F's own hits).

**Exact implementation:**
1. **Fix `R09` Hub Topic-Magnet Pollution (`src/index/bm25f.mjs`, `src/index/doc-expansion.mjs`, `src/index/store.mjs`):**
   - Lower `BM25F_WEIGHTS` for `history_terms` from `1.2` -> **`0.40`** and `anchor_terms` from `1.5` -> **`0.55`**, with higher length-normalization `BM25F_B.history_terms = 0.70`, `BM25F_B.anchor_terms = 0.65` (so a 48-token history bag can NEVER outscore a real code match in `symbol_names` / `path_tokens` / `body`!). Leave `V3_BM25F_WEIGHTS` untouched (`v3` freeze parity) and update the explicit assertion in `test/index-bm25f.test.mjs:31` (`[3, 10, 6, 3.5, 2.5, 1, 1.8, 2.2, 0.4, 0.55]`).
   - In `computeHistoryTerms` (`src/index/doc-expansion.mjs`):
     - Fix the mismatched-scale `baseScoresForCommit` check (`doc-expansion.mjs:128-145,294-309`): instead of adding BM25F `gain` (`~3.5`) onto raw integer `file_terms` hit counts (`0..3`), score `baseScoresForCommit` in IDF-weighted units matching `gain` (and check against the top non-gold competitor's IDF score, rejecting any token that lifts a non-gold file within `0.85 * minGold`!).
     - Compute per-file churn count `commitCount(f)` across untangled history. Cap kept history tokens per file dynamically to `Math.max(8, Math.floor(40 / Math.sqrt(1 + commitCount(f) / 8)))` — files edited in 80 commits get strictly filtered to their top 12 highest-PMI defining terms, preventing topic-magnet sprawl!
     - Wire real `termDf` and a fast **term-file PMI specificity score** $\text{pmi}(t, f) = \ln\!\frac{P(t \mid f)}{P(t)}$: keep a history term $t$ on file $f$ ONLY if $\text{pmi}(t, f) \ge 1.5$ AND the term appears in `<= 10%` of commits AND does NOT already appear in `f`'s own `path_tokens` or `symbol_names` (zero redundancy, pure vocabulary bridging!).
     - In `computeAnchorTerms`: cap per-target anchor tokens to `32` sorted by inverse-document-frequency (drop generic UI/CLI terms like `render`, `help`, `plan`, `review` that have `df > 0.12 * N`).
2. **Replace Self-Referential BM25F PRF with Cross-Channel Consensus-Anchored Expansion (`src/index/ccae.mjs`, wired in `src/index/map-v2.mjs`):**
   - Run Stage-1 orthogonal channels (`bm25f`, `commit_ir`, `hyper_walk`, `translation`, `code_lsa`) FIRST (in parallel!).
   - Compute **`consensusAnchors`** (top-5 files):
     - **Case A (Agreement present):** Files appearing in top-15 of **at least 2 orthogonal families** (`{bm25f, entity}` vs `{commit_ir, hyper_walk}` vs `{translation, code_lsa}`).
     - **Case B (Lexical vocabulary gap — `bm25f` top-1 margin `< 0.15` OR `bm25f` matched `< 2` distinct query terms):** Seed anchors directly from the top-4 files of `{hyper_walk, commit_ir, translation, code_lsa}` (the `CE-QE` `arXiv:2608.00452` cross-retriever repair principle!).
   - **Term extraction & Geometric Drift Gate (`AgreRank`):**
     - Extract up to `8` candidate terms from `consensusAnchors`' `symbol_names`, `path_tokens`, and `headings` (strictly excluding stopwords, `CODE_NOISE`, `COMMIT_NOISE`, and terms with `df > 0.15 * N`).
     - Score each candidate term $t$ by $\text{anchorSupport}(t) \cdot \text{idf}(t) \cdot (1 + \max_{w \in q} t_{\text{IBM1}}(t \mid w))$. Keep top-6 terms.
     - **Residual Expansion Weight Gate:** Compute lexical confidence $c_{\text{lex}} = \mathrm{clamp}_{[0,1]}(\text{top1Margin}_{\text{bm25f}} \cdot 2.0)$. Set expansion weight $w_{\text{ccae}} = 0.35 \cdot (1 - 0.85 \cdot c_{\text{lex}})$.
       - When BM25F is confident (`top1Margin >= 0.45`), $w_{\text{ccae}} \le 0.05$ (**zero rank-1 drift on easy `heldout` queries!**).
       - When BM25F has a vocabulary gap (`top1Margin < 0.10`), $w_{\text{ccae}} \approx 0.32$ (full vocabulary repair on `identifier-masked` and `legacy-30`!).
   - **Emit CCAE as a separate, inspectable residual score boost** (never mutating or overwriting the raw BM25F score of rank-1 when `c_lex >= 0.5`), printing `feedback.ccaeAnchors` and `feedback.ccaeTerms` in `--explain`!

**Acceptance checks (`test/index-ccae.test.mjs` + `test/retrieval-v4-regressions.test.mjs`):**
- Regression (c) passes: a 30-commit high-churn hub file with incidental shared commit words no longer outranks the direct code file.
- Vocabulary-gap test: when query has zero lexical overlap with target file but `commit_walk` / `code_lsa` surfaces the neighborhood, `CCAE` extracts the target file's symbol/path terms and pulls the target file into top-5.
- Zero-drift test: when BM25F has a clear exact match (`top1Margin >= 0.45`), `CCAE` leaves rank-1 untouched.
- `test/index-doc-expansion.test.mjs`, `test/index-bm25f.test.mjs`, `test/retrieval-v3-freeze.test.mjs` — 100% pass.

---

### X05 — Query-Length-Conditioned Key-Concept Distillation & Dual-Clause Scoring for Verbose Queries (S, Lane: `query`)

**Problem solved:** Root Cause #6 (`+query-terms` hurt short `lexical-120` queries `-0.0119` R@10 while under-exploiting long `verbose-body` commit descriptions).

**Exact implementation (`src/index/query-terms.mjs`, `src/index/map-v2.mjs`):**
1. **Query-Length Regime Conditioning:**
   - Count unique non-stopword content terms $L_q = |\text{terms}(q)|$.
   - **Short regime ($L_q \le 7$, typical commit subjects / short prompts):**
     - Do NOT aggressively crush domain words! Only down-weight conventional-commit boilerplate verbs (`add`, `fix`, `update`, `support`, `ensure`, `make`, `use`, `handle`, `allow`, `keep`, `move`, `change`, `clean`, `refactor`, `implement`, `improve`, `check`, `run`, `set`, `get`, `pass`, `return`) to `0.45`; keep all other content tokens in `[0.85, 1.00]` scaled mildly by IDF + directory locality!
   - **Verbose regime ($L_q \ge 8$, issue descriptions, PR bodies, `verbose-body` stratum):**
     - Compute **Directory-Locality Concentration** (`codeLocality(t)` = $1 - H_{\text{dir}}(t) / \ln(\max(2, D))$, where $H_{\text{dir}}(t)$ is the Shannon entropy of term $t$'s occurrences across top-level directories, precomputed in `term_stats` or computed cheaply from posting directory counts): terms concentrated in 1–2 subsystems get `codeLocality -> 1.0`, while scattered boilerplate words (`error`, `value`, `file`, `option`, `config`, `data`) get `codeLocality -> 0.1`!
     - Extend `identVocab` to include **path stems + symbol names + error/flag literals** (e.g. `SIMT-E401`, `--json`, `ADR-273`), NOT just symbol names!
     - Weight terms over `[0.15, 1.00]` using `idf`, `codeLocality`, `extendedIdent`, `scope`, and **Clause-Position Decay** (first sentence / title line receives `1.35×` weight over trailing explanation paragraphs!).
     - **Hard Verbose Term Pruning (`L_q > 24`):** Keep the top-20 highest-weight terms for BM25F/SDM/commit_ir scoring so 100-word commit bodies stop flooding FTS5 with 48 noisy terms (which also speeds up verbose queries by `2×`!).
2. **Explain output:** Attach `queryDistillation: { regime: 'short'|'verbose', keptTerms, prunedCount }` to `--explain`.

**Acceptance checks (`test/index-query-terms.test.mjs`):**
- Short 5-term query retains weight `>= 0.85` on all non-boilerplate domain words (no regression on `lexical-120` style queries).
- 60-word verbose issue description boosts subsystem-localized terms and title-clause identifiers `>= 2.5×` above scattered prose verbs and caps active query terms at 20.
- `test/retrieval-v3-freeze.test.mjs` byte-identical.

---

### Wave 2 — Continuous Calibrated Fusion, Zero-Skew Training & Risk-Sensitive Residual Learning

### X06 — `PhaseGraph` Continuous Distribution-Normalized Rank-Score Energy Base Fusion (M, Lane: `learn`)

**Problem solved:** Root Cause #2(d) (rank-only binning discards score margins; min-max normalization in v3 QPP is fragile to single-document outliers; uncapped `maxPhi` lets secondary channels override primary lexical evidence).

**Algorithm & exact math (`src/index/phase-fusion.mjs`, wired in `src/index/map-v2.mjs`):**
1. For each active channel $\theta$ returning ranked list $L_\theta = [(d_1, s_1), \dots, (d_m, s_m)]$:
   - **Robust Distribution Normalization (DBSF-Clip, Qdrant / `arXiv:2603.28886`):**
     - Compute mean $\mu_\theta$ and standard deviation $\sigma_\theta$ over the top $\min(30, m)$ scores.
     - Normalize every score into $[0, 1]$ without outlier collapse:
       $$\tilde{s}_\theta(d) = \begin{cases} 1.0 & \text{if } m = 1 \text{ and } s_1 > 0 \\ \mathrm{clamp}_{[0, 1]}\!\left(\dfrac{s_\theta(d) - (\mu_\theta - 0.5\sigma_\theta)}{3.5\sigma_\theta + 10^{-9}}\right) & \text{otherwise} \end{cases}$$
   - **Rank-Score Hybrid Utility (`arXiv:2609.22770`):**
     $$u_\theta(d) = \lambda_\theta \cdot \tilde{s}_\theta(d) + (1 - \lambda_\theta) \cdot \frac{\kappa_\theta + 1}{\kappa_\theta + r_\theta(d)}$$
     with principled shipped defaults: $\kappa_\theta = 15$ (sharper top-1..5 sensitivity than v3's flat `RRF_K = 40`!), $\lambda_\theta = 0.55$ for continuous score channels (`bm25f`, `commit_ir`, `code_lsa`, `translation`, `embedding`), $\lambda_\theta = 0.35$ for walk/graph channels (`hyper_walk`, `directional`, `pagerank`, `coupling`), and $\lambda_\theta = 0.25$ for discrete match channels (`entity`, `stem`, `resolver`).
   - **Channel-Family Orthogonal Consensus Multiplier (Anti-Double-Counting CombMNZ):**
     - Group channels into **4 orthogonal evidence families** instead of counting correlated channels twice:
       - `F_lex`: `{entity, bm25f, stem, ccae}`
       - `F_hist`: `{commit_ir, hyper_walk}`
       - `F_sem`: `{translation, code_lsa, embedding}`
       - `F_graph`: `{resolver, directional, pagerank, coupling}`
     - For each document $d$, let $C_{\text{fam}}(d) \in \{1, 2, 3, 4\}$ be the number of **distinct families** where $d$ ranks in the top-25 with confident channel reliability ($\phi_\theta \ge 0.70$).
     - Compute base fused score:
       $$S_{\text{base}}(d \mid q) = \left(\sum_{\theta} w_\theta \cdot \phi_\theta(q) \cdot u_\theta(d)\right) \cdot \Big(1 + 0.14 \cdot \max(0, C_{\text{fam}}(d) - 1)\Big)$$
     - **Why this beats BOTH v3 QPP and v4 rank-only PAV:**
       - `commit_ir + hyper_walk` share `F_hist`, so they can NEVER double-count a CombMNZ bonus!
       - `bm25f + commit_ir + code_lsa` span **3 distinct families**, giving a clean `+28%` multi-family consensus lift!
       - Preserves full continuous floating-point resolution (`1e-6`) — **zero quantization ties!**
2. **Per-channel `maxPhi` governance:** `bm25f: 1.6`, `entity: 1.5`, `stem: 1.4`, `commit_ir: 1.4`, `code_lsa: 1.25`, `translation: 1.25`, `hyper_walk: 1.0`, `directional: 1.0`, `coupling: 1.0`, `pagerank: 1.0`, `ccae: 1.0`.
3. **Explain output:** Record per-channel `{ normScore, rankKernel, phi, family, contrib }` and `familyConsensusCount` on every evidence entry.

**Acceptance checks (`test/index-phase-fusion.test.mjs`):**
- Score-margin preservation test: when channel A has a 10× top-1 gap (`20.0 vs 2.0`) and channel B has a near-tie (`5.1 vs 5.0`), `PhaseGraph` fusion ranks channel A's #1 strictly above channel B's #1 (unlike rank-only fusion).
- Anti-double-counting test: adding a correlated channel in the same family (`F_hist`) gives strictly smaller consensus bonus than adding an orthogonal channel in `F_sem`.
- Deterministic tie-breaking (`cmp(a.path, b.path)`), zero NaN/Infinity on degenerate 1-item or equal-score lists.

---

### X07 — Exact Serve-Parity Leakage-Free Training Pipeline (M, Lane: `learn`)

**Problem solved:** Root Cause #2(b) — `src/index/training.mjs` ran simplified mock channels over a 50-file biased pool instead of the real v4/v5 serving channels over the full Stage-1 pool, causing catastrophic train/serve skew.

**Exact implementation (`src/index/training.mjs`):**
1. **Eliminate mock channel reimplementations:**
   - Refactor `scoreHistoryPrefix` and `buildTrainingSet` to invoke the **exact shared pure scoring functions** used at serving time, parameterized by an explicit time-cutoff `olderCommits = commitRecords.slice(commit.historyIndex + 1)`:
     - `commit_ir`: calls `scoreCommitRows` (exact same BM25 over `subject`/`body` with weights `2.0 / 1.0` and `AGE_HALF_LIFE = 150`, NOT `overlap * 2^(-idx/100)`!).
     - `hyper_walk`: calls `runHyperCodeWalk` on a pre-built **time-maskable CSR** where edges with `commitIdx <= commit.historyIndex` are skipped in $O(1)$ inside the power-iteration loop! (**Zero graph rebuild per training commit — runs 300 commits in `< 350 ms` while guaranteeing 100% zero future leakage!**)
     - `translation`: uses time-masked IBM Model 1 counts (or `buildTranslationObservations` restricted to `olderCommits`, fitted once per temporal fold block — 3 rolling blocks over 300 commits, taking `< 250 ms` total — instead of raw unnormalized `cnt / totalW`!).
     - `code_lsa`: fits landmark SPPMI-SVD strictly on commits older than the fold boundary (`train` fold commits only when scoring `holdout` fold!) so zero future commit prose leaks into `holdout`!
     - `bm25f` + `entity` + `stem` + `resolver` + `directional`: uses exact `BM25F` with `X04` damped weights + `fieldProximity` + `X05` query term weights + `HITS`-weighted directional walks!
     - `phaseFusion`: calls `fusePhaseChannels` (`X06`) directly to compute the exact serving `S_base(d | q)` and `familyConsensusCount`!
2. **Pool parity (`poolLimit = 120`):**
   - Build each training/holdout candidate pool as the **exact Stage-1 union top-120 from `fusePhaseChannels`** (matching serving Stage-1 candidate distribution!), recording `inStage1: true/false` on positives. Do NOT artificially distort negative base rates by truncating to `v3Order.slice(0, 50)`!
3. **5-Fold Temporal Cross-Fit Out-of-Fold (OOF) Predictions:**
   - Partition the oldest 70% (`train` commits) into `5` contiguous chronological blocks `[B0, B1, B2, B3, B4]` for strictly causal out-of-fold calibration (`X10`) and hyperparameter selection, while keeping the newest 30% (`holdout`) 100% untouched for the adoption guard (`X09`).

**Acceptance checks (`test/index-training.test.mjs`):**
- **Leave-one-out leakage proof (strengthened):** mutating or deleting commit $i$ OR any commit newer than $i$ leaves commit $i$'s feature vector, `S_base`, `hyper_walk`, `translation`, and `code_lsa` scores **byte-identical**.
- **Train/serve parity proof:** on the newest holdout commit (where `olderCommits` equals the parent checkout's full history), the candidate `S_base` and per-channel ranks produced by `buildTrainingSet` agree with live `rankMapV2` within `<= 1e-4` on `>= 98%` of candidates!
- Speed: `300`-commit training build completes in `<= 2.2 s`.

---

### X08 — `ResLambdaGAM`: Bounded Residual Top-Heavy MRR `LambdaLoss` + Asymmetric `RiskLoss` Glass-Box Ranker (L, Lane: `learn`)

**Problem solved:** Root Cause #2(a,c) — replacing `S_base` with 16 coarse bins scrambled top-3 ties, and unweighted all-pairs logistic loss sacrificed MRR for tail AUC, causing `-0.15` MRR crash and `14.84%` severe drops.

**Algorithm & exact math (`src/index/ranker.mjs`):**
1. **Residual Scoring Formula (NEVER discretizes `S_base`!):**
   $$S_{\text{final}}(d \mid q) = S_{\text{base}}(d \mid q) + \eta \cdot \mathrm{clamp}_{[-\Delta_{\max},\; +\Delta_{\max}]}\!\left(\sum_{j=1}^{M} f_j\big(\text{bin}_j(d, q)\big)\right)$$
   - `Δ_max = 0.65 * max(0.25, stdTop10(S_base))` (adaptive bounded residual — large enough to lift a true rank-4..15 candidate into rank 1–3 when multiple strong signals agree, NEVER large enough to overturn a slam-dunk exact anchor or scramble a confident top-1!).
   - **Zero-initialized tables ($f_j \equiv 0$ at round 0):** At round 0, `ResLambdaGAM` equals `S_base` **identically**! Every single boosting step must earn its deviation from `0` against L2 regularization toward `0`!
2. **12 High-Signal, Scale-Invariant Residual Features (fixed order, `<= 8` bins each, strict monotonicity where warranted):**
   1. `baseMarginToTop1` (`(S_base(d) - S_base(top1)) / (stdTop10 + eps)`, 8 bins, monotone `+1`)
   2. `familyConsensus` (`0..4` orthogonal families agreeing in top-25, 5 bins, monotone `+1`)
   3. `bm25fVsHistBalance` (`norm(bm25f) - norm(commit_ir + hyper_walk)`, 8 bins, free `0` — learns repo-specific trust between lexical vs history!)
   4. `codeLsaScore` (`0..1`, 8 bins, monotone `+1`)
   5. `hyperWalk2Hop` (pure 2-hop residual mass, 8 bins, monotone `+1`)
   6. `grammarConf` (max fired `{x}` rule confidence from top-3 seeds, 8 bins, monotone `+1`)
   7. `keyConceptCoverage` (weighted query concept coverage in file, 8 bins, monotone `+1`)
   8. `kindPrior` (code vs doc vs test vs config alignment with query intent, 6 bins, monotone `+1`)
   9. `churnNormalizedRecency` (`recency / sqrt(1 + commitCount / 10)`, 8 bins, monotone `+1`)
   10. `historicalPrecisionPrior` (Beta(2, 2)-smoothed OOF rank-1 precision — penalizes chronic topic-magnet false positives!, 8 bins, monotone `+1`)
   11. `tier1Anchor` (binary `{0, 1}`, monotone `+1`, bounded so an unedited mentioned symbol doesn't have infinite priority over overwhelming multi-family evidence when `tier1Soft` is active!)
   12. `symbolDirectHit` (exact symbol definition or string literal match in file, binary `{0, 1}`, monotone `+1`)
3. **Top-Heavy MRR `LambdaLoss` × Asymmetric Downside `RiskLoss` Objective:**
   - At the start of each boosting round (every 5 rounds, re-sort each query's candidate pool by current score $S^{(t)}$ to obtain current ranks $r_i$):
   - For every `(pos p, neg n)` pair in query $q$:
     - **MRR Lambda Weight (`LambdaLoss`, Wang et al. CIKM '18):**
       $$\lambda_{p, n} = \left|\frac{1}{r_p} - \frac{1}{r_n}\right| + 0.15 \cdot \left|\frac{1}{\log_2(1 + r_p)} - \frac{1}{\log_2(1 + r_n)}\right|$$
       (Focuses **85% on MRR rank-1..5** and **15% on Recall@10 / NDCG@10**!)
     - **Asymmetric Downside Risk Multiplier (`RiskLoss`, IP&M '25):**
       Let $\text{RR}_{\text{base}}(q)$ be frozen `S_base` (or `v3`) reciprocal rank on query $q$, and $\text{RR}_{\text{cur}}(q)$ be current reciprocal rank:
       $$\rho_{\text{risk}}(q) = 1 + 3.0 \cdot \max\!\big(0,\; \text{RR}_{\text{base}}(q) - \text{RR}_{\text{cur}}(q)\big)$$
       Queries currently regressing vs baseline receive up to **$4\times$ stronger restorative gradient**!
     - Effective pair weight: $W_{p,n} = \lambda_{p,n} \cdot \rho_{\text{risk}}(q) / |P_q|$.
     - Pairwise logistic gradient & Hessian: $g_{p,n} = W_{p,n} \cdot \sigma(-(S_p - S_n))$, $h_{p,n} = W_{p,n} \cdot \sigma(S_p - S_n)\sigma(-(S_p - S_n))$.
   - Cyclic coordinate Newton step (`120` rounds, `learningRate = 0.06`, `l2 = 1.5` pulling toward `0.0`!), followed by exact PAV monotone projection `projectMonotone` and `1e-4` quantization.
4. **Explain output:** Print `baseScore`, `residualDelta` (with `eta`), and per-feature `gamContribs: [{ feature, bin, value }]` in `--explain`.

**Acceptance checks (`test/index-ranker.test.mjs`):**
- At round 0 (or `eta = 0`), `ResLambdaGAM` output equals `S_base` to `1e-6` (`0` tie-induced scrambles).
- On synthetic topic-magnet dataset (one high-churn false-positive hub with low `historicalPrecisionPrior` repeatedly stealing rank 1), `ResLambdaGAM` learns a negative residual on the hub and lifts held-out MRR by `>= +0.15` with `0%` severe drops.
- On shuffled-noise history, `ResLambdaGAM` refuses adoption (`eta = 0`) deterministically.
- Fit time for 300 commits `<= 1.2 s`.

---

### X09 — Smooth Tiered Shrinkage Adoption Guard (`η ∈ {0, 0.25, 0.5, 0.75, 1.0}`) (S, Lane: `learn`)

**Problem solved:** Root Cause #1 — binary adopt/reject caused `0/287` bases to adopt any learned parameter AND threw away all non-GAM channels on rejection.

**Exact implementation (`src/index/ranker.mjs`, `src/index/map-v2.mjs`):**
1. In `evaluateGamAdoption`:
   - Evaluate candidate shrinkage grid `SHRINKAGE_ETA = [0.0, 0.25, 0.5, 0.75, 1.0]` on the untouched temporal `holdout` fold (comparing against BOTH `S_base` AND `v3Order`!).
   - For each $\eta > 0$, compute:
     - `deltaMrrMean`, `deltaMrrLower95` (500 seeded bootstrap resamples), `deltaR10Mean`, `deltaR10Lower95`, and `severeDropRate` (fraction with `RR_cand - RR_base <= -0.25`).
   - Select the **largest $\eta \in \{0.25, 0.5, 0.75, 1.0\}$** satisfying:
     1. `severeDropRate <= 0.015` (strictly below the 2% ceiling!), AND
     2. `(deltaMrrLower95 > 0 && deltaR10Lower95 >= -0.005)` OR `(deltaR10Lower95 > 0 && deltaMrrLower95 >= -0.005)`.
   - If no $\eta > 0$ clears both gates, store `{ adopted: 0, eta: 0, reason: ... }` — which cleanly sets the residual to `0` while keeping **100% of `X02`–`X06` active**!
2. Also tune the 4-family base weights `(w_lex, w_hist, w_sem, w_graph)` via a tiny **5-point simplex shrinkage grid** (`α_mix ∈ {0, 0.25, 0.5}` toward held-out optimal weights) under the exact same risk-budget guard so repositories with weak commit history automatically lean on lexical+graph while repos with rich commit history lean harder on `HyperCodeWalk` + `CodeLSA`!

**Acceptance checks (`test/index-ranker.test.mjs`):**
- When `eta = 1.0` exceeds the `1.5%` severe-drop budget (`3%` drops) but `eta = 0.5` clears with `0.8%` drops and positive `LB95`, adoption selects `eta = 0.5` (`adopted: 1`) instead of rejecting completely!
- On shuffled-noise history, all $\eta > 0$ fail and `eta = 0` is stored.

---

### X10 — Out-of-Fold Margin-Entropy Top-1 Calibration (`CORD`/`ZAEC`) & Tighter Conformal Sets (M, Lane: `learn`)

**Problem solved:** Root Cause #3 (`holdoutTop1Ece = 0.0960 > 0.05` target; overly conservative conformal sets).

**Exact implementation (`src/index/calibrate.mjs`, `src/brief/conformal.mjs`):**
1. **Eliminate In-Sample Optimism via 5-Fold Chronological OOF Cross-Fitting:**
   - Using `X07`'s 5 chronological blocks inside `train`, collect **out-of-fold** top-1 feature vectors (never fitting and calibrating on the same rows!):
     - $x_1 = \text{margin}_{1,2}(q) = \dfrac{S_1 - S_2}{\max(0.1, \text{std}_{10}(S))}$ (top-1 separation!)
     - $x_2 = 1 - H_{10}(q) / \ln(10)$ where $H_{10}$ is Shannon entropy of $\text{softmax}(S_{1..10} / T)$ (distributional peakedness, `ZAEC` `arXiv:2608.05945`!)
     - $x_3 = C_{\text{fam}}(d_1) / 4$ (fraction of orthogonal evidence families agreeing on rank-1!)
     - $x_4 = \mathbb{1}[\text{tier1Anchor}(d_1)]$
   - Fit a **regularized 4-parameter logistic (Platt-Margin) calibrator** $P(\text{top-1 rel} \mid q) = \sigma(w_0 + w_1 x_1 + w_2 x_2 + w_3 x_3 + w_4 x_4)$ via 40 iterations of damped Newton-Raphson (IRLS) with L2 `λ = 0.5` (5×5 matrix solve — `< 1 ms`, 100% deterministic, zero overfit!).
   - Enforce **`CORD` Prediction Preservation (`arXiv:2609.01072`)**: post-hoc candidate probabilities $p_i$ are computed via uncertainty-conditioned temperature scaling $p_i = \text{CORD\_scale}(S_i, P_{\text{top1}}(q))$ so `argmax_i p_i === argmax_i S_i` ALWAYS (**0% Top-1 Prediction Change Rate**), while `p_1 === P(top-1 rel | q)` and candidate ECE stays `<= 0.025`!
2. **Margin-Normalized Conformal Nonconformity Score & Decoupled Read (`src/brief/conformal.mjs`):**
   - **Fix `readConformalState` (`src/brief/conformal.mjs:141-143`):** Currently `readConformalState` returns `null` whenever `ranker_adoption_v4.adopted !== 1`, which disables conformal confidence reporting whenever the residual GAM selects `η = 0`! Decouple conformal loading from GAM adoption: return `conformal_v4` whenever `conf.sampleCount >= 10` and calibration top-1 ECE passed (`<= 0.05`, or `conf.version >= 2`), since `CORD` calibration operates directly over `PhaseGraph` (`η = 0`) OR `ResLambdaGAM` (`η > 0`)!
   - Replace raw `1 - p_i` nonconformity with **rank-and-margin-aware score** $s_{\text{nc}}(q, d) = 1 - p_{\text{CORD}}(d \mid q)$ calibrated on the untouched hold-out split with finite-sample conformal quantile $\hat{q}_{1-\alpha} = \text{Quantile}_{\lceil (n+1)(1-\alpha) \rceil / n}$.
   - Because `p_CORD` has much sharper separation between certain vs ambiguous queries (`top-1 ECE <= 0.035`), confident queries emit tight 1–2 file `deep` briefs while genuinely ambiguous queries expand to `breadth` mode, shrinking average conformal set size by `>= 15%` while staying strictly inside `[0.88, 0.94]` coverage!

**Acceptance checks (`test/index-calibrate.test.mjs`, `test/brief-conformal.test.mjs`):**
- On staged realistic history (`>= 100` commits), `holdoutTop1Ece <= 0.040` AND `holdoutEce <= 0.030`.
- `CORD` invariant: calibrated probabilities preserve the exact top-1 and full ranking order on 100% of queries (`TPCR === 0`).
- Conformal coverage on held-out fold stays within `[0.88, 0.94]` at `α = 0.1`.

---

### X11 — `VRisker` CVaR Risk-Minimizing Tail Diversification (S, Lane: `learn`)

**Problem solved:** Broad change-set recall collapse (`Recall@10` drops from `0.75` on 1-file commits to `0.24` on 5–9 file commits; existing xQuAD ignores code/doc/config role balance and treats all aspects equally rather than rescuing the worst-served aspects).

**Algorithm & exact math (`src/index/diversify.mjs`):**
1. Upgrade `diversifyRankedList` over ranks `4..30` (`protectedHead = 3` strictly locked — **0% MRR regression guarantee!**):
   - Define 4 aspect families with normalized prior weights:
     - `concept:*` (top-8 query key concepts from `X05`, weight `0.40`),
     - `sub:*` (directory subsystems in candidate pool, weight `0.25`),
     - `role:*` (mined `{x}` change-grammar templates + file kind `{code, doc, config, spec}`, weight `0.20`),
     - `family:*` (evidence family origin `{F_lex, F_hist, F_sem, F_graph}` — ensures a rank-8 `CodeLSA` or `HyperCodeWalk` discovery isn't crowded out by 7 near-duplicate BM25F files from one directory!, weight `0.15`).
   - **CVaR (`VRisker`, `arXiv:2510.22681`) Greedy Selection (`β = 0.25`, `λ = 0.45`):**
     - Track current satisfaction $v(a \mid S) = 1 - \prod_{d \in S} (1 - \text{cov}(d, a))$ for each aspect $a$ (starting from the locked `protectedHead = 3` files!).
     - Target satisfaction $v_{\text{tgt}}(a) = \max_{d \in \text{pool}} \text{cov}(d, a)$. Aspect loss $\ell(a \mid S) = \max(0, v_{\text{tgt}}(a) - v(a \mid S))$.
     - At each rank slot $r = 4..30$, compute the **$\beta = 0.25$ VaR threshold $\zeta$** (the 75th percentile of current weighted losses $\ell(a \mid S)$ across aspects) and pick the remaining candidate $d$ maximizing:
       $$(1 - \lambda) \cdot \tilde{S}_{\text{final}}(d) + \lambda \cdot \Delta \text{CVaR}_\beta(d \mid S)$$
       where $\Delta \text{CVaR}_\beta(d \mid S) = \frac{1}{\beta} \sum_{a : \ell(a \mid S) \ge \zeta} w_a \cdot \big(\ell(a \mid S) - \ell(a \mid S \cup \{d\})\big)$!
     - **Why this beats xQuAD:** Instead of spending slots re-covering already half-satisfied aspects, `VRisker` focuses exclusively on the **bottom 25% uncovered aspects** (e.g., an uncovered co-changed doc/config role or secondary subsystem of a 6-file commit), provably reducing worst-case aspect misses with zero impact on ranks 1–3!

**Acceptance checks (`test/index-diversify.test.mjs`):**
- Ranks 1–3 are byte-identically preserved on 100% of inputs.
- Multi-aspect test (3 files in `src/a/` dominating ranks 1–6 + 1 relevant doc in `docs/` + 1 relevant file in `src/b/` at ranks 12–15): `VRisker` promotes BOTH the uncovered subsystem and uncovered doc role into ranks 4–6 (`Recall@10` lifts from `0.40 -> 1.00`, beating xQuAD).

---

### Wave 3 — Anchor-First Context Packing & Precision-Gated Multi-Subtask Retrieval

### X12 — Anchor-First Two-Tier Exact Leximin Submodular Packer (M, Lane: `pack`)

**Problem solved:** Root Cause #7 (`+exact-pack` dropped `composite@1024` from `1.000 -> 0.700` and `real-composite@2048` from `0.1968 -> 0.1736` because cheap `TESTS`/`CAUTION` lines satisfied the subtask bit while starving gold `FILES` anchors).

**Exact implementation (`src/brief/exact-pack.mjs`, `src/brief/submodular.mjs`, `src/brief/multi.mjs`, `src/brief/render.mjs`):**
1. **Two-Tier Bitmask & 24-Bit Frontier Key (`src/brief/exact-pack.mjs`):**
   - In `encodeRow`, compute **TWO** 12-bit subtask masks per item:
     - `primaryMask`: sets bit `k` **ONLY** if the item is a **primary anchor** for subtask `k` (`row.section === 'FILES'` AND the item's score for subtask `k` is `>= 0.75 * maxFileScore[k]`, i.e., the top-1/tied-top-1 ranked file for subtask `k`!). Backward compatibility: when a synthetic test passes zero `FILES` items, `primaryMask === 0` for all states so Tier 1 ties cleanly and falls through to Tier 2 identically to existing unit tests.
     - `subtaskMask`: sets bit `k` for any facet covering subtask `k` (existing mask).
   - **Frontier state key:** Key the DP frontier `Map` by the single 24-bit integer `(state.primaryMask << MAX_SUBTASKS) | state.mask` (note `primaryMask ⊆ mask`, so at most $3^K$ reachable buckets — for typical $K \le 4$ composite briefs, $\le 81$ buckets!).
   - Update `isBetterState(a, b)` to a **3-level lexicographic order**:
     1. **`POPCOUNT12[a.primaryMask] > POPCOUNT12[b.primaryMask]`** (matches `submodular.mjs:217-244`'s Phase-1 `FILES` floor — EVERY subtask gets its primary `FILES` anchor inside budget FIRST, immediately restoring `composite@1024` to **`1.0000`**!)
     2. **`POPCOUNT12[a.mask] > POPCOUNT12[b.mask]`** (then maximize all-facet subtask coverage)
     3. **4-Term Budgeted Submodular Utility (`arXiv:2607.00725`)**: `nash + 0.20 * reprScore + 0.15 * facetDivScore` (with exact byte cost and canonical tie-break).
   - Maintain BOTH `bestPrimary = POPCOUNT12[bestState.primaryMask]` and `bestFloor = POPCOUNT12[bestState.mask]`, plus `suffixPrimaryMask` and `minPrimaryCostOrder` for `reachableMaxPrimary(primaryMask, step, remB)`. Prune a branch ONLY when `maxPrimary < bestPrimary`, OR `(maxPrimary === bestPrimary && maxFloor < bestFloor)`, OR `(maxPrimary === bestPrimary && maxFloor === bestFloor && upperUtility < bestState.nash - 1e-11)` — **100% admissible (exact optimum guaranteed)** and runs in **`<= 3.5 ms`** for 64 items / 12 subtasks / 4 KiB!
2. **Tight-Budget Ultra-Compact Anchor Variant (`src/brief/multi.mjs:440`, `src/brief/render.mjs:162-173`):**
   - `multi.mjs:440` already emits `variants: [2, 1, 0]` (`maxSymbols`) consumed by `buildCompactPacket`'s variant-shrinking loop (`render.mjs:162-173`, which checks `hasUncoveredSubtask` on `FILES`). Append a 4th ultra-compact bare-path variant `taggedLine(path, ids)` (omitting both symbols and `+N` suffix) when `budget <= 1536` and `tasks.length >= 2`, guaranteeing 4 subtasks fit all 4 primary file paths comfortably inside `1,024 B`!

**Acceptance checks (`test/brief-exact-pack.test.mjs`, `test/retrieval-v4-regressions.test.mjs`):**
- Regression (d) passes: synthetic `composite@1024` achieves **`1.0000`** and `@2048` achieves **`1.0000`** (fixing the `0.7000` regression!).
- Cheap-facet trap test: given a 24-byte `TESTS` line and a 72-byte rank-1 `FILES` line for subtask 2 under tight budget, `packExactLeximin` picks the rank-1 `FILES` line first.
- Timing: 64 items × 12 subtasks at 4 KiB packs in `<= 4.0 ms`.

---

### X13 — Precision-Gated Role Projection & Inter-Subtask Nugget Deduplication (M, Lane: `composite`)

**Problem solved:** Root Cause #7 (`+role-projection` dropped `real-composite@2048` from `0.1968 -> 0.1690`, and removing it jumped `full-v4` from `0.1458 -> 0.2361`) + `real-composite` multi-subtask file contention.

**Exact implementation (`src/brief/multi.mjs`):**
1. **Fix `projectWithGrammar` (`src/brief/multi.mjs:180-230`):**
   - **NEVER unconditionally prepend `fromGrammar` ahead of `fallback`!**
   - Compute `explicitArtifactOnly`: true ONLY when the subtask query explicitly names an artifact role (`tests`, `docs`, `config`) AND **none** of the top-2 ranked files in `fallback` already match that role (`!fallback.slice(0, 2).some(p => matchesProjectedRole(role, p, root))`).
   - Require stricter grammar precision (`rule.confidence >= 0.55 && rule.lift >= 3.0 && rule.support >= 3`) AND corroborate target path with at least one query token match OR direct anchor import/co-change.
   - When `explicitArtifactOnly` is false (the normal case in `real-composite` where a commit touches code + tests/docs), keep `fallback[0]` (and `fallback[1]` if strong) **strictly locked at slots 1–2**, and insert grammar companions only at **slot `>= 2`**!
2. **Inter-Subtask Hub Deduplication (`Decompose, Estimate, Select` `arXiv:2610.40314`):**
   - After running per-subtask `rankMapV2` across subtasks $T_1, \dots, T_K$, build the `K × |U|` normalized relevance matrix $R_{k, f}$.
   - If the same generic hub file $h$ appears at rank 1–2 for multiple subtasks $T_a, T_b$ whose lexical queries are disjoint, apply **subtask-specificity discounting** (`score(k, f) *= 1 / (1 + 0.35 * otherSubtaskOverlap)`) ONLY to lower-confidence non-anchor copies, preventing a single hub file from stealing primary `FILES` slots from 2–3 distinct subtasks!
   - Wire `retrieveSubtasks` to pass the full Plan 0008 `v5` channels (`HyperCodeWalk`, `CodeLSA`, `CCAE`, `PhaseGraph` fusion, `ResLambdaGAM`) under `retrieval: 'v5'` while keeping `retrieval: 'v4'` strictly isolated to Plan 0007 levers so `real-composite@2048` captures the full `+0.0741+` multi-hop recall lift PLUS clean packing without leaking `v5` behavior into `v4`!

**Acceptance checks (`test/brief-multitask.test.mjs`, `test/brief-intent-projection.test.mjs`, `test/retrieval-v4-regressions.test.mjs`):**
- Regression (e) passes: a real-composite subtask `"fix parser edge case and update tests"` keeps `src/parser.mjs` at slot 1 and places `test/parser.test.mjs` at slot 2 instead of displacing `src/parser.mjs`.
- Hub deduplication test: 3 concatenated subtasks whose gold files are disjoint do not lose subtask 2's gold file to a shared hub file.
- `test/retrieval-v3-freeze.test.mjs` byte-identical.

---

### Wave 4 — Zero-Copy Binary Block-Max Lexical & Entity Acceleration (Crushing the 50k Scale Bars!)

### X14 — `lexical.bmw`: Binary Block-Max WAND & Double-Windowed BMMS Exact BM25F Engine (L, Lane: `perf`)

**Problem solved:** Root Cause #8 (`ftsMs: 192.73 ms` at 50k files because `searchFtsBm25FBundle` executes `1 + |terms|` SQLite FTS5 `MATCH` queries over 50k rows).

**Exact binary format & algorithm (`src/index/bmw-index.mjs`, sidecar `BMW_INDEX_FILE = join(LOCAL_DIR, 'lexical.bmw')`, magic `SIMTBMW1`):**
1. **Binary Layout (8-byte aligned, little-endian, deterministic sorted term & section-docId order):**
   - **CRITICAL SECTION-LEVEL PARITY (`src/index/store.mjs:168`, `src/index/bm25f.mjs:91`):** SQLite `fts` indexes **line-aligned sections** (`SECTION_CHARS = 8000`, so long files have `>= 2` FTS rows, collapsed by `bestFieldHits` taking the max section score per path!). Therefore each `docId` in `lexical.bmw` MUST represent an **FTS section row** (sorted by `(path, sectionIdx)`) with a `sectionToFile: Uint32Array(numSections)` + `sectionKind: Uint8Array(numSections)` map, collapsing to top-K unique files via `bestFieldHits`! This guarantees `1e-5` bit-exact parity with `scoreFtsBm25F` on multi-section files!
   - **Header (48 bytes):** `magic = "SIMTBMW1"`, `version = 1`, `numSections` (`N`), `numTerms`, `numFields = 10`, `blockSize = 128`, offsets to `meta` (carrying `build`, `tree`, `avgdl[10]`), `sectionToFile`, `docFieldLens`, `prefixTable`, `termDict`, `blockMeta`, `postings`.
   - **Section Field Lengths (`numSections × 10` `Uint16Array`, `~1.1 MB` at 50k files):** Exact field token lengths per section for **zero quantization error / 100% bit-exact BM25F** (matching `scoreFieldRows` to `1e-6`).
   - **Sorted Term Dictionary + 256-Bucket First-Byte Prefix Table:** Stores `(termUtf8, df, cf, blockStart, numBlocks, postingsOffset, postingsBytes, termMaxImpact)`. Binary search inside 1 of 256 prefix buckets takes `< 0.01 ms` via targeted `pread` (or keeps the compact `~2.5 MB` term dict cached in-process on warm runs / reads via 2 `pread` calls on cold CLI!).
   - **Posting Blocks (`blockSize = 128`):**
     - Each block stores `(maxDocId: uint32, maxImpact: float32)` in `blockMeta`, where `maxImpact` is the exact tight upper bound on single-term BM25F contribution across the 128 sections in that block (`max_{d in block} score(t, d)`!).
     - Each posting stores `(docId: uint32, fieldMask: uint16, packedTfs: varint/uint8 per set field bit)` — compact `~6–8 bytes` per posting!
   - **Targeted `pread` Query Execution (Zero Full-File Read!) + Top-K Section Row Hydration for Proximity/SDM:**
     - Open `BMW_INDEX_FILE` with `fs.open(..., 'r')`. Read header + prefix offset (4 KiB), binary-search only the `|terms|` (`<= 20`) query terms, and issue **one batched `Promise.all` of `fh.read` calls** fetching ONLY those query terms' `blockMeta` + `postings` slices (typically **16–96 KiB total** out of an ~18 MB index!).
     - **Exact Top-K Evaluator (`RISE` `arXiv:2606.07187`):**
       - For `|terms| <= 4`: **Block-Max WAND** — skips entire 128-section blocks whenever $\sum_{i \le \text{pivot}} \text{blockMax}[i] \le \theta_{\text{heap}}$.
       - For `|terms| >= 5`: **Double-Windowed Block-Max MaxScore (BMMS)** — splits terms into essential vs non-essential by global `termMaxImpact`, evaluates essential docIds across a 256-section outer window, skips blocks where block-max sum `<= θ`, and batches heap updates per window.
     - Supports both `V3_BM25F_FIELDS` (8 fields) and `BM25F_FIELDS` (10 fields), as well as `V3_METADATA`/`V4_METADATA` and `BODY` sub-queries from `entities.mjs`, from the **exact same `lexical.bmw` file** by masking `fieldMask` — eliminating `entities.mjs`'s two extra FTS5 passes too!
     - For the winning top-64 unique files (`<= 96` section rowids), hydrate fielded row text via ONE tiny PK lookup (`select rowid, ... from fts where rowid in (...)`, `< 0.8 ms`!) only when `fieldProximity` / `rerankWithSdm` / `matchedFields` (`--explain`) needs token positions!
2. **Incremental Dirty-Overlay Patching (Keeps 50k 1-File Incremental Reindex `<= 1.2 s`!):**
   - For incremental commits touching `<= 64` files, write a tiny `BMW_DELTA_FILE = join(LOCAL_DIR, 'lexical.delta')` sidecar (deleted sectionId tombstone bitset + re-indexed delta postings for the `<= 64` files) in `< 15 ms` instead of rewriting the full 50k `lexical.bmw`! Compact `lexical.delta` into `lexical.bmw` only when delta exceeds `256` files or on full rebuild.

**Acceptance checks (`test/index-bmw.test.mjs`):**
- **Exactness oracle proof:** On a 2,000-file synthetic corpus + `simt-dev` itself, across 100 diverse 1-term to 20-term queries, `searchBmwBm25F` returns the **exact same top-200 documents and scores within `1e-5`** as exhaustive `scoreFtsBm25F` (both `V3_BM25F_FIELDS` and `BM25F_FIELDS`).
- **Incremental delta proof:** Modifying 1 file, adding 1 file, and deleting 1 file updates `lexical.delta` in `< 20 ms` and matches a fresh full rebuild byte-for-byte.
- **50k scale benchmark:** `ftsMs` drops from `192.73 ms` to **`<= 15 ms`**!

---

### X15 — `graph.csr` v2: In-Snapshot Entity Hash Directory & Precomputed Top-16 Conceptual Neighbors (L, Lane: `perf`)

**Problem solved:** Root Cause #8 (`entityMs: 410.86 ms` and `couplingMs: 388.03 ms` at 50k files — the two single biggest latency sinks in the entire codebase!).

**Exact binary extension (`src/index/csr-v2-sections.mjs` (new), `src/index/csr-snapshot.mjs`, `src/index/csr-view.mjs`, `src/index/entities.mjs`, `src/index/lexical-store.mjs`, `src/index/query-terms.mjs`, `src/index/live.mjs`):**
1. **Bump binary header magic `SIMTCSR1 -> SIMTCSR2`** (with automatic fallback to `SIMTCSR1` / SQLite when an older sidecar is present):
   - **Section A — Open-Addressed FNV-1a Entity Hash Directory (`O(1)` lookup, zero SQLite scan!):**
     - At `buildCsrBufferFromDb`, build 3 compact open-addressed `Uint32Array` hash tables (load factor `<= 0.65`, linear probing, deterministic FNV-1a 32-bit hash):
       1. `symNameHash`: lowercased `symbol.name -> (offset, count)` slice into `symPostingIds: Uint32Array` (maps directly to symbol IDs — ALSO serves `resolveQueryTermWeights`'s `identVocab` in `< 0.05 ms` without opening SQLite!).
       2. `stemHash`: lowercased file stem & path-segment tokens -> `(offset, count)` slice into `fileIds: Uint32Array` (eliminates `csr-view.mjs:310-356`'s 50k path + 150k symbol regex loops inside `rankByFileGraph`!).
       3. `suffixHash`: all path suffixes (`dir/file.ext`, `file.ext`, etc.) -> `(offset, count)` slice into `fileIds: Uint32Array`.
     - In `searchEntityCandidates` (`src/index/entities.mjs`): when `csrView.hasEntityHash` is true and `_dirtyPathSet` is small (`<= 16`), resolve ALL Tier-1/Tier-2 symbol, stem, and path-suffix anchors directly from `csrView` typed arrays in **`< 0.5 ms`** (zero SQLite query, zero scanning 50k files/symbols!) and evaluate metadata/body sub-scores via `lexical.bmw` (`X14`)!
   - **Section B — Precomputed Reverse Adjacency & Symbol-Edge File Index (`inOffsets`/`inSources` + `symEdgeByFileOffsets`):**
     - Precompute CSR reverse file-import index (`inOffsets`, `inSources`) and per-file symbol-edge index (`symEdgeByFileOffsets`, `symEdgeByFileIds`) directly in `graph.csr` v2 so `importEdgesToTargets` (`csr-view.mjs:178`), `symbolEntrypointsForPaths` (`csr-view.mjs:156`), and `seededSymbolStructure` (`csr-view.mjs:440-560`) run in **`O(deg(seeds))` (`< 0.5 ms`)** instead of scanning all `50,000` files and `200,000+` symbol edges TWICE per query!
   - **Section C — Precomputed Top-16 Conceptual Neighbors (`conceptNbrOffsets`, `conceptNbrIds`, `conceptNbrWeights`):**
     - At `reindex()` time, for every file (using the top-24 signature terms already computed for `file_terms`, skipping rare-df terms `> max(64, 0.15 * N)`), compute top-16 sparse TF-IDF cosine conceptual neighbors via an in-memory inverted accumulator (takes `< 1.8 s` at 50k files during `index-full`, and `< 5 ms` per dirty file during incremental reindex!) and store them as a flat `Uint32Array` + `Float32Array` CSR section in `graph.csr` v2 (`~3.2 MB` at 50k files).
     - In `map-v2.mjs`: when `csrView.hasConceptualNeighbors` is true, read conceptual partners for `couplingSources` directly from `csrView` in **`< 0.2 ms`**, completely eliminating the **`388.03 ms`** 5-CTE `nativeConceptualPartners` SQLite query!
2. **Zero-Materialization Clean Fast Path (`src/index/live.mjs`, `src/index/csr-view.mjs`):**
   - Stop calling `csr.materializeGraph()` (which allocates 50,000 `CsrFileView` JS objects on every single `map`/`brief` invocation!).
   - Expose lightweight proxy/iterators (`csrView.fileCount`, `csrView.hasPath(p)`, `csrView.fileMeta(id)`) directly to `map-v2.mjs`, `entities.mjs`, and `brief/assemble.mjs` so warm 50k queries allocate **< 500 JS objects** instead of 50,000!
   - Update `measureMapPhases` (`packages/bench/src/retrieval-metrics.mjs:157`) to exercise the `lexical.bmw` + `csrView` fast path when present on `graph` while keeping offline `root: null` tests (`test/retrieval-v2-gates.test.mjs`) unchanged.

**Acceptance checks (`test/index-csr-snapshot.test.mjs`, `test/index-entity-directory.test.mjs`, `test/scale-latency-regression.test.mjs`):**
- Entity lookup parity: `csrView` hash directory returns the exact same Tier-1/Tier-2 anchor set as `sqliteDirectoryAndProximity` on `simt-dev` and staged fixtures.
- Conceptual partner parity: precomputed top-16 neighbors agree with `nativeConceptualPartners` (`cosine` within `1e-4` on top-10 partners).
- 50k phase medians: `entityMs <= 25 ms` (down from `410.9 ms`), `couplingMs <= 5 ms` (down from `388.0 ms`), `graphMs <= 25 ms` (down from `108.0 ms`)!

---

### X16 — Fast Warm `brief` & `prompt-submit` Path (Single-Open SQLite, Cached `generatedRegions`, Cached Fingerprint) (M, Lane: `perf`)

**Problem solved:** Root Cause #8 — at 50k files, `brief-v4` (`416.4 ms`) spends `~175 ms` *outside* `map-v4` (`241.5 ms`), and `prompt-submit` p95 hits `506.1 ms` (bar `<= 300 ms`) due to four concrete overheads verified in the source: (1) `src/brief/assemble.mjs:722` spawns `git grep -lF -- simt:begin` across all 50,000 files on EVERY `brief` and `prompt-submit` call (~80–120 ms!); (2) `src/index/persist.mjs:793 & 829` opens and closes SQLite **twice** per `readSqliteRows`/`readSqliteBatch` call (`storedVersion` + `openRead`), causing `14+` opens in `map-v4` and `30+` in `brief-v4`; (3) `assemble.mjs:273` (`dirtyPaths`) spawns a redundant `git status` alongside `loadLiveGraph`'s `worktreeChanges`; and (4) `assemble.mjs:349` runs `fingerprint(root)` marker/tree walks on every call.

**Exact implementation (`src/index/persist.mjs`, `src/resolve/fingerprint-cache.mjs` (new), `src/brief/assemble.mjs`, `src/brief/multi.mjs`, `src/agenthooks/prompt.mjs`):**
1. **Eliminate Double SQLite Open (`src/index/persist.mjs:780-845`):**
   - Refactor `resolveSqliteFile` + `readSqliteRows` / `readSqliteBatch` into a single `openResolvedRead(root, busyTimeout)` helper that opens the canonical DB **once**, checks `pragma user_version`, and only opens the sidecar if `version > SCHEMA_V` — cutting SQLite open/close overhead in half globally!
   - Coalesce `rankMapV2`'s 5 independent SQLite reads (`learning_state`, `change_grammar`, `commit_fts`, `translation_model`, `meta`) into **one `readSqliteBatch` call** per query.
2. **Cache `generatedRegions` in SQLite `meta` (`src/index/persist.mjs`, `src/brief/assemble.mjs:136-153,722`):**
   - `sources.props` ALREADY records `row.generated` at `simt index` time (`src/index/persist.mjs:562`)! Persist the sorted list of tracked files carrying a valid `simt:begin` generated region in `meta('generated_regions_json')` (and mirror it in `graph.csr` `meta.generatedRegions`).
   - In `assembleBrief:722`: when `graph.freshness?.state === 'current'` and `meta.generatedRegions` is present, start from `meta.generatedRegions` and check ONLY the `<= 16` dirty worktree files (`overlay.readPaths`) in JS — eliminating the 50,000-file `git grep` spawn completely (`~80–120 ms` saved!) while remaining 100% live on dirty edits!
3. **Cache `fingerprint(root)` in `FINGERPRINT_CACHE_FILE = join(LOCAL_DIR, 'fingerprint.json')` (`src/resolve/fingerprint-cache.mjs`):**
   - Key the cache by `(git_index_stat, manifestMtimeMs, manifestSize, packageJsonMtimeMs, cleanWorktreeFlag)`. When valid, return cached fingerprint in `< 1 ms` instead of walking repo markers (`~45 ms` saved at 50k!).
4. **Deduplicate `git status` across `assembleBrief` & `loadLiveGraph` (`src/brief/assemble.mjs:273`, `src/index/live.mjs`):**
   - Derive `dirty` directly from `loadLiveGraph`'s already-fetched `worktreeChanges` (or pass one shared `worktreeChanges` promise into both) so `brief` and `prompt-submit` run **one** `git status` instead of two!

**Acceptance checks (`test/scale-latency-regression.test.mjs`, `test/agenthooks.test.mjs`, `test/brief-multitask.test.mjs`):**
- Stale cache invalidation tests: (a) touching `package.json`, `simt.json`, or dirtying a file invalidates `fingerprint.json`; (b) adding or removing `<!-- simt:begin -->` in an uncommitted worktree edit immediately updates `CAUTIONS` without running `simt index`.
- 50k scale benchmarks: warm p50 `brief-v5 <= 190 ms` (target `<= 260 ms`), `prompt-submit` p95 `<= 240 ms` (target `<= 300 ms`).

---

### X17 — Amortized Incremental Index Pipeline at 50k (`<= 1.2 s` 1-File Commit) (S, Lane: `perf`)

**Problem solved:** Plan 0007's 50k 1-file incremental reindex was borderline at **`1.998 s`** vs the `<= 2.0 s` ceiling. Adding `lexical.bmw`, `hyper.csr`, and `latent.svd` must make incremental reindex **faster**, not slower!

**Exact implementation (`src/index/store.mjs`, `src/index/persist.mjs`):**
1. On incremental 1-file commit (`changedFiles <= 64`, `newCommits < 25`):
   - Patch `lexical.delta` (`X14`, `< 15 ms`) instead of rebuilding `lexical.bmw`.
   - Patch `graph.csr` v2 only for modified files' edges/symbols/conceptual neighbors (incremental patch helper, `< 80 ms`) OR skip rewriting unchanged string pools.
   - Skip `CodeLSA` SVD refit until `>= 25` new untangled commits (matching the existing `REFIT_MIN_COMMITS = 25` gate in `training.mjs`!), projecting any newly added/modified file into the existing `U_k` subspace in **1 sparse dot product (`< 1 ms`!)** via $v_{\text{new}} = M_{:,\text{new}}^T U_k \Sigma_k^{-1}$!
   - Append the 1 new commit to `hyper.csr` incrementally (`< 20 ms`) instead of re-reading all `COCHANGE_WINDOW = 500` commits from SQLite.

**Acceptance checks (`test/index-incremental-sidecars.test.mjs`):**
- 1-file incremental commit at 50,000 files completes in **`<= 1.20 s`** (down from `1.998 s`) while maintaining exact query parity with a full rebuild.
- Newly added file gets an immediate valid `CodeLSA` row via fold-in projection without waiting for the 25-commit SVD refit.

---

### Wave 5 — Full Paired Qualification, Determinism, Compatibility & Promotion

### X18 — Full Paired Qualification, Ablation Matrix, External Corpus & 10k/50k Scale Report (M, Lane: `rollout`)

**Exact implementation:**
- Run the complete Plan 0008 qualification matrix cleanly (idle CPU, 0 missing observations):
  1. **Full `--suite v5` quality** on `simt-dev` (`876` tasks × all single-lever `+lever`, leave-one-out `full-v5-no-{lever}`, `full-v3`, Plan 0007 `full-v4`, and Plan 0008 `full-v5` × 3 replays).
  2. **External `--corpus-repo ../simt-app`** (`510` tasks across `lexical-heldout`, `identifier-masked`, `verbose-body`, plus any additional qualifying sibling repo with `>= 220` commits).
  3. **10,000-file and 50,000-file warm scale** (`scale --suite v5`) measuring `map`, `brief`, `prompt-submit`, `index-full`, `index-incremental`, and `measureMapPhases`.
  4. **Learning diagnostics** across all `simt-dev` and `simt-app` base SHAs: `eta` adoption distribution, `holdoutEce`, `holdoutTop1Ece`, `conformalCoverage` + mean set size, and complete per-task regression ledger (`severe <= 2.0%`, `0` saturated rank-1 losses).
- Publish `docs/research/evidence/0008-benchmark-report.md` with honest per-lever verdicts and the promotion gate evaluation against every §2 bar.

**Acceptance checks:**
- `docs/research/evidence/0008-benchmark-report.md` published with 0 missing observations and full reproduce commands.
- All unit + integration + freeze tests pass 100%.

---

### X19 — Isolated Compatibility, Determinism Audit & Gated Default Promotion (M, Lane: `rollout`)

**Exact implementation:**
1. **Byte-determinism audit (`test/retrieval-v5-determinism.test.mjs`):** Verify `lexical.bmw`, `graph.csr` v2, `hyper.csr`, `latent.svd`, `calibration`, `ranker`, and `conformal` tables are **100% byte-identical** across repeated builds and shuffled git/file input orders (zero RNG, canonical Jacobi signs, quantized floats).
2. **Isolated consumer compatibility (`ADR-031`):** Copy checkout to a temp path with zero sibling directories; verify full test suite passes 100%, cold v7/v8 -> v8+sidecar upgrade works in place (`ADR-115`), `--retrieval v3|v2|v1` stays byte-identical to `freeze.json`, `--retrieval v4` stays strictly isolated from `v5`-only levers, and CLI/MCP/knowledge/scoped-brief parity holds across `v1|v2|v3|v4|v5` for `map`, `brief`, `impact`, and `knowledge rank`.
3. **Ratify ADRs (`P1`–`P5` in §8) and promote default ONLY through the gate (`ADR-252`, `ADR-273`):**
   - If `X18` clears **every §2 promotion gate** (all internal superiority/non-inferiority bars, `<= 2.0%` severe ledger, `0` saturated drops, top-1 ECE `<= 0.04`, conformal coverage in `[0.88, 0.94]`, and all 50k scale bars), promote the new engine to the default retrieval mode and ratify the superseding ADR (preserving `--retrieval v3|v2|v1` zero-rebuild rollback on the same cache!).
   - Otherwise, ship the passing levers opt-in and record the exact verdict honestly.

**Acceptance checks:**
- Isolated copy suite (`ADR-031`) passes 100%; `node bin/simt.mjs rules decisions --yes` + `node bin/simt.mjs check` + `npm run lint` exit 0.

---

### X20 — Receiver-Clean Docs, `--explain` Telemetry Reference & Guide Update (S, Lane: `rollout`)

**Exact implementation:**
- Regenerate command docs (`node bin/simt.mjs docs ...`), update `docs/guides/retrieval.md` with `--explain` telemetry for `HyperCodeWalk` witnesses, `CodeLSA` top-3 bridge concepts, `CCAE` consensus anchors, `PhaseGraph` family consensus, `ResLambdaGAM` shrinkage $\eta$ & residual delta, and `CORD` top-1 probability.
- Verify every single sentence, path, and command resolves strictly inside a receiving repository (`AGENTS.md` receiver rule, `test/shipped.test.mjs`, `test/docs.test.mjs`).

**Acceptance checks:**
- `node --test test/docs.test.mjs test/shipped.test.mjs test/decisions-index.test.mjs test/retrieval-v3-freeze.test.mjs` — 100% pass; `npm run lint` + `node bin/simt.mjs check` exit 0.

---

## 6. Tracker

Columns follow `templates/plan/tracker.json`. `Lane` names disjoint file sets so parallel worktrees (`simt slice start <id>`) do not collide. All `X` rows start `Queued`.

| ID | Slice | Phase | Lane | Tier | Depends on | Size | Needs ADR | Success metric | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| X01 | Decouple GAM fallback cliff, fix R09 preload leakage & pin regressions | 0 | rank | S | research 0007 R24 | S | — | refused GAM keeps v4 channels; v3 preload isolated; 5 failure modes pinned | Complete | 1c5b167100955283c7ffc8a791670642de8fb39a · test: node --test test/retrieval-v4-regressions.test.mjs test/retrieval-v3-freeze.test.mjs test/index-ranker.test.mjs |
| X02 | `HyperCodeWalk` heterogeneous hypergraph & degree-norm 2-hop diffusion | 1 | history | L | X01 | L | P1 | hub suppressed; `.md`/ADR & unseen `{x}` reachable; `<= 6 ms` at 50k | Complete | 8a4274bf41667a34be75aacd2225d22813e0d180 · test: node --test test/index-hyper-walk.test.mjs test/index-commit-walk.test.mjs test/retrieval-v3-freeze.test.mjs |
| X03 | `CodeLSA` rank-64 deterministic SPPMI-SVD & morphological subword bridge | 1 | latent | L | X01 | L | P1 | byte-identical SVD; zero-overlap bridge + `--explain` terms; `<= 4 ms` at 50k | Complete | 91fde3e6e6992e83d6b85b7fb62f129c76252936 · test: node --test test/index-code-lsa.test.mjs test/index-hyper-walk.test.mjs test/retrieval-v3-freeze.test.mjs |
| X04 | Cross-channel consensus-anchored expansion (`CCAE`) & churn-damped R09 | 1 | query | M | X02, X03 | M | — | 0 hub hijacks; 0 drift on high-margin queries; vocab-gap recall lifted | Complete | 58aa87ba7d1e2b1c3df567688c78901775ae8f2c · test: node --test test/index-ccae.test.mjs test/index-doc-expansion.test.mjs test/index-bm25f.test.mjs test/retrieval-v4-regressions.test.mjs |
| X05 | Query-length-conditioned key-concept distillation & dual-clause scoring | 1 | query | S | X01 | S | — | short queries `>= 0.85` weight; verbose `<= 20` high-locality terms | Complete | dbfe4f94002c399cb5ce568d932e14c3f57c027d · test: node --test test/index-query-terms.test.mjs test/retrieval-v3-freeze.test.mjs |
| X06 | `PhaseGraph` DBSF rank-score energy fusion & 4-family orthogonal consensus | 2 | learn | M | X02, X03, X04, X05 | M | P2 | score margins preserved; zero within-family double-counting | Complete | e993bb489349328c3e5b8d5350575f8cc8c24768 · test: node --test test/index-phase-fusion.test.mjs test/retrieval-v3-freeze.test.mjs test/retrieval-v4-determinism.test.mjs |
| X07 | Exact serve-parity leakage-free training pipeline & 5-fold temporal OOF | 2 | learn | M | X06 | M | — | leave-one-out proof; train/serve parity `<= 1e-4` on `>= 98%` candidates | Complete | cd6d1019825844e3dc8486140ba1ff63165780f2 · test: node --test test/index-training.test.mjs |
| X08 | `ResLambdaGAM` bounded residual MRR `LambdaLoss` + asymmetric `RiskLoss` | 2 | learn | L | X07 | L | P3 | zero-init parity; top-heavy MRR + `3x` downside penalty; `<= 1.2 s` fit | Complete | 194fa1a2c79aff2e7b47a957da0b44237c5d420e · test: node --test test/index-ranker.test.mjs test/index-training.test.mjs test/retrieval-v4-determinism.test.mjs test/retrieval-v3-freeze.test.mjs |
| X09 | Smooth tiered shrinkage adoption guard (`η ∈ {0, 0.25, 0.5, 0.75, 1.0}`) | 2 | learn | S | X08 | S | P3 | adopts largest safe `η` (`<= 1.5%` drops); `0%` adoption on noise | Complete | a55bd16a34ccedb045a26b1c5869c5d3d5ff039d · test: node --test test/index-ranker.test.mjs test/index-training.test.mjs test/index-phase-fusion.test.mjs test/retrieval-v4-determinism.test.mjs test/retrieval-v3-freeze.test.mjs |
| X10 | Out-of-fold margin-entropy top-1 calibration (`CORD`/`ZAEC`) & conformal | 2 | learn | M | X07, X09 | M | P2 | top-1 ECE `<= 0.040`; `TPCR = 0`; conformal coverage `[0.88, 0.94]` | Complete | 09628c7335a54e6a48d01df66e8d36594fe6ec2a · test: node --test test/index-calibrate.test.mjs test/brief-conformal.test.mjs test/index-dense-calibrated.test.mjs test/index-ranker.test.mjs test/retrieval-v4-determinism.test.mjs test/retrieval-v3-freeze.test.mjs |
| X11 | `VRisker` CVaR risk-minimizing tail diversification (ranks 4..30) | 2 | learn | S | X08 | S | — | ranks 1..3 locked; worst-25% aspect misses reduced; multi-file R@10 up | Complete | d1f896e1cc1c4ddb182efee4348c9c8fb680f286 · test: node --test test/index-diversify.test.mjs test/retrieval-v4-regressions.test.mjs test/retrieval-v4-determinism.test.mjs test/retrieval-v3-freeze.test.mjs |
| X12 | Anchor-first two-tier exact leximin submodular packer | 3 | pack | M | X01 | M | P4 | synthetic `composite@1024 = 1.000`, `@2048 = 1.000`; `<= 4 ms` | Complete | bb958a3967aa96ebd78da1009c3796931d561dd4 · test: node --test test/brief-exact-pack.test.mjs test/brief-submodular.test.mjs test/brief-multi-intent.test.mjs test/brief-conformal.test.mjs test/unused-imports.test.mjs test/shipped-decisions.test.mjs |
| X13 | Precision-gated role projection & inter-subtask nugget deduplication | 3 | composite | M | X06, X12 | M | P4 | rank-1 code protected; `real-composite@2048` superior (`Δ >= +0.12`) | Complete | 05864902e04738e349ef01adedb1a39d56d2335a · test: node --test test/brief-multitask.test.mjs test/brief-intent-projection.test.mjs test/retrieval-v4-regressions.test.mjs test/brief-exact-pack.test.mjs test/index-two-stage.test.mjs test/retrieval-v3-freeze.test.mjs test/unused-imports.test.mjs test/shipped-decisions.test.mjs |
| X14 | `lexical.bmw` binary Block-Max WAND & double-windowed BMMS exact BM25F | 4 | perf | L | X01 | L | P1 | exact BM25F parity (`<= 1e-5`); 50k `ftsMs <= 15 ms`; delta patch `<= 20 ms` | Complete | b96931e001b57778d04300ec5ab668f824e1308d · test: node --test test/index-bmw.test.mjs test/index-bm25f.test.mjs test/retrieval-v3-freeze.test.mjs test/retrieval-v4-determinism.test.mjs |
| X15 | `graph.csr` v2 entity hash directory, top-16 coupling & zero-materialization | 4 | perf | L | X14 | L | P1 | 50k `entityMs <= 25 ms`, `couplingMs <= 5 ms`; zero 50k JS object alloc | Complete | 4f560b55bebda0dde406492bd6ad69e54b2bafc7 · test: node --test test/index-csr-v2.test.mjs test/index-csr-snapshot.test.mjs test/retrieval-v3-freeze.test.mjs test/retrieval-v4-determinism.test.mjs |
| X16 | Fast warm `brief` & `prompt-submit` (single-open SQLite + cached `generatedRegions`/fingerprint) | 4 | perf | M | X15 | M | — | 50k warm `brief <= 190 ms`, `prompt-submit` p95 `<= 240 ms` | Complete | 1d8ecf72bb98ab4be573ad883cdecb63d03644ab · test: node --test test/scale-latency-regression.test.mjs test/agenthooks.test.mjs test/brief-multitask.test.mjs test/brief-intent-projection.test.mjs test/check-incremental.test.mjs test/index-csr-snapshot.test.mjs test/index-decisions.test.mjs test/decision-brief-impact.test.mjs test/retrieval-v4-regressions.test.mjs test/retrieval-v3-freeze.test.mjs test/unused-imports.test.mjs test/shipped-decisions.test.mjs |
| X17 | Amortized incremental sidecar updates at 50k (delta BMW + SVD fold-in) | 4 | perf | S | X02, X03, X15 | S | — | 50k 1-file incremental reindex `<= 1.20 s`; fold-in parity verified | Complete | efde04802ab77d60941b5f29d97aa769b0283a50 · test: node --test test/index-incremental-sidecars.test.mjs test/index-csr-v2.test.mjs test/index-hyper-walk.test.mjs test/index-code-lsa.test.mjs test/index-bmw.test.mjs test/retrieval-v3-freeze.test.mjs test/unused-imports.test.mjs test/shipped-decisions.test.mjs |
| X18 | Full paired qualification, ablation matrix, external repo & 10k/50k report | 5 | rollout | M | X09, X10, X11, X13, X16, X17 | M | — | 0 missing obs; every §2 bar & regression ledger published in `0008` report | Complete | c345cd66d704bfdeaa26063bef3e5b42525fdd7f · test: node --test test/brief-exact-pack.test.mjs test/retrieval-v4-regressions.test.mjs test/retrieval-v3-freeze.test.mjs test/scale-latency-regression.test.mjs |
| X19 | Isolated compat, byte-determinism audit, ADRs & gated default promotion | 5 | rollout | M | X18 | M | P5 | 100% byte-identical sidecars; `ADR-031` isolated 100%; gated default | Complete | 43885b5148360642962c5ce1586a5457ed0fd445 |
| X20 | Receiver-clean docs, `--explain` telemetry reference & retrieval guide | 5 | rollout | S | X19 | S | — | `docs`/`shipped`/`decisions-index`/`freeze` tests 100%; receiver-clean | Complete | 7317463911add2f5f3d23c5c541fcb3d17405bae |

---

## 7. Order of Work (Six Waves & Parallel Execution)

| Wave | Slices | Parallel Lanes | Exit Criterion |
| --- | --- | --- | --- |
| **0 Unblock** | X01 | `rank` | GAM cliff decoupled; R09 preload isolated; Plan 0007 regression suite green. |
| **1 Signals & Speed** | X02, X03, X04, X05, X14, X15 | `history`, `latent`, `query`, `perf` | `HyperCodeWalk`, `CodeLSA`, `CCAE`, `X05` unit-green; `lexical.bmw` & `graph.csr` v2 cut 50k `map` below `100 ms`. |
| **2 Fuse, Learn & Calibrate** | X06, X07, X08, X09, X10, X11 | `learn` | Exact serve-parity trainer green; `ResLambdaGAM` adopted (`η >= 0.25`) on real repos and refused on noise; top-1 ECE `<= 0.04`. |
| **3 Context Packing** | X12, X13 | `pack`, `composite` | `composite@1024 = 1.000`; `real-composite@2048` clears `+0.12` gate. |
| **4 Finalize Scale** | X16, X17 | `perf` | 50k `brief <= 190 ms`, `prompt-submit` p95 `<= 240 ms`, 1-file incremental `<= 1.20 s`. |
| **5 Prove & Ship** | X18, X19, X20 | `rollout` | Full `0008-benchmark-report.md` clears §2; byte-determinism & `ADR-031` isolated green; ADRs ratified; default promoted only if every gate passes. |

---

## 8. Decisions This Plan Needs (Proposal IDs `P1`–`P5`)

Assign the next free ADR numbers when landing `X19` (avoiding collision with any ADRs already assigned by Plan 0013 or other concurrent plans):

| Proposal | Recommended Ruling | Existing Boundary |
| --- | --- | --- |
| **P1** | Extend local binary sidecars with `hyper.csr` (`SIMTHCG1`), `latent.svd` (`SIMTSVD1`), `lexical.bmw` + `lexical.delta` (`SIMTBMW1`), and `graph.csr` v2 (`SIMTCSR2`); all remain regenerable caches under `.simt/local/` with transparent SQLite fallback | Extends `ADR-115`, `ADR-272`; preserves `ADR-012` zero dependencies |
| **P2** | Base fusion uses distribution-normalized rank-score energy with 4-family orthogonal consensus (`PhaseGraph`); top-1 and candidate probabilities use out-of-fold prediction-preserving margin-entropy calibration (`CORD`/`ZAEC`) | Refines `ADR-264`, `ADR-276` |
| **P3** | Per-repository learning fits a bounded, zero-initialized residual monotone GAM under MRR `LambdaLoss` + asymmetric `RiskLoss` with tiered shrinkage adoption `η ∈ {0, 0.25, 0.5, 0.75, 1.0}`; refusing the residual (`η = 0`) never disables deterministic core channels | Refines `ADR-275` |
| **P4** | Exact brief packing enforces two-tier leximin priority (primary `FILES` anchors first, then all-facet coverage, then 4-term submodular Nash utility); role projection protects rank-1 direct hits unless explicit artifact-only intent holds | Refines `ADR-266`, `ADR-277` |
| **P5** | Promote the qualified Plan 0008 `--retrieval v5` engine to the default ONLY when `X18` clears every §2 bar (`ADR-273`); retain `--retrieval v4` (Plan 0007) and `--retrieval v3|v2|v1` byte-stable zero-rebuild rollback on the same cache | Supersedes `ADR-268` ruling 1 and `ADR-274` ruling 1 only on full gate pass |

---

## 9. Appendix — Core Formulas & Determinism Contracts

### 9.1 `HyperCodeWalk` Degree-Normalized Residual Diffusion (`X02`)
```text
commit hyperedge weight: w(c) = 2^(-age(c)/150) * |e_c|^(-1.5)   for 2 <= |e_c| <= 25
file degree:             d_f  = max(0.25 * median(d), Σ_{e ∋ f} w(e))
C -> F transition:       P(c -> f) = d_f^(-0.65) / Σ_{f' ∈ c} d_{f'}^(-0.65)
3 iterations with r=0.35 over multi-seed s_0 (0.55 commit_ir + 0.30 bm25f + 0.15 lsa/trans)
residual output:         score(f) = (max(0, p^(3)_f - 0.55 * p^(1)_f) + 0.25 * p^(1)_f) / d_f^(0.35)
```

### 9.2 `CodeLSA` Deterministic SPPMI-SVD (`X03`)
```text
tf_joint(t, f) = ln(1 + tf_code(t, f)) + 1.5 * ln(1 + tf_commit(t, f))
M[t, f]        = max(0, ln(tf_joint(t,f) * W / (r_t * c_f)) - ln(2)), L2-normalized per file column
Q_0[t, j]      = sin((t+1)*(j+1)*0.6180339887 + (t % 7)), orthogonalized via Modified Gram-Schmidt
repeat 8 times: Q <- MGS(M * (M^T * Q))
diagonalize small (k+8)x(k+8) Gram matrix via cyclic Jacobi; flip each u_i so max-|entry| > 0
project all F files: V_all = L2RowNorm(M^T * U_k * Σ_k^(-0.5)); quantize U_k, V_all to Int8 + Float32 scale
```

### 9.3 `ResLambdaGAM` Residual Loss & Tiered Shrinkage (`X08`, `X09`)
```text
S_final(d | q) = S_base(d | q) + η * clamp(Σ_j f_j(bin_j(d, q)), -Δ_max, +Δ_max)
Δ_max          = 0.65 * max(0.25, stdTop10(S_base))
pair weight    = (|1/r_p - 1/r_n| + 0.15*|1/log2(1+r_p) - 1/log2(1+r_n)|) * (1 + 3.0 * max(0, RR_base - RR_cur)) / |P_q|
adopt largest η ∈ {0.25, 0.5, 0.75, 1.0} on holdout s.t. severeDropRate <= 0.015 and LB95 > 0; else η = 0
```
