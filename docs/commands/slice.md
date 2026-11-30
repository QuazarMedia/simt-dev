# simt slice

Rendered from the command spec by `simt docs commands --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt slice abandon <id> [--doc <name>] --yes` | `--yes`, `--doc`, `--session`, `--test`, `--type` | remove a slice worktree, delete its branch, and return the row |
| `simt slice finish <id> [--doc <name>] [--strategy merge\|squash\|ff-only\|branch] [--review] [--state <name>] [--message <text>] --yes` | `--yes`, `--dry-run`, `--doc`, `--strategy`, `--review`, `--state`, `--message`, `--session`, `--test`, `--type` | run the gates, commit or land the slice, record it, merge it and remove its worktree |
| `simt slice start <id> [--doc <name>] [--base <ref>] [--ttl <seconds>] [--reopen] [--force] --yes  \|  -- "<text>"` | `--yes`, `--dry-run`, `--id`, `--doc`, `--base`, `--ttl`, `--reopen`, `--force`, `--session`, `--test`, `--type` | give a slice its worktree, branch and brief; -- starts one from a prompt, no row |

Writes to the repository: `simt slice abandon`, `simt slice finish`, `simt slice start`. Each prints its plan and writes nothing without `--yes`.