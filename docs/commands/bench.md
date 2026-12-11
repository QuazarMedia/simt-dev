# simt bench

Rendered from the command spec by `node scripts/docs-commands.mjs --yes`; do not edit by hand.

| Command | Flags | What it does |
| --- | --- | --- |
| `simt bench ablate [--yes] [--input <file>]` | `--all`, `--arm`, `--compare`, `--cross-group`, `--harness`, `--input`, `--labels`, `--model`, `--regrade`, `--replace`, `--reps`, `--task` | measure rule ablations or replay retrieval observations |
| `simt bench calibrate --input <file>` | `--input` | false-accept rate against expert labels, and the autonomy it does or does not justify |
| `simt bench compat --input <file>` | `--input` | compare two baselines, or audit the predecessor document |
| `simt bench corpus --input <file>` | `--input` | the stratified canary corpus, with gold, noop and wrong graded apart |
| `simt bench critic` | `--all`, `--arm`, `--compare`, `--cross-group`, `--harness`, `--labels`, `--model`, `--regrade`, `--replace`, `--reps`, `--task` | score the review critic against the labelled bench set |
| `simt bench export --yes` | `--yes`, `--all`, `--arm`, `--compare`, `--cross-group`, `--harness`, `--labels`, `--model`, `--regrade`, `--replace`, `--reps`, `--task` | write the sealed bench corpus as one signed document |
| `simt bench import` | `--all`, `--arm`, `--compare`, `--cross-group`, `--harness`, `--labels`, `--model`, `--regrade`, `--replace`, `--reps`, `--task` | verify a sealed corpus and load it into the vault |
| `simt bench mine --yes` | `--yes`, `--all`, `--arm`, `--compare`, `--cross-group`, `--harness`, `--labels`, `--model`, `--regrade`, `--replace`, `--reps`, `--task` | mine tasks out of a repository history |
| `simt bench probes --yes` | `--all`, `--arm`, `--compare`, `--cross-group`, `--harness`, `--labels`, `--model`, `--regrade`, `--replace`, `--reps`, `--task`, `--yes` | run the deterministic probes against a workspace |
| `simt bench replay --input <file>` | `--input` | counterfactual replay: did an irrelevant change move the outcome? |
| `simt bench report [--compare a b]` | `--all`, `--arm`, `--compare`, `--cross-group`, `--harness`, `--labels`, `--model`, `--regrade`, `--replace`, `--reps`, `--task` | summarise the runs recorded in the vault |
| `simt bench run --yes` | `--all`, `--arm`, `--compare`, `--cross-group`, `--harness`, `--labels`, `--model`, `--regrade`, `--replace`, `--reps`, `--task`, `--yes` | run agents against the mined tasks |
| `simt bench world --input <file>` | `--input` | run the seeded world model and ask the oracle what the effects should be |

Writes to the repository: `simt bench export`, `simt bench mine`, `simt bench probes`, `simt bench run`. Each prints its plan and writes nothing without `--yes`.