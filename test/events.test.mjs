// One append-only event log (review 0003 Q73).
//
// The properties a consumer depends on: the envelope is the same for every kind, an id
// sorts by time, a damaged line is reported rather than making the log look empty, and the
// commands that coordinate agents write to it - because a log that only the gate writes to
// is a log no one would build a UI on.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { EVENT_KINDS, EVENTS_FILE, appendEvent, readEvents, ulid } from '../src/state/events.mjs';
import { commitJournal, journaledWriteFile } from '../src/journal.mjs';
import { sliceCommand } from '../src/commands/slice.mjs';
import { reindex } from '../src/index/store.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';
import { planArchive } from '../src/plan/archive.mjs';
import { planDone } from '../src/plan/index.mjs';
import { capture, git } from './fixture.mjs';

async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'simt-events-'));
  await git(['init', '-q', root]);
  return root;
}

test('a ulid sorts by time as bytes and uses the Crockford alphabet', () => {
  const early = ulid(1_700_000_000_000);
  const late = ulid(1_700_000_000_001);
  assert.ok(early < late, `${early} should sort before ${late}`);
  assert.equal(early.length, 26);
  assert.match(early, /^[0-9A-HJKMNP-TV-Z]{26}$/);
});

test('every event carries one envelope, and an unknown kind is refused', async () => {
  const root = await repo();
  try {
    const event = await appendEvent(root, { kind: 'gate.finished', tree: 'abc', subject: 'npm test', data: { exit: 0 } });
    assert.equal(event.v, 1);
    assert.match(event.id, /^[0-9A-Z]{26}$/);
    assert.match(event.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    for (const key of ['v', 'id', 'ts', 'kind', 'session', 'harness', 'tree', 'subject', 'data']) {
      assert.ok(key in event, `the envelope is missing ${key}`);
    }
    await assert.rejects(() => appendEvent(root, { kind: 'nope' }), /unknown event kind/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the log reads back oldest first and reports a damaged line', async () => {
  const root = await repo();
  try {
    await appendEvent(root, { kind: 'gate.started', subject: 'first' });
    await appendEvent(root, { kind: 'gate.finished', subject: 'second' });
    await writeFile(join(root, EVENTS_FILE), 'not json\n', { flag: 'a' });
    const { events, errors } = await readEvents(root);
    assert.deepEqual(events.map((e) => e.subject), ['first', 'second']);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /does not parse/);
    assert.deepEqual((await readEvents(root, { limit: 1 })).events.map((e) => e.subject), ['second']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a journal commit writes one write.committed event', async () => {
  const root = await repo();
  try {
    const acc = [];
    await journaledWriteFile(root, acc, join(root, 'a.txt'), 'a\n');
    await commitJournal(root, 'test-run', acc);
    const { events } = await readEvents(root);
    const committed = events.filter((e) => e.kind === 'write.committed');
    assert.equal(committed.length, 1);
    assert.equal(committed[0].subject, 'test-run');
    assert.deepEqual(committed[0].data.paths, ['a.txt']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the kinds are a closed set a consumer can enumerate', () => {
  assert.ok(EVENT_KINDS.includes('gate.finished'));
  assert.ok(EVENT_KINDS.includes('lease.acquired'));
  assert.ok(EVENT_KINDS.includes('lesson.captured'));
  assert.equal(new Set(EVENT_KINDS).size, EVENT_KINDS.length);
});

test('PS08: slice and plan state transitions emit slice.transitioned events', async () => {
  const root = await repo();
  try {
    const { mkdir } = await import('node:fs/promises');
    await writeFile(join(root, MANIFEST_FILE), JSON.stringify({ id: 'r', stack: [], surfaces: ['cursor'], gates: { preCommit: [], prePush: [] } }));
    await mkdir(join(root, '.simt', 'docs', 'plans'), { recursive: true });
    await writeFile(
      join(root, '.simt', 'docs', 'plans', '0001-demo.md'),
      [
        '# 0001 Demo',
        '',
        '| ID | Title | Tier | Wave | Lane | Reviewer | Depends | State | Evidence |',
        '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
        '| S1 | First slice | S | W0 | core | none | — | Queued | — |',
        '| S2 | Second slice | S | W0 | core | none | — | Queued | — |',
        '',
        '## S1: First slice',
        'Do first.',
        '',
        '## S2: Second slice',
        'Do second.',
      ].join('\n'),
    );
    await writeFile(join(root, 'a.mjs'), 'export const a = 1;\n');
    await git(['-C', root, 'config', 'user.email', 'tests@simt.invalid']);
    await git(['-C', root, 'config', 'user.name', 'simt events tests']);
    await git(['-C', root, 'add', '-A']);
    await git(['-C', root, 'commit', '-qm', 'init']);
    await reindex(root);

    const startRes = await capture(() => sliceCommand('start', ['S1'], { root, yes: true, session: 's1' }));
    assert.equal(startRes.code, 0, startRes.stderr);
    const abandonRes = await capture(() => sliceCommand('abandon', ['S1'], { root, yes: true, session: 's1' }));
    assert.equal(abandonRes.code, 0, abandonRes.stderr);

    const start2 = await capture(() => sliceCommand('start', ['S1'], { root, yes: true, session: 's1' }));
    assert.equal(start2.code, 0, start2.stderr);
    const wt = join(root, '.simt', 'local', 'worktrees', 's1');
    await writeFile(join(wt, 'a.mjs'), 'export const a = 2;\n');
    await git(['-C', wt, 'add', '-A']);
    const finRes = await capture(() => sliceCommand('finish', ['S1'], { root, yes: true }));
    assert.equal(finRes.code, 0, finRes.stderr);

    const doneRes = await planDone(root, 'S2', { state: 'Complete', dryRun: false });
    assert.equal(doneRes.error, undefined);
    const archRes = await planArchive(root, '0001-demo.md', { dryRun: false });
    assert.equal(archRes.error, undefined);

    const { events } = await readEvents(root);
    const actions = events.filter((e) => e.kind === 'slice.transitioned').map((e) => e.data.action);
    assert.deepEqual(actions, [
      'plan.done',
      'slice.start',
      'plan.done',
      'slice.abandon',
      'plan.done',
      'slice.start',
      'plan.done',
      'slice.finish',
      'plan.done',
      'plan.archive',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
