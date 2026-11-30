import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { handle, PROTOCOL_VERSION } from '../src/mcp/server.mjs';
import { assertValid } from '../src/mcp/schema.mjs';
import { TOOLS } from '../src/mcp/tools.mjs';
import { apiAnswer } from '../src/studio/api.mjs';
import { writeCheckCache } from '../src/status.mjs';
import { writeDiagnostics } from '../src/watch/diagnostics.mjs';
import { startWatchRunner } from '../src/watch/runner.mjs';
import { keepTemp } from './fixture.mjs';

const BIN = resolve('bin/simt.mjs');

async function fixtureRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'simt-hooks-bench-'));
  keepTemp(dir);
  await writeFile(
    join(dir, 'package.json'),
    JSON.stringify({
      name: 'bench-fixture',
      version: '1.0.0',
      type: 'module',
      scripts: {
        lint: 'node -e "process.exit(0)"',
        typecheck: 'node -e "process.exit(0)"',
      },
    }, null, 2),
  );
  await mkdir(join(dir, 'src'), { recursive: true });
  await writeFile(join(dir, 'src', 'index.mjs'), 'export const ok = true;\n');
  await writeFile(
    join(dir, 'simt.json'),
    JSON.stringify({
      version: 1,
      surfaces: [],
      gates: {
        preCommit: ['lint', 'typecheck'],
        prePush: [],
        concurrency: 2,
      },
      agentHooks: {
        protectedPaths: ['.env*'],
        blockedCommands: [
          { id: 'no-curl', match: { bin: 'curl' }, action: 'warn', reason: 'avoid curl', adr: 'ADR-282' },
        ],
        policies: { push: 'deny' },
      },
      watch: {
        debounceMs: 60,
        gates: [],
        focusedTests: false,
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

test('GH17: hooks timing / hooks bench reports p50/p95/max, parallel speedup, suggestions, and --run benchmark', async () => {
  const dir = await fixtureRepo();
  await mkdir(join(dir, '.simt', 'local'), { recursive: true });
  const tree = 'a'.repeat(40);
  const ledgerLines = [
    { v: 2, ts: '2026-11-30T10:00:00Z', tree, gate: 'lint', kind: 'lint', cmd: 'npm run lint', exit: 0, ms: 100 },
    { v: 2, ts: '2026-11-30T10:01:00Z', tree, gate: 'lint', kind: 'lint', cmd: 'npm run lint', exit: 0, ms: 200 },
    { v: 2, ts: '2026-11-30T10:02:00Z', tree, gate: 'lint', kind: 'lint', cmd: 'npm run lint', exit: 0, ms: 400 },
    { v: 2, ts: '2026-11-30T10:03:00Z', tree, gate: 'typecheck', kind: 'typecheck', cmd: 'npm run typecheck', exit: 0, ms: 300, phase: 'watch' },
  ];
  await writeFile(
    join(dir, '.simt', 'local', 'ledger.jsonl'),
    `${ledgerLines.map((l) => JSON.stringify(l)).join('\n')}\n`,
  );

  const timing = spawnSync(process.execPath, [BIN, 'hooks', 'timing', '--root', dir, '--json'], { encoding: 'utf8' });
  assert.equal(timing.status, 0, timing.stderr);
  const doc = JSON.parse(timing.stdout);
  assert.equal(doc.command, 'hooks timing');
  assert.equal(doc.totalRuns, 4);
  const lint = doc.gates.find((g) => g.gate === 'lint');
  assert.equal(lint.runs, 3);
  assert.equal(lint.p50Ms, 200);
  assert.equal(lint.p95Ms, 400);
  assert.equal(lint.maxMs, 400);
  assert.equal(doc.skipStats.watchPrewarms, 1);
  assert.equal(doc.parallelEstimate.sequentialMs, 500);
  assert.equal(doc.parallelEstimate.parallelMs, 300);
  assert.ok(doc.parallelEstimate.estimatedSpeedup > 1);
  assert.ok(doc.suggestions.some((s) => s.id === 'filter-lint'));
  assert.ok(doc.suggestions.some((s) => s.id === 'start-watch'));

  // Alias `hooks bench` resolves cleanly
  const bench = spawnSync(process.execPath, [BIN, 'hooks', 'bench', '--root', dir, '--json'], { encoding: 'utf8' });
  assert.equal(bench.status, 0, bench.stderr);
  assert.deepEqual(JSON.parse(bench.stdout), doc);

  // Live benchmark via --run
  const live = spawnSync(process.execPath, [BIN, 'hooks', 'timing', '--run', '--root', dir, '--json'], { encoding: 'utf8' });
  assert.equal(live.status, 0, live.stderr);
  const liveDoc = JSON.parse(live.stdout);
  assert.equal(liveDoc.benchmark?.event, 'pre-commit');
  assert.equal(liveDoc.benchmark?.failed, false);
  assert.equal(liveDoc.benchmark?.gates?.length, 2);
});

test('GH17: hooks status, status --line, MCP tools, and Studio routes surface identical watch/timing/diagnostics facts', async () => {
  const dir = await fixtureRepo();
  await writeCheckCache(dir, {
    version: 1,
    at: Date.now(),
    head: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim(),
    rulesOk: true,
    hooksOk: true,
    gatesRun: 2,
    gatesTotal: 2,
    blocking: 0,
    warnings: 0,
  });

  const runner = await startWatchRunner({ root: dir, writePid: true, debounceMs: 60 });
  try {
    await writeDiagnostics(dir, {
      updatedAt: Date.now(),
      failingGates: ['lint'],
      gates: { lint: { outcome: 'failed', ms: 12, summary: 'err' } },
      files: { 'src/index.mjs': [{ gate: 'lint', line: 1, message: 'bad export' }] },
    });

    // 1. hooks status --json surfaces watch + agentHooks + cache
    const hs = spawnSync(process.execPath, [BIN, 'hooks', 'status', '--root', dir, '--json'], { encoding: 'utf8' });
    const hsDoc = JSON.parse(hs.stdout);
    assert.equal(hsDoc.watch.running, true);
    assert.equal(hsDoc.watch.socket, true);
    assert.deepEqual(hsDoc.watch.failingGates, ['lint']);
    assert.deepEqual(hsDoc.agentHooks.protectedPaths, ['.env*']);
    assert.equal(hsDoc.agentHooks.blockedCommands.length, 1);
    assert.equal(hsDoc.cache.preCommitCache, true);

    // 2. status --line surfaces active watcher in line & JSON
    const sl = spawnSync(process.execPath, [BIN, 'status', '--line', '--root', dir, '--json'], { encoding: 'utf8' });
    assert.equal(sl.status, 0, sl.stderr);
    const slDoc = JSON.parse(sl.stdout);
    assert.match(slDoc.line, /\bwatch$/);
    assert.equal(slDoc.watch.running, true);
    assert.equal(slDoc.watch.socket, true);

    // 3. Read-only MCP tools match schema & CLI/Studio answers
    for (const [toolName, studioPath, cliArgs] of [
      ['watch_status', '/api/watch/status', ['watch', 'status']],
      ['gate_timing', '/api/hooks/timing', ['hooks', 'timing']],
      ['gate_diagnostics', '/api/watch/diagnostics', null],
    ]) {
      const mcpReply = await handle(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: toolName, arguments: { root: dir }, _meta: { protocolVersion: PROTOCOL_VERSION } } },
        TOOLS,
      );
      assert.equal(mcpReply.error, undefined, `${toolName} RPC error`);
      assert.notEqual(mcpReply.result.isError, true, `${toolName} tool error: ${JSON.stringify(mcpReply.result)}`);
      const toolDef = TOOLS.find((t) => t.name === toolName);
      assertValid(mcpReply.result.structuredContent, toolDef.outputSchema, toolName);

      const studioRes = await apiAnswer(dir, new URL(`http://127.0.0.1:4310${studioPath}`));
      assert.equal(studioRes.status, 200);
      const studioComparable = { ...studioRes.document };
      delete studioComparable.command;
      delete studioComparable.schemaVersion;
      delete studioComparable.exitCode;
      assert.deepEqual(mcpReply.result.structuredContent, studioComparable, `${toolName} vs ${studioPath}`);

      if (cliArgs) {
        const cliRun = spawnSync(process.execPath, [BIN, ...cliArgs, '--root', dir, '--json'], { encoding: 'utf8' });
        assert.equal(cliRun.status, 0, cliRun.stderr);
        const cliComparable = JSON.parse(cliRun.stdout);
        delete cliComparable.command;
        delete cliComparable.schemaVersion;
        delete cliComparable.exitCode;
        assert.deepEqual(mcpReply.result.structuredContent, cliComparable, `${toolName} vs CLI`);
      }
    }
  } finally {
    await runner.stop('done');
  }
});
