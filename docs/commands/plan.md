# simt plan

Rendered from the command spec by `simt docs commands --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt plan done <id> [<sha>] [--doc <name>] --yes` | `--diff`, `--state`, `--test`, `--note`, `--verify-sha`, `--doc`, `--yes`, `--dry-run` | mark one tracker row complete, with its SHA and its evidence |
| `simt plan labels` | — | the header each tracker column matched, and the labels this repository configured |
| `simt plan list [--all \| --archived]` | `--all`, `--archived` | list available plans, research and reviews, with archives counted unless requested |
| `simt plan next [<id>] [--tier <name>] [--wave <name>] [--lane <name>] [--doc <name>] [--strategy <name>]` | `--diff`, `--state`, `--test`, `--tier`, `--wave`, `--lane`, `--doc`, `--strategy`, `--include-archived` | one ready slice's section, or the one named, inside a tier, a wave or a lane |
| `simt plan status` | `--diff`, `--state`, `--test`, `--active`, `--archived`, `--doc` | count the tracker rows, the share of the plan done, and its tiers, waves and lanes |
| `simt plan archive <id>` | `--force`, `--doc`, `--yes` | close a finished plan or review and move it to its archive/ directory |
| `simt plan batch [--capacity <n>] [--tier <name>] [--wave <name>] [--lane <name>] [--doc <name>] [--strategy <name>] [--allow-busy-lane]` | `--capacity`, `--tier`, `--wave`, `--lane`, `--doc`, `--strategy`, `--allow-busy-lane` | select up to N conflict-free ready slices for parallel work |

Writes to the repository: `simt plan done`, `simt plan archive`. Each prints its plan and writes nothing without `--yes`.