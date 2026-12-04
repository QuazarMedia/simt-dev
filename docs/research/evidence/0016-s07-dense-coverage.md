# Plan 0016 S07 dense file coverage and inference cost evidence

S07 compares three file representations on paired dense arms (`full-v4+dense` vs `full-v4`, `full-v5+dense` vs `full-v5`) with S04 causal learning/fallback (`ADR-294`), S05 identity validation (`ADR-295`), and S06 WordPiece parity in place, holding fusion weights fixed (`v4` `fallbackDenseCurve`; `v5` `F_sem` `weight: 1.5`, `maxPhi: 1.25`).

**Verdict:** Retain **Rep 1 (baseline)** and **fixed `batch=32` (`EMBED_BATCH_SIZE = 32`)**, keeping dense retrieval off by default (`ADR-224`). None of the three representations clears `ADR-224`'s `+10`-point `Recall@10` precondition on either corpus or mode (best paired delta: `+0.0259`, `-7.41 pp` below the `+10`-point bar), and neither Rep 2 nor Rep 3 delivers a repeatable held-out gain over Rep 1 with an acceptable severe tail.

## Frozen evaluation panels

- **Internal (`simt-dev`):** `docs/research/evidence/0016-s02-task-ids.json` `internal` subset = **135 tasks** across **49 unique base SHAs** (`128` ranking tasks: `identifier-masked` 31, `lexical-120` 16, `lexical-heldout` 40, `lexical-legacy-30` 10, `verbose-body` 31; plus `7` `real-composite` tasks).
- **External (`simt-app` at `e4131f13c381436335435c51cd39ecdbb880036e`):** `docs/research/evidence/0016-s02-task-ids.json` `external` subset = **66 tasks** across **26 unique base SHAs** (`58` ranking tasks: `identifier-masked` 15, `lexical-heldout` 26, `verbose-body` 17; plus `8` `real-composite` tasks).

All runs completed with `0` missing observations. Dense query embedding succeeded on `149/149` internal attempts (`11,920` stage-1 candidates) and `83/83` external attempts (`6,640` stage-1 candidates). Every `full-v4+dense` run used `fallbackDenseCurve` (`buildTrainingSet()` omits `embedding`); `full-v5+dense` scored `embedding` in `F_sem`.

## Paired dense quality vs sparse controls

- **Rep 1 (baseline):** `${path}\n${ftsRow0}` (`path+first-legacy-fts-section-v1`, 1 vector/file). Note: on `463` `src/**/*.mjs` files, `458` (`98.9%`) fill the 126-piece window and `275` (`59.4%`) exhaust it inside duplicated symbol names/signatures before any body text.
- **Rep 2 (structured 126-piece):** `path` + deduplicated exported symbols/compact signatures + non-import body excerpt reserving `>=180` chars for body text inside ~560 chars (1 vector/file).
- **Rep 3 (capped multi-window):** Rep 2 summary window + up to 3 evenly spaced section/symbol windows (`<=4` windows/file) with per-file `max` cosine aggregation (`1` ranked result/file).

