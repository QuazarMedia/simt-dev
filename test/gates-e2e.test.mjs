import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { requestWatchSocket } from '../src/agenthooks/client.mjs';
import { readCheckCache } from '../src/status.mjs';
import { readDiagnostics } from '../src/watch/diagnostics.mjs';
import { startWatchRunner } from '../src/watch/runner.mjs';
import { git, keepTemp } from './fixture.mjs';

const BIN = resolve('bin/simt.mjs');

function waitUntil(predicate, timeoutMs = 20000) {
  return new Promise((resolvePromise, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolvePromise();
      if (Date.now() - start > timeoutMs) return reject(new Error('Timed out waiting for condition'));
      setTimeout(tick, 25);
    };
    tick();
  });
}

test('GH18: end-to-end watch -> warm socket agent-hook -> cached pre-commit -> lazy zero-worktree pre-push -> timing -> consumer projection', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'simt-gh18-e2e-'));
  const bare = await mkdtemp(join(tmpdir(), 'simt-gh18-bare-'));
  keepTemp(dir);
  keepTemp(bare);

  await git(['init', '-q', '--bare'], { cwd: bare });
  await git(['init', '-q', '-b', 'main'], { cwd: dir });
  await git(['remote', 'add', 'origin', bare], { cwd: dir });

  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'consumer-e2e',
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
      surfaces: ['cursor'],
      gates: {
        preCommit: ['lint'],
        prePush: ['test'],
        prePushSkipTest: { maxCommits: 1, paths: ['docs/**', '*.md'] },
      },
      agentHooks: {
        socket: true,
        timeoutMs: 100,
        protectedPaths: ['.env*'],
        blockedCommands: [
          { id: 'no-curl', match: { bin: 'curl' }, action: 'warn', reason: 'prefer local fixtures', adr: 'ADR-282' },
        ],
        postEdit: { secrets: true, fileLines: true, watcherDiagnostics: true },
      },
      watch: {
        debounceMs: 50,
        gates: ['lint'],
        focusedTests: true,
        prewarmLedger: true,
      },
    }, null, 2),
  );

  // Render consumer projection (`AGENTS.md` + `.cursor/rules`) and confirm zero simt-dev leakage
  const syncRun = spawnSync(process.execPath, [BIN, 'sync', '--yes', '--root', dir], { encoding: 'utf8' });
  assert.equal(syncRun.status, 0, syncRun.stderr);
  const renderedAgents = await readFile(join(dir, 'AGENTS.md'), 'utf8');
  assert.match(renderedAgents, /<!-- simt:begin -->/);
  assert.doesNotMatch(renderedAgents, /docs\/decisions\//);
  assert.doesNotMatch(renderedAgents, /simt-garmin/);

  await git(['add', '-A'], { cwd: dir });
  await git(['commit', '-qm', 'init'], { cwd: dir });
  await git(['push', '-q', '-u', 'origin', 'main'], { cwd: dir });

  const ticks = [];
  const runner = await startWatchRunner({
    root: dir,
    writePid: true,
    debounceMs: 50,
    onEvent: (ev) => {
      if (ev.type === 'tick') ticks.push(ev);
    },
  });

  try {
    assert.ok(runner.sockPath);
    const sockStat = await stat(runner.sockPath);
    assert.equal(sockStat.mode & 0o777, 0o600);

    // 1. Edit source file -> watch pre-warms check.json, diagnostics.json, and ledger
    await writeFile(join(dir, 'src', 'math.mjs'), 'export function add(a, b) { return a + b + 0; }\n');
    await waitUntil(() => ticks.length >= 1);

    const checkCache = await readCheckCache(dir);
    assert.ok(checkCache);
    const diag = await readDiagnostics(dir);
    assert.equal(diag?.gates?.lint?.outcome, 'passed');

    // 2. Warm socket agent-hook: allow, deny (protectedPaths), warn (blockedCommands), post-tool-use
    const allow = await requestWatchSocket({
      root: dir,
      event: 'pre-tool-use',
      harness: 'claude',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: dir },
    });
    assert.equal(allow?.status, 0);

    const denyProtected = await requestWatchSocket({
      root: dir,
      event: 'pre-tool-use',
      harness: 'claude',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(dir, '.env.local') }, cwd: dir },
    });
    assert.equal(denyProtected?.status, 2);
    assert.match(denyProtected.stderr, /protected-path/);

    const warnCmd = await requestWatchSocket({
      root: dir,
      event: 'pre-tool-use',
      harness: 'claude',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'curl https://example.com' }, cwd: dir },
    });
    assert.equal(warnCmd?.status, 0);
    assert.match(warnCmd?.stdout ?? '', /prefer local fixtures/);

    await writeFile(join(dir, 'src', 'secret-tmp.mjs'), 'const tok = "ghp_1234567890abcdef1234567890abcdef1234";\n');
    const postEdit = await requestWatchSocket({
      root: dir,
      event: 'post-tool-use',
      harness: 'claude',
      payload: {
        hook_event_name: 'PostToolUse',
        tool_name: 'Write',
        tool_input: { file_path: join(dir, 'src', 'secret-tmp.mjs'), content: 'const tok = "ghp_1234567890abcdef1234567890abcdef1234";\n' },
        cwd: dir,
      },
    });
    assert.equal(postEdit?.status, 0);
    assert.ok(Buffer.byteLength(postEdit.stdout, 'utf8') <= 1024);
    assert.match(postEdit.stdout, /secret/i);
    await rm(join(dir, 'src', 'secret-tmp.mjs'), { force: true });

    // 3. Stage edited file -> hooks run pre-commit skips lint via pre-warmed ledger
    await git(['add', 'src/math.mjs'], { cwd: dir });
    const preCommit = spawnSync(process.execPath, [BIN, 'hooks', 'run', 'pre-commit', '--root', dir, '--json'], { encoding: 'utf8' });
    assert.equal(preCommit.status, 0, preCommit.stdout + preCommit.stderr);
    const pcDoc = JSON.parse(preCommit.stdout);
    const lintGate = pcDoc.gates.find((g) => g.name === 'lint');
    assert.equal(lintGate?.status, 'skipped');
    assert.match(lintGate.detail, /ledger/i);

    // Commit math change and push cleanly
    await git(['commit', '-qm', 'update math'], { cwd: dir });
    await git(['push', '-q', 'origin', 'main'], { cwd: dir });

    // 4. Docs-only commit -> lazy zero-worktree pre-push skips test
    await writeFile(join(dir, 'README.md'), '# Updated docs\n');
    await git(['add', 'README.md'], { cwd: dir });
    await git(['commit', '-qm', 'docs only'], { cwd: dir });
    const localSha = (await git(['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
    const remoteSha = (await git(['rev-parse', 'origin/main'], { cwd: dir })).stdout.trim();
    const prePush = spawnSync(process.execPath, [BIN, 'hooks', 'run', 'pre-push', '--root', dir, '--json'], {
      input: `refs/heads/main ${localSha} refs/heads/main ${remoteSha}\n`,
      encoding: 'utf8',
    });
    assert.equal(prePush.status, 0, prePush.stdout + prePush.stderr);
    const ppDoc = JSON.parse(prePush.stdout);
    const testGate = ppDoc.gates.find((g) => g.name === 'test');
    assert.equal(testGate?.status, 'skipped');

    const wtEntries = await readdir(join(dir, '.simt', 'local', 'worktrees')).catch(() => []);
    assert.deepEqual(wtEntries, [], 'lazy pre-push must create zero scratch worktrees');

    // 5. hooks timing reports prewarms + active watch
    const timing = spawnSync(process.execPath, [BIN, 'hooks', 'timing', '--root', dir, '--json'], { encoding: 'utf8' });
    assert.equal(timing.status, 0, timing.stderr);
    const tDoc = JSON.parse(timing.stdout);
    assert.ok(tDoc.totalRuns >= 1);
    assert.ok(tDoc.skipStats.watchPrewarms >= 1);
    assert.equal(tDoc.watch.running, true);
    assert.equal(tDoc.watch.socket, true);
  } finally {
    await runner.stop('e2e done');
  }
});
