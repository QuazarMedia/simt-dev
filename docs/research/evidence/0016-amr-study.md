# Plan 0016 S08 offline Abstract Meaning Representation study

## Protocol

The primary metric is minimum subtask coverage at 2,048 bytes
(`MSC@2048`) on the pinned real-composite panel. An authored role panel
stress-tests the same score on minimal pairs with explicit gold and
exclusions. The real and authored estimates are reported separately.
Gold and grouping freeze before retrieval. The ranker receives prompts
and permitted graph hints. The scorer receives gold only after packets
and rankings have been saved.

Both panels use sparse v5, the same repository state within a pair and
the same 2,048-byte packer. Three arms use stock retrieval, a
deterministic directional extractor, and hand-reviewed AMR graphs.
A fourth arm forces parse failure and must reproduce stock outputs.
Simple lexical controls check that additional parsing preserves exact
identifier retrieval.

The oracle must improve on the deterministic control with a positive
paired 95% lower bound on primary gain and introduce zero exclusion
violations to justify downloading and measuring a parser. Resample
whole minimal-pair families and report 2.5th and 97.5th percentiles over
2,000 deterministic bootstrap draws. Record Recall@10, reciprocal rank,
severe rank drops (delta at most −0.25), subtask coverage, facet
completeness, exclusions, role errors, and coverage of the proposed
hints. Measure the projection's p95 with warm inputs separately from
retrieval. A parser that passes the oracle screen would need its own
offline coverage, latency, RSS, model size and license audit.

### Natural panel

Use the first eight `real-composite` tasks by ID with available base
commits from the v4 task manifest at
`e96c2bac6f989bfb45512eb45f80664718b50977`.
These are `real-composite-001` through `real-composite-008`. Use each
task's original historical base and frozen gold. The clauses mention
topics and artifact roles. A directional hint requires an explicit,
uniquely resolved code identifier in a source role. Otherwise each
arm submits the same original prompt and the production decomposition
and role logic apply.

### Authored panel

The fixture contains two providers and two audited callers with
separate imports, a smoke test and a shared guide. Each provider
also has an ordinary importer so a tag can constrain the scope.
The symbols are `localQueue` and `remoteQueue` under `providers/`.
The callers, tests and guide use the `jobs/`, `test/` and `docs/`
paths listed with the observations. Prompts swap the provider order
with the same vocabulary. A signed negative predicate can suppress a
hint. The original text and ordinary negative-scope filter stay in
the retrieval input.

Both hint arms use the same projection policy. Resolve the source
symbol by exact case-sensitive match to one file, then follow incoming
indexed import edges to callers. Optionally restrict to the original
qualifier span. Prepend at most two exact paths to the existing action
clause. Use only a positive predicate with unique source and
destination groundings. The destination can guide interpretation
while the projection proposes callers of the source. Never turn a
context mention into a negated predicate or drop an explicit exclusion.

