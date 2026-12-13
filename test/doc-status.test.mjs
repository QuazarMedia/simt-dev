// A plan or review's `Status:` line follows its rows: it is written by `plan done`, in the
// same write as the row, so a slice command can never leave the two disagreeing.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { planDone } from '../src/plan/index.mjs';
import { deriveDocState } from '../src/plan/doc-status.mjs';
import { loadFormat } from '../src/plan/template.mjs';
import { keepTemp } from './fixture.mjs';

const PLAN = '.simt/docs/plans/0001-demo.md';

const doc = (status, states = ['Queued', 'Queued', 'Queued']) => `# Plan 0001 — demo

${status === null ? '' : `${status}\n\n`}## Tracker

| ID | Slice | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- |
${states.map((state, index) => `| A${index + 1} | slice ${index + 1} | — | ${state} | |`).join('\n')}

## Notes

Status: not this line
`;

async function repo(text) {
  const root = await mkdtemp(join(tmpdir(), 'simt-docstatus-'));
  keepTemp(root);
  await mkdir(dirname(join(root, PLAN)), { recursive: true });
  await writeFile(join(root, PLAN), text);
  return root;
}

const statusOf = async (root) => (await readFile(join(root, PLAN), 'utf8')).split('\n').find((line) => line.startsWith('Status:'));
const move = (root, id, state, options = {}) => planDone(root, id, { state, ...options });

test('the document moves to in progress when its first slice starts, keeping the note after the state', async () => {
  const root = await repo(doc('Status: **queued** · drafted 2026-12-01'));
  const first = await move(root, 'A1', 'In progress');
  assert.equal(await statusOf(root), 'Status: **in progress** · drafted 2026-12-01');
  assert.deepEqual(first.docStatus, { from: 'queued', to: 'in progress', changed: true, hint: null });

  await move(root, 'A2', 'In progress');
  assert.equal(await statusOf(root), 'Status: **in progress** · drafted 2026-12-01');
});

test('a document with finished slices and slices still to do is in progress', async () => {
  const root = await repo(doc('Status: **queued**'));
  await move(root, 'A1', 'Complete');
  assert.equal(await statusOf(root), 'Status: **in progress**');
});

test('one blocked slice blocks the document until the last blocked slice leaves that state', async () => {
  const root = await repo(doc('Status: **in progress**', ['In progress', 'In progress', 'Queued']));
  await move(root, 'A1', 'Blocked');
  assert.equal(await statusOf(root), 'Status: **blocked**');
  await move(root, 'A2', 'Blocked');
  await move(root, 'A3', 'Complete');
  assert.equal(await statusOf(root), 'Status: **blocked**', 'other progress does not unblock it');

  await move(root, 'A1', 'Complete');
  assert.equal(await statusOf(root), 'Status: **blocked**', 'one blocked slice is still one too many');

  const cleared = await move(root, 'A2', 'Complete');
  assert.equal(await statusOf(root), 'Status: **complete**');
  assert.equal(cleared.docStatus.from, 'blocked');
});

test('leaving blocked for a state that is not complete returns the document to in progress', async () => {
  const root = await repo(doc('Status: **in progress**', ['Blocked', 'Complete', 'Queued']));
  await move(root, 'A1', 'Queued');
  assert.equal(await statusOf(root), 'Status: **in progress**');
});

test('the last slice completes the document and tells the agent how to archive it, pending approval', async () => {
  const root = await repo(doc('Status: **in progress**', ['Complete', 'Complete', 'In progress']));
  const last = await move(root, 'A3', 'Complete');
  assert.equal(await statusOf(root), 'Status: **complete**');
  assert.equal(last.docStatus.to, 'complete');
  assert.match(last.docStatus.hint, /\.simt\/docs\/plans\/0001-demo\.md to \.simt\/docs\/plans\/archive\/0001-demo\.md/);
  assert.match(last.docStatus.hint, /wait for their approval/);
  assert.match(last.docStatus.hint, /plan archive 0001-demo\.md --yes/);
});

test('a slice that is not the last gives no archive hint, and neither does a preview', async () => {
  const root = await repo(doc('Status: **queued**', ['Complete', 'Queued']));
  assert.equal((await move(root, 'A2', 'In progress')).docStatus.hint, null);

  const finishing = await repo(doc('Status: **in progress**', ['Complete', 'In progress']));
  const preview = await move(finishing, 'A2', 'Complete', { dryRun: true });
  assert.equal(preview.docStatus.to, 'complete');
  assert.equal(preview.docStatus.hint, null);
  assert.equal(await statusOf(finishing), 'Status: **in progress**', 'a preview writes nothing');
});

test('a status line the template does not name, or no status line at all, is left as written', async () => {
  for (const status of ['Status: **reference** · reviewed 2026-10-06', 'Status: **closed** — 3 row(s)', null]) {
    const root = await repo(doc(status));
    const before = await readFile(join(root, PLAN), 'utf8');
    const result = await move(root, 'A1', 'In progress');
    assert.equal(result.docStatus, null);
    assert.equal((await readFile(join(root, PLAN), 'utf8')).split('\n').length, before.split('\n').length);
    assert.notEqual(await readFile(join(root, PLAN), 'utf8'), before, 'the row itself still moved');
  }
});

test('only the status line in the document head is managed, never one further down', async () => {
  const root = await repo(doc('Status: **queued**'));
  await move(root, 'A1', 'Complete');
  assert.match(await readFile(join(root, PLAN), 'utf8'), /\nStatus: not this line\n/);
});

test('deriving from states is a pure ranking: blocked, then complete, then in progress, then ready', async () => {
  const { format } = await loadFormat(await repo(doc('Status: **queued**')));
  assert.equal(deriveDocState(format, ['queued', 'blocked', 'complete']), 'blocked');
  assert.equal(deriveDocState(format, ['complete', 'complete']), 'complete');
  assert.equal(deriveDocState(format, ['complete', 'queued']), 'in-progress');
  assert.equal(deriveDocState(format, ['review', 'queued']), 'in-progress');
  assert.equal(deriveDocState(format, ['queued', 'queued']), 'queued');
  assert.equal(deriveDocState(format, []), null);
});
