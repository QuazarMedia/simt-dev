import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  benjaminiHochberg,
  buildRegressionLedger,
  evaluateRetrievalGates,
  nonInferior,
  runRetrievalAblation,
} from '../packages/bench/src/retrieval-ablation.mjs';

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
  const ledgerGate = gates.find((g) => g.gate.includes('regression ledger'));
  assert.equal(ledgerGate.verdict, 'fail');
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
