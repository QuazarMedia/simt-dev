// `simt doctor --fix` (plan 0003 R47): remedies flagged safe are applied,
// the rest are listed with the reason each needs a human.
//
// The acceptance is a fixture with 3 safe and 2 unsafe findings where --fix
// fixes exactly the 3 safe ones: a stale manifest pin, uninstalled hooks and
// an unignored journal are local, idempotent and journaled; a broken workspace
// config and a missing shared copy are not. The unsafe set is untouchable under
// every flag combination, and the preview writes nothing.

import './isolate.mjs';

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(HERE, '..', 'bin', 'simt.mjs');
const exec = promisify(execFile);

function git(args, options = {}) {
  return exec(
    'git',
    ['-c', 'user.name=simt-dev tests', '-c', 'user.email=tests@example.com', '-c', 'commit.gpgsign=false', ...args],
    { maxBuffer: 16 << 20, ...options },
  );
}

async function runCli(args, env = {}) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [BIN, ...args], {
      maxBuffer: 16 << 20,
      env: { ...process.env, NO_COLOR: '1', SIMT_DEV_WORKSPACE: 'off', ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

async function freshRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'simt-doctor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(['init', '-q'], { cwd: root });
  return root;
}

async function scratchDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'simt-doctor-home-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * A repo with exactly 3 safe findings (stale pin, missing shims, unignored
 * journal) and 2 unsafe ones (broken workspace config, absent shared copy).
 * HOME points at scratch so the shared copy is deterministically absent;
 * XDG_CONFIG_HOME holds a config that does not parse.
 */
async function fiveFindingFixture(t) {
  const root = await freshRoot(t);
  const home = await scratchDir(t);
  const xdg = await scratchDir(t);
  await writeFile(join(root, 'package.json'), '{"name":"clinic","scripts":{"test":"exit 0"}}\n', 'utf8');

  const setupEnv = { HOME: home, SIMT_DEV_WORKSPACE: 'off' };
  const init = await runCli(['init', '--root', root, '--yes'], setupEnv);
  assert.equal(init.code, 0, init.stderr.slice(0, 500));

  // Declare a gate (so shims are owed) and shared rules (so the absent copy is a finding), then
  // bring the region up to date: both change what the region says, and a region that is behind
  // its manifest is a `drift` finding of its own, which `check` fails on. Only then stale the
  // pin, so the one manifest defect left is the pin itself.
  const manifestPath = join(root, 'simt.json');
  const declared = JSON.parse(await readFile(manifestPath, 'utf8'));
  declared.gates = { ...(declared.gates ?? {}), preCommit: ['test'], prePush: [] };
  declared.shared = { level: 'user', rules: ['core'] };
  await writeFile(manifestPath, `${JSON.stringify(declared, null, 2)}\n`, 'utf8');
  const synced = await runCli(['sync', '--root', root, '--yes'], setupEnv);
  assert.equal(synced.code, 0, synced.stderr.slice(0, 500));
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.projection.simtDevSha = '0'.repeat(40);
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  // A real journal set (via decide), then strip the ignore entry so the
  // journal exists but is unignored.
  const decided = await runCli(['decide', 'Fix me', '--root', root, '--yes'], setupEnv);
  assert.equal(decided.code, 0, decided.stderr.slice(0, 500));
  const ignorePath = join(root, '.gitignore');
  const kept = (await readFile(ignorePath, 'utf8'))
    .split('\n')
    .filter((l) => !l.includes('journal') && !l.includes('.simt/local') && !l.includes('Write journal for'))
    .join('\n');
  await writeFile(ignorePath, kept, 'utf8');

  await mkdir(join(xdg, 'simt-dev'), { recursive: true });
  await writeFile(join(xdg, 'simt-dev', 'config.json'), '{', 'utf8');
  const env = { HOME: home, XDG_CONFIG_HOME: xdg, SIMT_DEV_WORKSPACE: 'off' };
  return { root, env };
}

function findingIds(payload) {
  return new Set(payload.findings.map((f) => f.id));
}

