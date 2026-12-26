# Research 2026-12-21 — Retrieval v6: a guarded challenger over the v3 ranking

Status: **closed** — 10 row(s): 2 Complete, 8 Accepted · 2026-12-26

**Outcome, 2026-12-25: stop. `v6` is not built.** M1 repeated the test on four public repositories,
and [neither challenger passed](../evidence/0027-gr02-public-replay.md). Against `v5` as shipped,
`hyper-walk` is behind by 0.0153 (0.0042 to 0.0266), and `v4` is ahead by 0.0039, which is not proven
(−0.0080 to +0.0156). Both are over the 2.5% severe-loss limit, at 2.71% and 3.33%. M2 is done, and
role projection has [no proven composite gain](../evidence/0028-cl02-composite-leak.md) at the corrected
base. By M1's rule, M3 to M10 are not done. Everything below is as proposed before those results.

**Short answer.** `v6` should keep `v3`'s ranking and let a second ranking, the challenger, change it
within fixed limits. A swap of the first result is allowed only by a small gate that each repository
trains on its own past commits.

In replay on two repositories that played no part in the design, this beats `v5`:

| 260 commits of simt-echo and simt-dev | Severe-loss commits | Average RR gain over `v3` |
| --- | --- | --- |
| **`v6`, with `hyper-walk` as the challenger** | **6 (2.3%)** | **+0.0366** |
| `v5` as shipped | 26 (10.0%) | +0.0235 |
| `v4` as shipped | 33 (12.7%) | +0.0303 |

The lead over `v5` is +0.0130, with a 95% interval of +0.0021 to +0.0244. The lead over `v4` is
+0.0063 and is not proven. A more cautious form of `v6` had 2 severe-loss commits, but its lead over
`v5` on those repositories is not proven either.

Four things are still open, and the milestones settle them before any qualification run:

- **All three repositories measured belong to one owner.** Most of the gain comes from ranking a
  document above a code file, which may be a habit of that owner.
- **The gain on `lexical-heldout` is small.** `v5` is ahead of `v6` there, although not by a proven
  amount.
- **`hyper-walk`'s severe losses are too close to the 3% cap**, and all 6 are in one repository.
- **`hyper-walk` was a listed alternative, not the main choice**, when the test was frozen. It needs
  confirming on new repositories.

## 1. Question

Can a `v6` retrieval mode beat `v4` and `v5`, pass every gate that both failed, and replace `v3` as
the default? If so, what has to be built, measured and decided first?

This document proposes the design and the order of work. It implements nothing.

### Terms

- **Champion:** `v3`'s ranking, unchanged.
- **Challenger:** the ranking that proposes changes to it.
- **Swap:** putting the challenger's first file above the champion's first file.
- **Severe loss:** a task whose primary score drops by 0.25 or more against `v3`. A commit is a
  severe loss when any of its tasks is one (dev:ADR-306 ruling 5).
- **RR:** reciprocal rank, 1 divided by the rank of the first correct file. Moving that file from
  rank 1 to rank 2 costs 0.5, so it is always severe.
- **History support:** the share of a file's fused score that comes from the channels that read
  commit history.
- **Ranking strata:** `identifier-masked`, `lexical-heldout` and `verbose-body`, all scored by RR.
  The average gain is the mean of the three. The fourth targeted stratum, `real-composite`, is scored
  by `minSubtaskCoverage@2048`.

## 2. Decision basis

- [dev:ADR-317](../../dev-decisions/ADR-317-retrieval-v3-stays-the-default-after-the-sealed-requalification.md)
  keeps `v3` as the default. It forbids retuning `v4` or `v5` and scoring them again on the
  simt-social panel, and it requires another sealed panel for the next attempt. It names the lost
  first results as the target.
- [dev:ADR-306](../../dev-decisions/ADR-306-retrieval-qualification-gates-are-sized-to-their-strata.md)
  sets the gates, the endpoints and the single look at a sealed panel.
- [dev:ADR-307](../../dev-decisions/ADR-307-the-severe-loss-cap-is-3-of-commits.md) caps severe-loss
  commits at 3%.
- [dev:ADR-316](../../dev-decisions/ADR-316-the-v3-reference-is-measured-over-package-decisions-frozen-at-its-commit.md)
  pins `v3`'s rankings. `v6` must not move them.
- [dev:ADR-275](../../dev-decisions/ADR-275-guarded-deterministic-per-repo-learning.md) ruling 1 limits
  learned parameters to the repository's own history, learned at index time. The gate proposed here
  is trained that way.
- [dev:ADR-183](../../dev-decisions/ADR-183-a-bar-declared-after-the-numbers-is-not-a-bar.md): a bar
  declared after the numbers is not a bar.
- `simt:ADR-012`, `simt:ADR-075` and `simt:ADR-090`: no runtime dependencies, nothing leaves the
  machine, and optional adapters stay off until named.

## What stopped v4 and v5

