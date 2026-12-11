# simt conf

Rendered from the command spec by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt conf show [key]` | — | show typed decision and plan settings, origins and resolved sources |
| `simt conf set <key> <value> [--yes]` | `--yes`, `--diff`, `--dry-run` | set one typed decision or plan setting, previewed before it writes |
| `simt conf unset <key> [--yes]` | `--yes`, `--diff`, `--dry-run` | remove one typed decision or plan setting, previewed before it writes |
| `simt conf lint` | — | validate decision and plan configuration and source containment |

Writes to the repository: `simt conf set`, `simt conf unset`. Each prints its plan and writes nothing without `--yes`.