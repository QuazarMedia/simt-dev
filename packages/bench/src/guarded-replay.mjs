// Offline replay of a guarded challenger: stored v3 and challenger lists are merged under fixed
// limits, and a swap of the first result is decided by a gate trained on earlier commits only.
// Plan 0027 froze every constant here before the repositories it is meant for were ranked.

import { isDocPath } from '../../../src/brief/kind.mjs';
import { round6, sigmoid } from '../../../src/index/cord-calibrate.mjs';
import { DEFAULT_BOOTSTRAP_SEED, createRng, mean } from '../../../src/measure/stats.mjs';
import { V4_LEDGER_SEVERE_DROP, V4_TARGETED_STRATA } from './retrieval-ablation.mjs';
import { summarizeLedgerUnits } from './retrieval-contract.mjs';
import { gradeRanking } from './retrieval-metrics.mjs';

export const RANKING_STRATA = Object.freeze(V4_TARGETED_STRATA.filter((stratum) => stratum !== 'real-composite'));
export const CHAMPION = 'full-v3';
/** The shipped arm the first go condition compares a challenger with. */
export const RIVAL = 'full-v5';

/** Lowest rank in the merged list of the champion's first three files. */
const LOWEST_RANK = Object.freeze([1, 3, 11]);
const LOWEST_RANK_OF_FIRST_WHEN_SWAPPED = 2;
const HISTORY_CHANNELS = new Set(['commit_ir', 'commit_walk', 'hyper_walk', 'coupling', 'translation', 'code_lsa']);
const L2_PENALTY = 3;
const MIN_INFORMATIVE_SWAPS = 12;
const EVEN_ODDS = 0.5;
/** At most 15 per 1,000 training commits, as integers so that the edge is exact. */
const TRAINING_SEVERE_PER_MILLE = 15;
export const WARMUP_COMMITS = 100;
export const REFIT_EVERY = 20;
const NEVER_SWAP = 1;
/** A first correct file that no merged list holds sits below both stored top-20 lists. */
const UNLISTED_RR_CAP = 1 / 21;
const GO_MAX_SEVERE_SHARE = 0.025;
const SAMPLES = 4000;

/**
 * The challenger's order, then the champion's files it does not list, with the champion's first
 * three files held no lower than their limits. No file is dropped.
 */
export function mergeRankings(champion, challenger, { swap = false } = {}) {
  const order = [...new Set([...challenger, ...champion])];
  const limits = new Map(champion.slice(0, LOWEST_RANK.length).map((path, index) => [
    path, index === 0 && swap ? LOWEST_RANK_OF_FIRST_WHEN_SWAPPED : LOWEST_RANK[index],
  ]));
  const merged = [];
  const placed = new Set();
  let next = 0;
  while (merged.length < order.length) {
    let path = [...limits].find(([file, rank]) => rank <= merged.length + 1 && !placed.has(file))?.[0];
    if (path === undefined) {
      while (placed.has(order[next])) next += 1;
      path = order[next];
    }
    merged.push(path);
    placed.add(path);
  }
  return merged;
}

/** Share of a file's summed channel scores that comes from the channels reading commit history. */
export function historySupport(channels) {
  let total = 0;
  let history = 0;
  for (const [channel, value] of Object.entries(channels ?? {})) {
    total += value;
    if (HISTORY_CHANNELS.has(channel)) history += value;
  }
  return total > 0 ? history / total : 0;
}

/** The seven gate inputs for two `[path, score, channels]` lists. A file a list lacks scores 0 there. */
export function swapInputs(champion, challenger) {
  const [first] = champion;
  const [proposed, second] = challenger;
  const scoreIn = (list, path) => list.find(([file]) => file === path)?.[1] ?? 0;
  const lead = proposed[1] ?? 0;
  const firstScore = first[1] ?? 0;
  const toDoc = isDocPath(proposed[0]);
  const fromDoc = isDocPath(first[0]);
  return [
    historySupport(first[2]),
    historySupport(proposed[2]),
    lead - scoreIn(challenger, first[0]),
    lead - (second?.[1] ?? 0),
    Number(toDoc && !fromDoc),
    Number(!toDoc && !fromDoc),
    firstScore > 0 ? scoreIn(champion, proposed[0]) / firstScore : 0,
  ];
}

