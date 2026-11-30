# Plan 0007 — Retrieval v4: Self-Supervised, Calibrated and Set-Aware Deterministic Retrieval

Status: **complete — 26 of 26 rows Complete** · created 2026-11-28 · baseline `b5c9ad15`
Depends on: [plan 0006](0006-retrieval-v2-default-and-v3-intelligence-plan.md) (24/24 Complete · [benchmark report](evidence/0006-benchmark-report.md)), `ADR-252`, `ADR-267` and `ADR-268`.
Owner: **simt-dev**. Grounded in a live code audit at `b5c9ad15`, a read-only per-task failure trace of retrieval v3 over the mined-commit stratum ([evidence](evidence/0007-v3-failure-analysis.md)), the Plan 0006 paired report, and primary IR / software-engineering literature.
Smallest independently valuable implementation slice: **R01**, which makes the benchmark measure what it claims (the composite `full-v3` arm currently runs retrieval v2) and freezes v3 rankings byte-for-byte as the no-regression reference. Authoring this plan does not complete any slice.

**Why this plan exists.** Retrieval v3 is the default (`ADR-268`) and it saturates every synthetic stratum Plan 0006 built: `vocabulary-gap`, `zero-overlap-symptom`, `error-literal`, `scale-50k` and `impact-governance` all score `1.000`. The one stratum built from *real* work — commits mined from this repository's own history, queried by their subject line and graded against the files they changed — is where v3 still fails: **Recall@10 `0.398`, MRR `0.516`**, short of the Plan 0006 targets (`0.420` / `0.580`) and far from what an agent needs. Three facts make the next gain a research problem rather than a tuning problem:

1. **The benchmark can no longer see regressions or gains.** Five of seven strata are at the ceiling, the composite arm labelled `full-v3` calls `assembleBrief({ retrieval: 'v2' })` (`scripts/qualify-retrieval.mjs`), and the only realistic stratum has 30 tasks — its 95% CI on Recall@10 spans `0.16` points. Every Plan 0006 constant was chosen on the same 210 tasks the report then scored.
2. **v3 ranks files one at a time with roughly forty hand-set constants.** Channel weights (`3, 0.35, 2.35, 0.70/1.6, 0.65, 0.30, 0.9, 0.70, 0.15`), QPP blend (`0.6/0.4`, clamp `[0.25, 2.0]`, `γ = 0.15`, `φ ≥ 0.8`), commit half-life `150`, aggregation `0.70/0.30`, PRF and concept caps — none is fitted, none is calibrated, and the scores they mix are min-max normalised, so a channel's contribution is not a probability and cannot be compared across queries. A real commit changes a *set* of files, yet nothing in v3 models a change-set.
3. **The repository already contains the supervision v3 ignores.** Every commit is a labelled example — a natural-language query paired with the files that answered it. v3 uses commit history only as a lexical channel (`commit_fts`) and a PPMI thesaurus. It never *learns* from it: not which channel to trust, not how confident to be, not which files travel together.

**The thesis of v4.** Treat each receiving repository's git history as a self-supervised, leakage-safe training set, and use it — deterministically, at `simt index` time — to (a) learn a prose-to-code translation model from commit messages aligned to diff hunks, (b) learn change-set grammar at the level of file *roles*, (c) calibrate every channel into a probability of relevance and fuse in log-odds, (d) fit a small monotone, glass-box ranker whose every contribution prints in `--explain`, and (e) put a conformal guarantee on how many files a brief must show to contain the answer. Every learned artefact is adopted **only if it beats the shipped v3 behaviour on that repository's own most recent commits**; otherwise v4 falls back to v3 exactly. That is the structural form of "no regression": not a hope about averages, but a per-repository guarded update.

Constraint preserved from `AGENTS.md`, `ADR-012`, `ADR-013`, `ADR-075` and `ADR-090`: **zero runtime dependencies, POSIX-only, deterministic local computation, zero implicit network calls, and no model in the default path.** "Learning" here means closed-form statistics, fixed-iteration EM and fixed-iteration coordinate boosting over integer-quantised features, stored in SQLite and replayable byte-for-byte from the same history. The single optional dense channel (R19) stays behind the existing opt-in local adapter and never enters the default.

## 0. How to read this plan

There are 26 slices, **R01–R26**, in **three tracks across seven waves**:

- **Track M — Measurement you can trust (Wave 0, `R01`–`R04`).** Fix the composite arm, freeze v3 as a golden reference, grow the mined corpus to hundreds of tasks with a temporal hold-out, add real (not synthetic) hard strata, and replace "beats on average" with non-inferiority gates and a per-task regression ledger.
- **Track L — Learned, calibrated, set-aware ranking (Waves 1–3, `R05`–`R16`, `R25`, `R26`).** A two-stage candidate generator and a channel registry, graded query expansion that real queries actually reach, new evidence channels mined from history (diff-aligned translation, commit click-graph walks, role-level change-set grammar, document expansion), query key-concept weighting, calibrated log-odds fusion, a guarded glass-box ranker, set-aware tail diversification, conformal retrieval sets, and an exact fair packer.
- **Track S — Scale and ship (Waves 1, 4–6, `R17`–`R24`).** Typed-array graph snapshots and pruned lexical search to hit the 50k latency bars Plan 0006 left open, an opt-in dense arm, then paired qualification, compatibility, ADRs and docs.

The new behaviour ships as **`--retrieval v4`** on a schema-v8 index, exactly as v3 was introduced (`ADR-267`): v3 stays reachable and byte-identical on the same cache, and v4 becomes the default only through R23's evidence gate. Every row starts `Queued`. `Depends on` in §11 governs order; disjoint `Lane` tags let worktrees run concurrently (`simt slice start <id>`). Proposed rulings `P1`–`P7` in §14 must land as numbered ADRs before their slices change a default or a schema.

## 1. Where v3 still fails (`b5c9ad15`)

### 1.1 Measurement defects found by audit

| Finding | Location | Consequence | Fix slice |
| --- | --- | --- | --- |
| Composite `full-v3` arm passes `retrieval: 'v2'` to `assembleBrief`; the `impact-governance` arms pass `retrieval: 'v2'` to `impact` / `why` | `scripts/qualify-retrieval.mjs` (composite and structural branches) | Plan 0006's composite and impact numbers for "v3" are v2 retrieval plus the Nash packer. v3 subtask retrieval (`multi.mjs` `v3Options`) has never been graded. | **R01** |
| Five of seven strata at `1.000` | `packages/bench/src/multitask-corpus.mjs` (`buildV3RetrievalCorpus`, synthetic fixtures with one planted signal and one decoy) | A ceiling cannot register a regression. Any change that keeps the planted token wins; real failure modes never appear. | **R02** |
| Realistic stratum is 30 tasks, scored on the tasks that tuned it | `lexicalCases(root, candidates, 30)` | The paired CI of the v3 Recall@10 gain is `[0.010, 0.166]`; constants are selected and reported on one sample (no held-out split). | **R02, R03** |
| The mined task set moves with the baseline | `buildRetrievalCorpus(baselineRoot)` mines the newest commits of whichever checkout is passed | The same code scores `0.398 / 0.516` on tasks mined from `8c38faf` and `0.554 / 0.554` on tasks mined from `b5c9ad15`; reports from different baselines are not comparable. | **R02** (pinned task manifest) |
| Promotion compares means only | `packages/bench/src/retrieval-ablation.mjs`, `ADR-252` | A lever that helps 20 tasks and silently breaks 4 passes. Nothing records which tasks moved. | **R03** |

### 1.2 Ranking failures traced per task

The failure trace in [evidence/0007-v3-failure-analysis.md](evidence/0007-v3-failure-analysis.md) reran the mined-commit stratum with `rankMapV2(..., { explain: true })` under the full-v3 options and attributed every miss to the channel that put a wrong file above the gold file.

It reproduced the published `0.398 / 0.516` to six decimals and added a 120-task sample mined from `b5c9ad15` (v2 `0.475 / 0.545`, v3 `0.552 / 0.605`). Five mechanisms explain most misses:

