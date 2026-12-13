---
simt-affects: ["src/projection/lock.mjs", "src/projection/lock-file.mjs", "src/kernel/variants.mjs", "src/commands/sync.mjs", "src/explain.mjs", "src/resolve/fingerprint.mjs", "test/lock.test.mjs", "test/context.test.mjs", "test/surfaces.test.mjs"]
simt-supersedes: []
---

# ADR-325 — A lock that cannot be used is a finding of every check

Status: accepted · 2026-12-13

## Context

ADR-086 made the lock the record a frozen check compares, and named `lock-unreadable` for a
lock `--frozen` could not verify. That finding existed only under `--frozen`, and it missed
most of what a damaged lock looks like. On a repository whose `simt.lock.json` was:

- a directory, or a file the process may not open: a plain `check` and a `--frozen` one both
  printed `ERROR 1 EISDIR ...` (or `EACCES`) with the remedy `run: simt --help`, because
  the variant fold read the file and let the `fs` error escape;
- `null`: a plain `check` was green, and `--frozen` reported `Cannot read properties of null
  (reading 'version')`, the engine's own `TypeError` standing in for a message;
- invalid JSON, an array, a number, a string or an object with no digests: a plain `check` was
  green;
- `{"version": 2, ...}`: read as a lock this build could judge, against a comment saying a
  version it does not know is a lock it cannot, and `--frozen` then reported `lock-stale`.

Damage that only `--frozen` reports leaves every repository that does not pass the flag green
over a file the tool cannot read, and the gate's verdict is then a function of a flag.

## Rulings

1. **A lock that exists and cannot be used is `lock-unreadable` in every `check`.** The shapes
   are a path that is a directory or cannot be opened, text that is not JSON, JSON that is not
   an object, an object without string `inputs` and `outputs` or with `variants` that is not
   an object, a `version` that is not an integer of at least 1, and a `version` above the one
   this build writes. The finding is blocking: it is not in `CHECK_NON_BLOCKING`, so `ok` is
   false and the exit code is the gate failure, in text and in `--json`. `--frozen` reports the
   same finding, once, and no `lock-stale` for it.
2. **The finding names the file and the reason, and its remedy is a command.** `file` is the
   name that was read, which is the legacy name when only that exists. `detail` begins with that
   name and says what is wrong with it (`simt.lock.json is a directory, not a file`,
   `... must hold a JSON object, found null`, `... is version 2, and this build reads up to
   version 1`). A document that reads but is wrong is rewritten by `run: simt sync --yes`. A
   path `sync` cannot write over is removed first: `run: rm -r simt.lock.json && simt sync --yes`
   for a directory, `run: rm -f simt.lock.json && simt sync --yes` for a file that will not
   open. The lock is generated, so replacing it loses nothing the next `sync` does not write.
3. **An absent lock is not damage.** A repository that never locked has no lock to be wrong
   about; a plain `check` reports nothing and `--frozen` reports `lock-absent`, as before.
4. **The variant fold treats damage as no winners and does not throw.** `readLockedVariants`
   already returned `{}` for text that did not parse; a read that fails is the same state. The
   finding above is how the damage is reported, so the fold has nothing to add and every
   command that renders a region keeps working long enough to say so.

## Consequences

- A repository whose lock was silently ignored by a plain `check` (invalid JSON, a non-object,
  `{}`, version 2) now fails the gate until `simt sync --yes` rewrites it. A repository
  with a good lock, or none, sees no change.
- `explain lock-unreadable` is rewritten: it no longer says the finding is a `--frozen` one.
- One `check` reads the repository's tracked files once. The fingerprint is taken through the
  run's context at every site that took its own (the region, the rule bodies, the toolchain
  and Dependabot plans, the hook state, the lock digest), where it had been six listings for a
  plain check and ten when hooks are installed. `fingerprint(root, { ctx })` answers from the
  context when given one and is otherwise unchanged. This changes no output.
- `SYNC_NON_BLOCKING` is deleted. Nothing read it but the test that pinned it; `sync` never
  consulted a non-blocking set, and the comment above it described what `sync` refuses when it
  refuses nothing by that rule. ADR-051's consequence that both sets are exported and asserted
  is narrowed to `CHECK_NON_BLOCKING`: the set the gate reads, and the relation to a writer's
  set that no longer exists. Its rulings are untouched, including that `sync` carries on past
  a misaimed pointer and `check` blocks.
- `sync --yes` itself still fails on a lock that is a directory or cannot be read, and the
  remedy removes it first for that reason. Reporting it from `sync` is not settled here.

## Rejected

- **Make `--frozen` the only reporter and fix its message.** The gate's verdict would stay a
  function of a flag, and a plain `check` would stay green over a lock nothing can read.
- **Report each shape under its own id.** The reader's question is the same, what to do with
  the file, and the remedy is `sync --yes` for all but two, which the remedy text already
  separates. One id keeps `explain` and the findings list stable.
- **Let `readLockText` return the failure instead of throwing.** Its callers read `text: null`
  as absence, so a directory would be planned as a lock to create and fail at the write.
- **Edit ADR-051 and ADR-086.** Their rulings stand; one consequence of the first is narrowed
  and the scope of the second widened, and a ruling is amended by a record that says so.