/**
 * Logistic regression of "the swap helps" on the swaps that change RR, each weighted by the size of
 * the change, with an unpenalised intercept. Null when there are too few such swaps to fit.
 */
export function fitSwapGate(swaps) {
  const rows = swaps.filter(({ delta }) => delta !== 0);
  if (rows.length < MIN_INFORMATIVE_SWAPS) return null;
  const weights = rows.map(({ delta }) => Math.abs(delta));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  // Centred inputs leave every slope unchanged, the intercept being unpenalised, and keep the
  // coordinate steps from crawling along the correlation with the intercept.
  const centre = rows[0].x.map((_, j) => rows.reduce((sum, row, i) => sum + weights[i] * row.x[j], 0) / total);
  const columns = [rows.map(() => 1), ...centre.map((middle, j) => rows.map((row) => row.x[j] - middle))];
  const beta = columns.map(() => 0);
  const z = rows.map(() => 0);
  for (let sweep = 0; sweep < 1000; sweep += 1) {
    let largest = 0;
    for (const [j, column] of columns.entries()) {
      const penalty = j === 0 ? 0 : L2_PENALTY;
      let gradient = penalty * beta[j];
      let curvature = penalty;
      for (const [i, value] of column.entries()) {
        const p = sigmoid(z[i]);
        gradient += weights[i] * (p - Number(rows[i].delta > 0)) * value;
        curvature += weights[i] * p * (1 - p) * value * value;
      }
      if (!(curvature > 0)) continue;
      const step = Math.max(-1, Math.min(1, -gradient / curvature));
      beta[j] += step;
      for (const [i, value] of column.entries()) z[i] += step * value;
      largest = Math.max(largest, Math.abs(step));
    }
    if (largest < 1e-8) break;
  }
  const slopes = beta.slice(1);
  return [beta[0] - slopes.reduce((sum, slope, j) => sum + slope * centre[j], 0), ...slopes];
}

export const gateProbability = ([intercept, ...slopes], x) => (
  sigmoid(slopes.reduce((sum, slope, j) => sum + slope * x[j], intercept))
);

/**
 * The threshold with the highest total gain that keeps severe-loss training commits within budget;
 * a swap is taken only above it. Ties keep the stricter threshold.
 *
 * @param rows one per possible swap: `{ commit, p, delta, severe }`
 * @param commits the number of training commits
 * @param severeAnyway commits that are a severe loss without any swap
 */
export function chooseThreshold(rows, commits, severeAnyway = []) {
  const sorted = [...rows].sort((a, b) => b.p - a.p);
  const severe = new Set(severeAnyway);
  let best = { threshold: NEVER_SWAP, gain: 0 };
  let gain = 0;
  let index = 0;
  while (index < sorted.length && sorted[index].p > EVEN_ODDS) {
    const { p } = sorted[index];
    for (; index < sorted.length && sorted[index].p === p; index += 1) {
      gain += sorted[index].delta;
      if (sorted[index].severe) severe.add(sorted[index].commit);
    }
    if (severe.size * 1000 > TRAINING_SEVERE_PER_MILLE * commits) break;
    if (gain > best.gain + 1e-9) best = { threshold: Math.max(EVEN_ODDS, sorted[index]?.p ?? EVEN_ODDS), gain };
  }
  return best.threshold;
}

const isSevere = (reference, rr) => round6(reference - rr) >= V4_LEDGER_SEVERE_DROP;

function arm(task, name) {
  const entry = task.arms[name];
  if (!entry?.top || entry.rr === null) throw new Error(`commit ${task.sha} has a task without a graded ${name} ranking`);
  return entry;
}

/** One task as the gate sees it: its RR with and without a swap, and the inputs when a swap exists. */
export function prepareTask(task, challengerName) {
  const champion = arm(task, CHAMPION);
  const challenger = arm(task, challengerName);
  const paths = (entry) => entry.top.map(([path]) => path);
  const rr = (swap) => gradeRanking(mergeRankings(paths(champion), paths(challenger), { swap }), task.gold).reciprocalRank
    || Math.min(challenger.rr, UNLISTED_RR_CAP);
  const swappable = champion.top.length > 0 && challenger.top.length > 0 && champion.top[0][0] !== challenger.top[0][0];
  const plain = rr(false);
  const swapped = swappable ? rr(true) : plain;
  return {
    stratum: task.stratum,
    reference: champion.rr,
    plain,
    swapped,
    delta: round6(swapped - plain),
    x: swappable ? swapInputs(champion.top, challenger.top) : null,
  };
}

