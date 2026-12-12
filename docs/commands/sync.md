# simt sync

Rendered from the command spec by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt sync --yes` | `--yes`, `--baselines`, `--check`, `--diff`, `--dry-run`, `--surfaces`, `--explain` | re-render the generated regions from the rule content, and the decision index from the records |

Writes to the repository: `simt sync`. Each prints its plan and writes nothing without `--yes`.