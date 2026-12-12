import { cmp } from '../util/sort.mjs';
import { SEVERE_DROP, perCommit, selectArm } from './adoption-guard.mjs';
import {
  V4_CALIBRATED_CHANNELS, V4_DEFAULT_MAX_PHI, V4_DEFAULT_WEIGHTS, fuseCalibratedChannels,
} from './calibrate.mjs';
import { CHANNEL_FAMILIES } from './cord-calibrate.mjs';
import { groupCommitViews } from './learning-views.mjs';
import { fuseQppChannels } from './qpp.mjs';
import { recallAtK, reciprocalRank } from './ranker-guard.mjs';

function listsFromExample(ex, allowedChannels) {
  // A v5 example keeps the lists serving fuses under `lists`; v4 keeps them under `v4Lists`.
  if (Array.isArray(ex.v4Lists) && ex.v4Lists.length) return ex.v4Lists;
  if (Array.isArray(ex.lists) && ex.lists.length) return ex.lists;
  const present = new Set();
  for (const c of ex.candidates ?? []) {
    for (const id of Object.keys(c.channels ?? {})) {
      if (!allowedChannels || allowedChannels.has(id)) present.add(id);
    }
  }
  const lists = [];
  for (const id of [...present].sort(cmp)) {
    const items = (ex.candidates ?? [])
      .filter((c) => c.channels?.[id])
      .sort((a, b) => (a.channels[id].rank ?? 999999) - (b.channels[id].rank ?? 999999) || cmp(a.path, b.path))
      .map((c) => ({
        path: c.path,
        score: Number.isFinite(c.channels[id].score) ? c.channels[id].score : (1 / Math.max(1, c.channels[id].rank ?? 1)),
      }));
    if (!items.length) continue;
    lists.push({
      id,
      weight: V4_DEFAULT_WEIGHTS[id] ?? 1,
      ...(V4_DEFAULT_MAX_PHI[id] !== undefined ? { maxPhi: V4_DEFAULT_MAX_PHI[id] } : {}),
      items,
    });
  }
  return lists;
}

/** One example's change in reciprocal rank and Recall@10 from calibrating, against the order served without it. */
function calibrationDeltas(ex, calibration, allowedSet) {
  const positives = ex.positives?.length
    ? ex.positives
    : (ex.candidates ?? []).filter((c) => c.label).map((c) => c.path);
  const lists = listsFromExample(ex, allowedSet);
  if (!lists.length) return { dm: 0, dr: 0 };
  // An adopted calibration pools the history families on every query. The order it is judged
  // against is what serving ranks without it, which pools only behind a confident leader; an
  // example that does not record that decision is compared pooled.
  const qppOrder = fuseQppChannels(lists, ex.v4PoolsHistory === false ? {} : { families: CHANNEL_FAMILIES })
    .ranked.map((r) => r.path);
  const calOrder = fuseCalibratedChannels(lists, calibration, { adopted: true, families: CHANNEL_FAMILIES }).ranked.map((r) => r.path);
  return {
    dm: reciprocalRank(calOrder, positives) - reciprocalRank(qppOrder, positives),
    dr: recallAtK(calOrder, positives, 10) - recallAtK(qppOrder, positives, 10),
  };
}

/**
 * Held-out adoption guard for `calibrated-fusion` vs `fuseQppChannels` on the same `v4`
 * channels, over the holdout and the `rolling` out-of-fold fits `fitChannelCalibration` collects.
 * Each rolling fit judges only the commits after the folds it was fit on; the holdout judges
 * the calibration that is stored. See `selectArm` for the tests.
 */
export function evaluateCalibrationAdoption(examples, calibration, { channels = null, rolling = [] } = {}) {
  const holdout = (examples ?? []).filter((ex) => ex.fold === 'holdout');
  const holdoutCommits = groupCommitViews(holdout).length;
  if (holdoutCommits < 5 || !calibration?.curves) {
    return {
      adopted: 0,
      holdoutCount: holdoutCommits,
      holdoutViews: holdout.length,
      severeDropRate: 0,
      deltaMrrMean: 0,
      deltaMrrLower95: 0,
      deltaR10Mean: 0,
      deltaR10Lower95: 0,
      reason: 'insufficient-holdout',
    };
  }

  const allowedSet = Array.isArray(channels) && channels.length
    ? new Set(channels)
    : new Set(V4_CALIBRATED_CHANNELS);
  const judged = [
    ...rolling.map((fit) => ({ examples: fit.examples, calibration: fit.calibration })),
    { examples: holdout, calibration },
  ];
  const evaluated = judged.flatMap((part) => part.examples);
  const deltas = judged.flatMap((part) => part.examples.map((ex) => calibrationDeltas(ex, part.calibration, allowedSet)));
  const { selected, entries, failedTest, reason } = selectArm([{
    eta: 1,
    mrr: perCommit(evaluated, deltas.map((d) => d.dm)),
    r10: perCommit(evaluated, deltas.map((d) => d.dr)),
    severe: perCommit(evaluated, deltas.map((d) => Number(d.dm <= SEVERE_DROP))),
  }]);
  const [stats] = entries;

  return {
    adopted: selected ? 1 : 0,
    holdoutCount: holdoutCommits,
    holdoutViews: holdout.length,
    evaluatedCommits: stats.commits,
    severeDropRate: stats.severeDropRate,
    severeDropUpper95: stats.severeDropUpper95,
    deltaMrrMean: stats.deltaMrrMean,
    deltaMrrLower95: stats.deltaMrrLower95,
    deltaR10Mean: stats.deltaR10Mean,
    deltaR10Lower95: stats.deltaR10Lower95,
    ...(failedTest ? { failedTest } : {}),
    reason: selected ? 'adopted' : (reason === 'regression-budget-exceeded' ? reason : 'holdout-guard-failed'),
  };
}
