---
simt-affects: ["src/index/retrieval-mode.mjs"]
simt-supersedes: [{ adr: "ADR-291", ruling: 1, kind: "superseded", source: "dev", digest: "sha256:a2b2180f712454833ddb5e297875fb06f8e3ae87a9d2851b94614a31ea8804b0" }]
---
# ADR-317 — Retrieval v3 stays the default after the sealed requalification

Status: accepted · 2026-12-14 · supersedes dev:ADR-291 ruling 1

## Context

dev:ADR-291 ruling 1 kept `v3` as the default under the gates of the time:
- a 2% cap on severe tasks;
- two metrics per stratum;
- correction over every stratum.

dev:ADR-306 and dev:ADR-307 replaced those gates before this test:
- one primary endpoint per stratum;
- Benjamini–Hochberg over the four targeted strata only;
- margins sized to each stratum;
- a cap of 3% on severe-loss commits;
- a net-harm gate;
- one look at a fresh sealed panel.

On the internal panel, `full-v5` passed every gate under that contract. That was not a
qualification: dev:ADR-307 ruling 2 chose the 3% cap after seeing that panel.

RV26 ran the contract once, on a panel mined from simt-social before any arm ran on it:
- 1,416 tasks from 425 commits;
- evaluator `74399089`;
- package decisions frozen at `35bca1de`.

The evidence is in `docs/research/evidence/review-0006-rv26-requalification.md`. Against
`full-v3`:

| Arm | Gates | `lexical-heldout` RR gain (interval) | Severe-loss commits | Net harm, upper 95% |
| --- | --- | --- | --- | --- |
| `full-v4` | 9 of 11 | +0.0039 (−0.0130 to +0.0210) | 69 of 425 (16.24%) | −0.1129 |
| `full-v4+dense` | 9 of 11 | +0.0047 (−0.0118 to +0.0217) | 69 of 425 (16.24%) | −0.1129 |
| `full-v5` | 9 of 11 | +0.0051 (−0.0090 to +0.0195) | 56 of 425 (13.18%) | −0.0918 |
| `full-v5+dense` | 9 of 11 | +0.0067 (−0.0081 to +0.0214) | 56 of 425 (13.18%) | −0.0918 |

All four arms are non-inferior on every stratum. All four are superior on:
- `identifier-masked`: +0.036 to +0.060 RR;
- `verbose-body`: +0.049 to +0.063 RR;
- `real-composite`: +0.068 to +0.080 `minSubtaskCoverage@2048`.

All four fail the same two gates:
- **`lexical-heldout` superiority.** The gain is well under the 0.03 minimum effect, and the
  gate has power 0.87.
- **The severe-loss cap.** It fails by more than four times the cap. On the internal panel,
  the same arms were at 2.76% and 3.40%.

The internal panel's `full-v3` moved none of the 780 rankings pinned by dev:ADR-316.

## Ruling

1. **`v3` stays the default retrieval mode.** `retrievalMode` returns `v3` when nothing is
   configured. No `v4` or `v5` arm, with or without dense ranking, cleared the gates of
   dev:ADR-306 and dev:ADR-307 on RV26's sealed panel. This replaces the evidence of
   dev:ADR-291 ruling 1, not its outcome.

2. **The verdict closes this panel.** Under dev:ADR-306 ruling 6, these results do not change the
   gates, the endpoints or the cap after the fact. They do not retune `v4` or `v5` and then
   re-score them on this panel. A future promotion runs on another sealed panel.

## Consequences

- No consumer's retrieval changes. dev:ADR-291 ruling 2 stands as narrowed by dev:ADR-305:
  `--retrieval v4` and `--retrieval v5` remain opt-in, and so does `brief.retrieval` in
  `simt.json`.
- Both modes' gains are real on this panel, and so are their net-harm bounds. The cap is what
  stops promotion. On this panel, `v5` drops a gold file `v3` ranked first in 32 of its 49
  severe ranking losses. That is the target for the next attempt.
- `real-composite` superiority ran at power 0.27 on 285 tasks against the 1,260 it needs. A
  panel that settles that stratum needs a repository with a longer composite history.

## Rejected

- **Promote `v5` on its internal-panel pass.** Rejected: dev:ADR-307 ruling 2 says the internal
  panel cannot test the cap, and dev:ADR-306 ruling 6 makes the sealed panel the test.
- **Raise the cap to what the sealed panel shows.** Rejected: dev:ADR-306 ruling 6 forbids
  changing a gate in response to this panel's results.