| Mechanism | Measured | Consequence | Addressed by |
| --- | --- | --- | --- |
| **Candidate depth.** The lexical list is cut to `LIMIT = 30` before fusion | 49 of 148 gold files have a raw BM25F hit but no `bm25f` vote (median raw rank 59); 30 of the 32 never-ranked golds share a query term with their own path or content | 53% of gold files never reach the top 30. The ceiling is recall of the first stage, not vocabulary | **R25** |
| **Dead expansion.** `directLexMatch` disables PRF and the concept map whenever a stem or resolver hit sits in the lexical top 5 | `feedback.reason = "direct-lexical"` on **150 of 150** mined tasks; `conceptMap` leave-one-out changes no ranking | The v3 thesaurus is live only on synthetic strata; real queries never use it | **R26**, R05 |
| **Change-sets, not files.** Recall@10 falls from `0.75` (1 gold file) to `0.24` (5–9) and `0.20` (10+); 8 of 14 failures are broad commits | Same shape on the 120 sample | Ranking files independently cannot complete a change-set | R07, R13 |
| **Unreachable documentation.** 40 of 53 `md` gold files miss the top 30 (code: 32 of 84) | `stemBoosts` and the file-graph allow-list drop meta-docs outside a docs intent | A doc edited alongside code arrives only through BM25F | R07, R09 |
| **Unstable QPP fusion.** Its sign flips between samples: helps 7 / hurts 7 on the 30, helps 35 / hurts 27 on the 120 | Accounts for 4 of 8 and 17 of 21 tasks where v3 is worse than v2 | A heuristic weight with no calibration target | R11 |

Smaller classes on the 120 sample: common-word entity hijack (4 tasks), `commit_ir` lifting an unrelated file (6), and one **topic-magnet** file — a benchmark module whose vocabulary ("QPP", "SDM", "fusion") covers many queries — at top-1 on 7 tasks. `commit_ir` is the dependable v3 gain (`−0.035` to `−0.038` mean RR when removed).

### 1.3 Structural limits of the v3 design

| Limit | Where | Why it caps quality | Addressed by |
| --- | --- | --- | --- |
| Tier-1 entities hard-sort above all fused evidence | `src/index/map-v2.mjs` final `sort` (`tier === 1 ? 1 : 2`) | A spelled symbol that is mentioned but not edited always outranks the file that is; no evidence can overturn it. | R12 (learned, bounded anchor feature) |
| Heterogeneous scores mixed after min-max normalisation | `src/index/qpp.mjs` `fuseQppChannels` | `0.3 · normScore` gives every channel's top item the same pull regardless of how often that channel's top item is right; QPP's `φ` is a heuristic proxy for exactly the quantity calibration measures directly. | R11 |
| Commit history used one hop deep | `src/index/commit-ir.mjs` `aggregateCommitHits` | A file is reached only if a commit *that matches the query words* touched it; files that co-evolve with those files, or that answer a paraphrase, are invisible. | R05, R06 |
| PPMI thesaurus aligns a message to *whole files* | `src/index/concept-map.mjs` | A commit touching a 600-line module aligns its words to every identifier in it; the alignment is diluted by everything the commit did not change. | R05 (diff-hunk alignment) |
| No model of change-sets | `map-v2.mjs` ranks files independently | Mined gold sets are multi-file (code + docs + spec + reference); recall@10 is bounded by the one-file-at-a-time view. | R07, R13 |
| No calibrated confidence | `brief` packs a fixed shape | The brief spends the same bytes on a query it has nailed and one it is guessing at; the agent cannot tell which it got. | R14 |
| Greedy fair packer with `bytes^0.75` pricing | `src/brief/submodular.mjs` | `composite-025` loses a 24-byte `TESTS` line to longer prose; greedy has no optimality guarantee on the min-coverage it is meant to protect. | R15 |
| 50k warm latency over target | `loadLiveGraph` hydration; entity phase `572 ms` at 50k | `map-v3` `299.5 ms` vs `180 ms`, `brief-v3` `521 ms` vs `260 ms` (Plan 0006 report). | R17, R18 |

## 2. Measurable acceptance bars

All bars are paired against **frozen v3** (R01) on the same index. "Non-inferior" means the lower bound of the 95% paired bootstrap CI of `v4 − v3` is `≥ −0.010`; "superior" means it is `> 0`. Strata gates are corrected for multiplicity with Benjamini–Hochberg at `q = 0.05` (R03).

| Metric / bar | v3 today | v4 gate (promotion) | v4 stretch |
| --- | ---: | ---: | ---: |
| Mined `lexical` (legacy 30, mined from `8c38faf`) Recall@10 / MRR | `0.398 / 0.516` | `>= 0.480 / >= 0.600` | `0.550 / 0.660` |
| Mined 120 (failure-trace sample, mined from `b5c9ad15`) Recall@10 / MRR | `0.552 / 0.605` | `>= 0.620 / >= 0.660` | `0.680 / 0.720` |
| Gold files never in the top 30 (legacy 30 / 120 sample) | `53% / 37%` | `<= 38% / <= 25%` | `<= 30% / <= 20%` |
| Mined tasks where expansion runs (`conceptExpansions` non-empty) | `0%` | `>= 30%` | — |
| Mined `lexical-heldout` (R02, ≥ 200 tasks, commits after the training cut) Recall@10 / MRR | measured in R02 | superior on both, `Δ >= +0.06` Recall@10 | `Δ >= +0.10` |
| `identifier-masked` mined (R02, real vocabulary gap) MRR | measured in R02 | superior, `Δ >= +0.10` | `Δ >= +0.20` |
| `verbose-body` mined (R02, commit body as query) MRR | measured in R02 | superior | `Δ >= +0.08` |
| `real-composite` (R02, 2–4 concatenated mined commits) `minSubtaskCoverage@2048` | measured in R02 | superior, `Δ >= +0.10` | `>= 0.85` |
| Synthetic composite `minSubtaskCoverage@1024 / @2048` (graded with *actual* v3 in R01) | `0.833 / 0.900`¹ | `>= 0.933 / >= 0.967` | `1.000 / 1.000` |
| Saturated strata (`vocabulary-gap`, `zero-overlap`, `error-literal`, `scale-50k`, `impact-governance`) | `1.000` | non-inferior, and no task leaves the top 1 | — |
| Per-task regression ledger (all strata) | — | `<= 2%` of tasks lose `>= 0.25` RR, each one explained in the report | `0` unexplained |
| Calibration: expected calibration error of `P(top-1 relevant)` on held-out commits | not defined | `<= 0.05` | `<= 0.03` |
| Conformal set coverage at `α = 0.1` on held-out commits | not defined | within `[0.87, 0.95]` | within `[0.88, 0.93]` |
| Guarded adoption fallback | — | on a repository whose held-out gain is not significant, v4 output is byte-identical to v3 | — |
| Warm p50 `map` at 10k / 50k files | `85.9 / 299.5 ms` | `<= 90 / <= 180 ms` | `<= 70 / <= 140 ms` |
| Warm p50 `brief` at 10k / 50k files | `114.0 / 521.0 ms` | `<= 120 / <= 260 ms` | `<= 100 / <= 200 ms` |
| `prompt-submit` p95 at 50k | `580.1 ms` | `<= 300 ms` | `<= 250 ms` |
| `index-full` at 50k, including all v4 training | `26.3 s` | `<= 45 s` | `<= 35 s` |
| Incremental reindex after a 1-file commit at 50k | `1.52 s` | `<= 2.0 s` (model refit amortised, R10) | `<= 1.6 s` |

¹ Nash arm, with retrieval v2 underneath; R01 regrades it with v3 retrieval before any v4 comparison.

## 3. Research foundations

Every technique below is closed-form or fixed-iteration, needs no dependency, and leaves an inspectable number per decision.