| Corpus & Mode | Rep | Sparse R@10 | Dense+ R@10 | Paired ΔR@10 | Gap vs ADR-224 (+10pp) | Sparse MRR | Dense+ MRR | Paired ΔMRR | MSC@2048 (Sparse → Dense+) | Paired Imp / Hurt / Sev (≤-0.25) | vs-v3 Severe (Sparse → Dense+) | Contrib Hits |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Internal `full-v4` (128+7) | Rep 1 | 0.6429 | 0.6367 | -0.0063 | -10.63pp | 0.5837 | 0.5707 | -0.0130 | 0.8929 → 0.8532 (-0.0397) | 6 / 30 / 3 | 4/135 → 6/135 | 566 (134/135) |
| Internal `full-v4` (128+7) | Rep 2 | 0.6429 | 0.6392 | -0.0037 | -10.37pp | 0.5837 | 0.5708 | -0.0129 | 0.8929 → 0.8929 (+0.0000) | 6 / 27 / 3 | 4/135 → 6/135 | 582 (132/135) |
| Internal `full-v4` (128+7) | Rep 3 | 0.6429 | 0.6377 | -0.0052 | -10.52pp | 0.5837 | 0.5707 | -0.0130 | 0.8929 → 0.8690 (-0.0238) | 5 / 30 / 4 | 4/135 → 7/135 | 677 (135/135) |
| Internal `full-v5` (128+7) | Rep 1 | 0.6857 | 0.6816 | -0.0041 | -10.41pp | 0.5933 | 0.5906 | -0.0027 | 0.8333 → 0.7976 (-0.0357) | 9 / 24 / 1 | 4/135 → 6/135 | 565 (132/135) |
| Internal `full-v5` (128+7) | Rep 2 | 0.6857 | 0.6835 | -0.0022 | -10.22pp | 0.5933 | 0.5831 | -0.0103 | 0.8333 → 0.7976 (-0.0357) | 6 / 24 / 3 | 4/135 → 7/135 | 576 (131/135) |
| Internal `full-v5` (128+7) | Rep 3 | 0.6857 | 0.6835 | -0.0022 | -10.22pp | 0.5933 | 0.5776 | -0.0158 | 0.8333 → 0.8333 (+0.0000) | 8 / 26 / 4 | 4/135 → 9/135 | 697 (134/135) |
| External `full-v4` (58+8) | Rep 1 | 0.6774 | 0.7008 | +0.0234 | -7.66pp | 0.6750 | 0.6827 | +0.0078 | 0.8056 → 0.8472 (+0.0417) | 8 / 10 / 1 | 1/66 → 0/66 | 435 (65/66) |
| External `full-v4` (58+8) | Rep 2 | 0.6774 | 0.6836 | +0.0062 | -9.38pp | 0.6750 | 0.6577 | -0.0173 | 0.8056 → 0.7951 (-0.0104) | 5 / 11 / 2 | 1/66 → 2/66 | 475 (65/66) |
| External `full-v4` (58+8) | Rep 3 | 0.6774 | 0.7033 | +0.0259 | -7.41pp | 0.6750 | 0.6736 | -0.0014 | 0.8056 → 0.8160 (+0.0104) | 9 / 8 / 1 | 1/66 → 1/66 | 511 (66/66) |
| External `full-v5` (58+8) | Rep 1 | 0.7335 | 0.7421 | +0.0086 | -9.14pp | 0.6527 | 0.6512 | -0.0015 | 0.7951 → 0.7951 (+0.0000) | 6 / 10 / 1 | 3/66 → 2/66 | 463 (65/66) |
| External `full-v5` (58+8) | Rep 2 | 0.7335 | 0.7335 | +0.0000 | -10.00pp | 0.6527 | 0.6396 | -0.0131 | 0.7951 → 0.7951 (+0.0000) | 3 / 12 / 1 | 3/66 → 3/66 | 501 (65/66) |
| External `full-v5` (58+8) | Rep 3 | 0.7335 | 0.7516 | +0.0181 | -8.19pp | 0.6527 | 0.6425 | -0.0101 | 0.7951 → 0.7951 (+0.0000) | 7 / 9 / 2 | 3/66 → 4/66 | 547 (66/66) |

### Standalone dense-only retrieval and per-stratum breakdown

| Corpus (n) | Rep 1 R@10 / R@80 / MRR | Rep 2 R@10 / R@80 / MRR | Rep 3 R@10 / R@80 / MRR |
| --- | --- | --- | --- |
| Internal ranking (128) | 0.1015 / 0.2899 / 0.0759 | 0.1206 / 0.3173 / 0.1214 | 0.1519 / 0.4118 / 0.1217 |
| External ranking (58) | 0.3161 / 0.5518 / 0.2006 | 0.2247 / 0.5904 / 0.1633 | 0.4303 / 0.7448 / 0.3588 |

**Internal strata (`full-v4` / `full-v5` R@10):** `identifier-masked` (31): v4 `0.4516` → `0.4409` / `0.4516` / `0.4516`, v5 `0.5000` → `0.5000` across all reps; `lexical-120` (16): v4 `0.6690` → `0.6482` / `0.6538` / `0.6482`, v5 `0.6976` → `0.6794` across all reps; `lexical-heldout` (40): v4 `0.7785` → `0.7727` / `0.7702` / `0.7702`, v5 `0.8185` → `0.8185` / `0.8162` / `0.8162`; `lexical-legacy-30` (10): `0.3315` invariant; `verbose-body` (31): v4 `0.7462` → `0.7495` / `0.7495` / `0.7462`, v5 `0.8081` → `0.8005` / `0.8113` / `0.8113`.

