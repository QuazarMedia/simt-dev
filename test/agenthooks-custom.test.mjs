import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { decide, factsFor } from '../src/agenthooks/decide.mjs';
import { keepTemp } from './fixture.mjs';

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), 'simt-ah-custom-'));
  keepTemp(dir);
  const init = spawnSync('git', ['init', '-q'], { cwd: dir, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  return dir;
}

test('GH12: protectedPaths blocks direct writes and shell redirections, and supports SIMT_ALLOW=protected-path', async () => {
  const dir = await repo();
  await writeFile(
    join(dir, 'simt.json'),
    JSON.stringify({
      version: 1,
      agentHooks: {
        protectedPaths: ['.env*', 'db/migrations/*.sql'],
      },
    }),
  );

  const directFacts = await factsFor(dir, { writes: [{ path: join(dir, 'apps/api/.env.local') }] });
  const directDeny = decide({ event: 'pre-tool-use', facts: directFacts, env: {} });
  assert.equal(directDeny.decision, 'deny');
  assert.deepEqual(directDeny.blocked, ['protected-path']);

  const redirFacts = await factsFor(dir, { command: 'echo "DROP TABLE x;" > db/migrations/001.sql' });
  const redirDeny = decide({ event: 'pre-tool-use', facts: redirFacts, env: {} });
  assert.equal(redirDeny.decision, 'deny');
  assert.deepEqual(redirDeny.blocked, ['protected-path']);

  const okFacts = await factsFor(dir, { writes: [{ path: join(dir, 'src/app.mjs') }] });
  const ok = decide({ event: 'pre-tool-use', facts: okFacts, env: {} });
  assert.equal(ok.decision, 'allow');

  const lifted = decide({ event: 'pre-tool-use', facts: directFacts, env: { SIMT_ALLOW: 'protected-path' } });
  assert.equal(lifted.decision, 'allow');
  assert.deepEqual(lifted.lifted, ['protected-path']);
  assert.deepEqual(lifted.unknown, []);
});

test('GH12: blockedCommands AST matcher matches bin, sub, flag, argPattern, warn vs deny, and policies overrides', async () => {
  const dir = await repo();
  await writeFile(
    join(dir, 'simt.json'),
    JSON.stringify({
      version: 1,
      agentHooks: {
        blockedCommands: [
          {
            id: 'use-uv',
            match: { bin: ['pip', 'pip3'], sub: 'install' },
            action: 'deny',
            reason: 'Use uv instead of bare pip install',
            adr: 'ADR-010',
          },
          {
            id: 'rm-rf-root',
            match: { bin: 'rm', flag: ['-r', '-rf'], argPattern: '^/tmp/prod' },
            action: 'warn',
            reason: 'Double-check recursive delete under /tmp/prod',
          },
        ],
        policies: {
          push: 'warn',
          rewrite: 'off',
        },
      },
    }),
  );

  const pipInstall = decide({ event: 'pre-tool-use', facts: await factsFor(dir, { command: 'pip install requests' }), env: {} });
  assert.equal(pipInstall.decision, 'deny');
  assert.deepEqual(pipInstall.blocked, ['use-uv']);
  assert.match(pipInstall.messages[0], /Use uv.*ADR-010/);

  const pipList = decide({ event: 'pre-tool-use', facts: await factsFor(dir, { command: 'pip list' }), env: {} });
  assert.equal(pipList.decision, 'allow');

  const rmWarn = decide({ event: 'pre-tool-use', facts: await factsFor(dir, { command: 'rm -rf /tmp/prod/data' }), env: {} });
  assert.equal(rmWarn.decision, 'allow');
  assert.deepEqual(rmWarn.warned, ['rm-rf-root']);
  assert.match(rmWarn.warnings[0], /Double-check/);

  const pushWarn = decide({ event: 'pre-tool-use', facts: await factsFor(dir, { command: 'git push --force origin main' }), env: {} });
  assert.equal(pushWarn.decision, 'allow');
  assert.deepEqual(pushWarn.blocked, []);
  assert.deepEqual(pushWarn.warned, ['push']);
});

test('GH12: warn mode emits harness additionalContext and exits 0, SIMT_ALLOW logs policy.overridden, and hooks status shows overrides', async () => {
  const dir = await repo();
  await writeFile(
    join(dir, 'simt.json'),
    JSON.stringify({
      version: 1,
      surfaces: ['claude'],
      agentHooks: {
        protectedPaths: ['.env*'],
        blockedCommands: [
          { id: 'warn-npm', match: { bin: 'npm', sub: 'publish' }, action: 'warn', reason: 'Publishing requires tag verification' },
        ],
        policies: { push: 'warn' },
      },
    }),
  );

  const warnRun = spawnSync(
    process.execPath,
    [resolve('bin/simt.mjs'), 'agent-hook', 'pre-tool-use', '--harness', 'claude', '--root', dir],
    {
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm publish' }, cwd: dir }),
      encoding: 'utf8',
    },
  );
  assert.equal(warnRun.status, 0, warnRun.stderr);
  assert.match(warnRun.stderr, /warning\s+Publishing requires tag verification/);
  const warnJson = JSON.parse(warnRun.stdout);
  assert.equal(warnJson.hookSpecificOutput.permissionDecision, 'allow');
  assert.match(warnJson.hookSpecificOutput.additionalContext, /Publishing requires tag verification/);

  const allowRun = spawnSync(
    process.execPath,
    [resolve('bin/simt.mjs'), 'agent-hook', 'pre-tool-use', '--harness', 'claude', '--root', dir],
    {
      input: JSON.stringify({ tool_name: 'Write', tool_input: { file_path: join(dir, '.env') }, cwd: dir }),
      encoding: 'utf8',
      env: { ...process.env, SIMT_ALLOW: 'protected-path' },
    },
  );
  assert.equal(allowRun.status, 0, allowRun.stderr);
  const eventsRaw = await readFile(join(dir, '.simt', 'local', 'events.jsonl'), 'utf8');
  const events = eventsRaw.trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.kind === 'policy.overridden' && e.data?.lifted?.includes('protected-path')));

  const statusRun = spawnSync(
    process.execPath,
    [resolve('bin/simt.mjs'), 'hooks', 'status', '--agent', '--json'],
    { cwd: dir, encoding: 'utf8' },
  );
  const statusJson = JSON.parse(statusRun.stdout);
  assert.deepEqual(statusJson.policyOverrides, { push: 'warn' });
  assert.deepEqual(statusJson.customRules, { protectedPaths: 1, blockedCommands: 1 });
});
