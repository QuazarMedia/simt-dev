import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

import { buildPlanGraph } from '../src/plan/graph.mjs';
import { loadPlanState, planNext } from '../src/plan/index.mjs';
import { keepTemp } from './fixture.mjs';

const BIN = resolve('bin/simt.mjs');

async function repo(files) {
  const root = await mkdtemp(join(tmpdir(), 'simt-plan-graph-'));
  keepTemp(root);
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
  return root;
}

function cli(args) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    return { code: error.status ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('cycles are excluded from ready and blocked and reported with exact chains (PS04)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-cycles.md': `# Cycles

| ID | Slice | Tier | Depends on | State |
| --- | --- | --- | --- | --- |
| A1 | self loop | M | A1 | Queued |
| B1 | complete in cycle | M | B2 | Complete |
| B2 | queued in cycle | M | B1 | Queued |
| C1 | cycle head | M | C3 | Queued |
| C2 | cycle mid | M | C1 | Queued |
| C3 | cycle tail | M | C2 | Queued |
| D1 | downstream of cycle | M | C1 | Queued |
`,
  });

  const result = await planNext(root);
  assert.equal(result.next, null, 'cyclic slices must never be selected as ready');
  assert.equal(result.cycles.length, 3);
  const chains = result.cycles.map((c) => c.chain);
  assert.ok(chains.some((c) => c.join(' -> ') === '0001-cycles.md:A1 -> 0001-cycles.md:A1'));
  assert.ok(chains.some((c) => c.join(' -> ') === '0001-cycles.md:B1 -> 0001-cycles.md:B2 -> 0001-cycles.md:B1'));
  assert.ok(chains.some((c) => c.length === 4 && c[0] === c[3]));

  // Only D1 is waiting (downstream of cycle); A1, B2, C1..C3 must be in cycles, never blocked.
  assert.deepEqual(result.blocked.map((b) => b.id), ['D1']);
  assert.deepEqual(result.blocked[0].blockers, [
    { key: '0001-cycles.md:C1', id: 'C1', doc: '0001-cycles.md', state: 'queued', reason: 'cycle' },
  ]);
});

test('diamond and fan-out DAG metrics distinguish order, critical-path, and unblock strategies (PS04)', async () => {
  // S1: independent queued slice (lowest order)
  // S2 -> S3 -> S4 -> S5: deep critical-path chain (depth=3, transitive=3)
  // S6 -> {S7, S8, S9, S10}: shallow wide fan-out (depth=1, direct=4, transitive=4)
  // Diamond: D1 -> {D2, D3} -> D4 (depth=2, direct=2, transitive=3)
  const root = await repo({
    '.simt/docs/plans/0001-dag.md': `# DAG

| ID | Slice | Tier | Depends on | State |
| --- | --- | --- | --- | --- |
| D1 | diamond root | M | — | Queued |
| D2 | diamond left | M | D1 | Queued |
| D3 | diamond right | M | D1 | Queued |
| D4 | diamond join | M | D2, D3 | Queued |
| S1 | standalone | S | — | Queued |
| S2 | chain 1 | L | — | Queued |
| S3 | chain 2 | M | S2 | Queued |
| S4 | chain 3 | M | S3 | Queued |
| S5 | chain 4 | S | S4 | Queued |
| S6 | fanout root | M | — | Queued |
| S7 | leaf 1 | S | S6 | Queued |
| S8 | leaf 2 | S | S6 | Queued |
| S9 | leaf 3 | S | S6 | Queued |
| S10 | leaf 4 | S | S6 | Queued |
`,
  });

  const loaded = await loadPlanState(root);
  const graph = buildPlanGraph(loaded.slices, loaded.format);
  const mD1 = graph.metricFor(loaded.slices.find((s) => s.id === 'D1'));
  assert.equal(mD1.directUnblocks, 2);
  assert.equal(mD1.transitiveUnblocks, 3);
  assert.equal(mD1.criticalDepth, 2);
  assert.equal(mD1.layer, 0);

  const mD4 = graph.metricFor(loaded.slices.find((s) => s.id === 'D4'));
  assert.equal(mD4.layer, 2);
  assert.equal(mD4.criticalDepth, 0);

  const orderPick = await planNext(root, null, { strategy: 'order' });
  assert.equal(orderPick.next.id, 'D1');
  assert.equal(orderPick.selection.strategy, 'order');
  assert.equal(orderPick.selection.unblocks, 3);
  assert.equal(orderPick.selection.criticalDepth, 2);

  const criticalPick = await planNext(root, null, { strategy: 'critical-path' });
  assert.equal(criticalPick.next.id, 'S2');
  assert.equal(criticalPick.selection.strategy, 'critical-path');
  assert.equal(criticalPick.selection.score, 3);
  assert.equal(criticalPick.selection.criticalDepth, 3);
  assert.equal(criticalPick.selection.unblocks, 3);

  const unblockPick = await planNext(root, null, { strategy: 'unblock' });
  assert.equal(unblockPick.next.id, 'S6');
  assert.equal(unblockPick.selection.strategy, 'unblock');
  assert.equal(unblockPick.selection.score, 4);
  assert.equal(unblockPick.selection.directUnblocks, 4);
  assert.equal(unblockPick.selection.unblocks, 4);
  assert.equal(unblockPick.selection.criticalDepth, 1);

  const tierPick = await planNext(root, null, { strategy: 'tier-first' });
  assert.equal(tierPick.next.id, 'S1');
  assert.equal(tierPick.selection.strategy, 'tier-first');
});

test('tier-first respects configured plans.selection.tierOrder and default strategy from simt.json (PS04)', async () => {
  const root = await repo({
    'simt.json': JSON.stringify({
      id: 'x',
      plans: {
        selection: {
          strategy: 'tier-first',
          tierOrder: ['L', 'M', 'S'],
        },
      },
    }),
    '.simt/docs/plans/0001-tiers.md': `# Tiers

| ID | Slice | Tier | Depends on | State |
| --- | --- | --- | --- | --- |
| T1 | small | S | — | Queued |
| T2 | large shallow | L | — | Queued |
| T3 | large deep | L | — | Queued |
| T4 | follow T3 | M | T3 | Queued |
`,
  });

  const picked = await planNext(root);
  assert.equal(picked.next.id, 'T3', 'L outranks S, and T3 breaks L tie by criticalDepth=1');
  assert.equal(picked.selection.strategy, 'tier-first');
  assert.equal(picked.selection.score, 3);
  assert.equal(picked.selection.criticalDepth, 1);
});

test('multi-doc DAG computes cross-document criticalDepth and CLI exposes rationale and cycles (PS04)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-core.md': `# Core

| ID | Slice | Depends on | State |
| --- | --- | --- | --- |
| A1 | independent | — | Queued |
| A2 | core root | — | Queued |
`,
    '.simt/docs/plans/0002-app.md': `# App

| ID | Slice | Depends on | State |
| --- | --- | --- | --- |
| B1 | app step 1 | 0001-core:A2 | Queued |
| B2 | app step 2 | B1 | Queued |
`,
  });

  const res = cli(['plan', 'next', '--strategy', 'critical-path', '--root', root]);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /slice\s+A2\s+0001-core\.md/);
  assert.match(res.stdout, /select\s+critical-path\s+score=2\s+unblocks=2\s+depth=2/);

  const bad = cli(['plan', 'next', '--strategy', 'random', '--root', root]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /--strategy takes order, critical-path, unblock, tier-first; received random/);

  const badDirect = await planNext(root, null, { strategy: 'random' });
  assert.match(badDirect.error ?? '', /unknown selection strategy random/);
});
