# simt undo

Rendered from the command spec by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt undo --yes` | `--yes`, `--diff`, `--dry-run` | restore the last journaled set of writes, if untouched |

Writes to the repository: `simt undo`. Each prints its plan and writes nothing without `--yes`.