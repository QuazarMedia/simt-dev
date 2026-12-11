# simt init

Rendered from the command spec by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt init [path]` | `--yes`, `--accept-conflicts`, `--backup`, `--baselines`, `--ci`, `--diff`, `--follow-source`, `--harness`, `--agents`, `--surfaces` | adopt this repository: manifest, region, agents, agent-hooks; git hooks install separately |

Writes to the repository: `simt init`. Each prints its plan and writes nothing without `--yes`.