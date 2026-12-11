# simt watch

Rendered from the command spec by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt watch start [--daemon]` | `--daemon` | watch repository edits and pre-warm index, checks, and focused gates |
| `simt watch status` | — | report background watcher state, PID, and cached diagnostics |
| `simt watch stop` | — | stop a running background watcher daemon |

None of these write to the repository.