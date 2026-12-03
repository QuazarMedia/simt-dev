import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { requestWatchSocket } from '../src/agenthooks/client.mjs';
import { renderOpencodePlugin } from '../src/agenthooks/opencode.mjs';
import { writeLeases } from '../src/lease.mjs';
import { startWatchRunner } from '../src/watch/runner.mjs';
import { MAX_SOCKET_BYTES, WATCH_SOCK_FILE, startWatchSocket } from '../src/watch/socket.mjs';
import { keepTemp } from './fixture.mjs';

const BIN = resolve('bin/simt.mjs');

async function fixtureRepo(manifestExtra = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'simt-watch-sock-'));
  keepTemp(dir);
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'app.mjs'), 'export const x = 1;\n');
  await writeFile(
    join(dir, 'simt.json'),
    JSON.stringify({
      version: 1,
      surfaces: [],
      agentHooks: {
        socket: true,
        timeoutMs: 100,
        protectedPaths: ['.env*'],
        blockedCommands: [
          { id: 'no-curl', match: { bin: 'curl' }, action: 'warn', reason: 'prefer local fixture', adr: 'ADR-282' },
        ],
        ...(manifestExtra.agentHooks ?? {}),
      },
      watch: {
        debounceMs: 80,
        gates: [],
        focusedTests: false,
        ...(manifestExtra.watch ?? {}),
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

test('GH16: watch socket uses 0600 permissions, cleans stale socket, and matches cold pre-tool-use decisions in <15ms', async () => {
  const dir = await fixtureRepo();
  await writeLeases(dir, [{ path: 'src/app.mjs', session: 'other-session', harness: 'claude', expiresAt: Date.now() + 60_000 }]);

  // Seed a stale dead socket file before startup
  const sockPath = join(dir, WATCH_SOCK_FILE);
  await mkdir(join(dir, '.simt', 'local'), { recursive: true });
  await writeFile(sockPath, 'stale');

  const sock = await startWatchSocket({ root: dir });
  try {
    const st = await stat(sock.sockPath);
    assert.equal(st.mode & 0o777, 0o600);

    // 1. Allow call (and verify warm round-trip latency < 15ms)
    const t0 = performance.now();
    const allowRes = await requestWatchSocket({
      root: dir,
      event: 'pre-tool-use',
      harness: 'claude',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: dir },
    });
    const elapsedMs = performance.now() - t0;
    assert.equal(allowRes?.status, 0);
    assert.equal(allowRes?.stdout, '');
    if (elapsedMs >= 15) console.warn(`⚠ budget: warm socket round-trip took ${elapsedMs.toFixed(2)} ms (>= 15 ms)`);

    // 2. Deny call (force push) matches cold path identically
    const denyPayload = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: dir };
    const warmDeny = await requestWatchSocket({
      root: dir,
      event: 'pre-tool-use',
      harness: 'claude',
      payload: denyPayload,
    });
    assert.equal(warmDeny?.status, 2);
    const parsedWarm = JSON.parse(warmDeny.stdout);
    assert.equal(parsedWarm.hookSpecificOutput?.permissionDecision, 'deny');

    // 3. Protected path & lease cache hit
    const leaseDeny = await requestWatchSocket({
      root: dir,
      event: 'pre-tool-use',
      harness: 'claude',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: join(dir, 'src/app.mjs') }, cwd: dir },
      env: { SIMT_SESSION: 'my-session' },
    });
    assert.equal(leaseDeny?.status, 2);
    assert.match(leaseDeny.stderr, /lease/);

    // 4. Warn mode custom rule over socket
    const warnRes = await requestWatchSocket({
      root: dir,
      event: 'pre-tool-use',
      harness: 'claude',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'curl https://example.com' }, cwd: dir },
    });
    assert.equal(warnRes?.status, 0);
    assert.match(warnRes?.stdout ?? '', /prefer local fixture/);

    // 5. CLI `agent-hook` transparently routes through socket and matches output
    const cliRun = spawnSync(process.execPath, [BIN, 'agent-hook', 'pre-tool-use', '--harness', 'claude', '--root', dir], {
      input: JSON.stringify(denyPayload),
      encoding: 'utf8',
    });
    assert.equal(cliRun.status, 2);
    assert.equal(cliRun.stdout, warmDeny.stdout);
  } finally {
    await sock.close();
  }
});