| Idea | Primary literature | Mechanism in v4 |
| --- | --- | --- |
| **Retrieval as statistical translation** | Berger & Lafferty, *Information Retrieval as Statistical Translation* (SIGIR '99); Brown et al., *The Mathematics of Statistical Machine Translation* (CL '93, IBM Model 1); Karimzadehgan & Zhai, *Estimation of Statistical Translation Models Based on Mutual Information* (SIGIR '10) | Learn `t(code_term │ prose_term)` with fixed-iteration EM over a parallel corpus of commit messages aligned to the identifiers **in their diff hunks**, then score files by a translation language model with Dirichlet smoothing. Replaces whole-file PPMI alignment with sharper hunk-level alignment (R05). |
| **Bug localisation from history and learning to rank** | Zhou, Zhang & Lo, *BugLocator* (ICSE '12); Ye, Bunescu & Liu, *Learning to Rank Relevant Files for Bug Reports Using Domain Knowledge* (FSE '14); Metzler & Croft, *Linear Feature-Based Models for IR* (IRJ '07) | Similar-past-report and API-description features, combined by a learned ranker, are the strongest classical bug localisers. v4 builds the training set from the repository's own commits (R10) and fits a glass-box ranker over v3's channels plus the new ones (R12). |
| **Random walks on the click graph** | Craswell & Szummer, *Random Walks on the Click Graph* (SIGIR '07); Tong, Faloutsos & Pan, *Fast Random Walk with Restart* (ICDM '06) | Commits are clicks connecting queries (messages) to documents (files). A backward walk with restart over the term–commit–file graph reaches files two hops away from the query's words (R06). |
| **Mining version histories** | Zimmermann et al., *Mining Version Histories to Guide Software Changes* (ICSE '04 / TSE '05); Herzig & Zeller, *The Impact of Tangled Code Changes* (MSR '13) | Association rules over co-changed files, lifted from concrete paths to **path templates** (`src/commands/{x}.mjs → docs/commands/{x}.md`) so a rule fires on files that have never co-changed (R07). |
| **Document expansion and anchor text** | Nogueira et al., *Document Expansion by Query Prediction* (2019); Gospodinov, MacAvaney & Macdonald, *Doc2Query--: When Less is More* (ECIR '23); Craswell, Hawking & Robertson, *Effective Site Finding Using Link Anchor Information* (SIGIR '01) | Expand each file's index document with the subjects of commits that touched it, filtered by a usefulness test (Doc2Query--), and with *anchor text*: the names under which importers bind it, ADR titles that govern it, and docs that link to it (R09). |
| **Selective query expansion** | Cronen-Townsend, Zhou & Croft, *A Framework for Selective Query Expansion* (CIKM '04); Lavrenko & Croft, *Relevance-Based Language Models* (SIGIR '01) | Expansion weight falls as calibrated confidence in the unexpanded top-1 rises, replacing a boolean gate that blocks every real query (R26). |
| **Key concepts in verbose queries** | Bendersky & Croft, *Discovering Key Concepts in Verbose Queries* (SIGIR '08); Shtok et al., *Predicting Query Performance by Query-Drift Estimation* (TOIS '12) | Weight query terms by deterministic features (IDF, presence in the identifier vocabulary, translation entropy, conventional-commit scope) so `add`, `support`, `update` stop competing with `concept_map` (R08). |
| **Score calibration and probabilistic fusion** | Zadrozny & Elkan, *Transforming Classifier Scores into Accurate Multiclass Probability Estimates* (KDD '02, isotonic / PAV); Manmatha, Rath & Feng, *Modeling Score Distributions for Combining the Outputs of Search Engines* (SIGIR '01); Lillis et al., *ProbFuse* (SIGIR '06) | Map each channel's rank (conditioned on its QPP bucket) to `P(relevant)` with pool-adjacent-violators, then fuse in log-odds with a dependence shrinkage term. QPP becomes a calibration covariate instead of a hand weight (R11). |
| **Intelligible (glass-box) models** | Lou, Caruana & Gehrke, *Intelligible Models for Classification and Regression* (KDD '12); Nori et al., *InterpretML / Explainable Boosting Machines* (2019); Burges, *From RankNet to LambdaRank to LambdaMART* (MSR-TR '10) | A monotone generalised additive ranker fitted by cyclic coordinate boosting on a pairwise logistic loss: each feature is a lookup table on integer bins, every score is a sum of printed per-feature contributions (R12). |
| **Diversification for set recall** | Carbonell & Goldstein, *MMR* (SIGIR '98); Santos, Macdonald & Ounis, *Exploiting Query Reformulations for Web Search Result Diversification* (WWW '10, xQuAD) | Below a protected head, re-rank for coverage of distinct query aspects and subsystems so multi-file gold sets are reached without moving rank 1 (R13). |
| **Conformal prediction and risk control** | Vovk, Gammerman & Shafer, *Algorithmic Learning in a Random World* (2005); Angelopoulos et al., *Conformal Risk Control* (ICLR '24) | Calibrate on held-out commits a score threshold whose prediction set contains a gold file with probability `≥ 1 − α`; the brief sizes its `FILES` section to that set and reports its confidence (R14). |
| **Exact budgeted fair selection** | Classical 0/1 knapsack dynamic programming; Nash welfare coverage (arXiv:2207.01970); fair submodular knapsack (arXiv:2505.12126) | Brief item pools are tens of items and budgets are ≤ 4 KiB: a lexicographic DP solves max-min subtask coverage *exactly*, then Nash welfare breaks ties — greedy only above a size bound (R15). |
| **Dynamic pruning and compact graphs** | Broder et al., *WAND* (CIKM '03); Ding & Suel, *Block-Max WAND* (SIGIR '11); compressed sparse row adjacency | Upper-bound pruning for top-k lexical scoring and a typed-array CSR graph snapshot loaded with one read, replacing per-query object hydration (R17, R18). |
| **Equivalence and multiplicity** | Wellek, *Testing Statistical Hypotheses of Equivalence and Noninferiority* (2010); Benjamini & Hochberg (JRSS-B '95); Tashman, *Out-of-sample tests of forecasting accuracy* (IJF '00, rolling origin) | Non-inferiority margins per stratum, BH-corrected promotion, rolling-origin temporal splits so nothing is scored on commits a model saw (R03, R10). |

## 4. Target architecture (v4)

```mermaid
flowchart LR
  subgraph Index["SQLite v8 index (+ live overlay), all built at simt index"]
    V3["v3 tables (unchanged)<br/>fielded FTS, commit_fts, concept_map, HITS"]
    TM["translation_model<br/>t(code │ prose), hunk-aligned EM"]
    CG["commit_graph<br/>term–commit–file CSR"]
    RG["change_grammar<br/>path-template rules + lift"]
    DX["doc expansion fields<br/>history_terms, anchor_terms"]
    CAL["calibration + ranker tables<br/>PAV curves, GAM bins, conformal τ"]
    SNAP["graph.csr snapshot<br/>typed arrays, one read"]
  end

  subgraph Query["v4 query path"]
    KC["Key-concept term weights"]
    CH["v3 channels + translation LM<br/>+ click-graph RWR"]
    CF["Calibrated log-odds fusion"]
    GAM["Guarded glass-box ranker<br/>(falls back to v3 order)"]
    SET["Change-set completion<br/>+ protected-head diversification"]
    KC --> CH --> CF --> GAM --> SET
  end

  subgraph Brief["Smarter brief"]
    CONF["Conformal set size + confidence"]
    DP["Exact leximin knapsack → Nash ties"]
    SET --> CONF --> DP
  end

  V3 --> CH
  TM --> CH
  CG --> CH
  DX --> CH
  RG --> SET
  CAL --> CF
  CAL --> GAM
  CAL --> CONF
  SNAP --> CH
```

**Fallback cascade (the no-regression contract).** Each v4 stage reads only tables it can verify (`meta` stamps per artefact). A missing, stale or non-adopted artefact makes that stage the identity function over v3's output: no translation model → no translation channel; no adopted calibration → v3's QPP fusion; no adopted ranker → v3's order; no conformal τ → v3's brief shape. A cold or v7 index therefore produces v3 bytes under `--retrieval v4`.

---

## 5. Wave 0 — Measurement you can trust (`bench`)

### R01 — Grade what we ship: fix the composite/structural arms and freeze v3 (S)

**Goal.** Make every `full-v3` number come from v3, and turn today's v3 output into an executable reference that no later slice may change.

**Design.** In `scripts/qualify-retrieval.mjs`, pass the arm's real retrieval mode to `assembleBrief`, `impact` and `why` (`full-v3 → 'v3'`, `full-v4 → 'v4'`). Add `test/retrieval-v3-freeze.test.mjs`: a staged fixture (via `test/fixture.mjs`, ADR-031) with commits, a 40-query panel spanning every stratum, and a committed JSON snapshot of `rankMapV2` rankings, `brief --json` packets and `--explain` channel tables under `--retrieval v3`. Any byte change fails with a diff of the moved paths.

**Accept.** Regraded composite and impact numbers for real v3 recorded in `docs/research/evidence/0007-v3-regrade.md`; freeze test green and isolated (`node --test test/retrieval-v3-freeze.test.mjs` from a copy with no siblings).

### R02 — Real, hard, temporally held-out strata (M)

**Goal.** Replace ceiling-bound synthetic strata with strata built from real commits, large enough to separate a `+0.03` effect.

**Design.** Extend `packages/bench/src/multitask-corpus.mjs` and `mine.mjs`:
- **Pinned task manifest.** Every mined stratum is written once to `packages/bench/data/v4-tasks.json` (sha, base, prompt, gold) and read from there; mining from a different baseline checkout no longer changes the tasks (§1.1). The legacy 30 (mined from `8c38faf`) and the 120-task sample of the failure trace are kept as named sub-strata.
- `lexical-heldout`: mine up to 400 untangled commits; split by **rolling origin** — the training window is commits older than cut `T`, the scored tasks are commits after `T`. Index at `task.base` as today, so learned artefacts (R05–R14) only ever see ancestors.
- `identifier-masked`: the same commits with every query token that occurs in a gold file's path tokens or symbol names removed (keep tasks with ≥ 2 tokens left) — a *real* vocabulary-gap stratum.
- `verbose-body`: the commit body (first 512 B) as the query — long, noisy, issue-like prompts.
- `real-composite`: 2–4 mined commit subjects from disjoint subsystems joined with list markers; per-subtask gold is each commit's file set.
- `--corpus-repo <path>` (bench only, never shipped behaviour): mine the same strata from any local checkout so the R20 report can include external repositories the researcher has on disk. CI uses this repository alone.

**Accept.** `node --test test/bench-v4-strata.test.mjs` proves leakage-freedom (no task's `sha` or descendants visible at its `base`; masking removes every gold identifier token), determinism across replays, and minimum per-stratum sizes.

### R03 — Non-inferiority gates and a per-task regression ledger (S)

**Goal.** Promotion requires "better where intended, not worse anywhere", task by task.

**Design.** In `packages/bench/src/retrieval-ablation.mjs` add `nonInferior(delta, { margin })`, BH correction across strata, and a ledger: for every task, `v3 RR`, `v4 RR`, `Δ`, the channel with the largest log-odds change on the top-1 path, and a stable reason code. `evaluateRetrievalGates` fails when a regression exceeds the ledger budget (§2) or a saturated stratum loses a rank-1.

**Accept.** `node --test test/retrieval-noninferiority.test.mjs` covers margin edges, BH ordering, ledger determinism, and a seeded synthetic arm that helps 20 tasks and breaks 4 (must fail).

### R04 — Failure forensics as a command for researchers (S)

**Goal.** Make the §1.2 trace reproducible on any corpus instead of a one-off script.

**Design.** `scripts/qualify-retrieval.mjs <baseline> <out> forensics --suite v4` emits, per missed task, gold ranks, top-10, channel evidence for the top-1 and best gold path, and the taxonomy code. Codes are data (`packages/bench/src/forensics-codes.json`), not branches in code.

**Accept.** Running it against `b5c9ad15` reproduces the §1.2 counts exactly.

## 6. Wave 1 — Recall first, then new evidence from history (`rank`, `history`, `graph`, `query`, `index`, `perf`)

R25 lands first in this wave: it introduces the channel registry through which every later channel joins fusion, so the `history`, `graph`, `query` and `index` lanes each add a module and a registry entry instead of editing the same fusion list in `src/index/map-v2.mjs`.

### R25 — Two-stage candidate generation and a channel registry (M)

**Goal.** Lift the first-stage ceiling that keeps 53% of mined gold files out of the top 30 (§1.2), without moving v3.

**Design.** Under `retrieval: 'v4'` only, split `rankMapV2` into a recall stage and a precision stage. Stage 1 forms the candidate union of BM25F top-200 (already returned by `searchFtsBm25FBundle`), `commit_ir` top-80, tier-1/2 entities, stems, resolver and directional hits; stage 2 fuses channel ranks computed over that deep pool and trims to the output size. New `src/index/channels.mjs`: each channel is a record `{ id, weight, maxPhi, produce(context) }`, and fusion iterates the registry — later slices register channels there. v3 keeps its inline list (pinned by the R01 freeze test).

**Accept.** On `lexical-heldout`, the share of gold files never in the top 30 drops by `≥ 15` points and Recall@30 is superior; Recall@10 and MRR non-inferior; warm 10k `map` p50 `+≤ 5 ms`; `node --test test/index-two-stage.test.mjs test/retrieval-v3-freeze.test.mjs`.

**Basis.** Multi-stage ranking is standard practice; the depth is set by the measured median raw rank of missed gold (59).

### R26 — Selective, graded query expansion (S)

**Goal.** Let real queries reach the PRF and concept-map evidence that the `directLexMatch` gate currently blocks on 150 of 150 mined tasks.

**Design.** Under v4, replace the boolean gate in `rankMapV2` with a graded expansion weight `w_exp = w_max · (1 − P̂(top-1 relevant))`, where `P̂` is the calibrated probability from R11 once adopted and, before that, a monotone map of lexical NQC onto `[0, 1]`. PRF and concept-map terms join BM25F with that weight; quoted, path and qualified-symbol anchors (`hasExactAnchor`) still block expansion entirely.

**Accept.** `conceptExpansions` non-empty on `≥ 30%` of `lexical-heldout` tasks; `identifier-masked` MRR superior; `vocabulary-gap`, `zero-overlap-symptom` and `error-literal` non-inferior; `node --test test/index-selective-expansion.test.mjs test/index-prf.test.mjs`.

**Basis.** Cronen-Townsend, Zhou & Croft, *A Framework for Selective Query Expansion* (CIKM '04): expansion helps queries the system is unsure about and hurts the ones it already answers.


### R05 — Hunk-aligned statistical translation channel (L)

**Goal.** Bridge prose and code with a translation model trained on what each commit *actually changed*, not on whole files.

**Design.** New `src/index/translation.mjs`; capture in the existing history pass (`src/index/cochange.mjs`) `git log --unified=0` hunks for untangled commits, bounded to the 500 commits already scanned and 8 KiB of hunk text per commit. Code side: identifier tokens on added/removed lines plus the enclosing symbol name (from the binder); prose side: subject + body tokens. Fit IBM Model 1 with a NULL word, **12 EM iterations**, sorted iteration order, probabilities quantised to `1e-6`, keep `t(c│w) ≥ 0.01`, top-16 targets per prose term → table `translation_model(prose_term, code_term, p, support)`. Query time: translation language model over the top-200 BM25F candidates plus files reached by the model's targets (one indexed SQL lookup):

\[
\log P(q \mid d) = \sum_{w \in q} \log \frac{\sum_{c} t(c \mid w)\, \mathrm{tf}(c, d) + \mu\, P(w \mid C)}{|d| + \mu}, \quad \mu = 400
\]

with the self-translation `t(w│w)` fixed at `0.5` (Karimzadehgan & Zhai) so exact matches never lose to translations. Emitted as channel `translation` with `--explain` listing the top three `(w → c, t)` pairs that scored the file.

**Accept.** `identifier-masked` MRR superior to v3; `vocabulary-gap` non-inferior; fit `<= 1.5 s` for 500 commits; byte-identical table across two fits; `node --test test/index-translation.test.mjs`.

### R06 — Commit click-graph walk with restart (M)

**Goal.** Reach files two hops from the query's words: files that change *with* the files whose history matches.

**Design.** `src/index/commit-walk.mjs`. Bipartite graph commits ↔ files (untangled commits only, edge weight `1 / log2(1 + |files|)`, recency `2^{-age/150}`), seeded by the top-20 `commit_fts` commits with their BM25 mass. Backward random walk with restart `r = 0.3`, **exactly 4 power iterations** over CSR arrays (R17), file scores quantised to `1e-6`. Channel `commit_walk`; `--explain` names the two commits on the strongest path.

**Accept.** Superior Recall@10 on `lexical-heldout` vs `+commit-ir` alone; `<= 4 ms` at 10k files; `node --test test/index-commit-walk.test.mjs`.

### R07 — Role-level change-set grammar (M)

**Goal.** Predict the *rest of a change-set* from its most likely member, including files that have never co-changed.

**Design.** `src/index/change-grammar.mjs`. Abstract each path to templates by replacing the stem that a co-changed pair shares (`src/commands/brief.mjs + docs/commands/brief.md → src/commands/{x}.mjs → docs/commands/{x}.md`) and by keeping fixed singleton paths (`docs/decisions-index.md`, `src/commands/spec.mjs`). Mine rules `A ⇒ B` over untangled commits with support `≥ 3`, confidence `≥ 0.4`, lift `≥ 2`; store `change_grammar(lhs, rhs, support, confidence, lift)`. Query time (`setCompletion`): for the top-3 fused files, instantiate matching rules, require the instantiated path to exist, and add it with calibrated weight `confidence × P(top file relevant)` (R11). Rules are data mined per repository — no path is named in code (ADR-013). Completion is also the route by which documentation edited alongside code becomes reachable: a mined `{x}.mjs → docs/…/{x}.md` rule bypasses the meta-doc exclusion that keeps 40 of 53 doc gold files out of the top 30 (§1.2), without admitting docs to queries no rule supports.

**Accept.** Superior Recall@10 on `lexical-heldout` with MRR non-inferior (completion never inserts above rank 3); a fixture where a never-co-changed `{x}` pair is completed through its template; `node --test test/index-change-grammar.test.mjs`.

### R08 — Key-concept query term weighting (S)

**Goal.** Stop generic verbs and boilerplate from carrying the same weight as the concept the query is about.

**Design.** `src/index/query-terms.mjs`: per query term, deterministic features — BM25F IDF, presence in the identifier vocabulary (`symbols.lower_name`), translation entropy `H(t(·│w))` from R05, conventional-commit scope membership, and position. Weight `ω(w) = σ(β · f(w))` with `β` from R12's fitted table (shipped prior until then), quantised; passed as per-term boosts into BM25F, SDM and commit IR.

**Accept.** `verbose-body` MRR superior; `lexical` non-inferior; `node --test test/index-query-terms.test.mjs`.

### R09 — Document expansion fields: `history_terms` and `anchor_terms` (M)

**Goal.** Put the words other artefacts use for a file into that file's own index document.

**Design.** Two new FTS5 columns (schema v8, `ADR-115` migration, `src/index/store.mjs`, `src/index/extract.mjs`): `history_terms` — subject tokens of the last 20 untangled commits that touched the file, kept only if they pass a Doc2Query-- style usefulness filter (the token must raise the file's BM25F score for that commit's own subject without raising a non-gold file above it at index time); `anchor_terms` — import binding aliases, importer stems, titles of ADRs whose `simt-affects` names the file, and link text of docs linking to it. Field weights `1.2` and `1.5`, `B_f = 0.5`.

**Accept.** Superior Recall@10 on `lexical-heldout`; `error-literal` non-inferior; incremental reindex of a 1-file commit still `<= 2.0 s` at 50k; `node --test test/index-doc-expansion.test.mjs`.

### R17 — Typed-array CSR graph snapshot and lazy hydration (L)

**Goal.** Remove the 50k warm hydration cost that kept `map-v3` at `299.5 ms`.

**Design.** At `simt index`, write `.simt/index/graph.csr` (path table, `Uint32Array` offsets/targets, `Float32Array` weights, kind bytes, HITS scores) next to the SQLite cache with a header stamp tied to the index generation; queries read it with a single `readFile` and typed-array views. `loadLiveGraph` returns a lazy view that hydrates objects only for touched nodes; the live overlay patches dirty files on top. Stale or missing snapshot → current path.

**Accept.** Warm 50k `map` p50 `<= 180 ms`, `brief` `<= 260 ms`; byte-identical rankings with and without the snapshot on the freeze panel; `node --test test/index-csr-snapshot.test.mjs test/scale-latency-regression.test.mjs`.

### R18 — Entity directory in SQLite and MaxScore-pruned lexical top-k (M)

**Goal.** Cut the dominant 50k entity phase (`572 ms`) and bound BM25F work.

**Design.** Serve `searchEntityCandidates` from indexed `symbols(lower_name)` and a path-suffix table instead of rebuilding the directory in JS; in `scoreFieldRows`, apply MaxScore pruning with per-term upper bounds from `term_stats`, keeping exact top-k (no approximation).

**Accept.** 50k entity phase `<= 120 ms`; identical candidate sets on the freeze panel; `node --test test/index-entity-directory.test.mjs test/index-bm25f.test.mjs`.

## 7. Wave 2 — Learning from the repository, safely (`learn`)

### R10 — Leakage-safe self-supervised training set (M)

**Goal.** Turn history into training data at `simt index` time, with no example ever scored by a model that saw it.

**Design.** `src/index/training.mjs`: for the newest `N ≤ 300` untangled commits, the query is the subject (and, as a second view, the body), the positives are changed non-test files that existed at the parent, and the candidate pool is the v3 top-50 *computed on an index of the parent* — approximated cheaply by excluding the commit and its descendants from `commit_fts`, `concept_map`, `translation_model` and `history_terms` contributions for that example. Rolling-origin folds: fit on the oldest 70%, hold out the newest 30%. Refit only when `≥ 25` new commits have landed since the last fit; otherwise reuse stored artefacts.

**Accept.** A unit test proves that removing an example's commit from the history changes none of its features (leave-one-out leakage check); fold assignment is a pure function of commit order; `node --test test/index-training.test.mjs`.

### R11 — Calibrated log-odds fusion (M)

**Goal.** Make each channel's contribution a probability, so fusion is principled and comparable across queries.

**Design.** `src/index/calibrate.mjs`. For each channel `θ` and QPP bucket `b(φ_θ)` (tertiles), fit `P(rel │ rank_θ = r, b)` by pool-adjacent-violators on the training folds (monotone non-increasing in `r`), Laplace-smoothed with `(1, 1)`, stored as integer-binned curves. Fuse

\[
\mathrm{logit}\, P(d) = \mathrm{logit}\, \pi + \sum_\theta \lambda_\theta \left[\mathrm{logit}\, \hat P_\theta(d) - \mathrm{logit}\, \pi\right]
\]

where `π` is the base rate and `λ_θ ∈ [0, 1]` is a dependence shrinkage fitted on held-out log-loss (grid `{0.25, 0.5, 0.75, 1}`). A channel that did not return `d` contributes its calibrated "absent" probability. `--explain` prints each channel's contribution in nats.

**Accept.** Held-out ECE `<= 0.05`; held-out MRR non-inferior to QPP fusion and superior on `lexical-heldout`; when calibration is not adopted (R12's guard), output equals v3; `node --test test/index-calibrate.test.mjs`.

### R12 — Guarded glass-box ranker (monotone GAM) (L)

**Goal.** Learn, per repository, how to combine every signal — without a black box and without the risk of making that repository worse.

**Design.** `src/index/ranker.mjs`. Features (integer-binned, ≤ 16 bins each): calibrated channel log-odds (R11), tier-1/tier-2 anchor flags, kind prior, path depth, file length bucket, HITS authority, change-grammar confidence, recency of last change, key-concept coverage, and a **historical precision prior** per file — over the training folds, how often the file reached rank 1 versus how often it was gold, Beta(1, 1)-smoothed — which damps topic-magnet files whose vocabulary covers many queries (§1.2). Model `s(d) = Σ_j f_j(bin_j(d))`, each `f_j` a lookup table constrained monotone where the feature has a known direction. Fit by cyclic coordinate boosting on the pairwise logistic loss over (positive, negative) pairs from R10, **200 rounds, learning rate 0.05, L2 0.1, fixed feature order**, values quantised to `1e-4`; a shipped prior table (fitted on this repository's commits older than the R02 cut plus any R02 external corpora) initialises the fit.

**Guarded adoption.** After fitting, compare the fitted ranker to v3 order on the held-out fold: adopt only if the paired bootstrap lower bound of `ΔMRR` is `> 0` **and** no more than 2% of held-out tasks lose `≥ 0.25` RR. Otherwise store `adopted = 0` and v4 uses v3's order. `simt index` reports the decision and its numbers; `map --explain` prints the per-feature contributions for every ranked file.

**Accept.** Legacy 30-task `lexical` `>= 0.480 / 0.600`; adoption fires on this repository and is refused on a fixture whose history is shuffled noise (where output must equal v3 bytes); refit `<= 3 s` for 300 commits; `node --test test/index-ranker.test.mjs`.

### R13 — Protected-head set-aware diversification (S)

**Goal.** Raise Recall@10 for multi-file change-sets without moving the top of the list.

**Design.** After R12, keep ranks 1–3 fixed; re-rank ranks 4–30 by xQuAD over aspects = {query key concepts (R08), subsystems (directory), change-grammar roles (R07)}, `λ = 0.5`, aspect weights from key-concept weights.

**Accept.** Recall@10 superior on `lexical-heldout` and `real-composite`; MRR exactly unchanged (head is fixed by construction); `node --test test/index-diversify.test.mjs`.

## 8. Wave 3 — A smarter brief (`pack`, `composite`)

### R14 — Conformal retrieval sets and confidence-adaptive briefs (M)

**Goal.** The brief should know how sure it is, say so, and spend its bytes accordingly.

**Design.** `src/brief/conformal.mjs`. On held-out commits, the non-conformity score of a task is `1 − P̂(best gold)` from R11/R12; the threshold `τ̂` is the `⌈(n+1)(1−α)⌉/n` quantile (`α = 0.1`), stored at index time. At query time, the prediction set is every file with `P̂ ≥ 1 − τ̂`. The brief: a set of size 1–2 → deep packet (scope spans, callers, tests for those files); a set of size `> 6` → breadth packet (more files, one line each) plus a drill-down hint. `brief --json` gains `confidence: { setSize, alpha, topProbability }` (additive field, `ADR-236`).

**Accept.** Held-out coverage within the §2 band; on the synthetic composite stratum, packets are no larger and MSC non-inferior; `node --test test/brief-conformal.test.mjs`.

### R15 — Exact leximin knapsack packer with Nash tie-breaking (M)

**Goal.** Guarantee the min-subtask coverage the packer exists to protect, at every budget.

**Design.** `src/brief/exact-pack.mjs`. When `items ≤ 64` and `budget ≤ 8192 B`, solve a lexicographic DP: first maximise the number of subtasks with coverage `≥ 1` (the leximin floor), then maximise Nash welfare `Σ_k log(ε + cov_k)` over the remaining budget, with byte cost exact (no `bytes^0.75` pricing). DP state `(bytes used, covered-subtask bitmask)` with bitmask ≤ 12 subtasks (`MAX_SUBTASKS`), deterministic tie-break by item order. Above the bound, fall back to the existing greedy Nash packer.

**Accept.** `composite-025` recovered; synthetic composite MSC `@1024 >= 0.933`, `@2048 >= 0.967`; pack time `<= 5 ms` at 4 KiB; `node --test test/brief-exact-pack.test.mjs test/brief-nash-packer.test.mjs`.

### R16 — v4 per-subtask retrieval with role projection (M)

**Goal.** Bring every v4 channel into composite briefs, and use change-set grammar to project tests, docs and config subtasks.

**Design.** In `src/brief/multi.mjs`, route `retrieveSubtasks` through the v4 ranker under `retrieval: 'v4'`, and replace the hand-written intent projection with change-grammar instantiation from each subtask's code anchor (tests ← `test/{x}.test.mjs` rule, docs ← `docs/commands/{x}.md` rule) when the rule is mined; existing projection is the fallback.

**Accept.** `real-composite` MSC superior; synthetic composite non-inferior; `node --test test/brief-multitask.test.mjs test/brief-intent-projection.test.mjs`.

## 9. Wave 4 — Frontier, opt-in only (`dense`)

### R19 — Optional local dense channel through calibrated fusion (S)

**Goal.** Measure what a dense channel adds on top of a calibrated v4 — without changing the default.

**Design.** When a repository has already named the local embedding adapter (`embed: true`, `ADR-090`, `ADR-075`), add its cosine ranking as one more calibrated channel in R11. Off unless named; absent adapter → no socket, no vector read (as today in `src/index/vectors.mjs`).

**Accept.** Paired report row on `identifier-masked` and `verbose-body` (gain or no gain is recorded honestly); default output unchanged with the adapter unnamed; `node --test test/index-dense-calibrated.test.mjs`.

## 10. Waves 5–6 — Qualify and ship (`rollout`)

### R20 — Paired v3 vs v4 qualification, ablations and scale report (M)

Run every R02 stratum plus the legacy strata with arms `full-v3`, each single v4 lever on top of v3, `full-v4`, and `full-v4 − {lever}` leave-one-out; include any external corpora mined with `--corpus-repo` as a separate table; 10k/50k latency. Publish `docs/research/evidence/0007-benchmark-report.md` with the regression ledger and an honest promote / keep-opt-in verdict per lever.

### R21 — Isolated-consumer compatibility, v7 → v8 migration and parity (M)

Cold v7 caches upgrade in place (`ADR-115`); `--retrieval v3` on a v8 cache is byte-identical to the R01 freeze; a v8 cache served to an older binary goes to the sidecar; CLI/MCP parity for `map`, `brief`, `knowledge rank`; the suite passes from a copy with no siblings (ADR-031).

### R22 — Learned-artefact determinism audit (S)

Two `simt index` runs on the same history produce byte-identical v8 tables; a run on a reversed-order file list produces the same tables; quantisation boundaries are tested at their edges.

### R23 — Ratify ADRs and promote v4 only through the gate (S)

Land `P1`–`P7`. Promote `v4` to the default only if R20 clears every §2 gate; otherwise ship `--retrieval v4` opt-in with the verdict recorded. `--retrieval v3|v2|v1` rollback on the same cache in every case.

### R24 — Docs, explain codes and receiver-clean guide (S)

Regenerate command docs; extend `docs/guides/retrieval.md` with how to read nats contributions, the adoption report from `simt index`, and the brief's `confidence` field — every path and command resolving in the receiving repository.

---

## 11. Tracker

Columns follow `templates/plan/tracker.json`. `Lane` names disjoint file sets so parallel worktrees do not collide. All `R` rows start `Queued`.

| ID | Slice | Phase | Lane | Tier | Depends on | Size | Needs ADR | Success metric | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| R01 | Grade real v3 in composite/impact arms; freeze v3 golden | 0 | bench | S | research 0006 V24 | S | — | composite/impact regraded with v3; freeze test isolated | Complete | 4dc5cc4e · test: node --test test/retrieval-v3-freeze.test.mjs |
| R02 | Held-out, identifier-masked, verbose, real-composite strata | 0 | bench | M | R01 | M | — | ≥200 held-out tasks; leakage + masking proofs | Complete | 4186eb61 · test: node --test test/bench-v4-strata.test.mjs |
| R03 | Non-inferiority, BH correction & per-task regression ledger | 0 | bench | S | R01 | S | P6 | helps-20/breaks-4 arm fails the gate | Complete | 37183aae · test: node --test test/retrieval-noninferiority.test.mjs |
| R04 | Reproducible failure forensics command | 0 | bench | S | R03 | S | — | reproduces §1.2 counts exactly | Complete | ba330eea · test: node --test test/bench-forensics.test.mjs |
| R25 | Two-stage candidate generation & channel registry | 1 | rank | M | R01, R03 | M | P1 | never-in-top-30 gold −15 pts; R@10/MRR non-inferior | Complete | 22f8ca41 · test: node --test test/index-two-stage.test.mjs test/retrieval-v3-freeze.test.mjs |
| R26 | Selective, graded query expansion | 1 | query | S | R25 | S | — | expansions on ≥30% of held-out; masked MRR superior | Complete | 84f8735a · test: node --test test/index-selective-expansion.test.mjs test/index-prf.test.mjs |
| R05 | Hunk-aligned IBM Model 1 translation channel | 1 | history | L | R02, R25 | L | P2 | identifier-masked MRR superior; fit ≤1.5 s | Complete | a32b2fb0 · test: node --test test/index-translation.test.mjs |
| R06 | Commit click-graph walk with restart | 1 | history | M | R05, R17 | M | P2 | held-out Recall@10 superior; ≤4 ms at 10k | Complete | b162f5ea · test: node --test test/index-commit-walk.test.mjs |
| R07 | Role-level change-set grammar | 1 | graph | M | R02, R25 | M | P2 | held-out Recall@10 superior; MRR non-inferior | Complete | 39768e90 · test: node --test test/index-change-grammar.test.mjs |
| R08 | Key-concept query term weighting | 1 | query | S | R02, R25 | S | — | verbose-body MRR superior | Complete | eff73bf9 · test: node --test test/index-query-terms.test.mjs |
| R09 | `history_terms` & `anchor_terms` expansion fields | 1 | index | M | R02, R25 | M | P2 | held-out Recall@10 superior; incr ≤2.0 s at 50k | Complete | 81100147 · test: node --test test/index-doc-expansion.test.mjs test/index-bm25f.test.mjs test/retrieval-v3-freeze.test.mjs |
| R17 | Typed-array CSR graph snapshot & lazy hydration | 1 | perf | L | R01 | L | P2 | 50k map ≤180 ms, brief ≤260 ms; freeze bytes equal | Complete | f55ce585 · test: node --test test/index-csr-snapshot.test.mjs test/scale-latency-regression.test.mjs |
| R18 | SQLite entity directory & MaxScore top-k | 1 | perf | M | R17 | M | — | 50k entity phase ≤120 ms; identical candidates | Complete | 6f232ed0 · test: node --test test/index-entity-directory.test.mjs test/index-bm25f.test.mjs |
| R10 | Leakage-safe self-supervised training set | 2 | learn | M | R05, R07, R09, R25 | M | P3 | leave-one-out leakage proof; pure fold assignment | Complete | 87bbb981 · test: node --test test/index-training.test.mjs test/retrieval-v3-freeze.test.mjs |
| R11 | Calibrated log-odds fusion (PAV × QPP bucket) | 2 | learn | M | R10 | M | P4 | held-out ECE ≤0.05; MRR superior on held-out | Complete | 47ee8261 · test: node --test test/index-calibrate.test.mjs test/retrieval-v3-freeze.test.mjs |
| R12 | Guarded monotone GAM ranker | 2 | learn | L | R11, R08 | L | P3 | lexical ≥0.480/0.600; refuses on noise history | Complete | 8ac7930c · test: node --test test/index-ranker.test.mjs test/index-calibrate.test.mjs test/retrieval-v3-freeze.test.mjs |
| R13 | Protected-head xQuAD diversification | 2 | learn | S | R12 | S | — | Recall@10 superior; MRR unchanged | Complete | d6920b3f · test: node --test test/index-diversify.test.mjs test/retrieval-v3-freeze.test.mjs |
| R14 | Conformal retrieval sets & adaptive brief | 3 | pack | M | R12 | M | P5 | held-out coverage in band; MSC non-inferior | Complete | f56486ff · test: node --test test/brief-conformal.test.mjs test/retrieval-v3-freeze.test.mjs test/index-ranker.test.mjs |
| R15 | Exact leximin knapsack + Nash tie-break packer | 3 | pack | M | R01 | M | P5 | MSC@1024 ≥0.933, @2048 ≥0.967; ≤5 ms | Complete | 3877a0d9 · test: node --test test/brief-exact-pack.test.mjs test/brief-nash-packer.test.mjs test/brief-submodular.test.mjs test/retrieval-v3-freeze.test.mjs |
| R16 | v4 per-subtask retrieval with role projection | 3 | composite | M | R07, R12 | M | P5 | real-composite MSC superior | Complete | eb82145f · test: node --test test/brief-multitask.test.mjs test/brief-intent-projection.test.mjs test/retrieval-v3-freeze.test.mjs |
| R19 | Optional local dense channel via calibrated fusion | 4 | dense | S | R11 | S | P7 | honest row; default unchanged when unnamed | Complete | b11cce1e · test: node --test test/index-dense-calibrated.test.mjs test/index-calibrate.test.mjs test/retrieval-v3-freeze.test.mjs |
| R20 | Paired v3 vs v4 qualification & scale report | 5 | rollout | M | R04, R06, R13, R14, R15, R16, R18, R19, R26 | M | P6 | every §2 gate evaluated; ledger published | Complete | cbac73a0 · test: node --test --test-concurrency=4 test/retrieval-ablation.test.mjs test/bench-forensics.test.mjs test/retrieval-v3-freeze.test.mjs test/retrieval-noninferiority.test.mjs test/decisions-index.test.mjs test/index-calibrate.test.mjs test/index-ranker.test.mjs test/index-training.test.mjs test/index-query-terms.test.mjs test/index-commit-walk.test.mjs test/index-change-grammar.test.mjs test/index-doc-expansion.test.mjs test/index-two-stage.test.mjs test/index-selective-expansion.test.mjs test/index-diversify.test.mjs test/index-dense-calibrated.test.mjs test/brief-exact-pack.test.mjs test/brief-multitask.test.mjs test/brief-conformal.test.mjs |
| R21 | Isolated compat, v7→v8 migration & CLI/MCP parity | 5 | rollout | M | R20 | M | — | v3 on v8 byte-identical; isolated suite 100% | Complete | 1f72f6bc · test: node --test --test-concurrency=4 test/retrieval-v3-compat.test.mjs test/parity.test.mjs test/mcp-spec.test.mjs test/index-decisions.test.mjs test/retrieval-v3-freeze.test.mjs |
| R22 | Learned-artefact determinism audit | 5 | rollout | S | R20 | S | — | byte-identical v8 tables across runs/orders | Complete | 376a949b · test: node --test --test-concurrency=4 test/retrieval-v4-determinism.test.mjs test/index-doc-expansion.test.mjs test/index-ranker.test.mjs test/index-calibrate.test.mjs test/index-training.test.mjs test/index-translation.test.mjs test/index-change-grammar.test.mjs test/brief-conformal.test.mjs test/retrieval-v3-freeze.test.mjs |
| R23 | Ratify ADRs; promote v4 only through the gate | 6 | rollout | S | R21, R22 | S | P1 | ADRs landed; rollback on same cache | Complete | d314a148 · test: node --test --test-concurrency=4 test/decisions-index.test.mjs test/shipped-decisions.test.mjs test/index-decisions.test.mjs test/retrieval-v3-freeze.test.mjs |
| R24 | Docs, explain codes & receiver-clean guide | 6 | rollout | S | R23 | S | — | docs/spec/genericity/shipped tests 100% | Complete | 95411086 · test: node --test --test-concurrency=4 test/docs.test.mjs test/spec.test.mjs test/genericity.test.mjs test/shipped.test.mjs test/shipped-decisions.test.mjs |

## 12. Risks and how determinism and no-regression survive

| Risk | Mitigation |
| --- | --- |
| **Learning overfits a small history** | Guarded adoption (R12) refuses any artefact without a significant held-out gain; monotone constraints and ≤ 16 bins cap capacity; refit only every 25 commits; shipped prior initialises the fit. A repository with 40 commits simply gets v3. |
| **Leakage inflates the report** | Index at `task.base`; rolling-origin folds; R10's leave-one-out proof; the shipped prior is fitted only on commits older than the R02 cut. |
| **Floating-point non-determinism in EM / boosting** | Fixed iteration counts, sorted iteration order, quantisation to `1e-6` / `1e-4` before persisting; queries read stored values only; R22 checks byte identity across runs and input orders. |
| **Index-time cost at 50k** | All mining reuses the existing single history pass; hunks capped at 8 KiB/commit × 500 commits; the 45 s `index-full` bar includes training; incremental refits are amortised. |
| **Schema growth breaks older readers** | v8 additions follow `ADR-115` sidecars; each artefact carries its own `meta` stamp; absence degrades to v3 (§4 fallback cascade). |
| **Explainability erodes** | Every new score is a sum of printed terms: translation pairs, walk witnesses, grammar rules with support/lift, nats per channel, GAM bin contributions, conformal threshold. Nothing is a hidden embedding. |
| **Benchmark built from this repository flatters it** | R02's `--corpus-repo` runs the same strata on other local checkouts for the report; R23's gate counts only this repository so CI stays offline, and the report states the external results separately. |

## 13. Order of work (seven waves)

| Wave | Slices | Parallel lanes | Exit criterion |
| --- | --- | --- | --- |
| **0 Measure** | R01, R02, R03, R04 | `bench` | v3 regraded honestly and frozen; held-out real strata, non-inferiority gates and ledger green. |
| **1 Recall & evidence** | R25, R26, R05, R06, R07, R08, R09, R17, R18 | `rank`, `history`, `graph`, `query`, `index`, `perf` | Two-stage recall and graded expansion land first; new channels unit-green, each ablated against frozen v3; 50k latency bars met. |
| **2 Learn** | R10, R11, R12, R13 | `learn` | Calibrated fusion and guarded ranker adopted on this repository and refused on noise. |
| **3 Brief** | R14, R15, R16 | `pack`, `composite` | Conformal sizing in band; exact packer clears composite bars. |
| **4 Frontier** | R19 | `dense` | Opt-in dense row recorded; default untouched. |
| **5 Prove** | R20, R21, R22 | `rollout` | Paired report, compatibility and determinism audit published. |
| **6 Ship** | R23, R24 | `rollout` | ADRs landed; v4 default only if every gate cleared; docs receiver-clean. |

## 14. Decisions this plan needs

`P1`–`P7` are proposal identifiers, not reserved ADR numbers; assign the next free ADR number when each record is written.

| Proposal | Recommended ruling | Existing boundary |
| --- | --- | --- |
| **P1** | Add `--retrieval v4`; promote it to the default only when R20 clears every §2 gate; keep `v3`, `v2`, `v1` byte-stable on the same cache | Extends `ADR-267`, `ADR-268`; supersedes `ADR-268` ruling 1 only on promotion |
| **P2** | Index schema v8 adds `translation_model`, `commit_graph`, `change_grammar`, `history_terms` / `anchor_terms` FTS columns, and a `graph.csr` snapshot | Extends `ADR-115`; preserves `ADR-012` zero dependencies |
| **P3** | Per-repository parameters may be **learned from that repository's own history at index time**, provided they are deterministic, quantised, inspectable per decision, and adopted only under the held-out guard; otherwise v3 behaviour applies | New ruling; refines the "explainable by a score" rule in `AGENTS.md` and `ADR-013` (mined data, not code) |
| **P4** | v4 fusion is calibrated log-odds; QPP becomes a calibration covariate | Refines `ADR-264` |
| **P5** | `brief` sizes its file set by a stored conformal threshold, reports `confidence`, and packs exactly within the DP bound | Refines `ADR-266`; additive JSON under `ADR-236` |
| **P6** | Retrieval promotion requires BH-corrected non-inferiority on every stratum, superiority on targeted strata, and a per-task regression ledger within budget | Extends `ADR-252` |
| **P7** | A dense channel stays opt-in behind the named local adapter and never enters the default | Restates `ADR-090`, `ADR-075` for v4 |

## 15. What this plan deliberately does not do

- Put a neural model, a remote call or a runtime dependency in the default path (`ADR-012`, `ADR-075`, `ADR-090`).
- Learn anything a reviewer cannot read back: no hidden weights, no unbounded features, no stochastic training.
- Ship a learned artefact on faith: without a significant held-out gain on the receiving repository, v4 is v3.
- Name a path, product or repository in engine code (`ADR-013`): templates, rules and translations are mined per repository.
- Break `--retrieval v3|v2|v1` rollback on an existing cache (`ADR-115`).

## Appendix A — Core formulas and contracts

### A.1 IBM Model 1 EM over hunk-aligned pairs (`R05`)

```text
input: pairs (W_i = prose tokens of commit i, C_i = hunk identifier tokens of commit i ∪ {NULL})
init:  t(c | w) = 1 / |V_C|                         for every co-occurring (w, c)
repeat 12 times:
  count(c, w) := 0; total(w) := 0
  for i in commits (ascending sha order):
    for c in C_i (sorted):
      z := Σ_{w ∈ W_i} t(c | w)
      for w in W_i (sorted):
        δ := t(c | w) / z
        count(c, w) += δ; total(w) += δ
  t(c | w) := count(c, w) / total(w)
quantise t to 1e-6; drop t < 0.01; keep top-16 c per w; t(w | w) := 0.5 when w ∈ V_C, renormalise others to 0.5
```

### A.2 Calibrated log-odds fusion (`R11`)

```text
for channel θ, QPP tertile b, rank bin r ∈ {1,2,3,4-5,6-10,11-20,21-30,absent}:
  P̂_θ,b(r) := PAV( (hits + 1) / (trials + 2) ), monotone non-increasing in r
logit P(d) := logit π + Σ_θ λ_θ · (logit P̂_θ,b(rank_θ(d)) − logit π)
λ_θ := argmin_{λ ∈ {0.25, 0.5, 0.75, 1}} held-out log-loss   (coordinate descent, fixed channel order)
```

### A.3 Guarded monotone GAM (`R12`)

```text
s(d) := Σ_j f_j[bin_j(d)]                     f_j integer-binned, monotone where declared
loss := Σ_{(p, n)} log(1 + exp(−(s(p) − s(n))))   pairs from R10 training folds
for round in 1..200, feature j in fixed order:
  g, h := gradient and Hessian of loss per bin of j
  f_j[bin] -= 0.05 · g / (h + 0.1); project onto monotone cone (PAV)
quantise f to 1e-4
adopt  ⇔  LB95(ΔMRR_heldout vs v3) > 0  ∧  share(ΔRR ≤ −0.25) ≤ 2%
```

### A.4 Conformal set (`R14`)

```text
scores s_i := 1 − P̂(best gold of held-out task i), i = 1..n
τ̂ := the ⌈(n + 1)(1 − α)⌉-th smallest s_i            (α = 0.1)
set(q) := { d : P̂(d) ≥ 1 − τ̂ }                        guarantee: P(set ∩ gold ≠ ∅) ≥ 1 − α under exchangeability
```

### A.5 Exact leximin knapsack (`R15`)

```text
state (b, mask): best (floor = popcount(mask), nash, itemsTuple) using ≤ b bytes, covering subtasks in mask
for item in items (stable order):
  for b from B down to bytes(item):
    for mask in states[b − bytes(item)]:
      relax states[b][mask | cover(item)] with lexicographic (floor, nash, earlier items) comparison
answer := lexicographic max over states[≤ B]
```

## Appendix B — Concrete acceptance scenarios

- **S1 (real vocabulary gap):** a commit subject with every identifier masked — `"stop counting skipped rows as failures"` — ranks the edited reporter module in the top 3 through `translation` pairs learned from earlier commits that changed the same hunks, and `--explain` prints those pairs.
- **S2 (change-set completion):** `"feat(map): add --scopes flag"` ranks the command module first and completes its command doc and the command spec in the top 10 through mined `{x}` templates, without moving rank 1.
- **S3 (guarded learning):** on a repository whose commit messages are unrelated to their diffs, `simt index` reports the ranker *not adopted* and `map --retrieval v4` prints exactly the v3 ranking.
- **S4 (confidence-aware brief):** a precise query produces a two-file deep packet with scope spans and `confidence.setSize = 2`; a vague one produces an eight-file breadth packet and says so.
- **S5 (exact fairness):** the `composite-025` prompt at 2,048 B keeps its 24-byte `TESTS` line and covers every subtask.

## Appendix C — Audit and authoring validation boundary

Read-only work done to write this plan at `b5c9ad15`:
- Source audit of `src/index/{map-v2,qpp,commit-ir,concept-map,prf,sdm,hits,entities,bm25f,vectors,retrieval-mode}.mjs`, `src/brief/{multi,assemble,submodular,decompose}.mjs`, `scripts/qualify-retrieval.mjs`, `packages/bench/src/multitask-corpus.mjs`.
- Per-task full-v3 vs v2 failure trace over the mined-commit stratum, recorded in [evidence/0007-v3-failure-analysis.md](evidence/0007-v3-failure-analysis.md).
- `docs/research/evidence/0006-benchmark-report.md`, `ADR-252`, `ADR-264`, `ADR-266`, `ADR-267`, `ADR-268`.

Authoring validation checks to run on this document:
- `node bin/simt.mjs plan status --json`
- `node bin/simt.mjs plan next`
- `node --test test/plan.test.mjs`
- `git diff --check`
