import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import http from 'node:http';
import { test } from 'node:test';

import { readEmbeddings, reindex } from '../src/index/store.mjs';
import { readEvents } from '../src/state/events.mjs';
import { readCheckCache } from '../src/status.mjs';
import { readDiagnostics } from '../src/watch/diagnostics.mjs';
import { startWatchRunner } from '../src/watch/runner.mjs';
import { keepTemp } from './fixture.mjs';

const BIN = resolve('bin/simt.mjs');

async function fixtureRepo(manifestExtra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'simt-watch-runner-'));
  keepTemp(dir);
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'watch-fixture',
      version: '1.0.0',
      type: 'module',
      scripts: {
        lint: 'node lint.mjs',
        test: 'node --test test/math.test.mjs',
      },
    }, null, 2),
  );
  await writeFile(join(dir, 'lint.mjs'), 'process.exit(0);\n');
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'test'), { recursive: true });
  await writeFile(join(dir, 'src', 'math.mjs'), 'export function add(a, b) { return a + b; }\n');
  await writeFile(
    join(dir, 'test', 'math.test.mjs'),
    "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { add } from '../src/math.mjs';\ntest('add', () => assert.equal(add(1, 2), 3));\n",
  );
  await writeFile(
    join(dir, 'simt.json'),
    JSON.stringify({
      version: 1,
      surfaces: [],
      gates: {
        preCommit: ['lint'],
        prePush: ['test'],
      },
      watch: {
        debounceMs: 60,
        gates: ['lint'],
        focusedTests: true,
        prewarmLedger: true,
        ...manifestExtra,
      },
    }, null, 2),
  );

  for (const args of [
    ['init', '-q'],
    ['config', 'user.email', 'test@example.com'],
    ['config', 'user.name', 'Test'],
    ['add', '-A'],
    ['commit', '-qm', 'init'],
  ]) {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  return dir;
}

function waitUntil(predicate, timeoutMs = 8000) {
  return new Promise((resolvePromise, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolvePromise();
      if (Date.now() - start > timeoutMs) return reject(new Error('Timed out waiting for watch runner'));
      setTimeout(tick, 25);
    };
    tick();
  });
}

