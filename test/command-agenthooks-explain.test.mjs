// `simt agent-hooks explain` (ADR-190): one payload in, the reading out.
//
// What the suite pins: the command explains through the hook's own adapter and policy table,
// so a payload the hook denies is denied here with the same class, the same blocked list and
// the same message; a file write names its resource; the operation identity does not depend
// on whether the boundary claims mediation; a payload it cannot read is a usage error rather
// than a silent pass; and the command writes nothing.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { keepTemp } from './fixture.mjs';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'simt.mjs');

/** A payload only in the sense the harness documents it: the shell command is its own key. */
const PUSH = { tool_name: 'Bash', tool_input: { command: 'git push origin main' } };
const WRITE = { tool_name: 'Write', tool_input: { file_path: 'notes.md', content: 'x' } };

async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'simt-explain-'));
  keepTemp(root);
  const init = spawnSync('git', ['init', '-q'], { cwd: root, encoding: 'utf8' });
  assert.equal(init.status, 0, `git init failed: ${init.stderr}`);
  return root;
}

function explain(root, args, { payload = null } = {}) {
  return spawnSync(process.execPath, [BIN, 'agent-hooks', 'explain', ...args], {
    cwd: root,
    encoding: 'utf8',
    input: payload === null ? '' : JSON.stringify(payload),
  });
}

const parsed = (run) => {
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
};

test('a push payload is explained as the decision the hook would make', async () => {
  const root = await repo();
  const out = parsed(explain(root, ['--harness', 'claude'], { payload: PUSH }));
  assert.equal(out.command, 'agent-hooks explain');
  assert.equal(out.harness, 'claude');
  assert.equal(out.described.surface, 'shell');
  assert.equal(out.described.effect, 'push');
  assert.equal(out.described.classified, true);
  assert.equal(out.mediation.verdict, 'deny');
  assert.equal(out.mediation.assurance, 'observe-only');
  assert.deepEqual(out.mediation.blocked, ['push']);
  assert.match(out.mediation.messages.join(' '), /explicit approval/);
});

test('a file write names the resource it reaches', async () => {
  const root = await repo();
  const out = parsed(explain(root, ['--harness', 'claude'], { payload: WRITE }));
  assert.equal(out.described.surface, 'tool');
  assert.equal(out.described.effect, 'local-write');
  assert.equal(out.described.resource.length, 1);
  assert.equal(isAbsolute(out.described.resource[0]), true);
  assert.match(out.described.resource[0], /notes\.md$/);
  assert.equal(out.mediation.verdict, 'allow');
});

test('the mediation claim changes the assurance, not the operation', async () => {
  const root = await repo();
  const observe = parsed(explain(root, ['--harness', 'claude'], { payload: PUSH }));
  const mediated = parsed(explain(root, ['--harness', 'claude', '--mediated'], { payload: PUSH }));
  assert.equal(mediated.mediation.assurance, 'mediated');
  assert.equal(mediated.described.operation, observe.described.operation);
});

test('the payload can be read from a file instead of stdin', async () => {
  const root = await repo();
  const file = join(root, 'push.json');
  await writeFile(file, JSON.stringify(PUSH));
  const out = parsed(explain(root, ['--harness', 'claude', '--payload', file]));
  assert.equal(out.described.effect, 'push');
});

test('an unreadable payload is a usage error, not a silent pass', async () => {
  const root = await repo();
  const empty = explain(root, ['--harness', 'claude']);
  assert.equal(empty.status, 2);
  assert.match(empty.stderr, /the payload is not JSON/);

  const missing = explain(root, ['--harness', 'claude', '--payload', join(root, 'absent.json')]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /cannot read --payload/);
});

test('an unknown harness fails and names the harnesses that exist', async () => {
  const root = await repo();
  const run = explain(root, ['--harness', 'no-such-harness'], { payload: PUSH });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /unknown harness/);
  assert.match(run.stderr, /claude/);
});

test('explaining a payload writes nothing', async () => {
  const root = await repo();
  parsed(explain(root, ['--harness', 'claude'], { payload: WRITE }));
  parsed(explain(root, ['--harness', 'claude', '--mediated'], { payload: PUSH }));
  const status = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stdout.trim(), '', 'the command wrote to the repository it explained');
});

// A write with no path is refused rather than dropped, and a flag with no value says so.
import { absoluteWrites } from '../src/agenthooks/facts.mjs';

test('a payload write with no path is refused rather than dropped', () => {
  assert.throws(() => absoluteWrites('/tmp/root', [{ kind: 'edit' }]), /needs a path/);
  assert.throws(() => absoluteWrites('/tmp/root', ['']), /needs a path/);
});

test('a payload flag with no value is a usage error', async () => {
  const root = await repo();
  const run = explain(root, ['--harness', 'claude', '--payload']);
  assert.equal(run.status, 2);
  // The argv parser refuses the value-less flag before dispatch, which is the one place that can
  // name the flag and its remedy for every command rather than for this one only.
  assert.match(run.stderr, /--payload requires a value/);
});

test('GH12: explain surfaces custom blockedCommands, protectedPaths, policies, and warn mode', async () => {
  const root = await repo();
  await writeFile(
    join(root, 'simt.json'),
    JSON.stringify({
      version: 1,
      agentHooks: {
        protectedPaths: ['.env*'],
        blockedCommands: [
          { id: 'use-uv', match: { bin: 'pip', sub: 'install' }, action: 'deny', reason: 'Use uv run instead' },
          { id: 'warn-curl', match: { bin: 'curl' }, action: 'warn', reason: 'External fetch in tool' },
        ],
        policies: { push: 'warn' },
      },
    }),
  );

  const denied = parsed(explain(root, ['--harness', 'claude'], {
    payload: { tool_name: 'Bash', tool_input: { command: 'pip install foo' } },
  }));
  assert.equal(denied.mediation.verdict, 'deny');
  assert.deepEqual(denied.mediation.blocked, ['use-uv']);
  assert.deepEqual(denied.customRules.protectedPaths, ['.env*']);
  assert.equal(denied.customRules.blockedCommands.length, 2);
  assert.deepEqual(denied.customRules.policies, { push: 'warn' });

  const warned = parsed(explain(root, ['--harness', 'claude'], {
    payload: { tool_name: 'Bash', tool_input: { command: 'curl https://example.com' } },
  }));
  assert.equal(warned.mediation.verdict, 'allow');
  assert.deepEqual(warned.mediation.warned, ['warn-curl']);
  assert.match(warned.mediation.warnings[0], /External fetch in tool/);
});
