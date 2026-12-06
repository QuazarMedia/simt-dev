# simt finetune

Rendered from the command spec by `simt docs commands --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt finetune export [--cutoff <sha\|date>] [--out <dir>] [--limit <n>] [--yes]` | `--yes`, `--dry-run`, `--cutoff`, `--out`, `--limit` | mine commit-to-file pairs into a leak-free temporal-holdout fine-tune dataset |

Writes to the repository: `simt finetune export`. Each prints its plan and writes nothing without `--yes`.