The sealed run is recorded in
[the RV26 report](../evidence/review-0006-rv26-requalification.md): 1,416 tasks from 425 commits. Both
modes passed 9 of 11 gates and failed the same two.

| Gate | `v4` | `v5` | Needed |
| --- | --- | --- | --- |
| `lexical-heldout` superiority, RR gain | +0.0039 | +0.0051 | interval above 0 |
| Severe-loss commits | 69 of 425 (16.24%) | 56 of 425 (13.18%) | at most 12 of 425 |

The findings below come from the archived receipt, which keeps each task's top 20 files with their
channel scores, and from the code at `3ba142e6`.

### The harm is mostly one event

On the 1,131 ranking tasks, `v5` picks a different first file from `v3` on 236:

| Different first file | Tasks | Better | No change | Worse |
| --- | --- | --- | --- | --- |
| `v5` | 236 | 73 | 131 | 32 |
| `v4` | 298 | 102 | 155 | 41 |

When the challenger disagrees with `v3` about the first file and it matters, the challenger is right
about 70% of the time. That is why the averages rise. The cap ignores the average and counts the
other 30%.

### No choice between v3 and v5 can reach +0.03 on lexical-heldout

`v3` already ranks a correct file first on 303 of 425 `lexical-heldout` tasks. A perfect selector,
which always knew which mode to trust, would gain:

| Stratum | `v3` RR | Perfect choice of `v3` or `v5` | Perfect choice of `v3`, `v4` or `v5` |
| --- | --- | --- | --- |
| `identifier-masked` | 0.3786 | +0.0612 | +0.1004 |
| `lexical-heldout` | 0.7921 | +0.0276 | +0.0437 |
| `verbose-body` | 0.6495 | +0.0895 | +0.1158 |

The superiority gate only asks for an interval above 0, so a small, consistent gain passes it. But
dev:ADR-306 ruling 4 calls 0.03 the smallest gain that justifies a new default. Choosing between
`v3` and `v5` cannot reach that here, and choosing between `v3` and `v4` reaches +0.0342 only with
no mistakes. Decision 1 below asks for a ruling on it.

### Every v4 and v5 arm carries a loss floor that no lever controls

Several single-lever arms over `v3` cannot change the first three ranks by design, yet all lose
about the same share of commits:

| Arm | Ranks it protects | Severe-loss commits |
| --- | --- | --- |
| `+change-grammar` | first 3 | 5.65% |
| `+diversify` | first 3 | 5.88% |
| `+vrisker` | first 8 | 5.88% |
| `+exact-pack`, ranked as `v3` | all | 0.47% |

So most of the loss comes from code they share. [`map-v2.mjs:126`](../../../src/index/map-v2.mjs) switches on
two changes for any `v4` or `v5` ranking, whatever its levers:

- expansion terms are scored by a different scorer (line 291);
- `guardHistoricalHits` removes commit evidence outside the lexical top 5 when the lexical lead is
  0.30 or more (line 523).

Which of the two causes the floor is not measured. Either way, removing levers from `v4` or `v5`
could never have passed the cap.

### One history channel carries most of the gain

These are the lower ends of the 95% intervals for the RR gain over `v3`:

| Arm | `identifier-masked` | `verbose-body` |
| --- | --- | --- |
| `v3` + `hyper-walk` | +0.0375 | +0.0233 |
| `v3` + `commit-walk` | +0.0358 | +0.0210 |
| `full-v4` | +0.0384 | +0.0296 |
| `full-v5` | +0.0198 | +0.0180 |

One walk over the commit history does about as well as all of `v4`, and better than all of `v5`.
Removing it is also the only ablation that costs either mode both strata. Dense ranking moves no
primary endpoint by more than 0.0016.

Some of the learned parts lower the score. Without calibrated fusion, the lower end of `v4`'s interval
rises on all four strata. Without phase fusion, `v5`'s lower end on `identifier-masked` rises from
+0.0198 to +0.0389. A simpler challenger is therefore likely to be a better one.

### The learned layer never sees v3

The adoption guard reports a comparison with `v3`, but
[`training.mjs:251`](../../../src/index/training.mjs) sets `v3Order` to the mode's own first-stage
order. The causal evaluator has no `v3` branch
([`training-channels.mjs:219`](../../../src/index/training-channels.mjs)). So nothing learned today is
trained or checked against the ranking it has to beat.

### The composite stratum leaks its answers

`buildRealCompositeTasks` joins the subjects of two to four commits and indexes the parent of the
**newest** one ([`multitask-corpus.mjs:580`](../../../packages/bench/src/multitask-corpus.mjs)). The
older commits are therefore already in the indexed history, with the exact subject the prompt quotes
and the exact files that count as correct.

On the sealed panel this holds for all 512 clauses after the first, out of 797 clauses in 285 tasks.
Any channel that reads commit history can look those answers up. `v3` benefits as well, so the size
of the distortion is unknown. Until it is fixed, no `real-composite` gain is safe evidence for a new
default.

