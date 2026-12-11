---
simt-affects: ["src/index/channels.mjs", "src/index/qpp.mjs", "src/index/phase-fusion.mjs", "src/index/map-v2.mjs"]
simt-supersedes: [{ adr: "ADR-264", ruling: 1, kind: "narrowed", source: "dev", digest: "sha256:21b03e9ce02d9ef16883d95678c3a700293a96e35ac7beaa1060dd11669d37e4" }]
---
# ADR-304 — Dense ranking is weighted by its own cosine confidence

Status: accepted · 2026-12-11 · narrows dev:ADR-264 ruling 1

## Context

dev:ADR-264 ruling 1 scales every channel's base weight by its QPP into `[0.25, 2.0]`. The
dense channel took a fixed base weight of 1.5 into that range. Each fuser min-max normalises a
channel's top hits, so dense's first hit scored 1.0 however flat its cosines were, and the 0.25
floor, not the curve, set its confidence. Review 0006 (RV21) simulated real cosine curves: a
disagreeing dense channel overturned a bm25f and stem lead of up to 13% on a flat curve and 16%
on a peaked one, in both `v4` and `v5` fusion.

The internal panel confirmed it: 876 tasks over 287 bases, with the dense and sparse arms ranked
on the same working tree (RV37). Against the sparse `full-v4` arm, `full-v4+dense` on `main`
moved 183 rows, 54 up and 129 down. It cleared 23 of 31 gates instead of 24 and had 25 severe
rows instead of 20.

RV21 weights dense by its cosine gap in units of the scan's own spread. Write `A` and `B` for
the offset and scale of that confidence (ruling 1). Each setting was measured on the full panel
against the sparse arm, which no setting changed:

| Setting | Rows moved | Up | Down | ΔRR | Severe | Gates |
| --- | --- | --- | --- | --- | --- | --- |
| Fixed weight 1.5, phi floor 0.25 (`main`) | 183 | 54 | 129 | −4.31 | 25 | 23/31 |
| `A = 1`, `B = 3` | 17 | 4 | 13 | −1.68 | 21 | 23/31 |
| `A = 1`, `B = 6` | 7 | 2 | 5 | −0.03 | 20 | 24/31 |
| `A = 2`, `B = 3` | 3 | 1 | 2 | −0.01 | 20 | 24/31 |
| `A = 3`, `B = 3` | 1 | 0 | 1 | −0.01 | 20 | 24/31 |

The sparse arm has 20 severe rows and clears 24 of 31 gates. At `A = 1`, raising the top-1
threshold from 0.6 to 1.01, which reverts every dense-made change of top-1, changed no row.

## Ruling

1. **Dense confidence is its top-five cosine gap in scan sigmas.**
   `c = clamp01(((cos1 − cos5) / σ − 2) / 3)`, where σ is the population standard deviation of
   every cosine the scan read, not only the accepted ones. The dense base weight is
   `c × 1.5`, times 0.4 when the lexical lead is confident (an exact anchor, or a top-1 margin of
   at least 0.30, the back-off the other semantic channels use). At `c = 0` the channel
   contributes nothing, not even stage-1 candidates. `v3` keeps the fixed weight of 1.5.

2. **Dense phi has no floor and a ceiling of 1.0, in both fusers.** This narrows dev:ADR-264
   ruling 1 for the embedding channel only. Every other channel keeps `[0.25, 2.0]`, under its
   own `maxPhi` where one is set.

3. **Only the dense top 20 enter fusion.** Ranks 21 to 80 feed the stage-1 pool and nothing
   else.

4. **Dense alone does not overturn the sparse top-1 below `c = 0.6`.** When fusing without
   dense would give a different top-1, that file keeps the lead.

## Consequences

- On the internal panel, `+dense` now matches the sparse arm's severe count and gates, and moves
  three rows. Dense is harmless there, but no setting showed it adding a gain with the bundled
  encoder.
- Rulings 3 and 4 decided no row of the internal panel. They bound cases the panel does not hold.
  The guard costs one more fusion per query that uses dense.
- Qualification has no `v5` dense arm, so the `v5` dense path under rulings 1 and 2 is
  unmeasured.
- The constants were fitted on the internal panel alone and have not been confirmed on another.
- `v3` is unchanged: its retrieval freeze test passes as before.

## Rejected

- **`A = 1`, the first estimate.** Rejected: it moved 17 rows, 13 of them down, and left 21
  severe rows.
- **Turning dense off in `v4`.** Rejected: on this panel it scores the same as `A = 2`, but it
  would remove the route by which a sharper encoder could show a gain. The gate admits only
  curves that clear two scan sigmas.
