// ADR-258 (plan 0010, PT03): a push at or below `gates.prePushFocusedCommits`
// runs only the tests that import its files, recorded as `test-focused`; every
// push it cannot be sure about keeps the full suite. The probe is the repo's
// `test` script, which writes a marker only when it runs: if the marker is
// present, the full suite ran.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { git, keepTemp } from './fixture.mjs';
import { runGates } from '../src/hooks/dispatcher.mjs';
import { readLedger, recordRun } from '../src/ledger/index.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';

const LIB = 'export const add = (a, b) => a + b;\n';
const LIB_CHANGED = 'export const add = (a, b) => a + b + 1;\n';
const TEST_JS = [
  "import assert from 'node:assert/strict';",
  "import { add } from '../src/lib.js';",
  'assert.equal(typeof add, "function");',
  '',
].join('\n');
const PROBE = [
  "import { appendFileSync } from 'node:fs';",
  "if (process.env.FULL_RAN) appendFileSync(process.env.FULL_RAN, 'full\\n');",
  '',
].join('\n');

/**
 * The repository the threshold exercises: one module, one test importing it, a `test`
 * script that is the probe, and a manifest declaring the pre-push `test` gate.
 */
async function repo({ gates = { prePush: ['test'] } } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'simt-focused-push-'));
  keepTemp(root);
  await git(['init', '-q', '.'], { cwd: root });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fx', scripts: { test: 'node probe.mjs' } }, null, 2));
  await writeFile(join(root, 'probe.mjs'), PROBE);
  await writeFile(join(root, MANIFEST_FILE), JSON.stringify({ id: 'r', stack: [], gates }, null, 2));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'lib.js'), LIB);
  await mkdir(join(root, 'test'));
  await writeFile(join(root, 'test', 'lib.test.mjs'), TEST_JS);
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'base'], { cwd: root });
  const { stdout } = await git(['rev-parse', 'HEAD'], { cwd: root });
  return { root, baseSha: stdout.trim() };
}

async function commit(root, files, message) {
  for (const [path, body] of Object.entries(files)) {
    const target = join(root, path);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, body);
  }
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', message], { cwd: root });
  const { stdout } = await git(['rev-parse', 'HEAD'], { cwd: root });
  return stdout.trim();
}

/** The pre-push stdin git feeds the hook: one line, local ref and sha, remote ref and sha. */
const pushed = (localSha, remoteSha) => `refs/heads/main ${localSha} refs/heads/main ${remoteSha}\n`;

async function runPrePush(root, gates, pushedLine) {
  const marker = join(root, 'full-ran.txt');
  process.env.FULL_RAN = marker;
  try {
    const result = await runGates('pre-push', { root, manifest: { id: 'r', stack: [], gates }, pushed: pushedLine });
    const testGate = result.gates.find((g) => g.name === 'test');
    const fullRan = await existsSync(marker);
    return { result, testGate, fullRan };
  } finally {
    delete process.env.FULL_RAN;
  }
}

test('a one-commit push runs only the tests that import its files (ADR-258)', async () => {
  const gates = { prePush: ['test'] };
  const { root, baseSha } = await repo({ gates });
  const head = await commit(root, { 'src/lib.js': LIB_CHANGED }, 'change lib');
  const { testGate, fullRan } = await runPrePush(root, gates, pushed(head, baseSha));

  assert.equal(testGate.status, 'passed');
  assert.match(testGate.detail, /focused:/);
  assert.equal(fullRan, false, 'the full suite ran on a focused push');

  const { entries } = await readLedger(root);
  assert.ok(entries.some((e) => e.kind === 'test-focused' && e.exit === 0), 'no passing test-focused ledger line');
});

test('a two-commit push keeps the full suite', async () => {
  const gates = { prePush: ['test'] };
  const { root, baseSha } = await repo({ gates });
  await commit(root, { 'src/lib.js': LIB_CHANGED }, 'one');
  const head = await commit(root, { 'test/lib.test.mjs': `${TEST_JS}// second\n` }, 'two');
  const { testGate, fullRan } = await runPrePush(root, gates, pushed(head, baseSha));

  assert.equal(testGate.status, 'passed');
  assert.doesNotMatch(String(testGate.detail), /focused:/);
  assert.equal(fullRan, true, 'the full suite never ran on a push above the threshold');
});

test('a one-commit push no test imports keeps the full suite', async () => {
  const gates = { prePush: ['test'] };
  const { root, baseSha } = await repo({ gates });
  const head = await commit(root, { 'data.json': '{ "a": 1 }\n' }, 'data only');
  const { testGate, fullRan } = await runPrePush(root, gates, pushed(head, baseSha));

  assert.equal(testGate.status, 'passed');
  assert.doesNotMatch(String(testGate.detail), /focused:/);
  assert.equal(fullRan, true, 'the empty selection fell through to the full suite');
});

test('a command-kind test gate never focuses', async () => {
  const gates = { prePush: ['test'], commands: { test: 'node probe.mjs' } };
  const { root, baseSha } = await repo({ gates });
  const head = await commit(root, { 'src/lib.js': LIB_CHANGED }, 'change lib');
  const { testGate, fullRan } = await runPrePush(root, gates, pushed(head, baseSha));

  assert.equal(testGate.status, 'passed');
  assert.doesNotMatch(String(testGate.detail), /focused:/);
  assert.equal(fullRan, true, 'the command gate ran as declared');
});

