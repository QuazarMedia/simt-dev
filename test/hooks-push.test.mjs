// A12: the HEAD worktree was materialised only when `skipTest === null`. A push that
// earned ADR-120's skip therefore ran lint and format against the author's checkout, so
// an uncommitted edit could fail a gate and block a push it was not part of.
//
// The probe is a lint gate that fails when `dirty.txt` is in its cwd and records that cwd:
// with the fix it sees the detached HEAD tree, and the dirty file only exists in the
// checkout the author is standing in.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { git, keepTemp } from './fixture.mjs';
import { runGates } from '../src/hooks/dispatcher.mjs';
import { recordRun } from '../src/ledger/index.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';

test('a skipped test gate still runs lint on the committed tree (A12)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'simt-push-tree-'));
  keepTemp(root);
  const cwdOut = join(root, 'lint-cwd.txt');

  await git(['init', '-q', '.'], { cwd: root });
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'fx', scripts: { lint: 'node lint.mjs', test: 'exit 0' } }, null, 2),
  );
  await writeFile(
    join(root, 'lint.mjs'),
    [
      "import { existsSync, writeFileSync } from 'node:fs';",
      "writeFileSync(process.env.LINT_CWD_OUT, process.cwd());",
      "process.exit(existsSync('dirty.txt') ? 1 : 0);",
      '',
    ].join('\n'),
  );
  await writeFile(
    join(root, MANIFEST_FILE),
    JSON.stringify({ id: 'r', stack: [], surfaces: ['cursor'], gates: { preCommit: [], prePush: ['test', 'lint'] } }, null, 2),
  );
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'base'], { cwd: root });

  // The passing run ADR-120 accepts as evidence about this exact tree.
  await recordRun(root, { cmd: 'npm test', exit: 0, ms: 120, output: '1580 pass, 0 fail', gate: 'test', kind: 'test' });

  // Work the author has not committed: it belongs to no push and must reach no gate.
  await writeFile(join(root, 'dirty.txt'), 'wip\n');
  process.env.LINT_CWD_OUT = cwdOut;
  try {
    const result = await runGates('pre-push', { root, manifest: { gates: { preCommit: [], prePush: ['test', 'lint'] } } });

    const testGate = result.gates.find((g) => g.name === 'test');
    assert.equal(testGate.status, 'skipped');
    assert.match(testGate.detail, /already passing/);

    const lint = result.gates.find((g) => g.name === 'lint');
    assert.equal(lint.status, 'passed', 'lint saw the uncommitted edit');
    assert.equal(result.failed, false);

    const lintCwd = (await readFile(cwdOut, 'utf8')).trim();
    assert.notEqual(lintCwd, root, 'the lint gate ran in the dirty checkout');
    assert.match(lintCwd, /head-gate-/, 'the lint gate did not run in a HEAD worktree');
  } finally {
    delete process.env.LINT_CWD_OUT;
  }
});

