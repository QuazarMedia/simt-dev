import assert from 'node:assert/strict';
import { test } from 'node:test';

import { sampleDeterminismTasks } from '../packages/bench/src/determinism-sample.mjs';
import { runRetrievalAblation } from '../packages/bench/src/retrieval-ablation.mjs';

function panel(strata) {
  const tasks = [];
  const gold = {};
  const files = {};
  for (const [stratum, count] of Object.entries(strata)) {
    for (let i = 0; i < count; i += 1) {
      const id = `${stratum}-${i}`;
      tasks.push({ id, stratum, prompt: `Update ${id}` });
      gold[id] = { files: [`src/${id}.ts`] };
      files[`src/${id}.ts`] = 'export const x = 1;\n';
    }
  }
  return { tasks, gold, files };
}

test('the determinism sample keeps a fixed fraction of every stratum and is the same on every call', () => {
  const { tasks } = panel({ lexical: 20, composite: 8, tiny: 1 });
  const sample = sampleDeterminismTasks(tasks);
  const countIn = (stratum) => tasks.filter((t) => t.stratum === stratum && sample.has(t.id)).length;
  assert.deepEqual([countIn('lexical'), countIn('composite'), countIn('tiny')], [5, 2, 1]);
  assert.deepEqual([...sampleDeterminismTasks(tasks)].sort(), [...sample].sort());
  assert.deepEqual([...sampleDeterminismTasks([...tasks].reverse())].sort(), [...sample].sort());
  assert.notDeepEqual([...sampleDeterminismTasks(tasks, { seed: 'other' })].sort(), [...sample].sort());
  assert.equal(sampleDeterminismTasks(tasks, { fraction: 1 }).size, tasks.length);
});

test('a sampled task is evaluated three times per arm and every other task once', async () => {
  const fixture = panel({ lexical: 12 });
  const determinismIds = sampleDeterminismTasks(fixture.tasks);
  const calls = new Map();
  await runRetrievalAblation({
    ...fixture,
    selected: ['baseline-v1'],
    determinismIds,
    evaluate: ({ task }) => {
      calls.set(task.id, (calls.get(task.id) ?? 0) + 1);
      return { ranking: [`src/${task.id}.ts`] };
    },
  });
  assert.equal(determinismIds.size, 3);
  for (const { id } of fixture.tasks) assert.equal(calls.get(id), determinismIds.has(id) ? 3 : 1, id);
});

test('an injected nondeterminism in a sampled task is still caught, and one outside it is not', async () => {
  const fixture = panel({ lexical: 12 });
  const determinismIds = sampleDeterminismTasks(fixture.tasks);
  const [sampled] = [...determinismIds];
  const outside = fixture.tasks.find(({ id }) => !determinismIds.has(id)).id;
  const flaky = (target) => {
    let calls = 0;
    return ({ task }) => {
      if (task.id === target) calls += 1;
      return { ranking: [task.id === target ? `src/call-${calls}.ts` : `src/${task.id}.ts`] };
    };
  };
  await assert.rejects(
    runRetrievalAblation({ ...fixture, selected: ['baseline-v1'], determinismIds, evaluate: flaky(sampled) }),
    new RegExp(`non-deterministic retrieval: baseline-v1 on ${sampled}`),
  );
  await runRetrievalAblation({ ...fixture, selected: ['baseline-v1'], determinismIds, evaluate: flaky(outside) });
  await assert.rejects(
    runRetrievalAblation({ ...fixture, selected: ['baseline-v1'], evaluate: flaky(outside) }),
    /non-deterministic retrieval/,
  );
});

test('a task that is severe in the ledger is repeated even when the sample skipped it', async () => {
  const fixture = panel({ 'lexical-120': 16 });
  const determinismIds = sampleDeterminismTasks(fixture.tasks);
  const severe = fixture.tasks.find(({ id }) => !determinismIds.has(id)).id;
  const gold = (id) => `src/${id}.ts`;
  let candidateCalls = 0;
  const evaluate = ({ arm, task }) => {
    if (arm === 'full-v3') return { ranking: [gold(task.id), 'src/other.ts'] };
    if (task.id !== severe) return { ranking: [gold(task.id), 'src/other.ts'] };
    candidateCalls += 1;
    return { ranking: ['src/other.ts', 'src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', `src/call-${candidateCalls}.ts`] };
  };
  await assert.rejects(
    runRetrievalAblation({ ...fixture, suite: 'v4', selected: ['full-v4'], determinismIds, evaluate }),
    new RegExp(`non-deterministic retrieval: full-v4 on ${severe}`),
  );
});
