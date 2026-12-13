// `simt status --line` (plan 0003 R48): one line from the last `check`.
//
// The acceptance is threefold: the line is short (≤ 60 chars) and deterministic;
// it renders in well under 50 ms *without spawning the binary* — process
// startup alone costs more than the budget, which is exactly why the line reads
// a cache instead of measuring; and a round trip through a real `check` shows
// the state the gate found. Staleness is HEAD-deep only: a new commit marks
// the line, hand edits stay the documented blind spot.

import './isolate.mjs';

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { readCheckCache, renderStatusLine } from '../src/status.mjs';
import { medianMs } from './fixture.mjs';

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
  const root = await mkdtemp(join(tmpdir(), 'simt-status-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(['init', '-q'], { cwd: root });
  return root;
}

const SETUP_ENV = () => ({ HOME: process.env.HOME, SIMT_DEV_WORKSPACE: 'off' });

test('R48: the line is short, deterministic, and worst-case bounded', () => {
  const record = {
    version: 1,
    at: Date.now(),
    head: 'abc',
    rulesOk: true,
    hooksOk: true,
    gatesRun: 3,
    gatesTotal: 3,
    blocking: 0,
    warnings: 0,
  };
  const green = renderStatusLine(record, false);
  assert.equal(green, 'simt PASS ✓rules ✓hooks 3/3gates');
  assert.ok(green.length <= 60);

  const worst = renderStatusLine(
    { ...record, rulesOk: false, hooksOk: false, gatesRun: 0, gatesTotal: 99, blocking: 99, warnings: 99 },
    true,
  );
  assert.equal(worst, 'simt FAIL ✗rules ✗hooks 0/99gates ⚠99 stale');
  assert.ok(worst.length <= 60, `worst case is ${worst.length} chars: ${worst}`);
  assert.equal(renderStatusLine(record, true), 'simt STALE ✓rules ✓hooks 3/3gates', 'a stale record is not a pass');

  // A blocking finding that fits no slot still fails the line: the outcome is
  // carried explicitly, not inferred from the symbols.
  const slotless = renderStatusLine({ ...record, blocking: 1 }, false);
  assert.match(slotless, /^simt FAIL/);
});

test('R48: read + render costs well under 50 ms', async (t) => {
  const root = await freshRoot(t);
  await writeFile(join(root, 'package.json'), '{"name":"fast"}\n', 'utf8');
  const checked = await runCli(['check', '--root', root], SETUP_ENV());
  assert.notEqual((await readCheckCache(root)), null, `check must leave a cache: ${checked.stderr.slice(0, 300)}`);

  const line = renderStatusLine(await readCheckCache(root), false);
  const ms = await medianMs(async () => renderStatusLine(await readCheckCache(root), false));
  assert.ok(line.length > 0 && line.length <= 60);
  assert.ok(ms < 50, `read + render took a median ${ms.toFixed(1)} ms`);
});

test('R48: no cache is a miss, not an error', async (t) => {
  const root = await freshRoot(t);
  const text = await runCli(['status', '--line', '--root', root], SETUP_ENV());
  assert.equal(text.code, 0);
  assert.equal(text.stdout.trim(), 'simt no cache - run check');

  const json = await runCli(['status', '--line', '--root', root, '--json'], SETUP_ENV());
  assert.equal(json.code, 0);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.cached, false);
  assert.equal(payload.line, null);
});

test('R48/PR34: the pre-move check cache is retired, not read', async (t) => {
  const root = await freshRoot(t);
  await mkdir(join(root, '.simt'), { recursive: true });
  await writeFile(
    join(root, '.simt', 'check.json'),
    `${JSON.stringify({ version: 1, at: Date.now(), head: 'abc', rulesOk: true, hooksOk: true, gatesRun: 1, gatesTotal: 1, blocking: 0, warnings: 0 })}\n`,
  );
  assert.equal(await readCheckCache(root), null, 'a disposable pre-move cache must not revive');
  const text = await runCli(['status', '--line', '--root', root], SETUP_ENV());
  assert.equal(text.code, 0);
  assert.equal(text.stdout.trim(), 'simt no cache - run check');
});