**External strata (`full-v4` / `full-v5` R@10):** `identifier-masked` (15): v4 `0.3556` → `0.3556` / `0.3556` / `0.3889`, v5 `0.4222` → `0.4222` / `0.4222` / `0.4556`; `lexical-heldout` (26): v4 `0.7304` → `0.7634` / `0.7249` / `0.7496`, v5 `0.7977` → `0.8169` / `0.7977` / `0.8189`; `verbose-body` (17): v4 `0.8804` → `0.9098` across all reps, v5 `0.9098` invariant.

## Stratification by length, hunk position, masking, and boilerplate

Hunk position classifies each task by whether `git diff` hunks in gold files fall inside the first 126 WordPiece tokens (`early`) or beyond (`late`). Boilerplate classifies gold files by leading blank/`import`/`package` preamble tokens (`>=40` vs `<40` WordPiece tokens). Values show `denseR10 / denseMRR` and fused `v4+dense ΔMRR / v5+dense ΔMRR`.

| Corpus & Stratum (n) | Rep 1 Dense R10/MRR | Rep 1 Fused ΔMRR (v4/v5) | Rep 2 Dense R10/MRR | Rep 2 Fused ΔMRR (v4/v5) | Rep 3 Dense R10/MRR | Rep 3 Fused ΔMRR (v4/v5) |
| --- | --- | --- | --- | --- | --- | --- |
| Int `short ≤100L` (3) | 0.0000 / 0.0069 | 0.0000 / 0.0000 | 0.0000 / 0.0068 | 0.0000 / 0.0000 | 0.6667 / 0.1529 | 0.0000 / 0.0000 |
| Int `med 101–300L` (31) | 0.1290 / 0.0623 | -0.0114 / +0.0017 | 0.0968 / 0.0786 | -0.0130 / -0.0150 | 0.2312 / 0.2049 | -0.0026 / -0.0129 |
| Int `long >300L` (94) | 0.0956 / 0.0825 | -0.0139 / -0.0042 | 0.1324 / 0.1392 | -0.0132 / -0.0091 | 0.1093 / 0.0933 | -0.0169 / -0.0172 |
| Int `early ≤126tok` (3) | 0.3333 / 0.3418 | 0.0000 / -0.0004 | 0.3333 / 0.1728 | 0.0000 / -0.0003 | 0.3333 / 0.1709 | 0.0000 / -0.0003 |
| Int `late >126tok` (97) | 0.1082 / 0.0660 | -0.0105 / -0.0035 | 0.1211 / 0.1084 | -0.0093 / -0.0068 | 0.1565 / 0.1117 | -0.0109 / -0.0155 |
| Int `mixed` (28) | 0.0531 / 0.0814 | -0.0227 / -0.0001 | 0.0961 / 0.1608 | -0.0264 / -0.0232 | 0.1163 / 0.1513 | -0.0218 / -0.0184 |
| Int `masked` (31) | 0.0269 / 0.0152 | -0.0045 / -0.0008 | 0.0108 / 0.0166 | -0.0121 / -0.0012 | 0.0753 / 0.0498 | -0.0006 / -0.0054 |
| Int `high-boilerplate` (13) | 0.0000 / 0.0171 | -0.0071 / -0.0004 | 0.0839 / 0.1181 | +0.0059 / +0.0157 | 0.0979 / 0.0882 | -0.0712 / -0.0869 |
| Ext `short ≤100L` (9) | 0.4127 / 0.2895 | -0.0026 / -0.0053 | 0.4127 / 0.3796 | -0.0042 / -0.0082 | 0.6508 / 0.5933 | -0.0020 / -0.0119 |
| Ext `med 101–300L` (9) | 0.3704 / 0.0703 | +0.0044 / +0.0057 | 0.2593 / 0.1356 | -0.0018 / +0.0002 | 0.3704 / 0.2273 | +0.0044 / +0.0047 |
| Ext `long >300L` (40) | 0.2821 / 0.2100 | +0.0109 / -0.0022 | 0.1746 / 0.1208 | -0.0237 / -0.0171 | 0.3942 / 0.3356 | -0.0025 / -0.0131 |
| Ext `early ≤126tok` (2) | 0.5000 / 0.1313 | +0.0222 / +0.0278 | 0.5000 / 0.0804 | -0.0078 / 0.0000 | 0.0000 / 0.0680 | +0.0139 / +0.0159 |
| Ext `late >126tok` (41) | 0.3008 / 0.1695 | +0.0083 / -0.0070 | 0.1789 / 0.1316 | -0.0240 / -0.0220 | 0.4248 / 0.3867 | -0.0025 / -0.0173 |
| Ext `mixed` (15) | 0.3332 / 0.2950 | +0.0043 / +0.0097 | 0.3132 / 0.2608 | -0.0001 / +0.0098 | 0.5027 / 0.3214 | -0.0003 / +0.0059 |
| Ext `masked` (15) | 0.0833 / 0.0843 | +0.0101 / -0.0014 | 0.0000 / 0.0233 | +0.0005 / -0.0130 | 0.1333 / 0.1599 | +0.0046 / +0.0029 |
| Ext `high-boilerplate` (46) | 0.2743 / 0.1893 | +0.0103 / -0.0007 | 0.1808 / 0.1267 | -0.0210 / -0.0147 | 0.4152 / 0.3327 | -0.0014 / -0.0103 |

