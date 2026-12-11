import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  benjaminiHochberg,
  buildRegressionLedger,
  evaluateRetrievalGates,
  nonInferior,
  primaryTaskScore,
  renderRetrievalAblation,
  replayRetrievalAblation,
  runRetrievalAblation,
} from '../packages/bench/src/retrieval-ablation.mjs';
import {
  MARGIN_POLICY, PRIMARY_ENDPOINTS, gatePower, stratumMargin,
} from '../packages/bench/src/retrieval-contract.mjs';
import { gradeRanking } from '../packages/bench/src/retrieval-metrics.mjs';
import { normalCdf } from '../src/measure/stats.mjs';
import { buildReceipt } from '../scripts/qualify-receipt.mjs';

test('nonInferior checks margin boundaries deterministically', () => {
  const exactEdge = nonInferior(new Array(20).fill(-0.01), { margin: 0.01, samples: 200 });
  assert.equal(exactEdge.nonInferior, true);
  assert.equal(exactEdge.superior, false);

  const belowEdge = nonInferior(new Array(20).fill(-0.0101), { margin: 0.01, samples: 200 });
  assert.equal(belowEdge.nonInferior, false);

  const positive = nonInferior(new Array(20).fill(0.05), { margin: 0.01, samples: 200 });
  assert.equal(positive.nonInferior, true);
  assert.equal(positive.superior, true);
  assert.ok(positive.pNonInferior < 0.01);
  assert.ok(positive.pSuperior < 0.01);

  assert.throws(() => nonInferior([0.1], { margin: -0.001 }), /non-negative/);
});

test('benjaminiHochberg preserves original index order and enforces step-up monotonicity', () => {
  const bh = benjaminiHochberg([0.04, 0.001, 0.02, 0.25], { q: 0.05 });
  assert.equal(bh.results.length, 4);
  assert.equal(bh.results[1].rank, 1);
  assert.equal(bh.results[1].rejected, true);
  assert.equal(bh.results[2].rejected, true);
  assert.equal(bh.results[0].rejected, false);
  assert.equal(bh.results[3].rejected, false);
  assert.ok(bh.results[1].qValue <= bh.results[2].qValue);
  assert.ok(bh.results[2].qValue <= bh.results[0].qValue);
  assert.ok(bh.results[0].qValue <= bh.results[3].qValue);
});

test('buildRegressionLedger records deterministic per-task deltas, max log-odds channel and reason codes', () => {
  const baselineRows = [
    { id: 't1', stratum: 'lexical-heldout', metrics: { reciprocalRank: 0.5 } },
    { id: 't2', stratum: 'lexical-heldout', metrics: { reciprocalRank: 1.0 } },
    { id: 't3', stratum: 'vocabulary-gap', metrics: { reciprocalRank: 1.0 } },
  ];
  const candidateRows = [
    { id: 't1', stratum: 'lexical-heldout', metrics: { reciprocalRank: 1.0 } },
    { id: 't2', stratum: 'lexical-heldout', metrics: { reciprocalRank: 0.25 } },
    { id: 't3', stratum: 'vocabulary-gap', metrics: { reciprocalRank: 0.5 } },
  ];
  const gold = { t2: { files: ['src/gold.mjs'] } };
  const baselineObs = {
    t2: { ranking: ['src/gold.mjs'] },
  };
  const candidateObs = {
    t2: {
      ranking: ['src/other.mjs', 'src/gold.mjs'],
      contributions: { unit: 'calibrated-nats', byPath: { 'src/other.mjs': { bm25f: 0.3, translation: 1.4 }, 'src/gold.mjs': { bm25f: 0.3 } } },
    },
  };
  const first = buildRegressionLedger(baselineRows, candidateRows, { baselineObs, candidateObs, gold });
  const second = buildRegressionLedger([...baselineRows].reverse(), [...candidateRows].reverse(), { baselineObs, candidateObs, gold });
  assert.deepEqual(first, second);
  assert.equal(first.total, 3);
  assert.equal(first.severeCount, 2);
  assert.equal(first.lostRank1SaturatedCount, 1);
  const t2 = first.rows.find((r) => r.id === 't2');
  assert.equal(t2.v3Rr, 1);
  assert.equal(t2.v4Rr, 0.25);
  assert.equal(t2.delta, -0.75);
  assert.equal(t2.displacingChannel, 'translation');
  assert.equal(t2.displacingUnit, 'calibrated-nats');
  assert.equal(t2.reasonCode, 'regression-severe');
  assert.equal(t2.severe, true);
});