test('R48: a real check round-trips into the line', async (t) => {
  const root = await freshRoot(t);
  await writeFile(join(root, 'package.json'), '{"name":"roundtrip"}\n', 'utf8');
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'base'], { cwd: root });

  const checked = await runCli(['check', '--root', root], SETUP_ENV());
  assert.equal(checked.code, 1, 'an unadopted repo fails the gate');
  const record = await readCheckCache(root);
  assert.notEqual(record, null);
  assert.equal(record.head, (await git(['rev-parse', 'HEAD'], { cwd: root })).stdout.trim());

  const text = await runCli(['status', '--line', '--root', root], SETUP_ENV());
  assert.equal(text.code, 1, 'the line exits like the gate it reports');
  assert.equal(text.stdout.trim(), renderStatusLine(record, false));
  assert.ok(text.stdout.trim().length <= 60);

  const json = await runCli(['status', '--line', '--root', root, '--json'], SETUP_ENV());
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.line, text.stdout.trim());
  assert.equal(payload.stale, false);
});

test('R48: a new commit marks the line stale', async (t) => {
  const root = await freshRoot(t);
  await writeFile(join(root, 'package.json'), '{"name":"stale"}\n', 'utf8');
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'base'], { cwd: root });
  await runCli(['check', '--root', root], SETUP_ENV());

  const fresh = await runCli(['status', '--line', '--root', root], SETUP_ENV());
  assert.ok(!fresh.stdout.trim().endsWith('stale'));

  await git(['commit', '-qm', 'empty', '--allow-empty'], { cwd: root });
  const moved = await runCli(['status', '--line', '--root', root], SETUP_ENV());
  assert.ok(moved.stdout.trim().endsWith(' stale'), moved.stdout);
  assert.equal(moved.code, fresh.code, 'staleness marks, it does not re-judge');
});

test('R48: the line survives without git', async (t) => {
  // The whole point of "from cache": no rev-parse, no fingerprint, no rule
  // reads. An exported tree with no `.git` at all still reports the record.
  const root = await freshRoot(t);
  await writeFile(join(root, 'package.json'), '{"name":"exported"}\n', 'utf8');
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'base'], { cwd: root });
  await runCli(['check', '--root', root], SETUP_ENV());
  const before = (await runCli(['status', '--line', '--root', root], SETUP_ENV())).stdout;

  await rm(join(root, '.git'), { recursive: true, force: true });
  const after = await runCli(['status', '--line', '--root', root], SETUP_ENV());
  assert.equal(after.stdout, before, 'no git must not change the cached answer');
});

test('R48: writers invalidate, so the line never reports a moved tree', async (t) => {
  const root = await freshRoot(t);
  const env = { HOME: await mkdtemp(join(tmpdir(), 'simt-status-home-')), SIMT_DEV_WORKSPACE: 'off' };
  t.after(() => rm(env.HOME, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), '{"name":"moving","scripts":{"test":"exit 0"}}\n', 'utf8');
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'base'], { cwd: root });

  await runCli(['check', '--root', root], env);
  assert.notEqual(await readCheckCache(root), null);
  // `sync --yes` rewrites the regions: the record it was measured from is gone.
  const synced = await runCli(['sync', '--root', root, '--yes'], env);
  assert.equal(synced.code, 0, synced.stderr.slice(0, 400));
  assert.equal(await readCheckCache(root), null);
  const line = await runCli(['status', '--line', '--root', root], env);
  assert.equal(line.stdout.trim(), 'simt no cache - run check');
});

test('checkRepo writes nothing unless the CLI asks for the cache (PR21)', async () => {
  const { checkRepo } = await import('../src/commands/sync.mjs');
  const { existsSync } = await import('node:fs');
  const root = await mkdtemp(join(tmpdir(), 'simt-pure-check-'));
  await git(['init', '-q', root]);
  const first = await checkRepo(root, {});
  assert.equal(typeof first.ok, 'boolean');
  assert.equal(existsSync(join(root, '.simt')), false, 'a read must not create local state');
  await checkRepo(root, { writeCache: true });
  assert.equal(existsSync(join(root, '.simt')), true, 'the CLI path still refreshes its cache');
});