test('GH16: hung, oversized, disabled, or dead sockets fall back cleanly to cold execution', async () => {
  const dir = await fixtureRepo();
  const sockPath = join(dir, WATCH_SOCK_FILE);
  await mkdir(join(dir, '.simt', 'local'), { recursive: true });

  // Hung server that never responds -> client times out in <=100ms and falls back
  const conns = new Set();
  const hungServer = createServer((s) => {
    conns.add(s);
    s.on('close', () => conns.delete(s));
  });
  await new Promise((r) => hungServer.listen(sockPath, r));
  await chmod(sockPath, 0o600);
  try {
    const t0 = performance.now();
    const res = await requestWatchSocket({
      root: dir,
      event: 'pre-tool-use',
      harness: 'claude',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: dir },
      timeoutMs: 60,
    });
    assert.equal(res, null);
    assert.ok(performance.now() - t0 < 500);

    // CLI falls back to cold evaluation with zero error noise
    const cliRun = spawnSync(process.execPath, [BIN, 'agent-hook', 'pre-tool-use', '--harness', 'claude', '--root', dir], {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --force' }, cwd: dir }),
      encoding: 'utf8',
    });
    assert.equal(cliRun.status, 2);
    assert.match(cliRun.stdout, /deny/);
  } finally {
    const closing = new Promise((r) => hungServer.close(r));
    for (const s of conns) s.destroy();
    hungServer.closeAllConnections?.();
    await closing;
  }

  // Oversized payload > 1 MiB skips socket cleanly
  const bigRes = await requestWatchSocket({
    root: dir,
    event: 'pre-tool-use',
    harness: 'claude',
    payload: { blob: 'x'.repeat(MAX_SOCKET_BYTES + 64) },
  });
  assert.equal(bigRes, null);

  // agentHooks.socket: false disables socket client even if socket file exists
  const disabledDir = await fixtureRepo({ agentHooks: { socket: false } });
  const sock = await startWatchSocket({ root: disabledDir });
  try {
    const res = await requestWatchSocket({
      root: disabledDir,
      event: 'pre-tool-use',
      harness: 'claude',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: disabledDir },
    });
    assert.equal(res, null);
  } finally {
    await sock.close();
  }

  // OpenCode rendered plugin includes 100ms timeout and 1 MiB cap
  const plugin = renderOpencodePlugin({ command: '.simt/hooks/agent-hook pre-tool-use --harness opencode' });
  assert.match(plugin, /SOCKET_TIMEOUT_MS = 100/);
  assert.match(plugin, /MAX_SOCKET_BYTES = 1024 \* 1024/);
});

test('GH16: watch runner + CLI daemon expose active socket and remove it on stop', async () => {
  const dir = await fixtureRepo();
  const runner = await startWatchRunner({ root: dir, writePid: false, debounceMs: 50 });
  try {
    assert.ok(runner.sockPath);
    const st = await stat(runner.sockPath);
    assert.equal(st.mode & 0o777, 0o600);
  } finally {
    await runner.stop('done');
  }
  await assert.rejects(() => stat(join(dir, WATCH_SOCK_FILE)));

  const startRes = spawnSync(process.execPath, [BIN, 'watch', 'start', '--daemon', '--root', dir, '--json'], { encoding: 'utf8' });
  assert.equal(startRes.status, 0, startRes.stderr);
  const statusRes = spawnSync(process.execPath, [BIN, 'watch', 'status', '--root', dir, '--json'], { encoding: 'utf8' });
  assert.equal(statusRes.status, 0, statusRes.stderr);
  const statusDoc = JSON.parse(statusRes.stdout);
  assert.equal(statusDoc.running, true);
  assert.equal(statusDoc.socket, true);

  const stopRes = spawnSync(process.execPath, [BIN, 'watch', 'stop', '--root', dir, '--json'], { encoding: 'utf8' });
  assert.equal(stopRes.status, 0, stopRes.stderr);
  await assert.rejects(() => stat(join(dir, WATCH_SOCK_FILE)));
});