test('an already-passing tree skips the test gate before the threshold (ADR-120)', async () => {
  const gates = { prePush: ['test'] };
  const { root, baseSha } = await repo({ gates });
  const head = await commit(root, { 'src/lib.js': LIB_CHANGED }, 'change lib');
  // The passing run ADR-120 accepts as evidence about this exact tree.
  await recordRun(root, { cmd: 'npm test', exit: 0, ms: 120, output: '1 pass, 0 fail', gate: 'test', kind: 'test' });
  const { testGate } = await runPrePush(root, gates, pushed(head, baseSha));

  assert.equal(testGate.status, 'skipped');
  assert.match(testGate.detail, /already passing/);
});

test('commands.test with a known runner or test.runner focuses cleanly', async () => {
  const gatesKnown = { prePush: ['test'], commands: { test: 'node --test' } };
  const r1 = await repo({ gates: gatesKnown });
  const h1 = await commit(r1.root, { 'src/lib.js': LIB_CHANGED }, 'change lib');
  const out1 = await runPrePush(r1.root, gatesKnown, pushed(h1, r1.baseSha));
  assert.equal(out1.testGate.status, 'passed');
  assert.match(String(out1.testGate.detail), /focused:/);
  assert.equal(out1.fullRan, false);

  const gatesSpec = { prePush: ['test'], commands: { test: 'node probe.mjs' } };
  const r2 = await repo({ gates: gatesSpec });
  const manifestSpec = {
    id: 'r',
    stack: [],
    gates: gatesSpec,
    test: { runner: { command: [process.execPath, '--test', '{files}'], report: 'none' } },
  };
  await writeFile(join(r2.root, MANIFEST_FILE), JSON.stringify(manifestSpec, null, 2));
  const h2 = await commit(r2.root, { 'src/lib.js': LIB_CHANGED }, 'with runner spec');
  const marker = join(r2.root, 'full-ran.txt');
  process.env.FULL_RAN = marker;
  try {
    const res = await runGates('pre-push', { root: r2.root, manifest: manifestSpec, pushed: pushed(h2, r2.baseSha) });
    const testGate = res.gates.find((g) => g.name === 'test');
    assert.equal(testGate.status, 'passed');
    assert.match(String(testGate.detail), /focused:/);
    assert.equal(existsSync(marker), false);
  } finally {
    delete process.env.FULL_RAN;
  }
});

test('identical-tree re-push skips via focused evidence without relaxing full-suite evidence', async () => {
  const gates = { prePush: ['test'] };
  const { root, baseSha } = await repo({ gates });
  const head = await commit(root, { 'src/lib.js': LIB_CHANGED }, 'change lib');

  const first = await runPrePush(root, gates, pushed(head, baseSha));
  assert.equal(first.testGate.status, 'passed');
  assert.match(first.testGate.detail, /focused:/);

  // Re-pushing the exact same single-commit tree skips via ADR-120 focused evidence.
  const second = await runPrePush(root, gates, pushed(head, baseSha));
  assert.equal(second.testGate.status, 'skipped');
  assert.match(second.testGate.detail, /focused test gate ran green/);

  // A multi-commit push on the same tree still requires full-suite evidence (not relaxed).
  const head2 = await commit(root, { 'test/lib.test.mjs': `${TEST_JS}// two\n` }, 'second');
  await recordRun(root, { cmd: 'node --test test/lib.test.mjs', exit: 0, ms: 50, output: '1 pass', gate: 'test', kind: 'test-focused' });
  const multi = await runPrePush(root, gates, pushed(head2, baseSha));
  assert.equal(multi.testGate.status, 'passed');
  assert.equal(multi.fullRan, true, 'test-focused evidence never skips a full-suite push');
});

test('gates.focusedMode "precise" omits unrelated hub-mediated tests on focused push', async () => {
  const gates = { prePush: ['test'], focusedMode: 'precise' };
  const root = await mkdtemp(join(tmpdir(), 'simt-focused-precise-'));
  keepTemp(root);
  await git(['init', '-q', '.'], { cwd: root });
  await writeFile(join(root, '.gitignore'), '.simt/\n');
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fx', scripts: { test: 'node probe.mjs' } }, null, 2));
  await writeFile(join(root, 'probe.mjs'), PROBE);
  await writeFile(join(root, MANIFEST_FILE), JSON.stringify({ id: 'r', stack: [], gates }, null, 2));
  const libraryBase =
    'export function scoreOrders() {\n  return 1;\n}\nexport function formatOrders() {\n  return "ok";\n}\n';
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'library.mjs'), libraryBase);
  await writeFile(
    join(root, 'src', 'hub.mjs'),
    "import { scoreOrders, formatOrders } from './library.mjs';\nexport function dispatchScore() { return scoreOrders(); }\nexport function dispatchFormat() { return formatOrders(); }\n",
  );
  await mkdir(join(root, 'test'));
  await writeFile(join(root, 'test', 'score.test.mjs'), "import { dispatchScore } from '../src/hub.mjs';\ndispatchScore();\n");
  await writeFile(join(root, 'test', 'format.test.mjs'), "import { dispatchFormat } from '../src/hub.mjs';\ndispatchFormat();\n");
  for (let i = 0; i < 33; i += 1) {
    await writeFile(
      join(root, 'src', `spoke-${i}.mjs`),
      "import { dispatchScore } from './hub.mjs';\nexport function spoke() { return dispatchScore(); }\n",
    );
  }
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'base'], { cwd: root });
  const { stdout: baseOut } = await git(['rev-parse', 'HEAD'], { cwd: root });
  const baseSha = baseOut.trim();

  const head = await commit(root, { 'src/library.mjs': libraryBase.replace('return 1;', 'return 2;') }, 'edit score only');
  const { testGate, fullRan } = await runPrePush(root, gates, pushed(head, baseSha));
  assert.equal(testGate.status, 'passed');
  assert.equal(fullRan, false);
  assert.match(testGate.detail, /focused: 1 test file\(s\).*\(precise\)/);
});