test('GH15: edit pre-warms check.json, diagnostics.json, and ledger so pre-commit earns skip', async () => {
  const dir = await fixtureRepo();
  const ticks = [];
  const runner = await startWatchRunner({
    root: dir,
    debounceMs: 50,
    writePid: false,
    onEvent: (ev) => {
      if (ev.type === 'tick') ticks.push(ev);
    },
  });

  try {
    await writeFile(join(dir, 'src', 'math.mjs'), 'export function add(a, b) { return a + b; }\n// edited\n');
    await waitUntil(() => ticks.length >= 1);
    await runner.waitIdle();

    const checkCache = await readCheckCache(dir);
    assert.ok(checkCache && checkCache.rulesOk !== undefined, 'check.json should be refreshed');

    const diag = await readDiagnostics(dir);
    assert.ok(diag && diag.gates.lint?.outcome === 'passed');
    assert.equal(diag.gates['test-focused']?.outcome, 'passed');
    assert.deepEqual(diag.failingGates, []);

    const events = await readEvents(dir);
    const kinds = new Set(events.events.map((e) => e.kind));
    assert.ok(kinds.has('watch.started'));
    assert.ok(kinds.has('watch.tick'));
    assert.ok(kinds.has('diagnostic.updated'));

    // Stage the exact tested file and run hooks run pre-commit -> lint must skip via pre-warmed ledger
    const add = spawnSync('git', ['add', 'src/math.mjs'], { cwd: dir, encoding: 'utf8' });
    assert.equal(add.status, 0, add.stderr);
    const preCommit = spawnSync(process.execPath, [BIN, 'hooks', 'run', 'pre-commit', '--json'], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(preCommit.status, 0, preCommit.stdout + preCommit.stderr);
    const pcJson = JSON.parse(preCommit.stdout);
    const lintRow = pcJson.gates.find((r) => r.name === 'lint');
    assert.equal(lintRow?.status, 'skipped', `expected pre-commit lint skip, got ${JSON.stringify(pcJson)}`);
    assert.match(lintRow.detail, /ledger|prior/i);
  } finally {
    await runner.stop('test done');
  }
});

test('GH15: cancels superseded in-flight gate run on rapid follow-up edit and records diagnostics on failure', async () => {
  const dir = await fixtureRepo({ focusedTests: false });
  const traceFile = join(dir, 'lint-runs.log');
  await writeFile(
    join(dir, 'lint.mjs'),
    `import { appendFileSync, readFileSync } from 'node:fs';
const mode = readFileSync('src/math.mjs', 'utf8');
appendFileSync('lint-runs.log', mode.includes('second') ? 'start-2\\n' : 'start-1\\n');
if (!mode.includes('second')) {
  setTimeout(() => {
    appendFileSync('lint-runs.log', 'finish-1\\n');
    process.exit(0);
  }, 4000);
} else {
  console.error('src/math.mjs:1:1 - error lint failure with token ghp_1234567890abcdef1234567890abcdef1234');
  process.exit(1);
}
`,
  );

  const ticks = [];
  const runner = await startWatchRunner({
    root: dir,
    debounceMs: 50,
    writePid: false,
    onEvent: (ev) => {
      if (ev.type === 'tick') ticks.push(ev);
    },
  });

  try {
    await writeFile(join(dir, 'src', 'math.mjs'), 'export const v = 1; // first\n');
    await waitUntil(() => {
      try {
        return spawnSync('cat', [traceFile], { encoding: 'utf8' }).stdout.includes('start-1');
      } catch {
        return false;
      }
    });

    // Second edit cancels first slow run immediately and triggers failing run 2
    await writeFile(join(dir, 'src', 'math.mjs'), 'export const v = 2; // second\n');
    await waitUntil(() => ticks.length >= 1);
    await runner.waitIdle();

    const trace = await readFile(traceFile, 'utf8');
    assert.match(trace, /start-1/);
    assert.match(trace, /start-2/);
    assert.doesNotMatch(trace, /finish-1/, 'first run should have been cancelled before finishing');

    const diag = await readDiagnostics(dir);
    assert.deepEqual(diag.failingGates, ['lint']);
    assert.ok(Array.isArray(diag.files['src/math.mjs']) && diag.files['src/math.mjs'].length > 0);
    assert.doesNotMatch(JSON.stringify(diag), /ghp_1234567890/, 'diagnostics must redact secrets');
  } finally {
    await runner.stop('test done');
  }
});

test('GH15: watch --daemon, watch status, and watch stop manage watch.pid lifecycle', async () => {
  const dir = await fixtureRepo({ gates: [], focusedTests: false });
  const start = spawnSync(process.execPath, [BIN, 'watch', 'start', '--daemon', '--json', '--root', dir], {
    cwd: dir,
    encoding: 'utf8',
  });
  assert.equal(start.status, 0, start.stderr);
  const startJson = JSON.parse(start.stdout);
  assert.equal(startJson.daemon, true);
  assert.ok(Number.isInteger(startJson.pid));

  try {
    const status = spawnSync(process.execPath, [BIN, 'watch', 'status', '--json', '--root', dir], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(status.status, 0, status.stderr);
    const statusJson = JSON.parse(status.stdout);
    assert.equal(statusJson.running, true);
    assert.equal(statusJson.pid, startJson.pid);
  } finally {
    const stop = spawnSync(process.execPath, [BIN, 'watch', 'stop', '--json', '--root', dir], {
      cwd: dir,
      encoding: 'utf8',
    });
    assert.equal(stop.status, 0, stop.stderr);
    const stopJson = JSON.parse(stop.stdout);
    assert.equal(stopJson.stopped, true);
  }
});

test('RV23: a watch-driven reindex re-embeds the edited file into the existing vector generation', async () => {
  const dir = await fixtureRepo();
  const inputs = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const batch = [].concat(JSON.parse(body).input);
      inputs.push(...batch);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'test-embed', data: batch.map((_, index) => ({ index, embedding: [0.3, 0.8, 0.1] })) }));
    });
  });
  await new Promise((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  const manifest = JSON.parse(await readFile(join(dir, 'simt.json'), 'utf8'));
  manifest.local = { embed: { url: `http://127.0.0.1:${server.address().port}/v1`, model: 'test-embed' } };
  await writeFile(join(dir, 'simt.json'), JSON.stringify(manifest, null, 2));
  assert.equal(spawnSync('git', ['add', '-A'], { cwd: dir }).status, 0);
  const built = await reindex(dir, { embed: true });
  assert.equal(built.embedState, 'embedded');
  const generation = (await readEmbeddings(dir))[0].encoder;
  inputs.length = 0;

  const ticks = [];
  const runner = await startWatchRunner({
    root: dir,
    debounceMs: 50,
    writePid: false,
    onEvent: (ev) => {
      if (ev.type === 'tick') ticks.push(ev);
    },
  });
  try {
    await writeFile(join(dir, 'src', 'math.mjs'), 'export function add(a, b) { return a + b; }\n// edited\n');
    assert.equal(spawnSync('git', ['add', 'src/math.mjs'], { cwd: dir }).status, 0);
    await waitUntil(() => ticks.length >= 1);
    await runner.waitIdle();
    assert.deepEqual(inputs.map((text) => text.split('\n')[0]), ['src/math.mjs']);
    const vectors = await readEmbeddings(dir);
    assert.ok(vectors.some((row) => row.path === 'src/math.mjs'));
    assert.ok(vectors.every((row) => row.encoder === generation));
    const after = await reindex(dir);
    assert.equal(after.embedCoverage.ratio, 1);
  } finally {
    await runner.stop('test done');
    await new Promise((resolvePromise) => server.close(resolvePromise));
  }
});
