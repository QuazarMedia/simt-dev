# simt plan

Rendered from the command spec by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt plan add <doc> <id> "<title>" [--depends <ids>] [--tier <t>] [--lane <l>] [--reviewer <r>] [--wave <w>] [--yes]` | `--depends`, `--tier`, `--lane`, `--reviewer`, `--wave`, `--force`, `--diff`, `--yes`, `--dry-run` | append a validated slice row and section to a tracked document |
| `simt plan archive <id>` | `--force`, `--doc`, `--yes`, `--dry-run` | close a finished plan or review: move it to its archive and rewrite the links to it |
| `simt plan batch [--capacity <n>] [--tier <name>] [--wave <name>] [--lane <name>] [--doc <name>] [--strategy <name>] [--allow-busy-lane]` | `--capacity`, `--tier`, `--wave`, `--lane`, `--doc`, `--strategy`, `--allow-busy-lane` | select up to N conflict-free ready slices for parallel work |
| `simt plan done <id> [<sha>] [--doc <name>] --yes` | `--diff`, `--state`, `--plan`, `--test`, `--note`, `--verify-sha`, `--doc`, `--yes`, `--dry-run` | mark one tracker row complete, with its SHA and its evidence |
| `simt plan graph [--doc <name>] [--format text\|mermaid\|json] [--include-archived]` | `--doc`, `--format`, `--include-archived` | render the dependency DAG, critical path, waves and cycles |
| `simt plan labels` | — | the header each tracker column matched, and the labels this repository configured |
| `simt plan lint [--doc <name>] [--include-archived] [--strict]` | `--doc`, `--include-archived`, `--strict` | check trackers for malformed rows, cycles, unknown deps and drift |
| `simt plan list [--all \| --archived]` | `--all`, `--archived` | list available plans, research and reviews, with archives counted unless requested |
| `simt plan new "<title>" [--kind <kind>] [--template <name>] [--lanes <a,b>] [--milestones \| --slices] [--yes]` | `--kind`, `--template`, `--lanes`, `--milestones`, `--slices`, `--diff`, `--yes`, `--dry-run` | scaffold a new plan, review or research document; research defaults to milestones |
| `simt plan next [<id>] [--tier <name>] [--wave <name>] [--lane <name>] [--doc <name>] [--strategy <name>]` | `--tier`, `--wave`, `--lane`, `--doc`, `--strategy`, `--include-archived` | one ready slice's section, or the one named, inside a tier, a wave or a lane |
| `simt plan show <id> [--doc <name>] [--include-archived]` | `--doc`, `--include-archived` | inspect one slice with its dependencies, metrics, worktree and lease |
| `simt plan status` | `--active`, `--archived`, `--doc` | count the tracker rows, the share of the plan done, and its tiers, waves and lanes |

Writes to the repository: `simt plan add`, `simt plan archive`, `simt plan done`, `simt plan new`. Each prints its plan and writes nothing without `--yes`.