### One smaller defect

`v5` scores its main lexical list over the extended fields, but its feedback terms over `v3`'s
fields. [`map-v2.mjs:311`](../../../src/index/map-v2.mjs) calls `searchWithFeedback` without passing
`fields`. Its effect is not measured.

## The proposed design

`v6` runs `v3`, runs a challenger, and merges them under fixed limits.

1. **Champion.** Rank with `v3`, byte for byte.
2. **Challenger.** Rank with `v3`'s channels plus one history walk, `hyper-walk`.
3. **Gate.** Decide whether the challenger's first file may go above `v3`'s.
4. **Merge.** Follow the challenger's order within the limits below.
5. **Pack.** For composite prompts, keep `v3`'s ranking per clause and add role projection.

A repository with fewer than 100 usable commits gets no swaps, because its gate has too little to
learn from. The merge still applies there. With no usable history at all, `v6` returns `v3`'s ranking.

### The bounded merge

The merged list follows the challenger's order, with these exceptions:

| `v3` rank of the file | Lowest rank it may take in `v6` |
| --- | --- |
| 1 | 1, or 2 when the gate allows a swap |
| 2 | 3 |
| 3 | 11 |
| 4 and below | any, but it stays in the list |

**These limits leave one way to cause a severe loss on a ranking task: a swap that replaces a
correct first file with a wrong one.** Take `v3`'s first correct file, by its rank:

- **Rank 1:** without a swap, nothing is lost. With a swap, RR falls to 0.5 only if the
  challenger's file is wrong.
- **Rank 2:** it stays at rank 3 or better, so the loss is at most 0.167.
- **Rank 3:** it stays at rank 11 or better, so the loss is at most 0.242.
- **Rank 4 or below:** RR is at most 0.25 and stays above 0, so the loss is under 0.25.

The severe-loss cap on ranking tasks becomes a limit on one yes-or-no decision per prompt. The
replay agrees: the merge without swaps has 0 severe losses with either challenger.

`guardDenseTop1` in [`channels.mjs:57`](../../../src/index/channels.mjs) already works this way for
dense ranking. `v6` extends the idea to every channel.

### The swap gate

**The gate learns from the repository's own commits.** For each past commit, the index can compare
what `v3` and the challenger would have ranked first with the files that commit really changed. A
small logistic model learns from those cases when a swap helps. It has seven inputs:

- the history support of `v3`'s first file;
- the history support of the challenger's first file;
- the challenger's lead over `v3`'s first file, in the challenger's scores;
- the challenger's lead over its own second file, the margin;
- whether the swap puts a document above a code file;
- whether it puts a code file above another code file;
- how close `v3` scored the challenger's file to its own first.

The swap threshold is the one with the highest total gain while at most 1.5% of the training commits
are severe losses. A swap must also be more likely to help than to hurt. `v6` never swaps when `v3`
has an exact path or symbol match.

**Why the margin alone is not enough.** AUC measures how well a score separates helpful swaps from
harmful ones, where 0.5 is chance. On the simt-social lists, history support is the better signal:

| Challenger | Margin | History support plus lead |
| --- | --- | --- |
| `v4` | 0.57 | 0.79 |
| `v5` | 0.68 | 0.80 |

**Why the gate is trained per repository.** What makes a swap safe depends on how a repository is
maintained. With `v4` as the challenger, over all commits in the three repositories:

| Swap | Helped | Hurt |
| --- | --- | --- |
| Document above code | 114 | 12 |
| Code above code | 48 | 42 |
| Document above document | 15 | 21 |
| Code above document | 6 | 8 |

The first row holds in each of the three (68 to 8, 20 to 2, 26 to 2), and it fits repositories that
update documents with every change. A repository without that habit should not inherit a threshold
that assumes it. Per-repository training also keeps within dev:ADR-275 ruling 1.

**An earlier learned gate did not work.** With 16 inputs and randomly drawn folds, it was no better
than chance over `v5` (AUC 0.46). The seven-input gate is judged only on later commits than it was
trained on. Its result is stable: different warm-ups, refit intervals and regularisation gave 3 to 6
severe-loss commits on simt-social.

**The training budget can carry a confidence level.** Learn-then-Test (see the literature section)
tests a short, fixed list of thresholds from strictest to loosest and stops at the first that cannot
be shown to stay under the cap. This is the number of severe-loss commits it allows, to be 95%
confident that the true rate is at most 3%:

| Training commits | Severe-loss commits allowed |
| --- | --- |
| 99 | 0 |
| 300 | 3 |
| 1,000 | 20 |

The shipped trainer reads at most 300 commits, where the 1.5% budget allows 4. M5 compares the two
rules.

### Composite prompts

`+role-projection` over `v3`'s ranking is the only composite lever with a proven gain that clears
the cap: +0.0716 coverage, with 4 of 425 commits (0.94%) severe. `v6` should use it and leave the
ranking of each clause to `v3`. The gain has to be measured again once the composite stratum no
longer leaks.

