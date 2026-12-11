# simt plugin

Rendered from the command spec by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt plugin <claude\|gemini\|cursor\|opencode\|qoder\|pi\|vibe>` | `--diff`, `--out`, `--yes` | generate a harness package from the same tables the hooks use |

Writes to the repository: `simt plugin`. Each prints its plan and writes nothing without `--yes`.