---
simt-affects: ["src/index/overlay.mjs", "src/index/store.mjs", "src/index/live.mjs", "src/index/governance-store.mjs", "test/index-live-overlay.test.mjs"]
simt-supersedes: [{ adr: "ADR-201", ruling: 1, kind: "narrowed" }]
---

# ADR-339 — The index holds only paths a live read may see

Status: accepted · 2026-12-22

## Context

ADR-089 ruling 2 takes the paths of the index from `git ls-files -s`, and the build stored
every one of them. The reader that answers without a built index refuses some: `.git`,
`node_modules`, `.env` files, and everything under `.simt/` outside `.simt/docs/`
(ADR-304). The same `simt brief` therefore gave two answers. On a cold index a committed
`.simt/local/` file was absent; after `simt index` it could rank first, and the text of a
committed `.env` file was in the search table.

## Rulings

1. **One filter decides what the index may hold.** The build and
   the live reader ask the same function, so a tracked path the live reader refuses gets no
   row, no search text, no edge and no vector.
2. **Freshness still covers the whole listing (narrows ADR-201 ruling 1).** A build now
   stamps the tree it listed, not only the files it read. The `tree` stamp is the digest of
   `git ls-files -s` before the filter, which is what every freshness check compares.
3. **An existing index is corrected by its next build, not discarded.** The refused rows are
   removed and the rows that stay are kept, with their vectors.

## Consequences

- An index built by an earlier version keeps the refused rows until `simt index` runs.
- Committed vendored packages under `node_modules` are no longer found through the index.
- Leaving `.env` files out of the index does not make committing one safe: its content is
  still in git history.
