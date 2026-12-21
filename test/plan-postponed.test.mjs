// A postponed slice is still owed: never handed out, never counted done, and nothing that
// depends on it waits for it (ADR-338).

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { planArchive } from '../src/plan/archive.mjs';
import { deriveDocState } from '../src/plan/doc-status.mjs';
import { planDone, planNext, planStatus } from '../src/plan/index.mjs';
import { loadFormat } from '../src/plan/template.mjs';
import { keepTemp } from './fixture.mjs';

const PLAN = '.simt/docs/plans/0001-demo.md';

async function repo(rows, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), 'simt-postponed-'));
  keepTemp(root);
  await mkdir(dirname(join(root, PLAN)), { recursive: true });
  await writeFile(join(root, PLAN), `# Plan 0001 — demo

Status: **queued**

## Tracker

| ID | Slice | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- |
${rows.map(([id, depends, state]) => `| ${id} | slice ${id} | ${depends} | ${state} | |`).join('\n')}
`);
  for (const [path, text] of Object.entries(extra)) await writeFile(join(root, path), text);
  return root;
}

test('a dependent of a postponed slice is ready, and the postponed slice never is', async () => {
  const root = await repo([['A1', '—', 'Postponed'], ['A2', 'A1', 'Queued']]);
  assert.equal((await planNext(root)).next.id, 'A2');
  await planDone(root, 'A2', {});
  assert.equal((await planNext(root)).next, null);
});

test('a postponed slice is not progress, and keeps its document from closing', async () => {
  const root = await repo([['A1', '—', 'Complete'], ['A2', '—', 'Queued']]);
  const moved = await planDone(root, 'A2', { state: 'postponed' });
  assert.equal(moved.docStatus.to, 'postponed');
  assert.equal(moved.docStatus.hint, null);
  assert.match(await readFile(join(root, PLAN), 'utf8'), /\| A2 \|[^\n]*\| Postponed \|/);
  const { progress } = await planStatus(root);
  assert.deepEqual([progress.total, progress.done, progress.remaining], [2, 1, 1]);
  assert.match((await planArchive(root, 'A1')).error, /1 unfinished row\(s\): A2/);
});

test('a template listing postponed after complete still does not count it done', async () => {
  const states = [
    { id: 'queued', write: 'Queued', read: ['queued'] },
    { id: 'complete', write: 'Complete', read: ['complete'], satisfies: true },
    { id: 'later', write: 'Later', read: ['later'], role: 'postponed' },
  ];
  const root = await repo([['A1', '—', 'Later']], { 'simt.json': JSON.stringify({ plans: { states } }) });
  assert.equal((await planStatus(root)).progress.done, 0);
  assert.match((await planArchive(root, 'A1')).error, /unfinished/);
});

test('document status is postponed only when nothing else is owed', async () => {
  const { format } = await loadFormat(await repo([['A1', '—', 'Queued']]));
  assert.equal(deriveDocState(format, ['complete', 'postponed']), 'postponed');
  assert.equal(deriveDocState(format, ['postponed', 'queued']), 'queued');
  assert.equal(deriveDocState(format, ['postponed', 'queued', 'complete']), 'in-progress');
  assert.equal(deriveDocState(format, ['postponed', 'blocked']), 'blocked');
});