### What v6 leaves out

These stay available in `v4` and `v5`. None has shown a gain that justifies its cost in `v6`:

- translation, code LSA, CCAE and query-term reweighting;
- calibrated and phase fusion, family weights and the per-repository ranker;
- dense ranking, which stays opt-in.

## What the replay shows

The replay merges stored top-20 lists under the rules above. For every commit scored, the gate was
trained only on earlier commits of the same repository. The first 100 commits of each repository only
train it. "Severe" counts commits over the three ranking strata, and brackets are 95% intervals.

### The frozen test

The gate's inputs were chosen while looking at simt-social. The rule was then frozen, with `v4` as
the main challenger and `hyper-walk`, `commit-walk` and `v5` as listed alternatives. Only after that
were simt-echo and simt-dev ranked. **These 260 commits are the fair test:**

| Ranking | Severe | `identifier-masked` | `lexical-heldout` | `verbose-body` | Average |
| --- | --- | --- | --- | --- | --- |
| **`v6`, `hyper-walk`** | 6 (2.3%) | +0.0555 | +0.0048 | +0.0494 | **+0.0366** |
| **`v6`, `v4`** (main choice) | 2 (0.8%) | +0.0395 | +0.0011 | +0.0420 | **+0.0275** |
| `v6`, `commit-walk` | 5 (1.9%) | +0.0463 | −0.0079 | +0.0575 | +0.0319 |
| `v6`, `v5` | 4 (1.5%) | +0.0342 | +0.0106 | +0.0200 | +0.0216 |
| `v5` as shipped | 26 (10.0%) | +0.0398 | +0.0162 | +0.0146 | +0.0235 |
| `v4` as shipped | 33 (12.7%) | +0.0473 | +0.0003 | +0.0432 | +0.0303 |

Direct comparison with `v5` as shipped, on the same commits:

| `v6` minus `v5` | `identifier-masked` | `lexical-heldout` | `verbose-body` | Average |
| --- | --- | --- | --- | --- |
| `hyper-walk` | +0.0158 (0.0000 to +0.0320) | −0.0115 (−0.0279 to +0.0052) | +0.0348 (+0.0150 to +0.0566) | **+0.0130 (+0.0021 to +0.0244)** |
| `v4` | −0.0002 (−0.0215 to +0.0196) | −0.0152 (−0.0362 to +0.0050) | +0.0274 (+0.0053 to +0.0501) | +0.0040 (−0.0108 to +0.0177) |

- **`hyper-walk` is the proposed challenger.** It has the highest average gain, its lead over `v5` is
  proven here, and it needs one extra channel instead of all of `v4`.
- **`v4` is the fallback.** It is the safest, but on these repositories it only ties with `v5` on
  average gain.
- **`v5` keeps the best `lexical-heldout` score** in this test. The difference is not proven, but it
  points the same way in both repositories. M3 looks for its cause.

### By repository

| Repository | Commits scored | Ranking | Severe | `identifier-masked` | `lexical-heldout` | `verbose-body` |
| --- | --- | --- | --- | --- | --- | --- |
| simt-social | 325 | `v6`, `v4` | 3 | +0.0639 | +0.0131 | +0.0544 |
| | | `v5` as shipped | 34 | +0.0369 | +0.0069 | +0.0474 |
| | | `v4` as shipped | 43 | +0.0635 | +0.0041 | +0.0637 |
| simt-echo | 140 | `v6`, `hyper-walk` | 0 | +0.0242 | +0.0023 | +0.0451 |
| | | `v6`, `v4` | 1 | +0.0215 | +0.0074 | +0.0528 |
| | | `v5` as shipped | 11 | +0.0260 | +0.0194 | +0.0068 |
| | | `v4` as shipped | 13 | +0.0230 | +0.0139 | +0.0507 |
| simt-dev | 120 | `v6`, `hyper-walk` | 6 | +0.0920 | +0.0076 | +0.0544 |
| | | `v6`, `v4` | 1 | +0.0606 | −0.0064 | +0.0298 |
| | | `v5` as shipped | 15 | +0.0558 | +0.0125 | +0.0235 |
| | | `v4` as shipped | 20 | +0.0756 | −0.0155 | +0.0346 |

Over all three repositories, 585 commits, `v6` with `v4` has 5 severe-loss commits (0.9%) where `v5`
has 60 and `v4` has 76. Its gains are +0.0530, +0.0078 (+0.0004 to +0.0157) and +0.0483. It changed
the first result on 161 of 1,683 prompts: 84 got better, 5 got worse and 72 did not change in score.
These figures include simt-social, so they are optimistic.

A gate that uses only the margin has 12 severe-loss commits on the same 585, with gains of +0.0350,
+0.0026 and +0.0299. That is below `v5`'s average gain. The learned gate is what puts `v6` ahead.