test('GH06: non-code, deletion, already-passed, and clean-HEAD pushes create zero scratch worktrees', async () => {
  const { mkdir, readdir } = await import('node:fs/promises');
  const root = await mkdtemp(join(tmpdir(), 'simt-gh06-lazy-'));
  keepTemp(root);
  const probeTmp = await mkdtemp(join(tmpdir(), 'simt-gh06-tmp-'));
  keepTemp(probeTmp);
  const cwdOut = join(root, '.git', 'test-cwd.txt');

  await git(['init', '-q', '-b', 'main', '.'], { cwd: root });
  await writeFile(join(root, '.gitignore'), '.simt/\n');
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'fx', scripts: { test: 'node probe.mjs' } }),
  );
  await writeFile(
    join(root, 'probe.mjs'),
    `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(cwdOut)}, process.cwd());\n`,
  );
  const manifest = {
    id: 'r',
    gates: {
      preCommit: [],
      prePush: ['test'],
      prePushSkipTest: { maxCommits: 3, paths: ['docs/**'] },
    },
  };
  await writeFile(join(root, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'base'], { cwd: root });
  const base = (await git(['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();

  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'guide.md'), '# Guide\n');
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'docs'], { cwd: root });
  const docsHead = (await git(['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();

  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = probeTmp;
  try {
    const { realpath } = await import('node:fs/promises');
    // 1. Clean-HEAD fast path runs directly in `root` with 0 scratch worktrees.
    const cleanRun = await runGates('pre-push', { root, manifest });
    assert.equal(cleanRun.failed, false);
    assert.equal((await readFile(cwdOut, 'utf8')).trim(), await realpath(root));
    assert.deepEqual((await readdir(probeTmp)).filter((f) => f.startsWith('head-gate-')), []);

    // Even when dirty, skipped pushes create zero scratch worktrees.
    await writeFile(join(root, 'dirty.txt'), 'wip\n');

    // 2. Already-passed push skips without worktree.
    const passedRun = await runGates('pre-push', { root, manifest });
    assert.equal(passedRun.gates[0].status, 'skipped');
    assert.deepEqual((await readdir(probeTmp)).filter((f) => f.startsWith('head-gate-')), []);

    // 3. Non-code push skips without worktree.
    const nonCode = await runGates('pre-push', {
      root,
      manifest,
      pushed: `refs/heads/main ${docsHead} refs/heads/main ${base}\n`,
    });
    assert.equal(nonCode.gates[0].status, 'skipped');
    assert.deepEqual((await readdir(probeTmp)).filter((f) => f.startsWith('head-gate-')), []);

    // 4. Deletion push skips without worktree.
    const delRun = await runGates('pre-push', {
      root,
      manifest,
      pushed: `(delete) ${'0'.repeat(40)} refs/heads/old ${base}\n`,
    });
    assert.equal(delRun.gates[0].status, 'skipped');
    assert.deepEqual((await readdir(probeTmp)).filter((f) => f.startsWith('head-gate-')), []);
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
  }
});

test('GH06: dirty-tree scratch worktree symlinks .venv, nested workspace node_modules, and valid worktreeSymlinks', async () => {
  const { lstat, mkdir } = await import('node:fs/promises');
  const { preparePushTree } = await import('../src/hooks/head-worktree.mjs');
  const root = await mkdtemp(join(tmpdir(), 'simt-gh06-sym-'));
  keepTemp(root);
  await git(['init', '-q', '-b', 'main', '.'], { cwd: root });
  await mkdir(join(root, 'packages', 'app'), { recursive: true });
  await writeFile(join(root, 'packages', 'app', 'index.js'), 'export const x = 1;\n');
  await writeFile(join(root, '.gitignore'), '.venv/\nnode_modules/\npackages/*/node_modules/\n.cache/\n');
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'base'], { cwd: root });

  await mkdir(join(root, '.venv', 'bin'), { recursive: true });
  await mkdir(join(root, 'packages', 'app', 'node_modules', 'pkg'), { recursive: true });
  await mkdir(join(root, '.cache', 'custom'), { recursive: true });
  await writeFile(join(root, 'dirty.txt'), 'wip\n');

  const prep = await preparePushTree(root, 'HEAD', {
    allowCleanHead: true,
    symlinks: ['.cache/custom', '../outside-escape'],
  });
  assert.ok(prep.path && prep.path !== root);
  try {
    assert.equal((await lstat(join(prep.path, '.venv'))).isSymbolicLink(), true);
    assert.equal((await lstat(join(prep.path, 'packages', 'app', 'node_modules'))).isSymbolicLink(), true);
    assert.equal((await lstat(join(prep.path, '.cache', 'custom'))).isSymbolicLink(), true);
    await assert.rejects(() => lstat(join(prep.path, '..', 'outside-escape')));
  } finally {
    await prep.done();
  }
});
