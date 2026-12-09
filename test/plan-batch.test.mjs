import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

import { planBatch } from '../src/plan/graph.mjs';
import { keepTemp } from './fixture.mjs';

const BIN = resolve('bin/simt.mjs');

async function repo(files) {
  const root = await mkdtemp(join(tmpdir(), 'simt-plan-batch-'));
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

test('planBatch never batches two slices in the same lane unless --allow-busy-lane (PS05)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-lanes.md': `# Lanes

| ID | Slice | Lane | Tier | Depends on | State |
| --- | --- | --- | --- | --- | --- |
| A1 | parser fix | parser | M | — | Queued |
| A2 | parser tests | parser | S | — | Queued |
| B1 | graph feature | graph | L | — | Queued |
| C1 | slice command | slice | M | — | Queued |
`,
  });

  const res = await planBatch(root, { capacity: 4 });
  assert.deepEqual(res.batch.map((b) => b.id), ['A1', 'B1', 'C1']);
  assert.deepEqual(res.deferred.map((d) => ({ id: d.id, reason: d.reason, conflictsWith: d.conflictsWith })), [
    { id: 'A2', reason: 'same-lane', conflictsWith: '0001-lanes.md:A1' },
  ]);
  for (const item of res.batch) {
    assert.match(item.startCommand, new RegExp(`^simt slice start ${item.id} --yes$`));
  }

  const relaxed = await planBatch(root, { capacity: 4, allowBusyLane: true });
  assert.deepEqual(relaxed.batch.map((b) => b.id), ['A1', 'A2', 'B1', 'C1']);
});

test('planBatch serializes disjoint-lane slices with overlapping files from Files column or section (PS05)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-files.md': `# Files

| ID | Slice | Lane | Files | Depends on | State |
| --- | --- | --- | --- | --- | --- |
| F1 | update graph | graph | \`src/plan/graph.mjs\` | — | Queued |
| F2 | touch plan dir | slice | \`src/plan/\` | — | Queued |
| F3 | touch shared parser via section | parser | — | — | Queued |
| F4 | touch cache via section | cache | — | — | Queued |

### F3 — touch shared parser via section

Edit \`src/plan/graph.mjs\` and \`src/plan/parser.mjs\`.

### F4 — touch cache via section

Create \`src/plan/cache.mjs\`.
`,
  });

  const res = await planBatch(root, { capacity: 4 });
  // F1 selected first; F2 overlaps src/plan/ with src/plan/graph.mjs; F3 overlaps src/plan/graph.mjs in section; F4 is disjoint.
  assert.deepEqual(res.batch.map((b) => b.id), ['F1', 'F4']);
  assert.equal(res.deferred.length, 2);
  assert.deepEqual(res.deferred.map((d) => ({ id: d.id, reason: d.reason, conflictsWith: d.conflictsWith })), [
    { id: 'F2', reason: 'file-overlap', conflictsWith: '0001-files.md:F1' },
    { id: 'F3', reason: 'file-overlap', conflictsWith: '0001-files.md:F1' },
  ]);
});

test('planBatch defers slices in busy lanes, with active worktrees, or with active leases, and caps capacity (PS05)', async () => {
  const future = Date.now() + 300_000;
  const root = await repo({
    '.simt/docs/plans/0001-active.md': `# Active

| ID | Slice | Lane | Files | Depends on | State |
| --- | --- | --- | --- | --- | --- |
| W1 | active in-progress | parser | — | — | In progress |
| W2 | queued same lane as W1 | parser | — | — | Queued |
| W3 | queued with worktree dir | graph | — | — | Queued |
| W4 | queued with active slice lease | slice | — | — | Queued |
| W5 | queued with leased file | config | src/config.mjs | — | Queued |
| W6 | ready 1 | surfaces | — | — | Queued |
| W7 | ready 2 | cli | — | — | Queued |
| W8 | ready 3 | docs | — | — | Queued |
`,
    '.simt/local/worktrees/w3/.git': 'gitdir: ..\n',
    '.simt/local/leases.json': JSON.stringify({
      schema: 2,
      leases: [
        {
          resource: { kind: 'dir', id: '.simt/local/worktrees/w4' },
          holder: { session: 'agent-1', harness: 'claude' },
          kind: 'slice',
          slice: 'W4',
          expiresAt: future,
        },
        {
          resource: { kind: 'path', id: 'src/config.mjs' },
          holder: { session: 'agent-2', harness: 'cursor' },
          expiresAt: future,
        },
      ],
    }),
  });

  const res = await planBatch(root, { capacity: 2 });
  assert.deepEqual(res.batch.map((b) => b.id), ['W6', 'W7']);
  const reasons = Object.fromEntries(res.deferred.map((d) => [d.id, d.reason]));
  assert.deepEqual(reasons, {
    W2: 'busy-lane',
    W3: 'already-started',
    W4: 'leased',
    W5: 'leased',
    W8: 'capacity',
  });
  assert.ok(res.active.some((a) => a.id === 'W1' && a.lane === 'parser'));

  const cliText = cli(['plan', 'batch', '--capacity', '2', '--root', root]);
  assert.equal(cliText.code, 0, cliText.stderr);
  assert.match(cliText.stdout, /simt slice start W6 --yes/);
  assert.match(cliText.stdout, /simt slice start W7 --yes/);
  assert.match(cliText.stdout, /deferred:/);

  const cliJson = cli(['plan', 'batch', '--capacity', '1', '--json', '--root', root]);
  assert.equal(cliJson.code, 0, cliJson.stderr);
  const parsed = JSON.parse(cliJson.stdout);
  assert.equal(parsed.batch.length, 1);
  assert.equal(parsed.batch[0].id, 'W6');

  const badCap = cli(['plan', 'batch', '--capacity', '0', '--root', root]);
  assert.notEqual(badCap.code, 0);
  assert.match(badCap.stderr, /invalid capacity 0/);
});