test('R47: the fixture reports 3 safe and 2 unsafe findings', async (t) => {
  const { root, env } = await fiveFindingFixture(t);
  const { code, stdout } = await runCli(['doctor', '--root', root, '--json'], env);
  // Exit 3, not 0: the broken workspace config is severity error (as before
  // R47), so the run still fails while the warnings are only reported.
  assert.equal(code, 3, stdout.slice(0, 500));
  const payload = JSON.parse(stdout);
  assert.equal(payload.ok, false);
  assert.deepEqual(findingIds(payload), new Set(['manifest-stale', 'hooks-incomplete', 'journal-unignored', 'shared-copy', 'workspace-config']));
  const safe = new Set(payload.findings.filter((f) => f.safe).map((f) => f.id));
  assert.deepEqual(safe, new Set(['manifest-stale', 'hooks-incomplete', 'journal-unignored']));
  for (const finding of payload.findings) {
    if (!finding.safe) assert.ok(finding.why, `${finding.id} is listed with the reason it needs a human`);
  }
});

test('R47: --fix previews without writing', async (t) => {
  const { root, env } = await fiveFindingFixture(t);
  const before = JSON.parse(await readFile(join(root, 'simt.json'), 'utf8'));
  const preview = await runCli(['doctor', '--fix', '--root', root, '--json'], env);
  assert.equal(preview.code, 3, preview.stdout.slice(0, 500));
  const payload = JSON.parse(preview.stdout);
  assert.equal(payload.fix.requested, true);
  assert.equal(payload.fix.applied, false);
  assert.deepEqual(new Set(payload.fix.fixed), new Set());
  // Nothing changed: the pin is still stale, no shims, no ignore entry.
  const after = JSON.parse(await readFile(join(root, 'simt.json'), 'utf8'));
  assert.equal(after.projection.simtDevSha, before.projection.simtDevSha);
  await assert.rejects(readFile(join(root, '.simt/hooks', 'pre-commit')), 'preview installs no shims');
});