test('helps-20 / breaks-4 arm fails evaluateRetrievalGates despite positive mean gain', async () => {
  const tasks = [];
  const gold = {};
  for (let i = 0; i < 24; i += 1) {
    const id = `t${String(i).padStart(2, '0')}`;
    tasks.push({ id, stratum: 'lexical-heldout', prompt: `query ${i}` });
    gold[id] = { files: [`src/f${i}.mjs`] };
  }
  const report = await runRetrievalAblation({
    tasks,
    gold,
    suite: 'v4',
    selected: ['full-v3', 'full-v4'],
    samples: 200,
    evaluate: ({ arm, task }) => {
      const idx = Number(task.id.slice(1));
      const goldFile = `src/f${idx}.mjs`;
      if (arm === 'full-v3') {
        // Tasks 0..19 at rank 2 (RR 0.5); tasks 20..23 at rank 1 (RR 1.0)
        return idx < 20
          ? { ranking: ['src/d1.mjs', goldFile] }
          : { ranking: [goldFile, 'src/d1.mjs'] };
      }
      // full-v4 helps 20 tasks (0.5 -> 1.0, +0.5 each) and breaks 4 tasks (1.0 -> 0.2, -0.8 each)
      return idx < 20
        ? { ranking: [goldFile, 'src/d1.mjs'], channelLogOdds: { [goldFile]: { translation: 1.2 } } }
        : { ranking: ['src/d1.mjs', 'src/d2.mjs', 'src/d3.mjs', 'src/d4.mjs', goldFile], channelLogOdds: { 'src/d1.mjs': { commit_walk: 2.1 } } };
    },
  });
  const v4 = report.arms.find((a) => a.name === 'full-v4');
  assert.ok(v4.comparisons.find((c) => c.metric === 'reciprocalRank').favorableDelta > 0);
  assert.equal(v4.ledger.severeCount, 4);
  const { cleared, gates } = evaluateRetrievalGates(report);
  assert.equal(cleared, false);
  const ledgerGate = gates.find((g) => g.gate.includes('severe-loss units'));
  assert.equal(ledgerGate.verdict, 'fail');
  assert.equal(ledgerGate.value, 4 / 24);
});

test('saturated stratum losing rank-1 fails gate, while clean superior v4 arm clears', async () => {
  const tasks = [];
  const gold = {};
  for (let i = 0; i < 20; i += 1) {
    const id = `h${String(i).padStart(2, '0')}`;
    tasks.push({ id, stratum: 'lexical-heldout', prompt: `heldout ${i}` });
    gold[id] = { files: [`src/h${i}.mjs`] };
  }
  for (let i = 0; i < 10; i += 1) {
    const id = `v${String(i).padStart(2, '0')}`;
    tasks.push({ id, stratum: 'vocabulary-gap', prompt: `vgap ${i}` });
    gold[id] = { files: [`src/v${i}.mjs`] };
  }

  const badSat = await runRetrievalAblation({
    tasks,
    gold,
    suite: 'v4',
    selected: ['full-v3', 'full-v4'],
    samples: 200,
    evaluate: ({ arm, task }) => {
      const g = gold[task.id].files[0];
      if (arm === 'full-v3') {
        return task.stratum === 'vocabulary-gap' ? { ranking: [g] } : { ranking: ['src/d1.mjs', g] };
      }
      if (task.id === 'v00') return { ranking: ['src/d1.mjs', g] };
      return { ranking: [g] };
    },
  });
  assert.equal(evaluateRetrievalGates(badSat).cleared, false);

  const clean = await runRetrievalAblation({
    tasks,
    gold,
    suite: 'v4',
    selected: ['full-v3', 'full-v4'],
    samples: 200,
    evaluate: ({ arm, task }) => {
      const g = gold[task.id].files[0];
      if (arm === 'full-v3') {
        if (task.stratum === 'vocabulary-gap') return { ranking: [g] };
        const decoys = Array.from({ length: 10 }, (_, k) => `src/d${k}.mjs`);
        return { ranking: [...decoys, g] };
      }
      return { ranking: [g] };
    },
  });
  const res = evaluateRetrievalGates(clean);
  assert.equal(res.cleared, true);
});

