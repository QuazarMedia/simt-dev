import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { replayRetrievalAblation } from '../packages/bench/src/retrieval-ablation.mjs';
import { buildReceipt, readReceipt, writeReceipt } from '../scripts/qualify-receipt.mjs';
import {
  V3_REFERENCE_GATE, applyV3Reference, compareV3Reference, readV3Reference, receiptArmSummary,
} from '../scripts/qualify-v3-reference.mjs';
import { tempDir } from './fixture.mjs';

const tasks = [
  { id: 'a1', stratum: 'lexical-heldout' },
  { id: 'a2', stratum: 'lexical-heldout' },
  { id: 'b1', stratum: 'verbose-body' },
  { id: 'b2', stratum: 'verbose-body' },
];
const gold = {
  a1: { files: ['x.mjs'] }, a2: { files: ['y.mjs', 'z.mjs'] }, b1: { files: ['q.mjs'] }, b2: { files: ['none.mjs'] },
};
const rankings = {
  a1: ['p.mjs', 'x.mjs', 'r.mjs'], a2: ['y.mjs', 's.mjs'], b1: ['q.mjs'], b2: ['t.mjs', 'u.mjs'],
};

const observationsFor = (overrides = {}) => ({
  'full-v3': Object.fromEntries(Object.entries({ ...rankings, ...overrides }).filter(([, ranking]) => ranking).map(([id, ranking]) => [id, { ranking }])),
});

const receiptFor = (observations, taskList = tasks) => buildReceipt({
  suite: 'v5', tasks: taskList, gold, observations, adoption: {}, armFeatures: () => [],
});

async function written(receipt) {
  const dir = await tempDir('simt-v3-ref-');
  await writeReceipt(dir, receipt);
  return { dir, path: join(dir, 'receipt.json.gz'), receipt: await readReceipt(join(dir, 'receipt.json.gz')) };
}

test('an identical reference passes with nothing moved', async () => {
  const reference = await written(receiptFor(observationsFor()));
  const current = receiptFor(observationsFor());
  const { v3Reference, gates } = applyV3Reference({ cleared: true, gates: [] }, current, await readV3Reference(reference.path));
  assert.equal(v3Reference.tasksMoved, 0);
  assert.equal(v3Reference.tasksCompared, 4);
  assert.deepEqual(gates.gates, [{ arm: 'full-v3', gate: V3_REFERENCE_GATE, value: 0, verdict: 'pass', moved: [] }]);
});

test('a changed top-20 order fails the gate and lists only that task, leaving cleared alone', async () => {
  const reference = await written(receiptFor(observationsFor()));
  const current = receiptFor(observationsFor({ a1: ['x.mjs', 'p.mjs', 'r.mjs'] }));
  const { v3Reference, gates } = applyV3Reference({ cleared: true, gates: [] }, current, await readV3Reference(reference.path));
  assert.deepEqual(v3Reference.moved, ['a1']);
  assert.equal(gates.gates[0].verdict, 'fail');
  assert.deepEqual(gates.gates[0].moved, ['a1']);
  assert.equal(gates.gates[0].value, 1);
  assert.equal(gates.cleared, true);
  const lexical = v3Reference.strata.find(({ stratum }) => stratum === 'lexical-heldout');
  assert.equal(lexical.tasksMoved, 1);
  assert.ok(lexical.current.reciprocalRank > lexical.reference.reciprocalRank);
});

test('a stratum with no changes reports zero moved', async () => {
  const reference = await written(receiptFor(observationsFor()));
  const current = receiptFor(observationsFor({ a1: ['x.mjs', 'p.mjs', 'r.mjs'] }));
  const drift = compareV3Reference(current, reference.receipt);
  const verbose = drift.strata.find(({ stratum }) => stratum === 'verbose-body');
  assert.equal(verbose.tasksCompared, 2);
  assert.equal(verbose.tasksMoved, 0);
  assert.deepEqual(verbose.current, verbose.reference);
});

test('a task missing from either side counts as moved', async () => {
  const reference = await written(receiptFor(observationsFor()));
  const without = tasks.filter(({ id }) => id !== 'b2');
  const dropped = compareV3Reference(receiptFor(observationsFor({ b2: null }), without), reference.receipt);
  assert.deepEqual(dropped.moved, ['b2']);
  assert.equal(dropped.tasksCompared, 4);
  const smallRef = await written(receiptFor(observationsFor({ b2: null }), without));
  const added = compareV3Reference(receiptFor(observationsFor()), smallRef.receipt);
  assert.deepEqual(added.moved, ['b2']);
});

test('a replay from the receipt reproduces the ablation summary', async () => {
  const observations = observationsFor();
  const files = Object.fromEntries(['x', 'y', 'z', 'p', 'q', 'r', 's', 't', 'u'].map((name) => [`${name}.mjs`, '']));
  const report = await replayRetrievalAblation({ tasks, gold, files, observations }, { selected: ['full-v3'], suite: 'v5' });
  const reported = report.arms.find(({ name }) => name === 'full-v3').summary;
  const replayed = receiptArmSummary(receiptFor(observations), 'full-v3');
  assert.equal(replayed.length, reported.length);
  for (const row of reported) {
    const mine = replayed.find(({ stratum }) => stratum === row.stratum);
    assert.equal(mine.tasks, row.tasks);
    for (const [from, to] of [['reciprocalRank', 'reciprocalRank'], ['recallAt10', 'recallAt10']]) {
      assert.equal(mine[to].measured, row.metrics[from].measured);
      assert.ok(Math.abs(mine[to].value - row.metrics[from].value) < 1e-6, `${row.stratum} ${from}`);
    }
  }
});