Although Rep 3 raises standalone dense-only `R@80` (`+12.19 pp` internal, `+19.30 pp` external) and `MRR` (`+4.58 pp` internal, `+15.82 pp` external) on late-hunk and long files, `max` cosine over 4 windows also admits more high-scoring false positives into `v4`/`v5` fusion, increasing severe drops on both corpora (`6/135 → 7/135` v4, `6/135 → 9/135` v5; `2/66 → 4/66` ext v5) and hurting fused `MRR` while multiplying embedding work by `3.21x`.

## Indexing cost, memory, storage, and warm latency

Measured on a clean `simt-dev` HEAD checkout (**1,600 tracked files**; sparse-only SQLite baseline `130,445,312 B`, sparse `reindex` `51.47–54.32 s`, sparse peak RSS `2,198–2,235 MB`). Warm latency measured over 30 `rankMapV2` queries and 20 `assembleBrief` (`2,048` B) queries after warmup.

| Metric | Rep 1 (Baseline) | Rep 2 (Structured) | Rep 3 (Multi-window) |
| --- | ---: | ---: | ---: |
| Stored vectors (windows/file) | 1,600 (1.00x) | 1,600 (1.00x) | 5,139 (3.21x) |
| Cold model load (ms / RSS MB) | 68.25 / 145.1 | 68.53 / 144.9 | 72.12 / 153.0 |
| Embed-only reindex (ms / files/s) | 3,813.5 / 419.6 | 3,968.7 / 403.2 | 10,465.3 / 152.9 |
| Embed-only peak RSS (MB) | 620.7 | 685.7 | 713.2 |
| Full cold dense reindex (s / files/s / RSS MB) | 55.43 / 28.9 / 2,643.8 | 56.02 / 28.6 / 2,776.8 | 63.58 / 25.2 / 2,437.2 |
| SQLite vector delta / raw blob bytes | +2,621,440 / 2,457,600 | +2,621,440 / 2,457,600 | +9,945,088 / 7,893,504 |
| Incremental 1-file reindex iso / sparse iso (ms) | 1,073.25 / 660.86 | 1,084.26 / 671.81 | 1,155.50 / 707.97 |
| Warm `map` v4 sparse / dense p50 (ms) | 136.48 / 141.87 | 139.53 / 142.29 | 148.37 / 148.86 |
| Warm `map` v4 sparse / dense p95 (ms) | 179.19 / 171.50 | 179.16 / 175.30 | 180.74 / 181.60 |
| Warm `map` v5 sparse / dense p50 (ms) | 97.83 / 99.38 | 96.38 / 99.15 | 115.64 / 110.08 |
| Warm `map` v5 sparse / dense p95 (ms) | 176.39 / 173.62 | 189.14 / 187.45 | 208.66 / 197.89 |
| Warm `brief` v4 sparse / dense p50 (ms) | 280.23 / 279.93 | 293.13 / 290.83 | 294.72 / 298.47 |
| Warm `brief` v4 sparse / dense p95 (ms) | 374.27 / 368.33 | 377.64 / 362.52 | 398.20 / 385.75 |

