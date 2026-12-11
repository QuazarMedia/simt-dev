# simt workspace

Rendered from the command spec by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt workspace compare` | `--learn`, `--concurrency` | the adoption and drift matrix across every sibling repository |
| `simt workspace install --yes` | `--yes`, `--diff` | carry those rules once per reader, at user level |
| `simt workspace share` | `--yes`, `--diff` | what repeated rules in a workspace cost to carry, and where they would go |
| `simt workspace upgrade --yes` | `--yes`, `--all`, `--diff`, `--workspace`, `--dry-run` | replace this installation with the pinned release |

Writes to the repository: `simt workspace install`, `simt workspace share`, `simt workspace upgrade`. Each prints its plan and writes nothing without `--yes`.