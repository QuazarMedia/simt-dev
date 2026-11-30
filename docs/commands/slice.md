# simt slice

Rendered from the command spec by `simt docs commands --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt slice abandon <id> [--doc <name>] [--force] --yes` | `--yes`, `--doc`, `--force`, `--session`, `--test`, `--type` | remove a slice worktree, delete its branch, and return the row |
| `simt slice block <id> --reason "<text>" [--doc <name>] [--force] --yes` | `--yes`, `--dry-run`, `--reason`, `--doc`, `--force`, `--session` | mark a slice blocked with a reason and optionally release its lease |
| `simt slice brief <id> [--refresh] [--budget <n>] [--doc <name>]` | `--refresh`, `--budget`, `--doc`, `--index` | read or rebuild a section-aware slice brief bounded by briefBudget |
| `simt slice finish <id> [--doc <name>] [--strategy merge\|squash\|ff-only\|branch] [--review] [--state <name>] [--message <text>] --yes` | `--yes`, `--dry-run`, `--doc`, `--strategy`, `--review`, `--state`, `--message`, `--session`, `--test`, `--type` | run the gates, commit or land the slice, record it, merge it and remove its worktree |
| `simt slice gc [--dry-run] --yes` | `--yes`, `--dry-run` | preview and prune orphaned worktrees, stale admin entries, dangling briefs, and expired leases |
| `simt slice start <id> [--doc <name>] [--base <ref>] [--ttl <seconds>] [--reopen] [--force] --yes  \|  -- "<text>"` | `--yes`, `--dry-run`, `--id`, `--doc`, `--base`, `--ttl`, `--reopen`, `--force`, `--budget`, `--index`, `--session`, `--test`, `--type` | give a slice its worktree, branch and brief; -- starts one from a prompt, no row |
| `simt slice status [<id>] [--doc <name>]` | `--doc` | inspect active slices, worktrees, leases, briefs, and lifecycle anomalies |

Writes to the repository: `simt slice abandon`, `simt slice block`, `simt slice finish`, `simt slice gc`, `simt slice start`. Each prints its plan and writes nothing without `--yes`.