test('PS16: check surfaces plan lint and plan config findings without writing', async (t) => {
  const { checkRepo } = await import('../src/commands/sync.mjs');
  const { existsSync } = await import('node:fs');
  const root = await freshRoot(t);
  await mkdir(join(root, '.simt', 'docs', 'plans'), { recursive: true });
  await writeFile(
    join(root, '.simt', 'docs', 'plans', '0001-broken.md'),
    [
      '# Plan 0001',
      '',
      '| ID | Title | Depends on | State | SHA | Test |',
      '| --- | --- | --- | --- | --- | --- |',
      '| S1 | First | S2 | Queued | - | - |',
      '| S2 | Second | S1 | Queued | - | - |',
      '| S1 | Duplicate | - | Queued | - | - |',
      '| bad-row |',
      '',
    ].join('\n'),
    'utf8',
  );
  await writeFile(
    join(root, '.simt', 'docs', 'plans', '0002-other.md'),
    [
      '# Plan 0002',
      '',
      '| ID | Title | Depends on | State | SHA | Test |',
      '| --- | --- | --- | --- | --- | --- |',
      '| S1 | Cross-document collision | - | Queued | - | - |',
      '',
    ].join('\n'),
    'utf8',
  );
  const res = await checkRepo(root, {});
  const statuses = new Set(res.findings.map((f) => f.status));
  assert.ok(statuses.has('plan-dependency-cycle'), [...statuses].join(', '));
  assert.ok(statuses.has('plan-duplicate-id'), [...statuses].join(', '));
  assert.ok(statuses.has('plan-malformed-row'), [...statuses].join(', '));
  // The within-document S1 duplicate and the cross-document S1 collision (0001 ×
  // 0002) both surface; the cross-document one names the documents it collides with.
  assert.ok(
    res.findings.some((f) => f.status === 'plan-duplicate-id' && /across documents/.test(f.detail)),
    res.findings.map((f) => f.detail).join(' | '),
  );
  assert.equal(existsSync(join(root, '.simt', 'local')), false);

  await writeFile(join(root, 'simt.json'), JSON.stringify({ plans: { unknownKey: true } }), 'utf8');
  const cfg = await checkRepo(root, {});
  assert.ok(cfg.findings.some((f) => f.status === 'plan-config-invalid'));
});

test('PS16: status snapshot separates active vs archived totals and includes active slices/worktrees', async (t) => {
  const { statusSnapshot, renderSnapshot } = await import('../src/status-snapshot.mjs');
  const root = await freshRoot(t);
  await writeFile(join(root, 'package.json'), '{"name":"snap"}\n', 'utf8');
  await mkdir(join(root, '.simt', 'docs', 'plans', 'archive'), { recursive: true });
  await writeFile(
    join(root, '.simt', 'docs', 'plans', '0002-active.md'),
    [
      '# Active Plan',
      '',
      '| ID | Title | Depends on | State | SHA | Test |',
      '| --- | --- | --- | --- | --- | --- |',
      '| A1 | Active done | - | Complete | abc1234 | ok |',
      '| A2 | Active open | A1 | In progress | - | - |',
      '',
    ].join('\n'),
    'utf8',
  );
  await writeFile(
    join(root, '.simt', 'docs', 'plans', 'archive', '0001-old.md'),
    [
      '# Archived Plan',
      '',
      '| ID | Title | Depends on | State | SHA | Test |',
      '| --- | --- | --- | --- | --- | --- |',
      '| Z1 | Old done | - | Complete | def5678 | ok |',
      '',
    ].join('\n'),
    'utf8',
  );
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'base'], { cwd: root });
  const wt = join(root, '.simt', 'local', 'worktrees', 'a2');
  await git(['worktree', 'add', '-b', 'slice/a2', wt], { cwd: root });

  const snap = await statusSnapshot(root, {});
  assert.equal(snap.slices.active.progress.total, 2);
  assert.equal(snap.slices.active.progress.done, 1);
  assert.equal(snap.slices.archived.progress.total, 1);
  assert.equal(snap.slices.archived.progress.done, 1);
  assert.equal(snap.slices.activeSlices, 1);
  assert.equal(snap.slices.activeWorktrees, 1);

  const rendered = renderSnapshot(snap);
  assert.match(rendered, /slices\s+0 ready \(50% done\)/);
  assert.match(rendered, /archived 1 doc\(s\) \(1 done\)/);
  assert.match(rendered, /1 active slice\(s\), 1 worktree\(s\)/);
});

// --- review 0007 CL09: one record, written only by a plain run, read with a staleness test ----

/** A repository `init` adopted, with no commit yet: the state a first `check` sees. */
async function adopted(t) {
  const root = await freshRoot(t);
  const env = { HOME: await mkdtemp(join(tmpdir(), 'simt-status-home-')), SIMT_DEV_WORKSPACE: 'off' };
  t.after(() => rm(env.HOME, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), '{"name":"cl09","scripts":{"test":"exit 0"}}\n', 'utf8');
  const init = await runCli(['init', '--root', root, '--yes'], env);
  assert.equal(init.code, 0, init.stderr.slice(0, 400));
  return { root, env };
}