/** The gate trained on these commits only: `{ weights, threshold }`, or null for no swaps. */
export function trainGate(commits) {
  const swaps = [];
  const severeAnyway = [];
  for (const [commit, tasks] of commits.entries()) {
    for (const task of tasks) {
      if (isSevere(task.reference, task.plain)) severeAnyway.push(commit);
      if (task.x) swaps.push({ ...task, commit });
    }
  }
  const weights = fitSwapGate(swaps);
  if (!weights) return null;
  const rows = swaps.map(({ commit, x, delta, reference, swapped }) => ({
    commit, delta, p: gateProbability(weights, x), severe: isSevere(reference, swapped),
  }));
  return { weights, threshold: chooseThreshold(rows, commits.length, severeAnyway) };
}

/**
 * Scored commits in order: the gate is refitted every `REFIT_EVERY` commits on all earlier ones,
 * and the first `WARMUP_COMMITS` only train it.
 *
 * @param commits oldest first, each a list of prepared tasks
 */
export function walkForward(commits) {
  const scored = [];
  let gate = null;
  for (let index = WARMUP_COMMITS; index < commits.length; index += 1) {
    if ((index - WARMUP_COMMITS) % REFIT_EVERY === 0) gate = trainGate(commits.slice(0, index));
    scored.push(commits[index].map((task) => {
      const swap = Boolean(gate && task.x && gateProbability(gate.weights, task.x) > gate.threshold);
      return { ...task, swap, rr: swap ? task.swapped : task.plain };
    }));
  }
  return scored;
}

/**
 * The commits of one receipt with their ranking tasks, oldest first.
 *
 * @param history `{ sha, files }` oldest first; `files` is the correct-file set of the commit
 */
export function receiptCommits(receipt, history) {
  const bySha = new Map();
  for (const task of Object.values(receipt.tasks)) {
    if (!RANKING_STRATA.includes(task.stratum)) continue;
    if (!bySha.has(task.sha)) bySha.set(task.sha, []);
    bySha.get(task.sha).push(task);
  }
  const commits = history.filter(({ sha }) => bySha.has(sha)).map(({ sha, files }) => ({
    sha,
    tasks: bySha.get(sha).sort((a, b) => RANKING_STRATA.indexOf(a.stratum) - RANKING_STRATA.indexOf(b.stratum))
      .map((task) => ({ ...task, gold: files })),
  }));
  if (commits.length !== bySha.size) {
    throw new Error(`the history lacks ${bySha.size - commits.length} of ${bySha.size} receipt commits`);
  }
  return commits;
}

function percentiles(values) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  return [values[Math.floor(0.025 * (values.length - 1))], values[Math.ceil(0.975 * (values.length - 1))]];
}

/**
 * Mean gain per stratum and the mean of the three, with 95% intervals from commits drawn with
 * replacement.
 *
 * @param commits each a list of `{ stratum, gain }`
 */
export function summarizeGains(commits, { samples = SAMPLES, seed = DEFAULT_BOOTSTRAP_SEED } = {}) {
  const cells = commits.map((tasks) => RANKING_STRATA.map((stratum) => (
    tasks.filter((task) => task.stratum === stratum).map(({ gain }) => gain)
  )).map((gains) => [gains.reduce((sum, gain) => sum + gain, 0), gains.length]));
  const measure = (indexes) => {
    const means = RANKING_STRATA.map((_, s) => {
      let sum = 0;
      let count = 0;
      for (const index of indexes) {
        sum += cells[index][s][0];
        count += cells[index][s][1];
      }
      return count ? sum / count : null;
    });
    return [...means, means.includes(null) ? null : mean(means)];
  };
  const rng = createRng(seed);
  const draws = Array.from({ length: samples }, () => measure(cells.map(() => Math.floor(rng() * cells.length))));
  const summaries = measure([...cells.keys()]).map((value, column) => {
    const ci = percentiles(draws.map((draw) => draw[column]).filter((draw) => draw !== null));
    return value === null || !ci ? null : { mean: round6(value), ci95: ci.map(round6) };
  });
  return {
    strata: Object.fromEntries(RANKING_STRATA.map((stratum, column) => [stratum, summaries[column]])),
    average: summaries.at(-1),
  };
}

