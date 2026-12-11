import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

import { planGraph, planLint, planShow } from '../src/plan/index.mjs';
import { keepTemp } from './fixture.mjs';

const BIN = resolve('bin/simt.mjs');

async function repo(files) {
  const root = await mkdtemp(join(tmpdir(), 'simt-plan-lint-'));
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

test('planLint catches blocking errors and advisories with accurate exit codes and --strict (PS06)', async () => {
  const root = await repo({
    'simt.json': JSON.stringify({ id: 'x', plans: { slice: { requireAcceptance: true } } }),
    '.simt/docs/plans/0001-a.md': `# Plan A

| ID | Slice | Lane | Files | Depends on | State | SHA |
| --- | --- | --- | --- | --- | --- | --- |
| A1 | done without sha | laneA | — | — | Complete | — |
| A1 | duplicate id | laneA | — | — | Queued | — |
| A2 | missing section and unknown dep | laneA | src/shared.mjs | NOPE | Queued | — |
| A3 | cyclic 1 | laneB | — | A4 | Queued | — |
| A4 | cyclic 2 | laneB | — | A3 | Queued | — |
| A5 | in progress no worktree | laneC | src/shared.mjs | — | In progress | — |
| A6 | queued with worktree | laneD | — | — | Queued | — |
| A7 | bad cell count | laneE | — | Queued |
| A8 | ambiguous dep | laneF | — | S1 | Queued | — |

### A1 — done without sha

**Accept.** passes.

### A5 — in progress no worktree

Missing acceptance block and calls \`simt nonexistent-sub\`.

### A99 — orphan heading

Orphan body.
`,
    '.simt/docs/plans/0002-b.md': `# Plan B

| ID | Slice | Depends on | State |
| --- | --- | --- | --- |
| S1 | shared 1 | — | Queued |
| S2 | shared 2 | — | Queued |
`,
    '.simt/docs/plans/0003-c.md': `# Plan C

| ID | Slice | Depends on | State |
| --- | --- | --- | --- |
| S1 | shared 1 in c | — | Queued |
| S2 | shared 2 in c | — | Queued |
`,
    '.simt/local/worktrees/a6/.git': 'gitdir: ..\n',
  });

  const lint = await planLint(root, { strict: true });
  assert.equal(lint.ok, false);
  const codes = new Set(lint.findings.map((f) => f.code));
  for (const expected of [
    'malformed-row',
    'duplicate-slice-id',
    'dependency-cycle',
    'unknown-dependency',
    'ambiguous-dependency',
    'missing-section',
    'orphan-section',
    'missing-acceptance',
    'missing-evidence',
    'state-worktree-drift',
    'cross-lane-file-overlap',
    'unknown-command-reference',
  ]) {
    assert.ok(codes.has(expected), `expected lint finding ${expected}, got: ${[...codes].join(', ')}`);
  }

  const failingCli = cli(['plan', 'lint', '--root', root]);
  assert.equal(failingCli.code, 1);
  assert.match(failingCli.stdout, /status\s+fail/);

  // Warnings-only repo passes normal lint and fails --strict.
  const warnOnly = await repo({
    '.simt/docs/plans/0001-warn.md': `# Warn

| ID | Slice | Depends on | State | SHA |
| --- | --- | --- | --- | --- |
| W1 | done no sha | — | Complete | — |
| W2 | queued no section | W1 | Queued | — |

### W1 — done no sha

Body.
`,
  });
  const normal = cli(['plan', 'lint', '--root', warnOnly]);
  assert.equal(normal.code, 0, normal.stdout);
  assert.match(normal.stdout, /status\s+pass/);

  const strictRun = cli(['plan', 'lint', '--strict', '--root', warnOnly]);
  assert.equal(strictRun.code, 1);
  assert.match(strictRun.stdout, /status\s+fail/);
});

test('planLint flags a slice id minted by two live documents and stays silent on archived history (ADR-279)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-a.md': `# Plan A

| ID | Slice | Depends on | State |
| --- | --- | --- | --- |
| X1 | live in a and b | — | Queued |
| X2 | live in a, archived in c | — | Queued |
`,
    '.simt/docs/plans/0002-b.md': `# Plan B

| ID | Slice | Depends on | State |
| --- | --- | --- | --- |
| X1 | collides with a | — | Queued |
| X3 | unique to b | — | Queued |
`,
    '.simt/docs/plans/archive/0003-c.md': `# Plan C

| ID | Slice | Depends on | State |
| --- | --- | --- | --- |
| X2 | archived, frozen | — | Complete |
`,
  });

  const lint = await planLint(root);
  const cross = lint.findings.filter((f) => f.code === 'duplicate-slice-id' && f.message.includes('across documents'));
  assert.equal(cross.length, 1, JSON.stringify(lint.findings.map((f) => f.message)));
  assert.match(cross[0].message, /X1/);
  assert.match(cross[0].message, /0001-a\.md/);
  assert.match(cross[0].message, /0002-b\.md/);
  // X2 collides with an archived document only: frozen history is not flagged.
  assert.equal(lint.findings.filter((f) => f.code === 'duplicate-slice-id' && f.id === 'X2').length, 0);
  assert.equal(lint.ok, false);

  // The CLI gate fails on the cross-document collision and names both documents.
  const failing = cli(['plan', 'lint', '--root', root]);
  assert.equal(failing.code, 1);
  assert.match(failing.stdout, /across documents/);

  // A scoped lint reports the collision only when the named document is a party.
  const scopedB = await planLint(root, { doc: '0002-b.md' });
  assert.ok(
    scopedB.findings.some((f) => f.code === 'duplicate-slice-id' && f.message.includes('across documents')),
    JSON.stringify(scopedB.findings.map((f) => f.message)),
  );
  const scopedC = await planLint(root, { doc: '0003-c.md' });
  assert.equal(
    scopedC.findings.filter((f) => f.code === 'duplicate-slice-id' && f.message.includes('across documents')).length,
    0,
  );
});