test('R47: --fix --yes fixes exactly the 3 safe findings, journaled', async (t) => {
  const { root, env } = await fiveFindingFixture(t);
  const fixed = await runCli(['doctor', '--fix', '--yes', '--root', root, '--json'], env);
  assert.equal(fixed.code, 3, fixed.stderr.slice(0, 500) + fixed.stdout.slice(0, 500));
  const payload = JSON.parse(fixed.stdout);
  assert.equal(payload.ok, false);
  assert.deepEqual(new Set(payload.fix.fixed), new Set(['manifest-stale', 'hooks-incomplete', 'journal-unignored']));
  assert.deepEqual(payload.fix.failed, []);

  // On disk: the pin is current, the shim is installed, the journal ignored.
  const manifest = JSON.parse(await readFile(join(root, 'simt.json'), 'utf8'));
  assert.notEqual(manifest.projection.simtDevSha, '0'.repeat(40));
  await readFile(join(root, '.simt/hooks', 'pre-commit'));
  const ignore = await readFile(join(root, '.gitignore'), 'utf8');
  assert.match(ignore, /\.simt\/local\//);

  // A second run sees only the 2 unsafe findings: the safe set is gone.
  const again = await runCli(['doctor', '--root', root, '--json'], env);
  assert.equal(again.code, 3);
  assert.deepEqual(findingIds(JSON.parse(again.stdout)), new Set(['shared-copy', 'workspace-config']));

  // Journaled means undoable: the fix set restores all three repairs at once.
  const undone = await runCli(['undo', '--yes', '--root', root, '--json'], env);
  assert.equal(undone.code, 0, undone.stderr.slice(0, 500));
  const restored = JSON.parse(await readFile(join(root, 'simt.json'), 'utf8'));
  assert.equal(restored.projection.simtDevSha, '0'.repeat(40));
  await assert.rejects(readFile(join(root, '.simt/hooks', 'pre-commit')), 'undo removes the installed shim');
});

test('R47: unsafe findings are listed under every flag combination, never applied', async (t) => {
  const { root, env } = await fiveFindingFixture(t);
  const preview = await runCli(['doctor', '--fix', '--root', root], env);
  assert.equal(preview.code, 3, preview.stderr.slice(0, 500));
  assert.match(preview.stdout, /finding {2}shared-copy/);
  assert.match(preview.stdout, /manual: not applied by --fix/);
  assert.match(preview.stdout, /finding {2}workspace-config/);
});

test('R47: a missing manifest is listed, never adopted', async (t) => {
  const root = await freshRoot(t);
  await writeFile(join(root, 'package.json'), '{"name":"bare"}\n', 'utf8');
  const env = { HOME: await scratchDir(t), SIMT_DEV_WORKSPACE: 'off' };
  const report = await runCli(['doctor', '--root', root, '--json'], env);
  assert.equal(report.code, 0);
  const ids = findingIds(JSON.parse(report.stdout));
  assert.ok(ids.has('manifest-absent'));

  const fixed = await runCli(['doctor', '--fix', '--yes', '--root', root, '--json'], env);
  assert.equal(fixed.code, 0, fixed.stderr.slice(0, 500));
  assert.deepEqual(JSON.parse(fixed.stdout).fix.fixed, []);
  await assert.rejects(readFile(join(root, 'simt.json')), '--fix does not adopt the repo');
});

test('R47: hooks routed elsewhere are a takeover finding, never taken over', async (t) => {
  const root = await freshRoot(t);
  const home = await scratchDir(t);
  const env = { HOME: home, SIMT_DEV_WORKSPACE: 'off' };
  // The declared gate has to be one this repository can run: an unrunnable gate is a finding
  // `check` fails on, so it would fail this run for a reason that is not the takeover.
  await writeFile(join(root, 'package.json'), '{"name":"taken","scripts":{"test":"exit 0"}}\n', 'utf8');
  assert.equal((await runCli(['init', '--root', root, '--yes'], env)).code, 0);
  const manifestPath = join(root, 'simt.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.gates = { ...(manifest.gates ?? {}), preCommit: ['test'], prePush: [] };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  // The gate changes what the region says, and a region behind its manifest is a `drift`
  // finding that fails the run: this test is about the hook, so the region is brought current.
  assert.equal((await runCli(['sync', '--root', root, '--yes'], env)).code, 0);
  // A live hand-written hook git actually runs: foreign means executable, and a
  // 644 file is a sample, not a hook. Without the bit this stages an install.
  const hookPath = join(root, '.git', 'hooks', 'pre-commit');
  await writeFile(hookPath, '#!/bin/sh\nexit 0\n', 'utf8');
  await chmod(hookPath, 0o755);

  const report = await runCli(['doctor', '--root', root, '--json'], env);
  assert.equal(report.code, 0, report.stdout.slice(0, 500));
  const payload = JSON.parse(report.stdout);
  assert.ok(findingIds(payload).has('hooks-takeover'), JSON.stringify(payload.findings.map((f) => f.id)));
  assert.ok(!findingIds(payload).has('hooks-incomplete'), 'a takeover is not also an install');

  const fixed = await runCli(['doctor', '--fix', '--yes', '--root', root, '--json'], env);
  assert.equal(fixed.code, 0);
  assert.deepEqual(JSON.parse(fixed.stdout).fix.fixed, []);
  await assert.rejects(
    readFile(join(root, '.simt/hooks', 'pre-commit')),
    '--fix leaves foreign-routed hooks alone',
  );
});

test('R47: an unreadable manifest is listed and left alone', async (t) => {
  const root = await freshRoot(t);
  const env = { HOME: await scratchDir(t), SIMT_DEV_WORKSPACE: 'off' };
  await writeFile(join(root, 'simt.json'), '{nope', 'utf8');
  const before = await readFile(join(root, 'simt.json'), 'utf8');
  const report = await runCli(['doctor', '--root', root, '--json'], env);
  assert.equal(report.code, 0, report.stdout.slice(0, 500));
  assert.ok(findingIds(JSON.parse(report.stdout)).has('manifest-unreadable'));
  const fixed = await runCli(['doctor', '--fix', '--yes', '--root', root, '--json'], env);
  assert.equal(fixed.code, 0);
  assert.equal(await readFile(join(root, 'simt.json'), 'utf8'), before);
});

test('PS16: doctor detects and safely fixes clean orphaned worktrees and expired leases while preserving dirty ones', async (t) => {
  const root = await freshRoot(t);
  const home = await scratchDir(t);
  const env = { HOME: home, SIMT_DEV_WORKSPACE: 'off' };
  await writeFile(join(root, 'package.json'), '{"name":"slice-clinic","scripts":{"test":"exit 0"}}\n', 'utf8');
  await mkdir(join(root, '.simt', 'docs', 'plans'), { recursive: true });
  await writeFile(
    join(root, '.simt', 'docs', 'plans', '0001-work.md'),
    [
      '# Plan 0001',
      '',
      '| ID | Title | Depends on | State | SHA | Test |',
      '| --- | --- | --- | --- | --- | --- |',
      '| S1 | Clean orphan | - | Queued | - | - |',
      '| S2 | Dirty orphan | - | Queued | - | - |',
      '| S3 | Missing worktree | - | In progress | - | - |',
      '',
    ].join('\n'),
    'utf8',
  );
  assert.equal((await runCli(['init', '--root', root, '--yes'], env)).code, 0);
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'init'], { cwd: root });

  // Create one clean orphaned worktree (slice/s1) and one dirty orphaned worktree (slice/s2).
  const wt1 = join(root, '.simt', 'local', 'worktrees', 's1');
  const wt2 = join(root, '.simt', 'local', 'worktrees', 's2');
  await git(['worktree', 'add', '-b', 'slice/s1', wt1], { cwd: root });
  await git(['worktree', 'add', '-b', 'slice/s2', wt2], { cwd: root });
  await writeFile(join(wt2, 'untracked.txt'), 'keep me\n', 'utf8');

  // Add an expired lease in .simt/local/leases.json.
  await mkdir(join(root, '.simt', 'local'), { recursive: true });
  await writeFile(
    join(root, '.simt', 'local', 'leases.json'),
    `${JSON.stringify({
      version: 1,
      leases: [
        { kind: 'slice', slice: 's9', session: 'agent-a', path: '.simt/docs/plans/0001-work.md', acquiredAt: 1000, expiresAt: 2000 },
        { kind: 'slice', slice: 's3', session: 'agent-b', path: '.simt/docs/plans/0001-work.md', acquiredAt: Date.now(), expiresAt: Date.now() + 3_600_000 },
      ],
    }, null, 2)}\n`,
    'utf8',
  );

  const report = await runCli(['doctor', '--root', root, '--json'], env);
  assert.equal(report.code, 0, report.stdout.slice(0, 500));
  const payload = JSON.parse(report.stdout);
  assert.ok(findingIds(payload).has('slice-orphaned-worktree'));
  assert.ok(findingIds(payload).has('slice-state-drift'));
  assert.ok(findingIds(payload).has('slice-lease-expired'));
  const cleanFinding = payload.findings.find((f) => f.id === 'slice-orphaned-worktree' && f.detail.includes('s1'));
  const dirtyFinding = payload.findings.find((f) => f.id === 'slice-orphaned-worktree' && f.detail.includes('s2'));
  assert.equal(cleanFinding?.safe, true);
  assert.equal(dirtyFinding?.safe, false);

  const fixed = await runCli(['doctor', '--fix', '--yes', '--root', root, '--json'], env);
  assert.equal(fixed.code, 0, fixed.stderr.slice(0, 500));
  const fixedPayload = JSON.parse(fixed.stdout);
  assert.ok(fixedPayload.fix.fixed.includes('slice-orphaned-worktree'));
  assert.ok(fixedPayload.fix.fixed.includes('slice-lease-expired'));

  // Clean worktree was removed; dirty worktree and live lease were preserved.
  await assert.rejects(readFile(join(wt1, 'package.json')));
  assert.equal(await readFile(join(wt2, 'untracked.txt'), 'utf8'), 'keep me\n');
  const leases = JSON.parse(await readFile(join(root, '.simt', 'local', 'leases.json'), 'utf8'));
  assert.deepEqual(leases.leases.map((l) => l.slice), ['s3']);
});

test('PS16: doctor surfaces invalid plans config as a config error', async (t) => {
  const root = await freshRoot(t);
  const env = { HOME: await scratchDir(t), SIMT_DEV_WORKSPACE: 'off' };
  await writeFile(join(root, 'package.json'), '{"name":"bad-plans"}\n', 'utf8');
  assert.equal((await runCli(['init', '--root', root, '--yes'], env)).code, 0);
  const manifestPath = join(root, 'simt.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  manifest.plans = { template: 'missing-template' };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const report = await runCli(['doctor', '--root', root, '--json'], env);
  assert.equal(report.code, 3, report.stdout.slice(0, 500));
  const payload = JSON.parse(report.stdout);
  assert.ok(findingIds(payload).has('plan-config-invalid'));
});