function summarizeRanking(commits) {
  const rows = commits.flatMap((tasks, unit) => tasks.map(({ reference, rr }) => ({
    unit, severe: isSevere(reference, rr), severeGain: false,
  })));
  const { severeLossUnits, lossUnitShare } = summarizeLedgerUnits(rows, { samples: 1, seed: DEFAULT_BOOTSTRAP_SEED });
  const gains = commits.map((tasks) => tasks.map(({ stratum, reference, rr }) => ({ stratum, gain: rr - reference })));
  return { severeCommits: severeLossUnits, severeShare: round6(lossUnitShare), ...summarizeGains(gains) };
}

function summarizeChallenger(scored, rival) {
  const swaps = { made: 0, better: 0, worse: 0 };
  for (const task of scored.flat()) {
    if (!task.swap) continue;
    swaps.made += 1;
    swaps.better += Number(task.delta > 0);
    swaps.worse += Number(task.delta < 0);
  }
  const unswapped = scored.map((tasks) => tasks.map((task) => ({ ...task, rr: task.plain })));
  return {
    ...summarizeRanking(scored),
    swaps,
    unswappedSevereCommits: summarizeRanking(unswapped).severeCommits,
    minusRival: summarizeGains(scored.map((tasks, c) => tasks.map(({ stratum, rr }, t) => ({
      stratum, gain: rr - rival[c][t].rr,
    })))),
  };
}

/**
 * The report over one or more repositories and plan 0027's three go conditions.
 *
 * @param repositories `{ name, commits }` with the commits of `receiptCommits`
 */
export function replayGuarded(repositories, { challengers, shipped }) {
  if (!shipped.includes(RIVAL)) throw new Error(`the go conditions need ${RIVAL} among the shipped arms`);
  const runs = repositories.map(({ name, commits }) => {
    if (commits.length <= WARMUP_COMMITS) throw new Error(`${name} has no commit after the ${WARMUP_COMMITS} that only train`);
    const later = commits.slice(WARMUP_COMMITS);
    const asShipped = Object.fromEntries(shipped.map((armName) => [armName, later.map(({ tasks }) => tasks.map((task) => ({
      stratum: task.stratum, reference: arm(task, CHAMPION).rr, rr: arm(task, armName).rr,
    })))]));
    const guarded = Object.fromEntries(challengers.map((challenger) => [
      challenger, walkForward(commits.map(({ tasks }) => tasks.map((task) => prepareTask(task, challenger)))),
    ]));
    return { name, commits: commits.length, scored: later.length, asShipped, guarded };
  });

  const report = (subset) => ({
    commits: subset.reduce((sum, run) => sum + run.commits, 0),
    scored: subset.reduce((sum, run) => sum + run.scored, 0),
    shipped: Object.fromEntries(shipped.map((name) => [name, summarizeRanking(subset.flatMap((run) => run.asShipped[name]))])),
    challengers: Object.fromEntries(challengers.map((name) => [name, summarizeChallenger(
      subset.flatMap((run) => run.guarded[name]), subset.flatMap((run) => run.asShipped[RIVAL]),
    )])),
  });
  const perRepository = Object.fromEntries(runs.map((run) => [run.name, report([run])]));
  const pooled = report(runs);
  const conditions = Object.fromEntries(challengers.map((name) => {
    const { minusRival, severeShare } = pooled.challengers[name];
    const met = {
      aboveRival: minusRival.average !== null && minusRival.average.mean > 0 && minusRival.average.ci95[0] > 0,
      severeWithinCap: severeShare <= GO_MAX_SEVERE_SHARE,
      noRepositoryHarmed: Object.values(perRepository).every(({ challengers: byName }) => (
        Object.values(byName[name].strata).every((row) => row !== null && !(row.mean < 0 && row.ci95[1] < 0))
      )),
    };
    return [name, { ...met, go: Object.values(met).every(Boolean) }];
  }));
  return {
    repositories: perRepository,
    pooled,
    conditions,
    verdict: Object.values(conditions).some(({ go }) => go) ? 'go' : 'stop',
  };
}
