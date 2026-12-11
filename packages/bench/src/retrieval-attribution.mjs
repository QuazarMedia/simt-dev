import { V4_DEFAULT_LEVERS, V5_DEFAULT_LEVERS } from '../../../src/index/retrieval-mode.mjs';
import { cmp } from '../../../src/util/sort.mjs';

// These levers shape the packed brief, not the ranking, so removing one cannot move a gold file's rank.
export const NON_RANKING_LEVERS = Object.freeze(['conformal-brief', 'exact-pack', 'role-projection', 'anchor-pack']);
const NON_RANKING = new Set(NON_RANKING_LEVERS);
const DEFAULT_LEVERS = Object.freeze({ 'full-v4': V4_DEFAULT_LEVERS, 'full-v5': V5_DEFAULT_LEVERS });
const RESTORE_EPSILON = 1e-9;

const round6 = (value) => Math.round(value * 1e6) / 1e6;

/** The ranking levers a candidate arm can lose one at a time; empty for an arm that has none. */
export function rankingLeversOf(arm) {
  return (DEFAULT_LEVERS[arm] ?? []).filter((lever) => !NON_RANKING.has(lever));
}

export const leaveOneOutArm = (arm, lever) => `${arm}-no-${lever}`;

/** The arm and lever a leave-one-out arm name was built from, or null for any other name. */
export function leaveOneOutParent(name) {
  for (const arm of Object.keys(DEFAULT_LEVERS)) {
    const lever = name.startsWith(`${arm}-no-`) ? name.slice(arm.length + 4) : null;
    if (lever && rankingLeversOf(arm).includes(lever)) return { arm, lever };
  }
  return null;
}

/**
 * Name the channel whose fused contribution put the wrong top-1 above the best-ranked gold file.
 *
 * Both contributions come from the candidate's own fusion, so they share one unit. A baseline arm's
 * numbers are deliberately not consulted: they are in another arm's unit and subtracting them is
 * what blamed "stem" for a raw BM25 score that the fusion had already scaled down.
 */
export function attributeDisplacement(candidateObs, top1Path, goldFiles) {
  const recorded = candidateObs?.contributions;
  const gold = new Set(goldFiles ?? []);
  if (!recorded?.byPath || !top1Path || gold.size === 0 || gold.has(top1Path)) return null;
  const top1 = recorded.byPath[top1Path];
  if (!top1) return null;
  const goldPath = (candidateObs.ranking ?? []).find((path) => gold.has(path)) ?? null;
  const goldChannels = goldPath ? recorded.byPath[goldPath] ?? null : null;
  let channel = null;
  let delta = 0;
  for (const id of [...new Set([...Object.keys(top1), ...Object.keys(goldChannels ?? {})])].sort(cmp)) {
    const diff = (Number(top1[id]) || 0) - (Number(goldChannels?.[id]) || 0);
    if (diff > delta) {
      delta = diff;
      channel = id;
    }
  }
  return {
    unit: recorded.unit ?? null,
    channel,
    delta: channel === null ? null : round6(delta),
    goldPath,
    goldContributionRecorded: goldChannels !== null,
  };
}

/**
 * Re-rank each severe task with one ranking lever off at a time and name the levers whose removal
 * alone brings the score back to the baseline's. A score-scale attribution can only suggest a cause;
 * this one changes the engine and watches the gold file.
 *
 * `observe` returns null where a lever arm cannot be observed (a replay has no engine), and the row
 * then says so instead of omitting the column.
 */
export async function leaveOneOutRestoration({ arm, baseFeatures, severe, observe, score }) {
  const levers = rankingLeversOf(arm);
  const restored = new Map();
  const ordered = [...severe].sort((a, b) => cmp(a.task.base ?? '', b.task.base ?? '') || cmp(a.task.id, b.task.id));
  for (const { task, target } of ordered) {
    if (levers.length === 0) {
      restored.set(task.id, { status: 'not-applicable', reason: `${arm} has no leave-one-out lever arms` });
      continue;
    }
    const scores = {};
    let missing = null;
    for (const lever of levers) {
      const features = [...baseFeatures, ...DEFAULT_LEVERS[arm].filter((other) => other !== lever)];
      const observation = await observe({ arm: leaveOneOutArm(arm, lever), features }, task);
      if (observation == null) {
        missing = leaveOneOutArm(arm, lever);
        break;
      }
      scores[lever] = round6(score(task, observation));
    }
    restored.set(task.id, missing
      ? { status: 'not-computed', reason: `no observation for ${missing}; re-ranking needs the live evaluator` }
      : {
        status: 'computed',
        restoredBy: levers.filter((lever) => scores[lever] >= target - RESTORE_EPSILON),
        scores,
      });
  }
  return restored;
}

/** Severe rows of every arm's ledger, one line each, with both attributions side by side. */
export function renderSevereLedgerRows(arms) {
  const lines = [];
  for (const { name, ledger } of arms) {
    const severe = (ledger?.rows ?? []).filter((row) => row.severe);
    if (!severe.length) continue;
    lines.push('', `Severe regressions — ${name}`, '',
      '| Task | Stratum | Baseline RR | RR | Displacing channel | Unit | Fused delta | Levers whose removal restores |',
      '| --- | --- | ---: | ---: | --- | --- | ---: | --- |');
    for (const row of severe) {
      const cf = row.counterfactual;
      const restored = !cf ? '—'
        : cf.status !== 'computed' ? `${cf.status}`
          : cf.restoredBy.length ? cf.restoredBy.join(', ') : 'no single lever';
      lines.push(`| ${row.id} | ${row.stratum} | ${row.v3Rr} | ${row.v4Rr} | ${row.displacingChannel ?? '—'} | ${row.displacingUnit ?? '—'} | ${row.displacingDelta ?? '—'} | ${restored} |`);
    }
  }
  return lines;
}