test('nonInferior p-values are unchanged by the move to the shared bootstrap generator', () => {
  const deltas = Array.from({ length: 40 }, (_, i) => ((i * 37) % 23 - 11) / 100);
  const result = nonInferior(deltas, { margin: 0.02, samples: 500, seed: 12345 });
  assert.equal(result.pNonInferior, 0.043912175648702596);
  assert.equal(result.pSuperior, 0.5668662674650699);
});

test('the primary-endpoint map names the metric primaryTaskScore reads for each stratum', () => {
  const ranking = gradeRanking(['a', 'g'], ['g']);
  const shapes = {
    packet: { 'minSubtaskCoverage@2048': 0.4, 'meanSubtaskRecall@2048': 0.7, 'facetCompleteness@2048': 0.9 },
    impact: { precisionAt10: 0.3, recallFull: 0.8, hubNoiseRatio: 0.1, governanceRecall: 0.9 },
  };
  for (const [stratum, metric] of Object.entries(PRIMARY_ENDPOINTS)) {
    const metrics = metric === 'reciprocalRank' ? ranking : metric === 'precisionAt10' ? shapes.impact : shapes.packet;
    assert.equal(primaryTaskScore(stratum, metrics), metrics[metric], stratum);
  }
  assert.ok(Object.isFrozen(PRIMARY_ENDPOINTS));
  assert.equal(PRIMARY_ENDPOINTS['real-composite'], 'minSubtaskCoverage@2048');
  assert.equal(PRIMARY_ENDPOINTS['impact-governance'], 'precisionAt10');
});

test('stratum margins follow the declared spread, clamped, and fall back to the floor', () => {
  assert.ok(Math.abs(stratumMargin('lexical-heldout', 210) - 0.0386) < 0.0001);
  assert.ok(Math.abs(stratumMargin('verbose-body', 150) - 0.0411) < 0.0001);
  assert.equal(stratumMargin('real-composite', 36), 0.05);
  assert.equal(stratumMargin('lexical-heldout', 4), 0.05);
  assert.equal(stratumMargin('lexical-heldout', 1e9), 0.01);
  assert.equal(stratumMargin('composite', 30), 0.01);
  assert.equal(stratumMargin('vocabulary-gap', 10), 0.01);
  assert.equal(MARGIN_POLICY.minimumEffect, 0.03);
});

test('gate power reproduces the ADR-306 table', () => {
  const near = (value, expected) => assert.ok(Math.abs(value - expected) < 0.006, `${value} vs ${expected}`);
  const heldout = { stratum: 'lexical-heldout', n: 210, margin: stratumMargin('lexical-heldout', 210) };
  near(gatePower({ kind: 'superior', ...heldout }), 0.58);
  near(gatePower({ kind: 'non-inferior', ...heldout, effect: 0 }), 0.80);
  const composite = { stratum: 'real-composite', n: 36, margin: stratumMargin('real-composite', 36) };
  near(gatePower({ kind: 'superior', ...composite }), 0.07);
  near(gatePower({ kind: 'non-inferior', ...composite }), 0.24);
  near(gatePower({ kind: 'non-inferior', ...composite, effect: 0 }), 0.12);
  near(gatePower({ kind: 'superior', stratum: 'identifier-masked', n: 150, margin: 0.05 }), 0.39);
  assert.equal(gatePower({ kind: 'superior', stratum: 'composite', n: 100, margin: 0.01 }), null);
  assert.ok(Math.abs(normalCdf(1.959964) - 0.975) < 1e-6);
});

const RANKING_STRATA = Object.keys(PRIMARY_ENDPOINTS).filter((s) => PRIMARY_ENDPOINTS[s] === 'reciprocalRank');

async function secondaryOnlyRegression() {
  const tasks = [];
  const gold = {};
  for (const stratum of RANKING_STRATA) {
    for (let i = 0; i < 10; i += 1) {
      const id = `${stratum}-${i}`;
      tasks.push({ id, stratum, prompt: id });
      gold[id] = { files: [`${id}-a.mjs`, `${id}-b.mjs`] };
    }
  }
  return runRetrievalAblation({
    tasks, gold, suite: 'v4', selected: ['full-v3', 'full-v4'], samples: 50,
    // The first gold file stays at rank 1, so reciprocal rank is untouched while recall drops.
    evaluate: ({ arm, task }) => {
      const [a, b] = gold[task.id].files;
      return arm === 'full-v3' ? { ranking: [a, b] } : { ranking: [a, 'x1', 'x2', 'x3', 'x4', 'x5', 'x6', 'x7', 'x8', 'x9', 'x10', b] };
    },
  });
}

