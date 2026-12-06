# simt finetune

Rendered from the command spec by `simt docs commands --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt finetune export [--cutoff <sha\|date>] [--out <dir>] [--limit <n>] [--yes]` | `--yes`, `--dry-run`, `--cutoff`, `--out`, `--limit` | mine commit-to-file pairs into a leak-free temporal-holdout fine-tune dataset |
| `simt finetune env [--python <path>] [--requirements <path>] [--yes]` | `--yes`, `--dry-run`, `--python`, `--requirements` | provision a repo-local Python trainer environment from the pins @simt-dev/embed ships |
| `simt finetune train [--dataset <dir>] [--out <dir>] [--python <path>] [--trainer <path>] [--yes]` | `--yes`, `--dry-run`, `--dataset`, `--out`, `--python`, `--trainer` | drive the external trainer over the fine-tune dataset and validate the bundle it produced |
| `simt finetune import [--name <model>] [--from <dir>] [--yes]` | `--yes`, `--dry-run`, `--name`, `--from` | validate a trained bundle through declaration and runtime, then land it as a registry model |

Writes to the repository: `simt finetune export`, `simt finetune env`, `simt finetune train`, `simt finetune import`. Each prints its plan and writes nothing without `--yes`.