**Limits of this evidence:**

- One owner's repositories, and similar commit habits in all three.
- `hyper-walk` was one of four challengers tried. Picking the best of four flatters it a little.
- simt-social has no stored lists for `hyper-walk`, so that row does not exist.
- The lists hold 20 files per task, so gains from deeper ranks are approximate.
- Composite prompts were not replayed. Their losses come on top of these counts.
- The replay did not apply the exact-match rule.

## Can v6 pass every gate?

| Gate | Expected result | Confidence |
| --- | --- | --- |
| Non-inferiority, four strata | Pass | High: the merge bounds the harm on ranking tasks |
| Superiority, `identifier-masked` | Pass, about +0.04 to +0.055 | High |
| Superiority, `verbose-body` | Pass, about +0.04 to +0.05 | High |
| Superiority, `lexical-heldout` | About +0.001 to +0.008 | **Low to medium: the hardest gate** |
| Superiority, `real-composite` | Unknown until the leak is fixed | **Low** |
| Severe-loss cap, `v4` as challenger | About 1% from ranking, plus up to 0.9% from composites | Medium to high |
| Severe-loss cap, `hyper-walk` as challenger | About 2.3% from ranking, plus up to 0.9% from composites | **Low until M3 and M5 reduce it** |
| Net harm | Pass | High |
| Saturated first ranks | Pass, checked on the internal panel | High |

**The cap needs room to spare.** It compares the observed share with 3%, so a true rate close to 3%
fails about half the time:

| True severe-loss rate | Chance of passing at 425 commits | At 1,000 commits |
| --- | --- | --- |
| 1.5% | 0.99 | 1.00 |
| 2.0% | 0.91 | 0.99 |
| 2.5% | 0.73 | 0.87 |
| 3.0% | 0.49 | 0.55 |

The target is therefore **at most 2% in total**: about 1% from ranking and 1% from composites.

**`lexical-heldout` needs a larger panel, and probably a better challenger.** `v3` is already right
first on about 70% of these prompts, so there is little left to gain. The spread of per-task
differences is about 0.10, which gives this chance of proving a gain:

| True gain | 425 tasks | 600 tasks | 1,000 tasks | 2,000 tasks |
| --- | --- | --- | --- | --- |
| +0.005 | 0.27 | 0.34 | 0.47 | 0.72 |
| +0.008 | 0.50 | 0.62 | 0.81 | 0.97 |
| +0.011 | 0.73 | 0.85 | 0.97 | 1.00 |

**No unused repository here is large enough alone.** By a rough count of small commits that change a
non-test file, simt-social-api has about 455 and simt-work about 454. A panel of 1,000 needs several
repositories, and the harness accepts one per run today.

## What the literature says

Titles and dates were checked against arXiv. The findings come from reading the papers, except where
marked.

