---
simt-affects: ["src/index/training-channels.mjs", "src/index/training-history.mjs", "src/index/training-concepts.mjs", "src/index/training-embedding.mjs", "src/index/training-context.mjs", "src/index/training.mjs", "src/index/persist.mjs"]
simt-supersedes: []
---
# ADR-315 — Training builds history terms, the concept map and query embeddings causally

Status: accepted · 2026-12-13

## Context

Training fits the learned state (calibration, GAM ranker, v5 family weights, confidence) on
rolling-origin views: each training commit is ranked as of a checkpoint before it. Three inputs
were not causal. Training blanked `history_terms` while serving builds them over the whole
history; serving expands queries through a PPMI concept map built over all commits while training
had no concept expansion; and training never encoded a query, so the embedding channel was
fitted on nothing while serving fuses it. The fitted weights therefore described a retriever
that is not the one served (RV35 of review 0006).

## Ruling

1. **History terms are recomputed per checkpoint with the serving function.** The slice of
   commits older than the checkpoint goes through `computeHistoryTerms`, because its
   usefulness filter reads whole-slice statistics: counting incrementally would not equal
   serving. What is shared across checkpoints is per-commit tokenisation (memoised) and the
   HEAD file lexicon. The base index is built without `history_terms`; each checkpoint adds an
   overlay (postings, row lengths, `avgdl` and df deltas for that one field) so bm25f sees the
   statistics an index built at the checkpoint would hold.

2. **Checkpoint cadence is translation's.** History, concept maps and the overlay live in the
   `getCausalCheckpoint` entry, keyed by the same `cutoffCount` as translation: every commit
   while the history is at most 40 commits or for the head commit, otherwise every 100.

3. **PRF statistics are not shifted by history terms.** Serving reads PRF df from `term_stats`,
   which covers the V3 fields only; training keeps the base df for PRF and uses the overlay df
   only for bm25f and entity resolution.

4. **The concept map is rebuilt per checkpoint** from the stored concept inputs
   (`readConceptInputs`) plus the slice's commit observations, then expanded exactly as serving
   does: v4 under the selective-expansion lever with cap `conceptWeight`, v5 under its
   no-scope/no-direct-match/low-NQC gate with cap 0.35, over the unfiltered PRF ranking, with
   disallowed paths filtered once afterwards.

5. **The file set is HEAD's**, as everywhere in training. Concept file entries and governance
   pairs for files added after the checkpoint are dropped so the map does not see the future.

6. **Embeddings are encoded when an encoder is installed, never installed.** After the index is
   written, `persist.mjs` encodes the training queries with the serving encoder detection
   (`embedTaskQuery`, no remote unless allowed), reading stored vectors from the open database.
   Otherwise the channel is untrained and `training_meta.embedding` records
   `{trained:false, reason}` with reason `no-vectors`, `no-encoder`, `encoder-mismatch`,
   `no-queries` or `not-offered`; an explain or receipt can read it.

7. **`LEARNING_VERSION` is 7**, so every stored learned state is refitted once.

8. **Parity fixtures derive history from the records they fake.** The harnesses that stage
   serving from hand-written commit records now also derive `history_terms`, field statistics,
   the BMW sidecar and the concept map from those records (`test/training-serving-fixture.mjs`);
   the bar is unchanged.

## Consequences

- Retrieval serving and the v3 freeze are untouched; only the fitted state changes.
- Training costs more per checkpoint (a history recompute and a PPMI rebuild); measured in the
  commit message.
- `writeSqlite` in `persist.mjs` awaits the query encoder before fitting.
- On the internal panel against `main` at the same commit, `full-v3` kept all 780 top-20
  rankings and no gate changed verdict. v5 severe losses fell from 14 to 13 units; v4's rose
  from 15 to 16, where honest training no longer adopts calibration on one base. Adoption on
  pure noise stayed at 37 of 1,500 runs per mode (RV35 of review 0006).

## Rejected

- **Counting history terms incrementally.** Rejected: the filter depends on slice-wide
  statistics, so the result would differ from serving.
- **Using serving's final history terms in training.** Rejected: it is the leak this decision
  removes.
- **A flag in the receipt only.** Rejected: the state belongs with the fit, where explain
  reads it.
