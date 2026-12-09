---
simt-affects: ["packages/embed/train/train.py", "docs/plans/archive/0018-repo-agnostic-finetune-via-published-embed-package.md"]
---
# ADR-299 — The fine-tuned bundle keeps INT8; FP16 is runnable but not worth its cost

Status: accepted · 2026-12-06

## Context

Plan 0017 landed the local fine-tuning bundle as INT8 because INT8 was the quant the CPU
runtime had already proved. It was never compared against a candidate that loses less.
FT08 exports FP16 from the same checkpoint and measures it against INT8 and the fp32
export on the four axes the slice names: bundle size, CPU latency, cosine drift against
fp32, and the paired recall delta on the holdout bench.

The checkpoint is the fp32 export at `.simt/local/finetune-model/onnx/model.onnx`
(90,976,394 bytes, sha256 `e5a7c49f…`). The INT8 arm is the export the trainer's own
quantisation produces (23,026,209 bytes, sha256 `3fb1d474…`, byte-identical to the INT8
bundle 0017 measured). The FP16 arm is converted from that same fp32 file by ONNX
Runtime's own converter under the provisioned Python 3.14 environment
(`.simt/local/finetune-env`, onnx 1.23.2, onnxruntime 1.32.0):

```python
from onnxruntime.transformers.float16 import convert_float_to_float16
m16 = convert_float_to_float16(onnx.load(src), keep_io_types=True)
onnx.save(m16, dst)
```

`keep_io_types=True` is required: the generic `onnxconverter-common` output failed to
load with a Cast type mismatch (`tensor(float16)` where `tensor(float)` was expected).
The recorded command reproduced the measured file byte-for-byte
(sha256 `4402ba8d…`, 45,600,618 bytes).

All three arms ran through the package's real inference adapter
(`packages/embed/src/inference.mjs`, seqLen 256, 384 dimensions) over the FT08 bench
dataset under `.simt/local/finetune-bench/finetune/`. The holdout is 138 tasks at the
2026-11-30 cutoff; 119 are measurable against the 1,627 tracked files at commit
`12b9511f`, and the other 19 name a gold file absent at HEAD and are counted unmeasured,
as the evaluator does. The runner `.simt/local/finetune-bench/quant-recall.mjs` reuses the
evaluator's own document policy, recall@10, pairing and seeded bootstrap (2,000
resamples), so its deltas are the ones `simt finetune evaluate` reports:

```
node .simt/local/finetune-bench/quant-recall.mjs
```

| arm | bytes | ms/query | ms/doc | recall@10 | cosine vs fp32 mean / min |
| --- | ---: | ---: | ---: | ---: | ---: |
| fp32 | 90,976,394 | 9.748 | 9.361 | 0.2210 | — |
| INT8 | 23,026,209 | 5.536 | 4.087 | 0.2300 | 0.957144 / 0.918156 |
| FP16 | 45,600,618 | 16.501 | 12.737 | 0.2210 | 1.000000 / 0.999999 |

Paired deltas over the 119 tasks both arms measured (95% bootstrap CI, seed 1397312852):

- FP16 − INT8: −0.0090 (CI −0.0418..+0.0229)
- FP16 − fp32: 0.0000 (CI 0.0000..0.0000 — identical per-task recall)
- INT8 − fp32: +0.0090 (CI −0.0230..+0.0417)

FP16 runs on the CPU adapter — the runnability question the slice was designed to
discover — and needs no declared fallback. It is also exactly fp32-equivalent in
ranking. INT8 carries visible vector drift but no measurable recall loss: its point
estimate is slightly *above* fp32 and its interval spans zero.

## Ruling

1. **The fine-tuned bundle keeps INT8.** FP16 buys no recall over INT8 (paired delta
   −0.0090, CI −0.0418..+0.0229) while costing twice the bytes (45.6 MB vs 23.0 MB) and
   three times the single-query CPU latency (16.5 ms vs 5.5 ms; fp32 is 9.7 ms). On the
   axis the bundle exists for — retrieved files — the two are indistinguishable, so the
   cheaper quant wins. The trainer's export path is unchanged: this is a keep, not a
   flip.
2. **FP16 is a validated fallback, not the default.** The experiment settles that the CPU
   adapter runs FP16 and that the conversion is reproducible. A future bundle may take it
   when the trade changes — a runtime where FP16 is faster than INT8, or a checkpoint
   whose INT8 drift does move recall — but that needs its own measurement and record;
   this one does not pre-approve it.
3. **The bar is not the quant test.** The +10-point bar judges the fine-tune gain over
   the bundled model (ADR-224), not a quant swap within one checkpoint; none of these
   deltas clears it and none is asked to. The quant verdict rests on the paired recall
   delta plus cost, measured on the same corpus and tasks for every arm.

## Consequences

- The shipped and local fine-tuning export stays INT8; no trainer, package or registry
  change follows from this record. FT09's bundle carries the INT8 verdict.
- The experiment's receipts are local evidence, not shipped artefacts:
  `.simt/local/finetune-bench/finetune/quant-{fp32,int8,fp16}-receipt.json` beside the
  combined `quant-recall-v1.json`.
- The scope is one checkpoint on one arm64 macOS host. Latency is single-query through
  the Node adapter, and the holdout's absolute recall@10 is low (0.221–0.230) because the
  corpus is every file tracked at HEAD rather than the export's touched-file set; the
  paired delta is what this record uses, and the absolute number is not comparable to
  0017's smaller-corpus bench.
- Reconsidering FP16 requires a paired interval whose lower bound clears zero in its
  favour on recall, or a platform where its cost falls below INT8's.
