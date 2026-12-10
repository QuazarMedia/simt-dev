# Plan 0016 S02 — Historical evidence and lexical leads

The development replay paired the same 135 internal and 66 external queries against the frozen v3 arm. Every arm had zero missing observations. The task list captures the historical bases available in the initial sparse cache. It overrepresents some time blocks, so the comparison guides this repair and the full panels remain the qualification gate. [Task IDs](0016-s02-task-ids.json) · [Full qualification plan](../../plans/archive/0016-retrieval-v4-and-v5-qualification-embeddings-and-amr.md)

The control was the S01 landed tree at `f0c27f5b`, with external history pinned to `e4131f13c381436335435c51cd39ecdbb880036e`. All candidates read the control's prebuilt sparse indexes to isolate serving behavior. The parity tests below separately exercised the change in training.

| v4 development arm | Internal severe drops | External severe drops |
| --- | ---: | ---: |
| Unchanged | 3/135 | 2/66 |
| Unchanged, translation disabled | 3/135 | 2/66 |
| Require lexical corroboration for both historical channels at every exact or strong direct lead | 3/135 | 1/66 |
| Suppress all weakly corroborated documentation history when code has the lexical lead | 4/135 | 1/66 |
| Selected guard, with a one-commit trigger for documentation | 2/135 | 1/66 |
| Selected guard, translation disabled | 2/135 | 1/66 |

One verbose query moved the first relevant code file from rank 1 in v3 to rank 3 in v4. An old research document ranked 123rd lexically and first in commit IR and commit walk. A single matching commit made those two channels appear to corroborate one another. The selected guard restored the code file to rank 1. An external masked query also recovered. The remaining translation-attributed severe cases still reproduced with translation disabled, where other channels inherited the displacement.

The selected guard limits uncorroborated history when a direct lexical match has a margin of at least 0.30. A weaker lexical code lead guards documentation only when the top commit-IR document has one matching commit and lacks current lexical confirmation. Documentation intent and corroborated documents keep their historical evidence. The same function supplies v4 and v5 serving and training.

| Internal metric against v3 | Paired queries | Recall@10 delta, lower 95% bound | MRR or coverage delta, lower 95% bound |
| --- | ---: | ---: | ---: |
| lexical-120 | 16 | +0.00272, −0.09103 | −0.00670, −0.04079 (MRR) |
| lexical-legacy-30 | 10 | +0.01250, 0.00000 | +0.00549, +0.00079 (MRR) |
| lexical-heldout | 40 | +0.02250, −0.02375 | +0.02607, −0.00365 (MRR) |
| identifier-masked | 31 | +0.00806, 0.00000 | +0.03228, −0.01611 (MRR) |
| real-composite | 7 | — | +0.38095, +0.14286 (MSC@2048) |

Against unchanged v4, internal held-out Recall@10 increased from 0.79936 to 0.81186 and MRR increased by 0.00417. Internal masked MRR increased by 0.00133 with equal recall. External held-out Recall@10 and MRR both tied. External masked MRR increased from 0.34340 to 0.37673 with equal recall. External real-composite MSC@2048 fell from 0.57292 to 0.55208 on eight tasks. Internal lexical-120 still misses its non-inferiority bound. These are development results and leave the promotion decision to S09.

To reproduce, split the task-ID file into one array per cohort and pass it with `--task-ids-file`. Use a pinned external manifest for each external invocation. For the controlled comparison, build the sparse cache from the control checkout and point the candidate run at the same `SIMT_CACHE_DIR` with the same evaluator base.

```sh
node scripts/qualify-retrieval.mjs "$baseline" "$out/internal" quality --suite v4 \
  --arms full-v3,full-v4,full-v4-no-translation --task-ids-file "$internal_ids"
node scripts/qualify-retrieval.mjs "$baseline" "$out/external" quality --suite v4 \
  --arms full-v3,full-v4,full-v4-no-translation --task-ids-file "$external_ids" \
  --corpus-repo "$external" --corpus-manifest "$external_manifest"
node --test test/index-translation.test.mjs test/index-commit-ir.test.mjs \
  test/index-training.test.mjs test/retrieval-v4-regressions.test.mjs test/retrieval-v3-freeze.test.mjs
```

The five focused test files passed all 26 tests in an isolated checkout, including training/serving parity and the 40-query byte-frozen v3 panel.