test('the quality-mode parser accepts --v3-reference and rejects it outside a v4 or v5 quality run', () => {
  const script = join(import.meta.dirname, '..', 'scripts', 'qualify-retrieval.mjs');
  const run = (...args) => spawnSync(process.execPath, [script, 'base', 'out', ...args], { encoding: 'utf8' });
  const wrongMode = run('scale', '--suite', 'v5', '--v3-reference', 'ref.json.gz');
  assert.match(wrongMode.stderr, /--v3-reference requires quality mode and a v4 or v5 suite/);
  const wrongSuite = run('quality', '--suite=v3', '--v3-reference=ref.json.gz');
  assert.match(wrongSuite.stderr, /--v3-reference requires quality mode and a v4 or v5 suite/);
});

test('the quality-mode parser rejects --package-decisions outside a v4 or v5 quality run', () => {
  const script = join(import.meta.dirname, '..', 'scripts', 'qualify-retrieval.mjs');
  const run = (...args) => spawnSync(process.execPath, [script, 'base', 'out', ...args], { encoding: 'utf8' });
  assert.match(run('scale', '--suite', 'v5', '--package-decisions', 'HEAD').stderr, /--package-decisions requires quality mode and a v4 or v5 suite/);
  assert.match(run('quality', '--suite=v3', '--package-decisions=HEAD').stderr, /--package-decisions requires quality mode and a v4 or v5 suite/);
});

test('a reference without a v3 arm is refused when it is read, before any panel work', async () => {
  const reference = await written(buildReceipt({
    suite: 'v5', tasks, gold, observations: { 'full-v5': { a1: { ranking: ['x.mjs'] } } }, adoption: {}, armFeatures: () => [],
  }));
  await assert.rejects(readV3Reference(reference.path), /has no full-v3 arm/);
  await assert.rejects(readV3Reference(join(reference.dir, 'missing.json.gz')), /ENOENT/);
});

// Replacing the reference changes what v3 is, so it needs a record that supersedes dev:ADR-316's
// ruling 1; this pin is what makes a silent replacement fail.
test('the pinned internal v3 reference is the one dev:ADR-316 names', async () => {
  const path = join(import.meta.dirname, '..', 'docs', 'research', 'evidence', 'v3-reference-internal.json.gz');
  const digest = createHash('sha256').update(await readFile(path)).digest('hex');
  assert.equal(digest, 'a1b8e63af7d7d501c9cf3c7e581c687c500d1688f2b1c099d3ead305800fbf2c');
  const record = await readFile(join(import.meta.dirname, '..', 'docs', 'dev-decisions',
    'ADR-316-the-v3-reference-is-measured-over-package-decisions-frozen-at-its-commit.md'), 'utf8');
  assert.ok(record.includes(digest));
  const { receipt } = await readV3Reference(path);
  assert.deepEqual(Object.keys(receipt.arms), ['full-v3']);
  assert.ok(record.includes(receipt.packageDecisions.commit));
  assert.ok(record.includes(receipt.packageDecisions.digest));
  assert.equal(Object.keys(receipt.tasks).length, 876);
  const self = compareV3Reference(receipt, receipt);
  assert.deepEqual([self.tasksCompared, self.tasksMoved], [780, 0]);
});

const decisionsAt = (digest, commit = 'c'.repeat(40)) => ({ commit, digest });
const receiptWith = (packageDecisions) => ({ ...receiptFor(observationsFor()), ...(packageDecisions ? { packageDecisions } : {}) });

test('a differing package-decisions digest fails the gate with a reason even when no ranking moved', async () => {
  const reference = await written(receiptWith(decisionsAt('a'.repeat(64))));
  const current = receiptWith(decisionsAt('b'.repeat(64), null));
  const { v3Reference, gates } = applyV3Reference({ cleared: true, gates: [] }, current, await readV3Reference(reference.path));
  assert.equal(v3Reference.tasksMoved, 0);
  assert.equal(v3Reference.packageDecisions.status, 'mismatch');
  assert.equal(gates.gates[0].verdict, 'fail');
  assert.match(gates.gates[0].reason, new RegExp(`reference ${'a'.repeat(64)}, run ${'b'.repeat(64)}`));
  assert.equal(gates.cleared, true);
});

test('a matching package-decisions digest passes', async () => {
  const reference = await written(receiptWith(decisionsAt('a'.repeat(64))));
  const current = receiptWith(decisionsAt('a'.repeat(64)));
  const { v3Reference, gates } = applyV3Reference({ cleared: true, gates: [] }, current, await readV3Reference(reference.path));
  assert.equal(v3Reference.packageDecisions.status, 'match');
  assert.equal(gates.gates[0].verdict, 'pass');
  assert.equal(gates.gates[0].reason, undefined);
});

test('a reference that records no package decisions compares rankings only and says so', async () => {
  const reference = await written(receiptWith(null));
  const current = receiptWith(decisionsAt('b'.repeat(64)));
  const { v3Reference, gates } = applyV3Reference({ cleared: true, gates: [] }, current, await readV3Reference(reference.path));
  assert.deepEqual(v3Reference.packageDecisions, { status: 'unrecorded', reference: null, current: decisionsAt('b'.repeat(64)) });
  assert.equal(gates.gates[0].verdict, 'pass');
});
