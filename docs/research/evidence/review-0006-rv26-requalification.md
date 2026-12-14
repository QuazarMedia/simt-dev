# Review 0006 RV26: v4 and v5 requalified on a fresh sealed panel

Updated: 2026-12-14 (evaluator `74399089`, package decisions frozen at `35bca1de`).

**Verdict.** Neither `v4` nor `v5` qualifies to replace `v3` as the default. On the sealed
panel, both modes, with and without dense ranking, clear 9 of their 11 registered gates and fail
the same two:

- **Lexical-heldout superiority:** the gains are +0.004 and +0.005 RR, with q from 0.19 to 0.34.
- **Severe-loss cap:** losses reach 16.2% and 13.2% of commits, against a cap of 3%.

`v3` stays the default, and `v4` and `v5` stay opt-in. dev:ADR-317 records the verdict.

## The panel

The panel was mined once from simt-social, which no earlier retrieval evaluation used. It
was mined at `1675212b` with `trainingCutSha` `01e123bc`, before any arm ran on it. Every run
read the same file. The run inputs record its digest as `eabc692e…`; the file's sha256 is
`db2697cfdd1ea55851a82f71e3f6a306bc0e2170c52aaf2a66c3f341fe1adf39`. It has 1,416 tasks from 425
commits, and each commit is one ledger unit and one base.

The table compares each stratum with the size dev:ADR-306 ruling 4 says gives 80% superiority
power at δ = 0.03:

| Stratum | Tasks | Size for 80% superiority power |
| --- | --- | --- |
| `identifier-masked` | 423 | 423 |
| `lexical-heldout` | 425 | 349 |
| `verbose-body` | 283 | 283 |
| `real-composite` | 285 | 1,260 |

simt-social's history gives only 285 composite tasks, although 1,260 were asked for. So the
`real-composite` superiority gate runs at lower power. Ruling 4 sizes a panel from those
figures only where the history allows it, and the gate's power is reported.

`panel-simt-social.json.gz` in `review-0006-rv26/` is the manifest, gzipped. Decompressed, it
reproduces the sha256 above.

## Runs

| Run | Suite | Arms | Tasks | Output |
| --- | --- | --- | --- | --- |
| `simt-social-v5` | `v5` | 26 (default) | 1,416 | 0 missing |
| `simt-social-v4` | `v4` | 31 (default) | 1,416 | 0 missing |
| `internal-v5` | `v5` | `full-v3`, `full-v4`, `full-v5` | 876 | 0 missing |

All three runs share the same settings:
- evaluator `74399089`;
- package decisions frozen at `35bca1de` (digest `f67c66c3…`, dev:ADR-316);
- encoder `simt-embed-v1-int8`;
- seed `1366761510`;
- 1,000 bootstrap samples;
- `q = 0.05`.

Each command is `node scripts/qualify-retrieval.mjs <baseline> <out> quality` with these arguments:
- **The simt-social runs:** `--suite v5` (or `--suite v4`),
  `--corpus-repo <simt-social> --corpus-manifest <panel> --package-decisions 35bca1de`.
- **The internal run:** `--suite v5 --arms full-v3,full-v4,full-v5`, plus
  `--v3-reference docs/research/evidence/v3-reference-internal.json.gz`.

`full-v4` and `full-v4+dense` score identically in the two simt-social runs, which is a check on
their determinism across suites.

The internal panel is not a qualification. The endpoints and the cap are registered for this
panel (dev:ADR-306 ruling 1, dev:ADR-307 ruling 2).

## Gates and their power

Each row below is `full-v5` against `full-v3` on its stratum's primary endpoint. The interval is
the 95% bootstrap interval. Each power figure is the gate's power at the declared minimum effect
δ = 0.03 (dev:ADR-306 ruling 4).

| Stratum | `v3` | `v5` | Δ | 95% interval | Margin | Non-inferior power | Superior power | Non-inferior | Superior |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `identifier-masked` RR | 0.3786 | 0.4149 | +0.0363 | +0.0198 to +0.0548 | 0.030 | 1.00 | 0.80 | pass | pass |
| `lexical-heldout` RR | 0.7921 | 0.7972 | +0.0051 | −0.0090 to +0.0195 | 0.027 | 1.00 | 0.87 | pass | **fail** |
| `verbose-body` RR | 0.6495 | 0.6986 | +0.0491 | +0.0180 to +0.0800 | 0.030 | 1.00 | 0.80 | pass | pass |
| `real-composite` `minSubtaskCoverage@2048` | 0.5096 | 0.5901 | +0.0804 | +0.0488 to +0.1105 | 0.050 | 0.94 | 0.27 | pass | pass |

`full-v4` passes and fails the same gates, with the same margins and power:

| Stratum | Δ | 95% interval |
| --- | --- | --- |
| `identifier-masked` | +0.0596 | +0.0384 to +0.0829 |
| `lexical-heldout` | +0.0039 | −0.0130 to +0.0210 |
| `verbose-body` | +0.0631 | +0.0296 to +0.0962 |
| `real-composite` | +0.0681 | +0.0319 to +0.1026 |

Dense ranking moves no gate:
- `full-v5+dense` differs from `full-v5` by at most 0.0016 on any primary endpoint.
- `full-v4+dense` differs from `full-v4` by at most 0.0014.

The ledger gates count commits. A commit is a severe loss when one of its tasks loses at least
0.25 on its primary endpoint, and a severe gain when one gains at least 0.25 (dev:ADR-306 ruling 5,
dev:ADR-307):

