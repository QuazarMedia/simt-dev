# simt decide

Rendered from the command spec by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt decide lint` | `--check`, `--diff` | check every decision record for the structure a supersession needs |
| `simt decide new "<title>" [--source <id>] --yes` | `--yes`, `--check`, `--diff`, `--dry-run`, `--paths`, `--source`, `--supersedes`, `--task` | scaffold a numbered decision record with its frontmatter, and keep the decision index current |

Writes to the repository: `simt decide new`. Each prints its plan and writes nothing without `--yes`.