- **Risk control fits this design.** [Learn then Test](https://arxiv.org/abs/2110.01052) (2021) picks
  a threshold with a finite-sample guarantee on an error rate, and does not need the rate to change
  steadily with the threshold. The guarantee assumes independent samples from the same distribution.
  Commits drift over time, so it is a design tool here and not a proof.
- **Deviate from a safe ranker only on evidence.**
  [Oosterhuis and de Rijke](https://arxiv.org/abs/2102.05990) (2021) deploy a specialised ranker only
  where a lower bound on its improvement over the safe one is above zero.
- **Predicting which ranker wins is hard.** [Chifu et al.](https://arxiv.org/abs/2504.01101) (2025)
  report selectors far below the perfect choice. [Chauhan and
  Agarwal](https://arxiv.org/abs/2610.30612) (2026) find that a router on cheap features never beat
  fixed interpolation. This is why the merge limits the harm before any gate is trusted, and why the
  gate has to prove itself on repositories by other owners.
- **A calibrated gate can still miss its budget.** In [Bacellar](https://arxiv.org/abs/2609.22880)
  (2026), realised harm exceeded the budget in 6 of 9 settings. The threshold must be tested on
  commits it was not set on.
- **Smaller history units may improve the challenger.** [Ciborowska and
  Damevski](https://arxiv.org/abs/2112.14169) (2021) report MRR 0.096 when they index whole
  changesets, 0.331 for per-file changes and 0.355 for hunks. Their target is the commit that
  introduced a bug, so the size of the effect may not transfer.
- **The benefit of dense search is partly a benchmark artefact.** [Xue et
  al.](https://arxiv.org/abs/2611.20455) (2026, abstract only) attribute much of it to how lexical
  baselines are set up and to queries without rare identifiers.

No paper was found that certifies the rate of harmful first-rank swaps. The search was limited, so
that is not proof that none exists.

## 3. Milestones

Each milestone gets its own plan: `simt plan new "<milestone title>" --kind plans --yes`. Record it
with `simt plan done M1 --state planned --plan <document> --yes`.

| Milestone | Title | Tier | Plan | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| M1 | Repeat the frozen test on repositories by other owners | probe | docs/plans/archive/0027-repeat-the-v6-replay-on-repositories-by-other-owners.md | — | Complete | docs/plans/archive/0027-repeat-the-v6-replay-on-repositories-by-other-owners.md — bbd345bc921ab972ff924bf08e16085ccc890d71 |
| M2 | Stop the composite stratum leaking its answers | test | docs/plans/archive/0028-stop-the-composite-stratum-leaking-its-answers.md | — | Complete | docs/plans/archive/0028-stop-the-composite-stratum-leaking-its-answers.md — 460ad7f3665426af615f2e565f46710590ff8628 |
| M3 | Choose the challenger and cut its severe losses | benchmark | — | M1 | Accepted | Not done: M1 returned stop (plan 0027, GR02) |
| M4 | Add the v6 mode with the bounded merge and no swaps | feature | — | M3 | Accepted | Not done: M1 returned stop (plan 0027, GR02) |
| M5 | Train the swap gate on each repository's own commits | feature | — | M4 | Accepted | Not done: M1 returned stop (plan 0027, GR02) |
| M6 | Pack v6 composites with role projection | feature | — | M2,M4 | Accepted | Not done: M1 returned stop (plan 0027, GR02) |
| M7 | Bound the cost of running two rankings | benchmark | — | M5,M6 | Accepted | Not done: M1 returned stop (plan 0027, GR02) |
| M8 | Improve the challenger with per-file history units | research | — | M3 | Accepted | Not done: M1 returned stop (plan 0027, GR02) |
| M9 | Register the contract and draw a pooled sealed panel | research | — | M2,M5,M6,M8 | Accepted | Not done: M1 returned stop (plan 0027, GR02) |
| M10 | Qualify v6 once and record the verdict | benchmark | — | M7,M9 | Accepted | Not done: M1 returned stop (plan 0027, GR02) |

### M1 — Repeat the frozen test on repositories by other owners

**Kind.** probe.

**Condition.** None. This is the cheapest test that can stop the whole idea, so it comes first.

**Work.** Pick at least three public repositories by different owners, pinned by commit, with 200 or
more usable commits each. Include at least one that rarely updates documents with its code. Rebuild
the replay from the description at the end of this document, with the gate unchanged and `hyper-walk`
as the challenger. Report `v4` as the challenger beside it. These repositories become development
data and cannot join the sealed panel.

For 220 to 240 commits on ten workers, simt-echo took about 20 minutes and simt-dev about 40.
simt-app needed over 4 minutes per commit and was dropped for that reason, so prefer small
repositories.

**Accept.** A report gives severe-loss commits and the gain per stratum for each repository. Continue
only if one challenger meets all three conditions on the pooled commits:

- its average gain over `v5` as shipped is above 0, with the interval above 0;
- its severe-loss commits on ranking tasks are at most 2.5%;
- no repository has a negative mean against `v3` on any ranking stratum with its interval below 0.

If none does, stop. Record the result and close this document without building `v6`.

### M2 — Stop the composite stratum leaking its answers

**Kind.** test.

**Condition.** None.

**Work.** Index each composite task at the parent of its **oldest** commit, and drop tasks whose
correct files do not exist there. Score `full-v3`, `+role-projection`, `full-v4` and `full-v5` on the
old and the new version of the same tasks.

**Accept.** A test fails when any commit quoted in a composite prompt is an ancestor of, or equal to,
the indexed base. A report states how much of each arm's composite gain was the leak. A development
decision records the new mining rule and repins the `v3` reference if it moves.

### M3 — Choose the challenger and cut its severe losses

**Kind.** benchmark.

**Condition.** M1 passes. Otherwise this milestone and everything after it is dropped.

**Work.** On the development repositories, measure:

- the two shared changes behind the loss floor, one at a time;
- `v3` plus `hyper-walk` with both shared changes off;
- `v4` without calibrated fusion, as a second candidate;
- which part of `v5` gives its higher `lexical-heldout` score, and whether `hyper-walk` can use it;
- the 6 severe-loss commits of `hyper-walk` on simt-dev, one by one;
- how much of the gain remains if `v3` only ranks documents higher.

**Accept.** The report names one challenger, its exact channels, and its helpful and harmful swap
counts. It names the cause of the floor. The chosen challenger still beats `v5` as shipped on average
gain, with the interval above 0, and has at most 1.5% severe-loss commits on ranking tasks.

### M4 — Add the v6 mode with the bounded merge and no swaps

**Kind.** feature.

**Condition.** None beyond its dependency.

**Work.** Add `--retrieval v6` as an opt-in mode: `v3`'s ranking, the challenger from M3 and the
merge. Reuse `v3`'s channel results wherever the inputs are identical. Two harness traps need fixing
first:

- `evaluateRetrievalGates` applies this contract only to suites named `v4` or `v5`
  ([`retrieval-ablation.mjs:310`](../../../packages/bench/src/retrieval-ablation.mjs));
- `armRetrievalMode` treats an unknown arm as `v2`
  ([`qualify-retrieval.mjs:162`](../../../scripts/qualify-retrieval.mjs)).

`simt brief` shows only the files whose path or symbols match the prompt when there are any
([`assemble.mjs:468`](../../../src/brief/assemble.mjs)). The merge must hold on that displayed order
too, not only on `simt map`'s.

**Accept.**

- A property test over generated lists shows that no ranking task can lose 0.25 or more without a
  swap.
- `v6` equals `v3` on a repository with no usable history.
- The pinned `v3` rankings do not move.
- Switching between `v3` and `v6` needs no rebuild.

### M5 — Train the swap gate on each repository's own commits

**Kind.** feature.

**Condition.** None beyond its dependency.

**Work.** Train the gate at index time beside the existing models, on up to 300 commits, and refit
every 25 new commits as they do. Three things differ from the replay and need care:

- **The trainer has no real `v3` order.** [`training.mjs:251`](../../../src/index/training.mjs) has to
  record `v3`'s true ranking for each past commit.
- **Past rankings are approximated.** The replay used an index built at each commit. The trainer
  estimates the same rankings from one index, so the two must be compared.
- **The trainer has no masked prompts.** It uses commit subjects and bodies only, while the replay
  also trained on `identifier-masked`.

Compare the 1.5% budget with Learn-then-Test. Show each swap in `map --explain`: both files, the
gate's score and its threshold.

**Accept.**

- The gate trained by the shipped trainer keeps at least 90% of the replay's average gain, with at
  most 1% severe-loss commits on ranking tasks.
- Repeated index runs give a byte-identical gate.
- A repository with fewer than 100 usable commits gets no swaps.
- A decision records the inputs, the budget and the challenger.

### M6 — Pack v6 composites with role projection

**Kind.** feature.

**Condition.** If M2 shows that `+role-projection` still gains without the leak, then this milestone;
otherwise `v6` keeps `v3`'s composite packing and Decision 1 has to cover `real-composite` as well.

**Work.** Rank each clause with `v3`, then apply role projection and its precision gate.

**Accept.** On the corrected stratum, coverage improves with its interval above 0, and at most 1% of
commits are a severe loss.

### M7 — Bound the cost of running two rankings

**Kind.** benchmark.

**Condition.** None beyond its dependencies.

**Work.** On this repository, `v3` takes 45.8 ms per query, `v5` 85.1 ms and `v4` 172.7 ms. At
50,000 files with a long history, the medians are 141 ms for `v3`, 148 ms for `v4` and 153 ms for
`v5`, so `v3` itself is already above the 120 ms target there. `v6` with `hyper-walk` should add only
the walk and the merge. Its cost is not measured yet. With `v4` as the challenger it would cost at
least as much as `v4`. Measure the added index time for training the gate as well.

**Accept.** `v6` is no slower than `v5` on this repository. At 50,000 files its median is within 15%
of `v3`'s. The report includes the 95th percentile and the index build time.

### M8 — Improve the challenger with per-file history units

**Kind.** research.

**Condition.** If M3's challenger gains less than +0.010 on `lexical-heldout`, then this milestone;
otherwise mark it Accepted with M3's figures as the reason. On today's figures it is needed.

**Work.** The gate can only choose among the challenger's proposals, so a better challenger is
the main way to gain more at the same risk. Test in this order:

1. **Per-file change units.** Match the prompt against each commit's change to one file instead of
   the whole commit, and take the best match per file.
2. **Sibling evidence.** In `lexical-heldout`, 55 tasks have the correct file at `v3`'s rank 2 or 3,
   and in 21 of them it is in the same directory as `v3`'s first file. Test whether recent edits and
   changed symbols separate files in one directory.

**Accept.** The report gives helpful and harmful swaps for each idea on left-out repositories. An
idea is kept only if it raises the gain on `lexical-heldout` without raising severe losses.

### M9 — Register the contract and draw a pooled sealed panel

**Kind.** research.

**Condition.** None beyond its dependencies.

**Work.** Let one qualification pool several repositories, and report each one separately as well.
Draw at least 1,000 `lexical-heldout` tasks, using simt-work, simt-social-api and public repositories
pinned by commit. Every candidate so far belongs to one owner, so public repositories also test
whether the result holds for other people's commit habits. Size the corrected composite stratum from
its measured spread.

**Accept.** Before any arm runs on the panel, a decision records:

- the gates, the primary endpoints and the answers to the decisions below;
- the evaluator commit, the challenger, the gate's inputs and its budget;
- the panel's digest, and each gate's power at the gain M5 and M6 lead us to expect. Power is at
  least 0.80 for every superiority gate.

### M10 — Qualify v6 once and record the verdict

**Kind.** benchmark.

**Condition.** None beyond its dependencies.

**Work.** Run `full-v3`, `full-v4`, `full-v5` and `full-v6` once on the sealed panel, and the internal
panel for the saturated strata and the `v3` reference.

**Accept.** A decision records the verdict and supersedes dev:ADR-317 ruling 1 if `v6` passes every
gate and meets Decision 2. If `v6` fails either, `v3` stays the default and the panel is spent.

## Decisions needed

Each has to be recorded before M9 draws the panel.

1. **Is a small but proven gain on `lexical-heldout` enough?** The gate passes any interval above 0,
   while dev:ADR-306 ruling 4 calls 0.03 the smallest gain worth a new default. *Recommended:* keep
   the gate as written, and require the 0.03 minimum on `identifier-masked` and `verbose-body`, where
   `v6` measured +0.0395 to +0.0555. Requiring it on `lexical-heldout` would rule out `v6` before it is
   built.
2. **What counts as better than `v5`?** *Recommended:* a higher average RR gain over the three
   ranking strata, with the interval above 0, and fewer severe-loss commits. Requiring a proven win on
   every stratum would need far more data than these repositories hold, and `v5` is currently ahead on
   `lexical-heldout`.
3. **May closed panels be used for development?** *Recommended:* yes, for a new mode that will be
   judged on another panel. dev:ADR-317 ruling 2 forbids re-scoring `v4` and `v5` there and does not
   mention a new mode, so this needs a ruling. This document only re-read simt-social's archived
   lists. It ran nothing new on that panel.
4. **May the panels include public repositories?** *Recommended:* yes. They are cloned once, pinned
   by commit and used only for measurement. Without them, M1 cannot answer its question.

## Risks

- **The gain may be a documentation habit.** All three repositories update documents with their code.
  Elsewhere the gate should learn to swap less, and `v6` would then stay closer to `v3`: safe, but
  with less to show. M1 tests this first.
- **Rates move between repositories.** `v5` had 2.76% severe-loss commits on the internal panel and
  13.18% on the sealed one. Gated `hyper-walk` had 0 of 140 on simt-echo and 6 of 120 on simt-dev.
- **`v4` and `v5` were developed on simt-dev.** Their figures there may be flattering, which makes
  that comparison harder for `v6`, not easier.
- **Some "losses" are not errors.** For 196 of the 425 `lexical-heldout` commits on simt-social, every
  correct file is documentation. A code file ranked above it counts as a loss even when it would help
  the reader. This document does not propose changing the metric.
- **`v6` changes few first results**, about one prompt in ten. M10 should report how many change and
  how often that helps.

## Not proposed

- Raising the 3% cap, or changing any gate because of the simt-social results.
- Retuning `v4` or `v5`.
- A neural reranker or embeddings in the default mode.
- Retrying ideas that were already measured and rejected: a rule that narrows the commit walk (RV16),
  walk features for the ranker (RV30), or a minimum effect for adoption (RV41). They are recorded in
  [Review 0006](../../reviews/archive/0006-retrieval-v4-and-v5-path-to-qualification.md).

## How the replay was done

The simt-social inputs are the three files in `evidence/review-0006-rv26/`. The simt-echo and simt-dev
lists were made for this document and are not in the repository. Neither is the script. M1 rebuilds
both from this description.

- **New lists.** `scripts/qualify-retrieval.mjs` at `3ba142e6`, `--suite v5`, the three ranking strata
  and package decisions frozen at `35bca1de`. The arms were `full-v3`, `full-v4`, `full-v5`,
  `+commit-walk` and `+hyper-walk`. The `v5` suite does not list `+commit-walk`, so a scratch copy
  added it.
- **New panels.** `mineV4Corpus` over the newest 240 usable commits of simt-echo at `60c2f1d` and the
  newest 220 of simt-dev at `3ba142e6`. That gives 715 and 659 ranking tasks.
- **Merge.** Take the top 20 from `full-v3` and from the challenger, and merge them under the limits
  above. RR comes from the merged list. When no correct file is in it, the challenger's recorded RR is
  used, capped at 1/21.
- **History support.** The share of a file's summed channel scores that comes from `commit_ir`,
  `commit_walk`, `hyper_walk`, `coupling`, `translation` and `code_lsa`.
- **Gate.** Logistic regression on the swaps that change RR, each weighted by the size of the change,
  with an L2 penalty of 3. It needs at least 12 such swaps. The threshold is chosen on the training
  commits as described above, and is never below even odds.
- **Time order.** Commits follow each repository's first-parent history. The gate is refitted every 20
  commits on all earlier ones, starting at commit 101. Using only the newest 300 changed one severe
  loss on simt-social and nothing on simt-echo.
- **Severe losses.** Counted per commit across the three ranking strata.
- **Intervals.** At least 4,000 bootstrap resamples, drawn by commit.
- **Check.** RR computed from the stored simt-social lists matches the receipt on every ranking task
  whose correct file is in the top 20.
- **Composite leak.** Each clause was matched to its commit by subject, and its position in the
  history was compared with the task's base.
