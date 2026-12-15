---
simt-affects: ["src/hooks/lifecycle.mjs", "src/hooks/profiles.mjs", "src/hooks/dispatcher.mjs", "src/hooks/phases.mjs", "src/hooks/task.mjs", "src/hooks/runner.mjs", "src/hooks/argv-template.mjs", "src/manifest/schema.mjs", "src/manifest/runtime.mjs", "src/commands/plan.mjs", "src/commands/slice-start.mjs", "src/commands/slice-finish.mjs", "src/commands/slice-abandon.mjs", "src/commands/slice-shared.mjs", "src/commands/hooks.mjs", "src/commands/hooks-status.mjs"]
simt-supersedes: []
---

# ADR-336 — Lifecycle events are gate events, and a pre hook's exit status is the answer

Status: accepted · 2026-12-15

## Context

A repository often wants its own steps around the work `simt` does. Examples are checking that
a ticket is open before a slice starts, installing dependencies in a fresh slice worktree,
syncing a board when a plan is archived, and posting a note when a row is marked done. It had
nowhere to declare them. So they were done by hand, or by a wrapper script that the next agent
did not know about.

The tool already has a system that runs repository commands around an event: the gate
dispatcher. It runs `gates.preCommit` and `gates.prePush`, resolves names through
`gates.commands` and the central gates, and has cwd, timeouts, a report and an evidence ledger.
A second hook system beside it would give the same question two answers about which command
runs, where, for how long and with what result.

## Rulings

1. **A lifecycle event is a gate event.** Each command that changes a slice or a tracker row
   raises a `pre-` and a `post-` event, named from the action id it already records as a
   transition event:

   | Action | Events | `gates` keys |
   | --- | --- | --- |
   | `slice.start` | `pre-slice-start`, `post-slice-start` | `preSliceStart`, `postSliceStart` |
   | `slice.finish` | `pre-slice-finish`, `post-slice-finish` | `preSliceFinish`, `postSliceFinish` |
   | `slice.abandon` | `pre-slice-abandon`, `post-slice-abandon` | `preSliceAbandon`, `postSliceAbandon` |
   | `plan.new` | `pre-plan-new`, `post-plan-new` | `prePlanNew`, `postPlanNew` |
   | `plan.add` | `pre-plan-add`, `post-plan-add` | `prePlanAdd`, `postPlanAdd` |
   | `plan.done` | `pre-plan-done`, `post-plan-done` | `prePlanDone`, `postPlanDone` |
   | `plan.archive` | `pre-plan-archive`, `post-plan-archive` | `prePlanArchive`, `postPlanArchive` |

   A key holds an ordered list of names, exactly as `gates.preCommit` does. A name resolves the
   way the dispatcher resolves any gate name: first a `gates.commands` entry, then a central
   gate. `gates.cwd`, `gates.timeout` and a command's own `cwd` and `timeout` apply unchanged.
   A hook that names a gate such as `test` is a gate run and is recorded like one (ADR-311).

2. **The exit status is the answer, and there is no third state.** On a `pre-` event the
   commands run in declared order, one at a time. The first failure stops the action before it
   changes anything; the commands after it do not run; the command exits 1 with the gate report
   as its reason. A timeout, a command that cannot start, or a name that does not resolve is a
   failure, so a pre hook that cannot run also stops the action.

3. **A `post-` hook never undoes the action.** Every command declared for the event runs, in
   order. When one fails, the action stays done, the command reports it as done, exits 1 and
   names the rerun: `simt hooks run <event> --slice <id>` or `--plan <doc>`. A repository that
   wants an advisory step writes a command that exits 0.

4. **Every hook sees the action's arguments three ways.** A context field `a.b` is available as:
   - the placeholder `{a.b}` in the command;
   - the environment variable `SIMT_HOOK_A_B`;
   - an entry in one JSON file named by `SIMT_HOOK_CONTEXT`, with schema
     `simt.hook-context/1`, which also carries the action's result on a `post-` event and is
     deleted when the hook exits.

   Every event defines `event`, `phase`, `action`, `root` and `repo`. Slice events add the
   `slice.*` fields (id, key, title, kind, doc, lane, tier, wave, branch, worktree, base, from,
   to, and the fields each action adds). Plan events add `plan.*`, and `plan add` and
   `plan done` also add the `slice.*` fields of the row they write. A field that is null for
   this run expands to an empty token and leaves its variable unset. A placeholder the event
   does not define is a manifest finding, never a silent empty string.

5. **A placeholder never reaches a shell.** A command that uses a context placeholder is split
   into argv tokens by the same tokenizer `{files}` uses. It is refused when it contains a
   shell operator, and each value is substituted as exactly one token. A title holding
   `; rm -rf ~` is one argument.

6. **Each event has a base directory, and `post-slice-start` runs in the new worktree.**
   - `pre-slice-start` runs in the main checkout.
   - `post-slice-start` runs in the worktree it created.
   - `pre-slice-finish` and `pre-slice-abandon` run in the slice worktree, or in the main
     checkout when there is none.
   - `post-slice-finish`, `post-slice-abandon` and every plan event run in the main checkout.

   A declared `cwd` resolves against the base directory and is held to the repository's
   containment check (ADR-205).

7. **Prepare, pre, apply, event, post.**
   - A hooked command resolves everything it needs first.
   - It then runs the `pre-` event with the prepared context.
   - It applies exactly what it prepared, or refuses when the target changed in between. It
     never renumbers or retargets silently.
   - It records its transition event, then runs the `post-` event with the applied result.

   `pre-slice-finish` runs before the staged set is read, so a file a pre hook stages is
   committed.

8. **Hooks fire only from the command that was run.** The slice commands write their tracker
   rows through the same operation `plan done` uses. That internal write raises the slice
   event, not `pre-plan-done` or `post-plan-done`.

9. **The preview is the consent, and there is no bypass.** Without `--yes`, or with
   `--dry-run`, no hook runs; the preview lists each declared event and its commands, and
   `--json` carries them under `hooks.declared`. Hooks never run from the read-only MCP
   surface. There is no flag that skips them, for the same reason there is no `--no-verify`
   (ADR-001): a hook is removed by editing `simt.json`, which is reviewable.

10. **An event cannot raise itself.** `SIMT_HOOK_STACK` carries the events in flight. A command
    started from inside a hook that would raise an event already on the stack is refused, with
    the stack as its reason. Different events may nest. `SIMT_ALLOW` is stripped from the
    hook's environment, as it is from every gate's.

## Consequences

- A repository declares its own steps around slice and plan work in the file it already
  reviews, with the commands it already declares for its gates.
- An agent that hits a refusing pre hook gets a gate report and a non-zero exit. The fix is
  the cause the report names, never a way around it.
- `simt hooks status` lists the lifecycle events beside `pre-commit` and `pre-push`, and
  `simt hooks run <event>` reruns one by hand.
- Adding a hooked action is one row in the event table and one call site in its command.