## INT8 batch-shape experiment (`ADR-292` ruling 4)

Holding Rep 1 inputs fixed on `simt-dev` HEAD (**1,583** text-eligible files) and evaluating **60** internal queries on HEAD plus **128** internal ranking tasks across 49 base SHAs, only batch shape varied (`createEmbedder` with fixed `seqLen = 128`).

| Batch shape | Embed ms / files/s | Iso RSS (MB) | Mean / p95 / Max cosine drift vs singleton | Max query Δcos (60q) | Dense Overlap@10 (60q / 128t) | Dense Top-1 flips (60q / 128t) | Fused Top-1 flips v4 / v5 (60q) | Fused Top-10 order changes v4 / v5 (60q) | Dense-only R@10 / MRR (128t) |
| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `singleton` (`batch=1`) | 5,095.5 / 310.7 | 2,333.0 | 0 / 0 / 0 | 0 | 1.0000 / 1.0000 | 0 / 0 | 0 / 0 | 0 / 0 | 0.1132 / 0.0741 |
| `fixed32` (default) | 2,811.6 / 563.0 | 2,342.3 | 6.786e-3 / 9.937e-3 / 1.631e-2 | 5.586e-2 | 0.8683 / 0.8898 | 7 / 22 | 1 / 0 | 42 / 13 | 0.1132 / 0.0794 |
| `bucketed32` (len-sorted) | 2,829.4 / 559.5 | 2,379.1 | 6.638e-3 / 9.710e-3 / 1.447e-2 | 4.506e-2 | 0.8783 / 0.8813 | 8 / 23 | 2 / 0 | 45 / 10 | 0.1236 / 0.0836 |

On **25** sampled `.mjs` incremental single-file `reindex()` rebuilds (mean `696.2 ms`), single-file rebuilds matched `singleton` (`0` cosine drift) and drifted from bulk `fixed32` by `6.541e-3` mean (`1.125e-2` max) cosine. Because `createEmbedder` pads every row to `seqLen = 128`, length-bucketing yields no speedup (`559.5` vs `563.0 files/s`) and still exhibits `6.64e-3` INT8 batch drift (`23/128` top-1 flips). `fixed32` is retained (`EMBED_BATCH_SIZE = 32`); per `ADR-292` ruling 4 and `ADR-295`, any batch-shape change requires an `inputPolicy` bump and full reindex.

## Reproducible commands

```sh
# 1. Paired dense quality on frozen internal (135) and external (66) panels
SIMT_CACHE_DIR=/tmp/s07-eval/cache-rep1 node scripts/qualify-retrieval.mjs . /tmp/s07-eval/rep1-internal quality \
  --suite v5 --arms full-v4,full-v4+dense,full-v5,full-v5+dense --task-ids-file /tmp/s07-eval/internal-ids.json
SIMT_CACHE_DIR=/tmp/s07-eval/cache-rep1-ext node scripts/qualify-retrieval.mjs . /tmp/s07-eval/rep1-external quality \
  --suite v5 --arms full-v4,full-v4+dense,full-v5,full-v5+dense --corpus-repo ../simt-app \
  --corpus-manifest /tmp/s07-eval/external-manifest.json --task-ids-file /tmp/s07-eval/external-ids.json

# 2. S07 focused unit, ablation, tokenizer parity, and v3 freeze tests
node --test test/index-dense-calibrated.test.mjs test/retrieval-ablation.test.mjs \
  test/embed-builtin.test.mjs test/embed-tokenizer.test.mjs test/embed-tokenizer-parity.test.mjs test/retrieval-v3-freeze.test.mjs
```
