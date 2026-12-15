# simt hooks

Rendered from the command spec by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt hooks install --yes` | `--yes`, `--agent`, `--diff`, `--dry-run` | install the shared dispatcher; --agent writes each harness hooks file |
| `simt hooks run <git-event\|lifecycle-event> [--slice <id> \| --plan <document>]` | `--yes`, `--diff`, `--dry-run`, `--agent`, `--profile`, `--fail-fast`, `--slice`, `--plan` | run one event's gates now: a git event as git would, or a slice or plan lifecycle event |
| `simt hooks status` | `--agent`, `--diff`, `--dry-run` | what each git event routes to; --agent reports each harness instead |
| `simt hooks timing [--run]` | `--run` | summarise gate timings, skip hits, parallel speedup, and optimization tips |

Writes to the repository: `simt hooks install`, `simt hooks run`. Each prints its plan and writes nothing without `--yes`.