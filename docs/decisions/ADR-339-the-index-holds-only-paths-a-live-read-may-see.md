---
simt-affects: ["src/index/overlay.mjs", "src/index/store.mjs", "src/index/live.mjs", "src/index/governance-store.mjs", "test/index-live-overlay.test.mjs"]
simt-supersedes: [{ adr: "ADR-201", ruling: 1, kind: "narrowed" }]
---

# ADR-339 — The index holds only paths a live read may see

Status: accepted · 2026-12-22

## Context

Commands such as `simt brief` read the repository in two ways: from the index that
`simt index` built, or straight from the working tree when there is no index. The second
reading, the live read, refuses some tracked paths. The build refused none: it stored every
path `git ls-files -s` listed.

The same `simt brief` therefore gave two answers. Without an index, a committed
`.simt/local/` file was absent; after `simt index` it could rank first. The text of a
committed `.env` file was also in the index's search table.

## Rulings

1. **The build and the live read apply one filter.** A tracked path is left out of the index,
   with no row, search text, edge or vector, when it is:
   - anything under a `node_modules` or `.git` directory, at any depth;
   - a file or directory named `.env` or `.env.<anything>`, which includes `.env.example`;
   - anything under a `.simt/` directory, except the documents in `.simt/docs/` (ADR-304).
2. **Freshness still covers every tracked path (narrows ADR-201 ruling 1).** The `tree` stamp
   is the digest of the whole `git ls-files -s` listing, taken before the filter. It records
   what the build listed, which is now more than what it read. A change to a refused file
   therefore still makes the index stale.
3. **An existing index is corrected by its next build.** The filter alone does not discard an
   index: the build removes the refused rows and keeps the others, with their vectors. The
   exception is a repository where a refused path held a package manifest, such as a committed
   `node_modules/<name>/package.json`. Its package layout changes, so the build re-extracts
   every file (ADR-201 ruling 2) and the vectors are gone until `simt index --embed` runs.

## Consequences

- An index built by an earlier version keeps the refused rows until `simt index` runs.
- Committed packages under `node_modules`, and templates such as `.env.example`, are not
  found through the index.
- Leaving `.env` files out of the index does not make committing one safe. Its content is
  still in git history, so a secret in it still has to be replaced.