The deterministic comparison recognizes imperative from/to,
replace/with, route/through, callers-of/use, and caller-target
constructions. It reads original backtick spans and handles tagged
roles. The oracle uses the same literal spans. A directional template
can be represented as `(m / migrate-01 :ARG1 (c / caller) :source
(s / thing :name (n / name :op1 "A")) :destination (d / thing :name
(k / name :op1 "B")))`. A tagged caller restricts the caller node.
A coordinated documentation action remains a separate predicate.
A negated replacement has `:polarity -` and supplies no directional
hint. This preserves code identifiers independently of graph
normalization. [AMR formalism](https://aclanthology.org/W13-2322/)

## Results

**Close the AMR study without a parser prototype.** The hand-reviewed
graphs added zero MSC on the natural panel. They improved one authored
nested prompt over the deterministic extractor. The confidence interval
for that gain included zero, and the cheaper extractor matched the
oracle on the directional pairs, explicit negation cases and lexical
controls.

### Natural real-composite panel

All eight packets fit within 2,048 bytes. The v5 mean MSC was **0.3229**,
with per-case values **0, 1, 0, 1, 0.3333, 0, 0.25, 0** in manifest
order. Facet completeness averaged **1.0000**. None of the eight tasks
required a directional hint with a grounded identifier. The arms
therefore used the same request and yielded a primary paired delta of
**0.0000 [0.0000, 0.0000]**. The panel contained no labeled exclusions.
The natural replay grades composite packets. Ranking metrics in this
study come from the authored cases.

### Authored role panel

All 14 composite packets fit the budget under every arm. The four
single-task lexical controls had Recall@10 and MRR of 1.0000 in each
arm. The forced-failure arm matched stock byte for byte in composite
packets and returned identical ranked paths on all 18 cases.

- **Stock** had MSC 0.2500 and facet completeness 0.8571. It breached an
  exclusion on 7/14 composite cases, totaling 13 excluded file
  appearances. Across the 18 rankings, Recall@10 was 1.0000 and MRR
  was 0.9722.
- **Deterministic extraction** had MSC 0.9286 and facet completeness
  0.8214. It breached an exclusion on 3/14 cases, totaling three
  excluded file appearances. Recall@10 and MRR were both 1.0000, with
  zero severe drops. It interpreted 13/14 role structures and supplied
  positive hints for 11/14. It reversed no role or polarity among the
  recognized cases.
- **Hand-reviewed graphs** had MSC 1.0000 and facet completeness
  0.8214. Exclusion, Recall@10, MRR and severe-drop results matched
  the deterministic arm, with zero new exclusion violations. Graphs
  covered 14/14 role structures and supplied positive hints for
  12/14.

With equal weight per paired family, the deterministic MSC gain over
stock was **+0.6563 [0.3438, 0.9375]**. Oracle gain over the deterministic
arm was **+0.1250 [0.0000, 0.3750]** across eight families. Their paired
Recall@10 and MRR deltas were both zero. The oracle-only gain came from
the nested relative clause in N-b. The other 13 composite cases tied.

The case ledger below gives stock, deterministic and oracle MSC in
that order. For pairs, each score lists local-source then
remote-source.

- M and R each scored (0, 0), (1, 1), (1, 1).
- T scored (0.5, 0.5), (1, 1), (1, 1).
- S scored (0, 0), (1, 1), (1, 1).
- P scored (0.5, 0), (1, 1), (1, 1).
- X scored (1, 1), (1, 1), (1, 1).
- N-a scored 0, 1, 1. N-b scored 0, 0, 1.

The three residual violations were the named caller in each negative
replacement and the ordinary local caller in N-a. Better coverage and
lower exclusion counts still came with a small decrease in facet
completeness on this fixture. The projection never promoted a negated
replacement to a positive action. The fallback correctly kept the
original ranking path.

Warm p95 for extraction plus hint resolution was **1.04 µs** for the
deterministic arm and **0.75 µs** for looking up and projecting an
already-authored graph, versus **0.08 µs** for stock dispatch. These
were 10,000 iterations per arm on Node 26.13.1 and macOS arm64. The
combined fixture runner finished at about **92.9 MiB RSS**. The timed
operations end after looking up the supplied graph and projecting hints.
Parser coverage, added latency, model RSS, model size and model license
remain unmeasured. A future
parser comparison would require a pinned and redistributable model or
a separately provisioned offline research environment.

## Frozen authored labels and replay

The fixture tree was committed as
`83146867f61cd8d913cc70f716c4f25b7014eeb0` in an isolated local
repository. The two provider files export functions that return the
payload tagged with their adapter name. Each `jobs/{side}-audited.mjs`
and `jobs/{side}-ordinary.mjs` imports its own provider and wraps the
call. Each `test/{side}.test.mjs` imports the matching audited job.
The guide discusses dispatch, audited and ordinary jobs, and smoke
tests. Ten extra `src/queue-format-N.mjs` files repeat common routing
terms without dependency edges.

Frozen SHA-256 digests were:

- Natural task manifest `e6af30a6a9d5ecf1dc60d10bb7a6d4f42ecf6c6086cf77d7dd7c699c47413f2a`
- Authored prompts `45b118710936022d427b474691e59f793fae2fe2af07899dd0fa91b9b0b82a2c`
- Authored gold `33ffd00fabd74512c9167dc8133240c0555e12e75469ee3ced1243bd1631ba7f`
- Hand-reviewed graph roles `0e47734cb4b7e644ddd13b334a97ece3569a8682330043e376b6dd5529f58347`

M, R, T, S and P each have local-to-remote and remote-to-local members.
A and B are substituted with the source and destination API symbols
as literal backtick spans. Each prompt ends with “Update the dispatch
guide at `docs/dispatch.md`.” Gold is both callers of A as the first
subtask and that guide as the second. The directional hint uses A
in both arms.

- **M** says “Migrate callers from A to B without changing
  `providers/{source}.mjs` or `providers/{destination}.mjs`.”
  Both provider files are excluded.
- **R** says “Replace A with B in its callers.”
- **T** says “Route callers of A through B.”
- **S** says “Only callers of A should use B.” Both providers and
  the destination's callers are excluded.
- **P** says “Use B as the target for callers of A in future runs.”
- **X** says “Do not replace A with B in
  `jobs/{source}-audited.mjs`. Add a smoke test in
  `test/{destination}.test.mjs`.” Its two targets are the destination
  test and the guide. The audited source caller is excluded, and the
  negative predicate supplies no graph hint.

N-a asks to migrate callers tagged `audited` from `localQueue` to
`remoteQueue` while leaving `jobs/local-ordinary.mjs` alone, update
`docs/dispatch.md` and test the change in `test/local.test.mjs`.
Its three targets are the local audited caller, guide and local test.
N-b asks to use `localQueue` for requests sent by audited jobs that
currently depend on `remoteQueue`, update the same guide and add a
regression in `test/remote.test.mjs`. Its targets are the remote
audited caller, guide and remote test. All labeled subtasks require the
FILES facet. The four lexical controls name `localQueue`,
`remoteQueue`, the guide and the remote test individually.

Only the first action clause receives a prefix with grounded caller
paths. The packet scorer uses the remaining FILES section after packing.
A separate scorer reads the gold labels after the observations are
written. The fixture uses authored graphs and gold for a small,
single-repository screen. It provides no independent annotation or
estimate of parser accuracy.

For the natural replay, write the eight task IDs as a JSON string
array to `ids.json`, then use:

```sh
node scripts/qualify-retrieval.mjs . "$out" quality --suite v5 --arms full-v5 \
  --strata real-composite --task-ids-file ids.json --observations-out observations.json
```