test('planLint stays silent on a cross-lane file overlap that a dependency chain already orders', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-lanes.md': `# Lanes

| ID | Slice | Lane | Files | Depends on | State | SHA |
| --- | --- | --- | --- | --- | --- | --- |
| L1 | first owner | alpha | \`src/shared.mjs\` | — | Queued | — |
| L2 | middle | beta | \`src/other.mjs\` | L1 | Queued | — |
| L3 | ordered through L2 | gamma | \`src/shared.mjs\` | L2 | Queued | — |
| L4 | unordered | delta | \`src/shared.mjs\` | — | Queued | — |

### L1 — first owner

Body.

### L2 — middle

Body.

### L3 — ordered through L2

Body.

### L4 — unordered

Body.
`,
  });

  const lint = await planLint(root);
  const overlaps = lint.findings
    .filter((f) => f.code === 'cross-lane-file-overlap')
    .map((f) => [f.id, f.otherId].sort().join('+'))
    .sort();
  // L1 and L3 share a file across lanes but L3 depends on L1 through L2, so they never run at
  // once; L4 is ordered against neither and is still reported against both.
  assert.deepEqual(overlaps, ['L1+L4', 'L3+L4'], JSON.stringify(lint.findings.map((f) => f.message)));
});

test('planGraph renders Mermaid, JSON, and text DAGs with critical path and waves (PS06)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-graph.md': `# Graph

| Wave | Slices |
| --- | --- |
| **0: core** | G1 |
| **1: follow** | G2, G3 |

| ID | Slice | Tier | Lane | Depends on | State |
| --- | --- | --- | --- | --- | --- |
| G1 | root | L | core | — | Queued |
| G2 | mid | M | core | G1 | Queued |
| G3 | leaf | S | ui | G2 | Queued |
`,
  });

  const data = await planGraph(root);
  assert.equal(data.nodes.length, 3);
  assert.equal(data.edges.length, 2);
  assert.deepEqual(data.criticalPath, ['0001-graph.md:G1', '0001-graph.md:G2', '0001-graph.md:G3']);

  const mermaid = cli(['plan', 'graph', '--format', 'mermaid', '--root', root]);
  assert.equal(mermaid.code, 0, mermaid.stderr);
  assert.match(mermaid.stdout, /^flowchart TD/);
  assert.match(mermaid.stdout, /subgraph wave_0\["Wave 0"\]/);
  assert.match(mermaid.stdout, /==>/);

  const json = cli(['plan', 'graph', '--format', 'json', '--root', root]);
  assert.equal(json.code, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.nodes.length, 3);
  assert.equal(parsed.edges.length, 2);
});

test('planShow prints full metadata, upstream/downstream deps, and live worktree/lease status (PS06)', async () => {
  const future = Date.now() + 300_000;
  const root = await repo({
    '.simt/docs/plans/0001-show.md': `# Show

| ID | Slice | Tier | Lane | Files | Depends on | State | SHA |
| --- | --- | --- | --- | --- | --- | --- | --- |
| S1 | base | S | core | — | — | Complete | abcdef1 |
| S2 | target | L | graph | src/plan/lint.mjs | S1 | In progress | — |
| S3 | follow | M | graph | — | S2 | Queued | — |

### S2 — target

Implement \`src/plan/lint.mjs\`.
`,
    '.simt/local/worktrees/s2/.git': 'gitdir: ..\n',
    '.simt/local/leases.json': JSON.stringify({
      schema: 2,
      leases: [
        {
          resource: { kind: 'dir', id: '.simt/local/worktrees/s2' },
          holder: { session: 's-1', harness: 'codex' },
          kind: 'slice',
          slice: 'S2',
          expiresAt: future,
        },
      ],
    }),
  });

  const shown = await planShow(root, 'S2');
  assert.equal(shown.slice.id, 'S2');
  assert.deepEqual(shown.slice.upstream.map((u) => u.id), ['S1']);
  assert.deepEqual(shown.slice.downstream.map((d) => d.id), ['S3']);
  assert.equal(shown.slice.worktree.active, true);
  assert.equal(shown.slice.leases.length, 1);
  assert.equal(shown.slice.metrics.criticalDepth, 1);

  const text = cli(['plan', 'show', 'S2', '--root', root]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /slice\s+0001-show\.md:S2/);
  assert.match(text.stdout, /upstream\s+0001-show\.md:S1\(complete\)/);
  assert.match(text.stdout, /unblocks\s+0001-show\.md:S3\(queued\)/);
  assert.match(text.stdout, /worktree\s+\.simt\/local\/worktrees\/s2/);
  assert.match(text.stdout, /leases\s+slice:\.simt\/local\/worktrees\/s2 \(s-1\)/);
});
