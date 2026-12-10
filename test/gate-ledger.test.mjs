// `simt gate` leaves a ledger line behind (ADR-311).
//
// The hooks always recorded their focused runs; the command did not, so a run the author
// started by hand was invisible to `status`, `evidence` and the next hook. These tests run
// the command against a real fixture repository and read the ledger back the way a
// consumer does.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import { gateCommand } from '../src/commands/gate.mjs';
import { readEvents } from '../src/state/events.mjs';
import { hasFocusedTestEvidence, hasTestEvidence, readLedger } from '../src/ledger/index.mjs';
import { focusedVerdict } from '../src/testing/focused-ledger.mjs';
import { capture } from './fixture.mjs';

const exec = promisify(execFile);

function git(args) {
  return exec('git', ['-c', 'user.name=simt-dev tests', '-c', 'user.email=tests@example.com', '-c', 'commit.gpgsign=false', ...args]);
}

const PASSING = "import { test } from 'node:test';\nimport { keep } from '../src/keep.mjs';\ntest('k', () => { if (keep !== 1) throw new Error('k'); });\n";

async function fixtureRepo() {
  const root = await mkdtemp(join(tmpdir(), 'gate-ledger-'));
  await git(['init', '-q', root]);
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'test'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{ "scripts": { "test": "node --test" } }\n');
  await writeFile(join(root, 'src', 'keep.mjs'), 'export const keep = 1;\n');
  await writeFile(join(root, 'test', 'keep.test.mjs'), PASSING);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'initial']);
  return root;
}

test('a passing gate run is recorded as a focused test line, not as full-suite proof', async () => {
  const root = await fixtureRepo();
  try {
    const ran = await capture(() => gateCommand(['src/keep.mjs'], { root }));
    assert.equal(ran.code, 0, ran.stdout);

    const { entries } = await readLedger(root);
    assert.equal(entries.length, 1);
    const [line] = entries;
    assert.equal(line.kind, 'test-focused');
    assert.equal(line.gate, 'test-focused');
    assert.equal(line.phase, 'gate');
    assert.equal(line.exit, 0);
    assert.equal(line.outcome, 'passed');
    assert.match(line.cmd, /node/);
    assert.match(line.gateConfigDigest, /^sha256-/);
    assert.equal(line.failedTests, undefined);

    // The event log carries the same started/finished pair the full-suite gate writes,
    // both keyed on the digest the ledger line holds.
    const { events } = await readEvents(root);
    const started = events.filter((event) => event.kind === 'gate.started');
    const finished = events.filter((event) => event.kind === 'gate.finished');
    assert.equal(started.length, 1);
    assert.equal(finished.length, 1);
    assert.equal(started[0].data.kind, 'test-focused');
    assert.equal(started[0].data.phase, 'gate');
    assert.equal(started[0].data.gateConfigDigest, line.gateConfigDigest);

    // Partial proof stays partial: it neither satisfies a full-suite question nor a push's
    // own focused digest, which is keyed on the pushed files.
    assert.equal(hasTestEvidence(entries, line.tree), false);
    assert.equal(hasFocusedTestEvidence(entries, line.tree, { gateConfigDigest: 'sha256-0000000000000000' }), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a failing gate run is recorded as failed', async () => {
  const root = await fixtureRepo();
  try {
    await writeFile(join(root, 'src', 'keep.mjs'), 'export const keep = 2;\n');
    const ran = await capture(() => gateCommand(['src/keep.mjs'], { root }));
    assert.equal(ran.code, 1, ran.stdout);

    const { entries } = await readLedger(root);
    assert.equal(entries.length, 1);
    assert.notEqual(entries[0].exit, 0);
    assert.equal(entries[0].outcome, 'failed');
    assert.equal(entries[0].kind, 'test-focused');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an empty selection and a refused run record nothing', async () => {
  const root = await fixtureRepo();
  try {
    await writeFile(join(root, 'src', 'lonely.mjs'), 'export const lonely = 1;\n');
    await capture(() => gateCommand(['src/lonely.mjs'], { root }));
    await capture(() => gateCommand(['src/missing.mjs'], { root }));
    const { entries } = await readLedger(root);
    assert.deepEqual(entries, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the ledger the run writes is not itself a change to gate', async () => {
  const root = await fixtureRepo();
  try {
    await capture(() => gateCommand(['src/keep.mjs'], { root }));
    // No .gitignore in this repository: the ledger and the raw log are untracked files.
    const next = await capture(() => gateCommand([], { root, changed: true, json: true }));
    const payload = JSON.parse(next.stdout);
    assert.equal(payload.verdict, 'nothing-selected');
    const strict = await capture(() => gateCommand([], { root, changed: true, strict: true }));
    assert.equal(strict.code, 0, strict.stdout);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a path typed as ./relative or absolute names the same file git does', async () => {
  const root = await fixtureRepo();
  try {
    for (const typed of ['./src/keep.mjs', join(root, 'src', 'keep.mjs'), 'src/../src/keep.mjs']) {
      const ran = await capture(() => gateCommand([typed], { root, json: true }));
      assert.equal(ran.code, 0, `${typed}: ${ran.stdout}`);
      assert.deepEqual(JSON.parse(ran.stdout).selected, ['test/keep.test.mjs']);
    }
    const outside = await capture(() => gateCommand(['../elsewhere.mjs'], { root }));
    assert.equal(outside.code, 2);
    assert.match(outside.stderr + outside.stdout, /\.\.\/elsewhere\.mjs/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the verdict refuses a pass the runner did not earn', () => {
  const run = (over = {}) => ({ code: 0, cancelled: false, unproven: [], runs: [{ failed: [] }], ...over });
  assert.deepEqual(focusedVerdict(run()), { passed: true, exit: 0, outcome: 'passed', failedTests: [] });

  const unproven = focusedVerdict(run({ unproven: ['test/a.test.mjs'] }));
  assert.equal(unproven.passed, false);
  assert.equal(unproven.exit, 1);
  assert.equal(unproven.outcome, 'failed');

  const failed = focusedVerdict(run({ code: 3, runs: [{ failed: ['a > b', 'a > b', 'c'] }] }));
  assert.equal(failed.exit, 3);
  assert.deepEqual(failed.failedTests, ['a > b', 'c']);

  assert.equal(focusedVerdict(run({ cancelled: true })).outcome, 'cancelled');
  assert.equal(focusedVerdict(run({ code: 124, runs: [{ timedOut: true }] })).outcome, 'timeout');
});
