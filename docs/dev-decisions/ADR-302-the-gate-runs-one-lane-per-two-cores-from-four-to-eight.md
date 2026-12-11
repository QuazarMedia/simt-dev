---
simt-affects: ["scripts/run-tests.mjs"]
simt-supersedes: [{ adr: "ADR-259", ruling: 2, kind: "narrowed", source: "dev", digest: "sha256:8fc6196239f6746ac687740ab5c7a0b5bf25adf873105c3b8096f7dc46aa2ce0" }]
---
# ADR-302 — the gate runs one lane per two cores, from four to eight

Status: accepted · 2026-12-11 · narrows dev:ADR-259 ruling 2

## Context

dev:ADR-259 ruling 2 fixed the gate view at four lanes, because the unit files inside it
carried wall-clock bars calibrated under a four-way load. Four lanes keep about 4.6 cores
busy: on a 16-core workstation the gate took 162.9 s for 3,626 tests, with user and system
time of 750 s, while most of the machine idled. The same tree at eight lanes took 98.6 s,
from a checkout with no siblings, and kept 8.6 cores busy. A lane costs a little more than
one core, because a test that spawns the CLI runs beside it.

That eight-lane run passed only on the runner's one retry. `test/watch-fs.test.mjs` lost a
directory event, and the loss was not slowness: the event never arrived within 60 s, and
it reproduces with plain `fs.watch` and no simt code. On macOS a non-recursive watch rides
one FSEvents stream per process, rebuilt whenever a watch is added or closed, and an event
that lands during the rebuild is dropped. The per-dir test forced that engine onto macOS
and depended on such events. It now waits for each watch to prove it is live before the
change it must see, and moves its nested tree in and out whole, so its verdict no longer
depends on load. Looped 207 times beside two eight-lane gates, it did not fail once, and
its slowest wait was 110 ms. With it, the gate ran at eight lanes in 100.9 s from a
checkout with no siblings: 3,626 tests, none failed, and no file needed the retry.

The CI runners are not that workstation. `simt-dev-check` runs `npm test` on
`ubuntu-latest` and `macos-latest`, which have four and three cores; four lanes already
fill them, and eight would double the load every wall-clock bar in the gate sees there.

## Ruling

1. **The gate view runs one lane per two available cores, never fewer than four and never
   more than eight.** `scripts/run-tests.mjs` reads `os.availableParallelism()`. Four is
   the floor because it is the load the bars were calibrated under and what the CI runners
   get today; eight is the ceiling because it is the highest load the gate has been
   measured green at with no retry. Half the cores, because a lane keeps more than one core
   busy and the rest of the machine stays the operator's. This narrows dev:ADR-259 ruling 2
   in the lane count only: the gate keeps its name, its view and its script, and the
   `unit`, `integration` and `all` views keep the counts they had.

2. **A lane count may change the wall time, never the verdict.** A test that passes at four
   lanes and fails at eight has a result that depends on load, and that is the test's
   defect to fix, not a reason to lower the count. The runner's one retry stays a guard
   against Node's pending-promise false positive, not a tolerance for load: a run that
   needed it is not evidence for a higher ceiling.

## Consequences

- A machine with 16 or more cores runs the gate at eight lanes; one with 8 or fewer, and
  both CI runners, at four as before; between them, one lane per two cores.
- The runner's comment that called for a fixed count, "not the host CPU count", is
  replaced by this ruling: the count follows the host, and ruling 2 keeps the verdict from
  following it.

## Rejected

- **A fixed eight.** Rejected: on the three- and four-core CI runners it doubles the load
  against bars calibrated at four, which is the contention failure dev:ADR-259 was written
  to stop.
- **Keep a fixed four.** Rejected: it leaves most of a workstation idle on every push and
  costs about a minute a gate on the machine measured, for no verdict the extra lanes
  change.
- **One lane per core.** Rejected: nothing above eight lanes has been measured, and a host
  with more cores would load its bars past anything the suite has been shown to hold.
