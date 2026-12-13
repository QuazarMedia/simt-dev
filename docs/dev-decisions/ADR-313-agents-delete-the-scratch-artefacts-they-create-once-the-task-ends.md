---
simt-affects: ["scripts/qualify-cache-prune.mjs", "scripts/qualify-retrieval.mjs", "AGENTS.md"]
simt-supersedes: []
---
# ADR-313 — Agents delete the scratch artefacts they create once the task ends

Status: accepted · 2026-12-13

## Context

Work in this repository leaves large artefacts outside the tracked tree:

- **Panel builds.** A cold rebuild of the qualification panel (`scripts/qualify-retrieval.mjs`)
  writes about 25 GB of per-base indexes into its cache.
- **Benchmarks.** These leave copied indexes and result files behind.
- **Scratch clones.** These hold trees that agents build an index in.

During review 0006 an agent passed `--cache-keep 20`, and the cache grew to 171 GB across 18
builds, most of them for code versions that no longer existed. The disk filled. A panel
rebuild then failed partway through indexing with `ENOSPC`, and no command could run until a
person freed the space by hand. 147 GB of that cache was stale, and nothing read it again.

## Ruling

1. **Delete what you created once the task that needed it ends.** A task ends when its slice
   lands, is dropped, or is closed without a change.
   - **What this covers:** scratch clones, indexes built for a check, panel caches and panel
     output, benchmark results, copied databases.
   - **What you keep:** only what an open task still reads, such as the baseline the next
     comparison runs against, or a running job's own files.
2. **Run long-lived caches bounded.**
   - **The panel cache:** run it at its default of `--cache-keep 2` (`DEFAULT_CACHE_KEEP` in
     `scripts/qualify-cache-prune.mjs`). Do not raise the default for convenience.
   - **A cache build no open task reads is stale:** delete it once no job is writing beside it,
     not when the bound happens to prune it.
3. **Check free space before a job that writes gigabytes.** Run `df -h` on the volume it writes
   to. Do not start the job unless at least twice its expected size is free: about 50 GB for a
   cold panel rebuild.
4. **Delete only your own artefacts.** Anything another session or the user created is
   reported, with its path and size, and left for its owner to remove.
5. **Say what you cleaned.** When a task ends, report what was deleted, what was kept, and why
   each kept item is still needed.

## Consequences

- An agent that ends a slice also ends its scratch state, so the next task starts with the space
  the last one found.
- Results that matter outlive their artefacts because they are written down first: in the
  review's Outcome, in a commit's Evidence, or in a decision record.
- A comparison that needs an older run must keep that run's summary files, not its indexes.
  The qualification output's `quality.json`, `receipt.json.gz` and `corpus-manifest.json` are a
  few megabytes; its worker indexes are gigabytes.

## Rejected

- **Rely on `--cache-keep` alone.** The bound counts builds, not bytes, and anyone can pass a
  larger value; it was a pass of 20 that filled the disk. It also never prunes outputs, clones or
  benchmark files.
- **Clean up only when space runs out.** By then a running job has already failed partway
  through, and the session cannot run the commands that would free the space.
- **Delete anything stale under the scratch or `.simt/local` directories.** Those hold other
  sessions' and the user's work. An agent cannot tell which of them is still needed, so it
  removes only what it made.