| Arm | Severe-loss commits | Cap (3%) | Severe-gain commits | Net harm, upper 95% | Saturated rank-1 drops |
| --- | --- | --- | --- | --- | --- |
| `full-v4`, `full-v4+dense` | 69 of 425 (16.24%) | **fail** | 142 | −0.1129 (pass) | 0 (pass) |
| `full-v5`, `full-v5+dense` | 56 of 425 (13.18%) | **fail** | 118 | −0.0918 (pass) | 0 (pass) |

**`v5`'s losses are spread out.**
- **By stratum:** its 64 severe tasks split 12 `identifier-masked`, 18 `lexical-heldout`,
  19 `verbose-body` and 15 `real-composite`.
- **By channel:** in the three ranking strata, the channel that displaced the gold file is
  `bm25f` in 20 of the 49 severe tasks and `commit_walk` in 13. `commit_ir`, `directional`
  and `stem` account for 4 each, and four other channels for 1 each.
- **By pattern:** 32 of the 49 lose a gold file that `v3` ranked first, and 24 of those go
  from rank 1 to rank 2. That halves reciprocal rank, which crosses the 0.25 threshold. In 12
  of the 49, the new first result is a document under `docs/`. In the other 37,
  it is a file outside `docs/`, most often application code.
- **On net:** gains outnumber losses about two to one. The cap counts losses alone, and it is
  what fails.

The ablations do not change the verdict:
- **Leave-one-out arms:** every one fails the cap, all 13 `v5` arms (12.71% at best) and all 14
  `v4` arms. The best `v4` arm, `full-v4-no-commit-walk`, lowers the loss share only to 14.35%,
  and it loses three superiority gates.
- **Single-lever arms over `v3`:** only four clear the cap: `+anchor-pack`, `+conformal-brief`,
  `+exact-pack` and `+role-projection`. All four leave every ranking stratum unchanged and act
  only on how composites are packed. `+role-projection` gains 0.0716 on `real-composite`.

Head to head, `full-v5` against `full-v4` loses 0.0233 RR on `identifier-masked` (interval
−0.0390 to −0.0082). No other stratum differs.

## Adoption

Each mode's learned state is adopted base by base. Across the panel's 425 bases
(`adoptionRatePerMode` over the receipt):

| Mode | Calibration | CORD | Ranker | Conformal | Family weights |
| --- | --- | --- | --- | --- | --- |
| `v4` | 90 (21.2%) | 90 (21.2%) | 17 (4.0%) | 340 (80.0%) | — |
| `v5` | 13 (3.1%) | 13 (3.1%) | 82 (19.3%) | 367 (86.4%) | 1 (0.2%) |

The `v4` suite's receipt gives the same `v4` rates.

## v3 drift

`full-v3` on the internal panel matches the pinned reference:
- 780 rankings compared, none moved;
- package decisions match: commit `35bca1de`, digest `f67c66c3…`;
- the `v3 matches pinned reference` gate passes.

How the drift was found and closed:

1. RV35 found 18 of 780 rankings moved at `2b47eeff` against the reference built at `8429bb82`.
2. A bisect traced the movement to package decisions filed after the pin. Each index reads this
   repository's decisions. The first moving commit filed `simt:ADR-318`, and the indexes built
   before and after it differ by that one record.
3. RV43 froze the decisions a run indexes. At `35bca1de`, with the decisions frozen at `8429bb82`,
   the old reference was reproduced exactly: 0 of 780 moved.
4. RV44 repinned the reference at `35bca1de` with the decisions frozen there (dev:ADR-316).
5. This run is the first at RV26's evaluator. It moves nothing, so no `v3` code changed between
   the pin and `74399089`.

## On the internal panel

With the RV45 fix, `full-v5` clears 19 of 19 internal gates:
- 13 of 471 severe-loss commits (2.76%), the same count as before the fix;
- superiority on `identifier-masked` (+0.0500), `lexical-heldout` (+0.0335), `verbose-body`
  (+0.0264) and `real-composite` (+0.1319).

`full-v4` clears 16 of 19. It fails `lexical-heldout` and `real-composite` superiority and the
cap, at 3.40%.

The gap between the panels is the finding. dev:ADR-307 chose 3% after seeing the internal panel,
and said only a sealed panel could test it. On this one, both modes lose a large result on nearly
five times as many commits.

## A first attempt that produced no result

The first `v5` run on this panel stopped in its determinism check before computing any metric.
`+code-lsa` ranked `verbose-ebaac278…` differently when the task was rechecked later in the same
worker.

The cause was RV45. CodeLSA's word bridge returned different matches by full scan and by n-gram
index, and the cached model switched from one to the other after its first query. The diagnosis
read that one task's prompt and its base's model, and no outcome.

RV45 makes the two paths agree on every word, independent of any panel result
(`6e4cb4bd`). This run is the one look that dev:ADR-306 ruling 6 allows. Nothing was changed in
response to its results.

## Archive

`review-0006-rv26/` holds three files:

- **`panel-simt-social.json.gz`:** the sealed panel manifest.
- **`receipt-simt-social.json.gz`:** the `simt-social-v5` receipt, cut down to the gated arms
  (`full-v3`, `full-v4`, `full-v4+dense`, `full-v5`, `full-v5+dense`) and every base's adoption.
  Its sha256 is `c1ab3c270f5bed333703c26e02d8c0972d8a208fe5d547ca467ab9ce85576a7b`.
  `adoptionRatePerMode` gives the same rates from it as from the full receipt.
- **`gates.json.gz`:** for each of the three runs, the run's inputs, every gate with its margin and
  power, and the gated arms' primary comparisons and ledgers. For the internal run, it also
  holds the `v3` reference comparison.