test('a secondary metric with a poor p-value no longer changes a primary row q-value', async () => {
  const report = await secondaryOnlyRegression();
  const v4 = report.arms.find((a) => a.name === 'full-v4');
  const primary = v4.comparisons.filter((row) => row.primary);
  assert.equal(primary.length, RANKING_STRATA.length);
  assert.ok(primary.every((row) => row.metric === 'reciprocalRank'));
  for (const row of primary) {
    assert.ok(row.qNonInferior <= 0.05, `${row.stratum} q=${row.qNonInferior}`);
    assert.equal(row.bhNonInferiorRejected, true);
  }
  const secondary = v4.comparisons.filter((row) => !row.primary);
  assert.ok(secondary.length > 0);
  assert.ok(secondary.every((row) => row.qNonInferior === null && row.bhNonInferiorRejected === null
    && row.qSuperior === null && row.bhSuperiorRejected === null));
  assert.ok(secondary.some((row) => row.metric === 'recallAt10' && row.nonInferior === false));
  const heldout = primary.find((row) => row.stratum === 'lexical-heldout');
  assert.equal(heldout.margin, stratumMargin('lexical-heldout', 10));
  assert.ok(heldout.power.nonInferior > 0 && heldout.power.superior > 0);
  assert.equal(primary.find((row) => row.stratum === 'lexical').power.nonInferior, null);
  assert.equal(primary.find((row) => row.stratum === 'lexical').margin, 0.01);
  assert.equal(secondary[0].margin, 0.01);
  assert.equal(report.marginPolicy, MARGIN_POLICY);
  assert.equal(report.nonInferiorityMargin, undefined);
});

test('only primary rows are gated, each with its margin and power, and recall is never a gate', async () => {
  const report = await secondaryOnlyRegression();
  const { gates } = evaluateRetrievalGates(report);
  assert.equal(gates.some((g) => g.gate.includes('recallAt')), false);
  const ni = gates.filter((g) => g.gate.startsWith('non-inferior'));
  const sup = gates.filter((g) => g.gate.startsWith('superior'));
  assert.equal(ni.length, RANKING_STRATA.length);
  assert.deepEqual(sup.map((g) => g.gate.split(' ')[2]).sort(), ['identifier-masked:reciprocalRank', 'lexical-heldout:reciprocalRank', 'verbose-body:reciprocalRank']);
  const heldout = ni.find((g) => g.gate.includes('lexical-heldout'));
  assert.equal(heldout.margin, stratumMargin('lexical-heldout', 10));
  assert.ok(heldout.power > 0 && heldout.power < 1);
  assert.equal(ni.find((g) => g.gate.includes(' lexical:')).power, null);
  assert.match(renderRetrievalAblation(report), /\| Margin \| Power \|/);
});

test('three severe-loss tasks from one commit are one loss unit, and a unit can be both loss and gain', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  const base = ids.map((id) => ({ id, stratum: 'lexical-heldout', metrics: { reciprocalRank: 1 } }));
  const cand = [
    { id: 'a', stratum: 'lexical-heldout', metrics: { reciprocalRank: 0.25 } },
    { id: 'b', stratum: 'lexical-heldout', metrics: { reciprocalRank: 0.25 } },
    { id: 'c', stratum: 'lexical-heldout', metrics: { reciprocalRank: 0.25 } },
    { id: 'd', stratum: 'lexical-heldout', metrics: { reciprocalRank: 1 } },
    { id: 'e', stratum: 'lexical-heldout', metrics: { reciprocalRank: 1 } },
  ];
  const units = new Map([['a', 'c1'], ['b', 'c1'], ['c', 'c1']]);
  const ledger = buildRegressionLedger(base, cand, { units, samples: 100 });
  assert.equal(ledger.severeCount, 3);
  assert.equal(ledger.units, 3);
  assert.equal(ledger.severeLossUnits, 1);
  assert.equal(ledger.lossUnitShare, 1 / 3);
  assert.deepEqual(ledger.rows.map((r) => r.unit), ['c1', 'c1', 'c1', 'd', 'e']);

  const both = buildRegressionLedger(
    [{ id: 'x', stratum: 'lexical', metrics: { reciprocalRank: 1 } }, { id: 'y', stratum: 'lexical', metrics: { reciprocalRank: 0.25 } }],
    [{ id: 'x', stratum: 'lexical', metrics: { reciprocalRank: 0.25 } }, { id: 'y', stratum: 'lexical', metrics: { reciprocalRank: 1 } }],
    { units: { x: 'c', y: 'c' }, samples: 100 },
  );
  assert.equal(both.units, 1);
  assert.equal(both.severeLossUnits, 1);
  assert.equal(both.severeGainUnits, 1);
  assert.equal(both.netHarm, 0);
  assert.equal(both.netHarmUpper95, 0);

  const gains = buildRegressionLedger(
    [{ id: 'x', stratum: 'lexical', metrics: { reciprocalRank: 1 } }, { id: 'y', stratum: 'lexical', metrics: { reciprocalRank: 0.25 } }],
    [{ id: 'x', stratum: 'lexical', metrics: { reciprocalRank: 0.25 } }, { id: 'y', stratum: 'lexical', metrics: { reciprocalRank: 1 } }],
    { samples: 100 },
  );
  assert.equal(gains.units, 2);
  assert.equal(gains.netHarm, 0);
  assert.ok(gains.netHarmUpper95 > 0);
});

