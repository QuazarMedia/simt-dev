// Review 0007 CL02: the diff checkers read one change set from git's raw output, so a
// git setting, a large file, a rename or an unborn HEAD cannot turn a finding into silence.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { git } from './fixture.mjs';
import { runDeclaredChecks } from '../src/kernel/checks.mjs';

const rule = (...markers) => [{
  id: 'house',
  source: 'house.md',
  body: markers.map((marker) => `- A rule. <!-- simt-check: ${marker} -->`).join('\n'),
}];
const TODO = 'forbid-regex \\bTODO\\b';
const VENDOR = 'forbidden-path-edit vendor';

async function repo({ commit = true, files = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'simt-change-set-'));
  await git(['init', '-q', root]);
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), body);
  }
  if (commit) {
    await git(['-C', root, 'add', '-A']);
    await git(['-C', root, 'commit', '-qm', 'base']);
  }
  return root;
}

const statuses = (findings) => findings.map(({ status, file }) => `${status}:${file}`).sort();

async function withEnv(patch, run) {
  const saved = Object.fromEntries(Object.keys(patch).map((key) => [key, process.env[key]]));
  Object.assign(process.env, patch);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('diff prefix configuration does not hide a finding', async () => {
  for (const setting of [['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['diff.srcPrefix', 'x/']]) {
    const root = await repo({ files: { 'vendor/v.txt': 'a\n', 'src.js': 'let a;\n' } });
    await git(['-C', root, 'config', ...setting]);
    await writeFile(join(root, 'vendor', 'v.txt'), 'b\n');
    await writeFile(join(root, 'src.js'), 'let a;\n// TODO later\n');
    const findings = await runDeclaredChecks(root, rule(TODO, VENDOR), null);
    assert.deepEqual(statuses(findings), ['forbid-regex:src.js', 'forbidden-path:vendor/v.txt'], setting.join('='));
  }
});

test('a diff over the read bound is a blocking finding, and the other files are still read', async () => {
  const root = await repo({ files: { 'vendor/v.txt': 'a\n', 'src.js': 'let a;\n', 'big.txt': 'seed\n' } });
  await writeFile(join(root, 'big.txt'), `seed\n${`${'x'.repeat(99)}\n`.repeat(106_000)}`);
  await writeFile(join(root, 'vendor', 'v.txt'), 'b\n');
  await writeFile(join(root, 'src.js'), 'let a;\n// TODO later\n');
  const findings = await runDeclaredChecks(root, rule(TODO, VENDOR), null);
  assert.deepEqual(statuses(findings), ['diff-overflow:big.txt', 'forbid-regex:src.js', 'forbidden-path:vendor/v.txt']);
  const overflow = findings.find(({ status }) => status === 'diff-overflow');
  assert.match(overflow.detail, /forbid-regex/);
  assert.match(overflow.remedy, /commit/);
});

test('an overflow is reported once however many patterns read the file', async () => {
  const root = await repo({ files: { 'big.txt': 'seed\n' } });
  await writeFile(join(root, 'big.txt'), `seed\n${`${'x'.repeat(99)}\n`.repeat(106_000)}`);
  const findings = await runDeclaredChecks(root, rule(TODO, 'forbid-regex FIXME'), null);
  assert.equal(findings.filter(({ status }) => status === 'diff-overflow').length, 1);
});

test('a repository with no commits has its staged changes read', async () => {
  const root = await repo({ commit: false, files: { 'src.js': 'let a;\n// TODO later\n', 'vendor/lib.js': 'x\n', 'ok.js': 'fine\n' } });
  await git(['-C', root, 'add', 'src.js', 'vendor/lib.js']);
  const findings = await runDeclaredChecks(root, rule(TODO, VENDOR), null);
  assert.deepEqual(statuses(findings), ['forbid-regex:src.js', 'forbidden-path:vendor/lib.js']);
});

test('moving a file out of a forbidden path is an edit of it, and the finding names both paths', async () => {
  const root = await repo({ files: { 'vendor/v.txt': 'a\nb\nc\nd\n' } });
  await mkdir(join(root, 'other'), { recursive: true });
  await git(['-C', root, 'mv', 'vendor/v.txt', 'other/v.txt']);
  const findings = await runDeclaredChecks(root, rule(VENDOR), null);
  assert.equal(findings.length, 1, JSON.stringify(findings));
  assert.equal(findings[0].status, 'forbidden-path');
  assert.match(findings[0].detail, /vendor\/v\.txt/);
  assert.match(findings[0].detail, /other\/v\.txt/);
});

test('a renamed file only has its new lines read', async () => {
  const root = await repo({ files: { 'old.js': 'TODO already here\n1\n2\n3\n4\n5\n' } });
  await git(['-C', root, 'mv', 'old.js', 'new.js']);
  assert.deepEqual(await runDeclaredChecks(root, rule(TODO), null), []);
  await writeFile(join(root, 'new.js'), 'TODO already here\n1\n2\n3\n4\n5\nTODO added\n');
  assert.deepEqual(statuses(await runDeclaredChecks(root, rule(TODO), null)), ['forbid-regex:new.js']);
});

test('an added line that starts with ++ is a line, not a diff header', async () => {
  const root = await repo({ files: { 'a.js': 'x\n' } });
  await writeFile(join(root, 'a.js'), 'x\n++i; // TODO\n');
  assert.deepEqual(statuses(await runDeclaredChecks(root, rule(TODO), null)), ['forbid-regex:a.js']);
});

test('carriage returns are not part of an added line', async () => {
  const root = await repo({ files: { 'a.txt': 'x\r\n', 'untracked-base.txt': 'y\n' } });
  await writeFile(join(root, 'a.txt'), 'x\r\nTODO\r\n');
  await writeFile(join(root, 'new.txt'), 'TODO\r\nrest\r\n');
  const findings = await runDeclaredChecks(root, rule('forbid-regex TODO$'), null);
  assert.deepEqual(statuses(findings), ['forbid-regex:a.txt', 'forbid-regex:new.txt']);
});

test('a deleted file and a pre-existing match are not new matches', async () => {
  const root = await repo({ files: { 'a.js': '// TODO old\n', 'gone.js': '// TODO gone\n' } });
  await git(['-C', root, 'rm', '-q', 'gone.js']);
  await writeFile(join(root, 'a.js'), '// TODO old\nclean\n');
  assert.deepEqual(await runDeclaredChecks(root, rule(TODO), null), []);
});

test('one change set is read per run however many markers declare a diff checker', async () => {
  const root = await repo({ files: { 'a.js': 'x\n' } });
  await writeFile(join(root, 'a.js'), 'x\n// TODO\n');
  const shim = await mkdtemp(join(tmpdir(), 'simt-git-shim-'));
  const log = join(shim, 'calls.log');
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  await writeFile(join(shim, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$SIMT_SHIM_LOG"\nexec "${real}" "$@"\n`);
  await chmod(join(shim, 'git'), 0o755);
  const diffCalls = async (markers) => {
    await writeFile(log, '');
    await withEnv({ PATH: `${shim}:${process.env.PATH}`, SIMT_SHIM_LOG: log }, () => runDeclaredChecks(root, rule(...markers), null));
    return (await readFile(log, 'utf8')).split('\n').filter((line) => /(^| )diff( |$)/.test(line)).length;
  };
  const one = await diffCalls([TODO]);
  const many = await diffCalls([TODO, VENDOR, ...Array.from({ length: 18 }, (_, i) => `forbid-regex pattern${i}`)]);
  assert.equal(many, one);
  assert.ok(one >= 1 && one <= 2, `diff spawned ${one} times`);
});

test('a git call that fails part-way keeps what it printed on the error', async () => {
  const { git: run } = await import('../src/sys/git.mjs');
  const root = await repo({ files: { 'a.txt': `${'line\n'.repeat(500)}` } });
  await assert.rejects(run(root, ['show', 'HEAD:a.txt'], { maxBuffer: 64 }), (error) => {
    assert.equal(error.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    assert.equal(typeof error.stdout, 'string');
    assert.ok(error.stdout.length > 0);
    return true;
  });
});
