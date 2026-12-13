---
simt-affects: ["src/ledger/index.mjs", "src/hooks/precommit-skip.mjs", "src/hooks/task.mjs", "src/commands/slice-finish.mjs", "test/ledger.test.mjs", "test/hooks-dispatcher.test.mjs", "test/hooks.test.mjs"]
simt-supersedes: []
---

# ADR-324 — A pre-commit skip for a working-tree gate needs a pass from that working tree

Status: accepted · 2026-12-13

## Context

ADR-281 ruled that a non-mutating pre-commit gate already proven green on the exact
`(gate, indexTree, toolchainIdentity, gateConfigDigest)` is skipped with a cited receipt. The
identity names the staged tree. But a script gate (`lint`, `test`, `typecheck`) and a declared
command run in the working tree, not in the index, and the working tree can differ from the
index in files nobody staged.

That gap lets a skip stand on a pass earned somewhere else. Stage an edit, fix a defect only in
the working tree and leave the fix unstaged: the gate runs there and passes, and the ledger
records the staged tree. Revert the fix and the working tree is again exactly the staged tree,
which fails; the recorded pass still matches the staged tree, the hook prints `SKIPPED`, and the
commit lands content that fails the gate in a fresh checkout. The ledger already records both
`worktreeTree` and `indexTree` for every run; the match used only one of them.

## Rulings

1. **A gate that reads only the staged bytes keeps ADR-281's identity.** The secret scan reads
   the staged diff, and a declared command with `staged: true` is handed the staged files and is
   refused when they have unstaged changes. What sits unstaged beside them cannot change their
   answer, so `(gate, indexTree, toolchainIdentity, gateConfigDigest)` stays the whole identity.
2. **Any other gate is skipped only on a pass from the working tree it would run in now.** A
   recorded pass counts when its `worktreeTree` equals the current working tree and its
   `indexTree` equals the current staged tree, or when the working tree is itself the staged
   tree (the case of a run recorded before anything was staged, such as a watch run). A working
   tree that cannot be named is a working tree no pass can be matched to, so the gate runs.
3. **The latest run on that pair of trees decides.** A later failure of the gate on the same
   working tree and staged tree re-opens the claim; a failure on a different working tree says
   nothing about this one. A line that does not record its working tree never matches a gate
   that runs in the working tree.
4. **`slice finish` and the hook apply the same rule.** Both partition gates through
   `splitPreCommitGates`, and the re-check `slice finish` makes after it commits asks the same
   question about the tree it now has.

## Consequences

- A gate that skipped before now runs whenever its working tree differs from the one the pass
  was recorded in: after an unstaged edit, after reverting one, and after the gate itself left
  an unignored file behind. A gate that appends to an unignored file on every run therefore
  never skips; its output belongs in `.gitignore`, as it does for the commit it would
  otherwise stage.
- A clean tree still skips. So does a watch run recorded on the tree that is then staged
  unchanged.
- The ledger lines are unchanged. A line written without `worktreeTree` never matches a gate
  that runs in the working tree, so the first commit after upgrading runs those gates once.
- The skip receipt for such a gate reads `already passed on staged tree <id> and this working
  tree at <time> (ledger)`; the one for a staged-only gate is unchanged.
- ADR-281's third ruling is narrowed to the identity above. Its other rulings stand. Pre-push
  skips are not affected: they match the tree the gate executed in (ADR-120).

## Rejected

- **Match the staged tree alone whenever the working tree equals the staged tree now.** That is
  the failing sequence: reverting the unstaged fix makes the working tree equal the staged tree,
  and the pass that excuses the run was earned on the fixed tree.
- **Run script and command gates against a checkout of the index.** It validates the commit
  rather than the working tree, which is the better contract, but it changes what the gate runs
  on and what it costs, and it needs its own record.
- **Record the working tree after the run instead of before.** A gate that writes into the tree
  would then name a tree it did not read.
- **Edit ADR-281.** Its other rulings stand; one is narrowed, and a ruling is amended by a
  record that says so.