test('the cap and net-harm gates pass and fail at their bounds', () => {
  const verdicts = (ledger) => {
    const { gates } = evaluateRetrievalGates({
      suite: 'v4',
      arms: [{ name: 'full-v3' }, { name: 'c', comparisons: [], ledger: { total: 10, lostRank1SaturatedCount: 0, ...ledger } }],
    });
    return Object.fromEntries(gates.map((g) => [g.gate.split(' ')[0], g.verdict]));
  };
  assert.deepEqual(verdicts({ lossUnitShare: 0.03, netHarmUpper95: 0 }), { 'severe-loss': 'pass', net: 'pass', saturated: 'pass' });
  assert.equal(verdicts({ lossUnitShare: 0.0301, netHarmUpper95: 0 })['severe-loss'], 'fail');
  assert.equal(verdicts({ lossUnitShare: 0.03, netHarmUpper95: 0.001 }).net, 'fail');
});

test('a receipt carries each commit, and a replay from it counts the units the run did', async () => {
  const rows = [['a', 'c1'], ['b', 'c1'], ['c', 'c1'], ['d', 'c2'], ['e', null]];
  const tasks = rows.map(([id, sha]) => ({ id, stratum: 'lexical-heldout', prompt: id, base: 'b0', ...(sha ? { sha } : {}) }));
  const gold = Object.fromEntries(rows.map(([id]) => [id, { files: [`${id}.mjs`] }]));
  const observations = {};
  const evaluate = ({ arm, task }) => {
    const observation = arm === 'full-v3' || task.id === 'd' || task.id === 'e'
      ? { ranking: [`${task.id}.mjs`] }
      : { ranking: ['x.mjs', 'y.mjs', 'z.mjs', 'w.mjs', `${task.id}.mjs`] };
    (observations[arm] ??= {})[task.id] = observation;
    return observation;
  };
  const run = await runRetrievalAblation({ tasks, gold, suite: 'v4', selected: ['full-v3', 'full-v4'], samples: 100, evaluate });
  const receipt = buildReceipt({ suite: 'v4', tasks, gold, observations, adoption: {}, armFeatures: () => [] });
  assert.equal(receipt.tasks.a.sha, 'c1');
  assert.equal(Object.hasOwn(receipt.tasks.e, 'sha'), false);

  const fromReceipt = Object.entries(receipt.tasks).map(([id, t]) => ({ id, stratum: t.stratum, sha: t.sha }));
  const replayed = Object.fromEntries(['full-v3', 'full-v4'].map((arm) => [arm, Object.fromEntries(
    Object.entries(receipt.tasks).map(([id, t]) => [id, { ranking: t.arms[arm].top.map(([path]) => path) }]),
  )]));
  const replay = await replayRetrievalAblation({ tasks: fromReceipt, gold, files: {}, observations: replayed }, { suite: 'v4', selected: ['full-v3', 'full-v4'] });
  const ledgerOf = (report) => report.arms.find((a) => a.name === 'full-v4').ledger;
  assert.equal(ledgerOf(run).severeLossUnits, 1);
  assert.equal(ledgerOf(run).units, 3);
  for (const key of ['units', 'severeLossUnits', 'severeGainUnits', 'lossUnitShare', 'netHarm', 'netHarmUpper95']) {
    assert.equal(ledgerOf(replay)[key], ledgerOf(run)[key], key);
  }
});