async function commit(root, message) {
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', message], { cwd: root });
}

const recordPath = (root) => join(root, '.simt', 'local', 'check.json');
const porcelain = async (root) => (await git(['status', '--porcelain'], { cwd: root })).stdout;

test('CL09: a record taken before the first commit goes stale at it, and a tree check fails never reads as a bare PASS', async (t) => {
  const { root, env } = await adopted(t);
  const first = await runCli(['check', '--root', root], env);
  assert.equal(first.code, 0, first.stdout);
  assert.equal(JSON.parse(await readFile(recordPath(root), 'utf8')).head, null);

  const before = await runCli(['status', '--line', '--root', root, '--json'], env);
  assert.equal(JSON.parse(before.stdout).stale, false, 'with no commit there is nothing to compare');

  await commit(root, 'base');
  // The commit that replaces the generated file: the tree the record described is gone.
  await writeFile(join(root, 'AGENTS.md'), 'written by hand, no region\n', 'utf8');
  await commit(root, 'replace AGENTS.md');

  const line = await runCli(['status', '--line', '--root', root], env);
  assert.match(line.stdout, /^simt STALE /, `a record with no head must not outlive the first commit: ${line.stdout}`);
  assert.doesNotMatch(line.stdout, /PASS/);
  assert.equal(line.code, 0, 'staleness marks the line, it does not re-judge the exit code');
  assert.equal(JSON.parse((await runCli(['status', '--line', '--root', root, '--json'], env)).stdout).stale, true);

  const gate = await runCli(['check', '--root', root], env);
  assert.equal(gate.code, 1);
  assert.match(gate.stdout, /UNMANAGED/);
  const fresh = await runCli(['status', '--line', '--root', root], env);
  assert.match(fresh.stdout, /^simt FAIL/, 'the next check replaces the record');
  assert.ok(!fresh.stdout.trim().endsWith('stale'));
});

test('CL09: readCheckState answers the record and whether it describes this commit', async (t) => {
  const { readCheckState, writeCheckCache, buildCacheRecord } = await import('../src/status.mjs');
  const root = await freshRoot(t);
  assert.deepEqual(await readCheckState(root), { record: null, stale: false }, 'no record is a miss, not a staleness');

  const summary = { rulesOk: true, hooksOk: true, gatesRun: 1, gatesTotal: 1, blocking: 0, warnings: 0 };
  await writeCheckCache(root, await buildCacheRecord(root, summary));
  const unborn = await readCheckState(root);
  assert.equal(unborn.record.head, null);
  assert.equal(unborn.stale, false, 'no head on either side: nothing to compare');

  await writeFile(join(root, 'a.txt'), 'a\n');
  await commit(root, 'first');
  assert.equal((await readCheckState(root)).stale, true, 'a record with no head against a repository that has one');

  await writeCheckCache(root, await buildCacheRecord(root, summary));
  assert.equal((await readCheckState(root)).stale, false);
  await git(['commit', '-qm', 'moved', '--allow-empty'], { cwd: root });
  assert.equal((await readCheckState(root)).stale, true, 'HEAD moved');
  assert.equal((await readCheckState(root, { head: null })).stale, false, 'git cannot answer: the record stands');
});

test('CL09: a record that cannot be written is a note, never the verdict', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root writes through a read-only directory');
  const { root, env } = await adopted(t);
  const plain = await runCli(['check', '--root', root], env);
  assert.equal(plain.code, 0, plain.stdout);

  await rm(recordPath(root));
  const local = join(root, '.simt', 'local');
  await chmod(local, 0o555);
  // Restored before the fixture's own cleanup runs, which would fail to unlink inside it.
  const locked = await runCli(['check', '--root', root], env).finally(() => chmod(local, 0o755));
  assert.equal(locked.code, plain.code, `an unwritable record changed the verdict: ${locked.stderr}`);
  assert.equal(locked.stdout, plain.stdout);
  assert.doesNotMatch(locked.stderr, /^ERROR/m);
  assert.match(locked.stderr, /not recorded/);
  assert.match(locked.stderr, /\.simt\/local/, 'the note names the directory to make writable');
  assert.equal(existsSync(recordPath(root)), false);
});

