# simt finetune

Rendered from the command spec by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt finetune env [--python <path>] [--requirements <path>] [--yes]` | `--yes`, `--dry-run`, `--python`, `--requirements` | provision a repo-local Python trainer environment from the pins @simt-dev/embed ships |
| `simt finetune evaluate [--model <name>] [--baseline <name>] [--dataset <dir>] [--limit <n>] [--out <file>] [--yes]` | `--yes`, `--dry-run`, `--model`, `--baseline`, `--dataset`, `--limit`, `--out` | measure the fine-tuned model against the baseline and report the paired recall delta |
| `simt finetune export [--cutoff <sha\|date>] [--out <dir>] [--limit <n>] [--yes]` | `--yes`, `--dry-run`, `--cutoff`, `--out`, `--limit` | mine commit history into a leak-free temporal-holdout fine-tune dataset of the text the index embeds |
| `simt finetune import [--name <model>] [--from <dir>] [--yes]` | `--yes`, `--dry-run`, `--name`, `--from` | validate a trained bundle and declare it in the repository model store |
| `simt finetune train [--dataset <dir>] [--out <dir>] [--python <path>] [--trainer <path>] [--yes]` | `--yes`, `--dry-run`, `--dataset`, `--out`, `--python`, `--trainer` | drive the external trainer over the fine-tune dataset and validate the bundle it produced |

Writes to the repository: `simt finetune env`, `simt finetune evaluate`, `simt finetune export`, `simt finetune import`, `simt finetune train`. Each prints its plan and writes nothing without `--yes`.