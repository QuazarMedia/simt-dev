---
simt-affects: ["packages/bench/src/retrieval-ablation.mjs"]
simt-supersedes: [{ adr: "ADR-306", ruling: 5, kind: "narrowed", source: "dev", digest: "sha256:010881bb2ccb0dfe91c5d7f5c460f71b31d251795b44f0465b2634b4af0093c5" }]
---
# ADR-307 — The severe-loss cap is 3% of commits

Status: accepted · 2026-12-12 · narrows dev:ADR-306 ruling 5

## Context

dev:ADR-273 capped severe losses at 2% of tasks. dev:ADR-306 ruling 5 kept the 2% and changed
what it counts to commits. It also added a net-harm gate, which nets severe-loss commits
against severe-gain commits. Changing the unit alone made the cap stricter. One commit is
scored in up to four strata, and the panel's denominator shrinks from 876 tasks to 471 units
faster than the count of severe losses falls. On the internal panel at `c1b6636c`:

| Arm | Severe tasks | Share of tasks | Severe-loss commits | Share of commits | Ratio |
| --- | --- | --- | --- | --- | --- |
| `full-v4` | 20 of 876 | 2.28% | 16 of 471 | 3.40% | 1.49 |
| `full-v5` | 18 of 876 | 2.05% | 13 of 471 | 2.76% | 1.35 |

So a 2% share of tasks corresponds to about 2.7–3.0% of commits. No one decided to tighten
the cap; it came from the change of unit.

## Ruling

1. **Severe-loss commits are at most 3% of units.** This replaces the 2% in dev:ADR-306
   ruling 5. It restores the strictness the 2%-of-tasks cap had, at the upper end of the
   measured ratio. The rest of that ruling stands: the unit, the definitions of a severe loss
   and a severe gain, and the net-harm gate.

2. **The figure was chosen after the internal panel had been seen.** At 3%, `full-v5` passes
   here (2.76%) and `full-v4` does not (3.40%). The internal panel therefore cannot test this
   cap. RV26's fresh sealed panel, run once under dev:ADR-306 ruling 6, is the first result
   that can.

## Consequences

- On the internal panel at `c1b6636c`, `full-v5` passes every gate the harness runs. That is
  not a qualification: the endpoints and this cap are registered for RV26's panel.
- `full-v4` still fails the cap and two superiority gates.

## Rejected

- **Keep 2% of commits.** That is a tightening no one decided, and it came from a change of
  unit.
- **Count the cap per task again.** The point of dev:ADR-306 ruling 5 was to stop counting a
  commit once per stratum.
