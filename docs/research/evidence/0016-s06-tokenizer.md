# Plan 0016 S06 tokenizer parity and work

The builtin WordPiece tokenizer matched all three reference tensors on 259
sampled source lines, 16 full-shape windows, 13 edge cases, and 240 sampled
production inputs. The slow reference was transformers 4.44.2 and tokenizers
0.19.1 with Python 3.9.6 and Unicode 13.0.0. The inherited source inputs and
old reference outputs were preserved from the committed fixture at
`654b9762a3e17e078b5b5ca467bd8d06aeb4d046`.

The previous tokenizer diverged on spacing and enclosing marks, an astral Han
code point unassigned in Unicode 13, and Unicode line and paragraph separators.
The repair leaves spacing and enclosing marks intact, pins the reference's
clean-text control ranges, and applies the WordPiece limit and greedy slices to
code points. The fixture includes an added token in the last content position
and one beyond it.

## File inputs and prompts

The sample came from a fresh sparse index of the pinned checkout. File inputs
were 120 evenly spaced paths from the sorted set of indexed `.mjs`, `.md` and
`.py` files with a first legacy FTS section. Each path and first section went
through the production 4,096-code-unit input builder. The prompt sample was 120
evenly spaced, sorted distinct prompts in the checkout's v4 task corpus. The
uncapped and early-stop versions of the corrected tokenizer agreed on every
tensor.

- **Files** had 114/120 truncated inputs. The full pass processed 87,415 content
  pieces, and the capped pass emitted 14,807. There were 0/14,807 unknown pieces
  in the modeled windows.
- **Prompts** had 11/120 truncated inputs. The full pass processed 4,882 content
  pieces, and the capped pass emitted 4,733. There were 0/4,733 unknown pieces
  in the modeled windows.

Timing is the median across three independent Node 26.13.1 runs on macOS
arm64. Each run used six warm-up rounds, then 30 passes of each sample,
rotating input and implementation order. Times below are p50/p95 in
microseconds per input.

- **Files** measured 374.0/513.3 for the original, 220.5/332.3 for the corrected
  full pass, and 49.7/75.5 for the corrected capped pass. Early stopping
  reduced both file percentiles by about 4.4× against the corrected full pass.
- **Prompts** measured 6.9/53.8 for the original, 14.6/44.5 for the corrected
  full pass, and 14.8/44.2 for the corrected capped pass. Short-prompt median
  time increased by 7.9 microseconds against the original. The p95 fell by 9.6
  microseconds.

The counts exclude the two sequence markers and padding. The capped count
measures content positions emitted. WordPiece still checks the whole boundary
word for a valid segmentation before emitting any of its pieces.

## Reproduce the parity fixture

Use the pinned dependencies in the [generator](../../../scripts/generate-embed-tokenizer-parity.py).

```sh
python scripts/generate-embed-tokenizer-parity.py . test/fixtures/embed-tokenizer-parity.json \
  --commit 654b9762a3e17e078b5b5ca467bd8d06aeb4d046 --reuse-committed-sample \
  --clean-text-output packages/embed/src/bert-controls.json
node --test test/embed-tokenizer.test.mjs test/embed-tokenizer-parity.test.mjs
```