test('CL09: a root that does not exist fails fast and leaves nothing behind', async (t) => {
  const { root, env } = await adopted(t);
  const typo = join(root, 'typo');
  const text = await runCli(['check', '--root', typo], env);
  assert.equal(text.code, 2);
  assert.match(text.stderr, /typo/);
  assert.doesNotMatch(text.stdout, /MANIFEST-INVALID/);
  assert.equal(existsSync(typo), false, 'a mistyped root must not become a directory');

  const json = await runCli(['check', '--root', typo, '--json'], env);
  assert.equal(json.code, 2);
  assert.equal(JSON.parse(json.stdout).ok, false);

  const file = join(root, 'package.json');
  const notDir = await runCli(['check', '--root', file], env);
  assert.equal(notDir.code, 2, 'a file is not a root either');
});

test('CL09: a directory that is not a project root records nothing', async (t) => {
  const { root, env } = await adopted(t);
  await commit(root, 'base');
  await mkdir(join(root, 'src'));
  const before = await porcelain(root);
  const run = await runCli(['check', join(root, 'src')], env);
  assert.equal(run.code, 1, 'src is not an adopted root, so the gate still says so');
  assert.equal(existsSync(join(root, 'src', '.simt')), false);
  assert.equal(await porcelain(root), before, 'check src must leave the adopted repository as it found it');
});

test('CL09: only a plain run writes the record', async (t) => {
  const { root, env } = await adopted(t);
  const plain = await runCli(['check', '--root', root], env);
  assert.equal(plain.code, 0);
  const recorded = await readFile(recordPath(root), 'utf8');
  assert.equal(JSON.parse(recorded).blocking, 0);

  // Each of these asks a different question from the gate, so none of their answers is
  // the repository's state: --surfaces claude alone turns four findings red here.
  for (const extra of [['--surfaces', 'claude'], ['--frozen'], ['--dry-run'], ['--changed']]) {
    await runCli(['check', '--root', root, ...extra], env);
    assert.equal(await readFile(recordPath(root), 'utf8'), recorded, `check ${extra.join(' ')} replaced the record`);
  }

  await rm(recordPath(root));
  for (const extra of [['--surfaces', 'claude'], ['--frozen'], ['--dry-run']]) {
    await runCli(['check', '--root', root, ...extra], env);
    assert.equal(existsSync(recordPath(root)), false, `check ${extra.join(' ')} created a record`);
  }
  await runCli(['check', '--root', root], env);
  assert.equal(existsSync(recordPath(root)), true, 'the plain run still records');
});

test('CL09: a scoped run says it was scoped, in text and in JSON', async (t) => {
  const { root, env } = await adopted(t);
  await commit(root, 'base');
  await writeFile(join(root, 'a.mjs'), 'export const a = 1;\n');
  await writeFile(join(root, 'b.mjs'), 'export const b = 1;\n');

  const json = JSON.parse((await runCli(['check', '--root', root, '--changed', '--json'], env)).stdout);
  assert.equal(json.scoped, true);
  assert.equal(json.changedFiles, 2);
  const text = (await runCli(['check', '--root', root, '--changed'], env)).stdout;
  assert.match(text, /SCOPED\s+--changed: 2 changed file\(s\)/);
  assert.match(text, /remedy: run: simt check/, 'the text names the command that runs the whole gate');

  const whole = JSON.parse((await runCli(['check', '--root', root, '--json'], env)).stdout);
  assert.equal('scoped' in whole, false, 'a whole run carries no scope label');
  assert.equal('changedFiles' in whole, false);
  assert.doesNotMatch((await runCli(['check', '--root', root], env)).stdout, /SCOPED/);
});

test('CL09: the aggregate snapshot applies the same staleness test as the line', async (t) => {
  const { writeCheckCache, buildCacheRecord } = await import('../src/status.mjs');
  const { statusSnapshot } = await import('../src/status-snapshot.mjs');
  const root = await freshRoot(t);
  await writeCheckCache(root, await buildCacheRecord(root, { rulesOk: true, hooksOk: true, gatesRun: 1, gatesTotal: 1, blocking: 0, warnings: 0 }));
  await writeFile(join(root, 'a.txt'), 'a\n');
  await commit(root, 'first');
  const snap = await statusSnapshot(root, {});
  assert.equal(snap.check.stale, true);
  assert.match(snap.check.line, /^simt STALE /);
});
