# simt conf

Rendered from the command spec by `simt docs commands --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt conf show [key]` | — | show a typed setting, its origin and the decision sources it resolves |
| `simt conf set <key> <value> [--yes]` | `--yes`, `--diff`, `--dry-run` | set one typed decision setting, previewed before it writes |
| `simt conf unset <key> [--yes]` | `--yes`, `--diff`, `--dry-run` | remove one typed decision setting, previewed before it writes |
| `simt conf lint` | — | validate decision configuration and canonical source containment |

Writes to the repository: `simt conf set`, `simt conf unset`. Each prints its plan and writes nothing without `--yes`.