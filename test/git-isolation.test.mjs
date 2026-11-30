import './isolate.mjs';

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { ensureGit, git, gitAvailable, tempDir } from './fixture.mjs';

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_SELECTORS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_NAMESPACE',
  'GIT_SHALLOW_FILE',
  'GIT_GRAFT_FILE',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_PREFIX',
];

test('Git isolation strips repository selectors before a fixture runs Git', async () => {
  const sentinel = await tempDir('simt-isolation-sentinel-');
  await writeFile(join(sentinel, 'sentinel.txt'), 'do not touch\n');
  await ensureGit(sentinel);
  const sentinelHead = (await git(['-C', sentinel, 'rev-parse', 'HEAD'])).stdout.trim();
  const sentinelRefs = (await git(['-C', sentinel, 'show-ref'])).stdout;
  const gitDir = join(sentinel, '.git');
  const poisoned = {
    GIT_DIR: gitDir,
    GIT_WORK_TREE: sentinel,
    GIT_IMPLICIT_WORK_TREE: '1',
    GIT_COMMON_DIR: gitDir,
    GIT_INDEX_FILE: join(gitDir, 'index'),
    GIT_OBJECT_DIRECTORY: join(gitDir, 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: join(gitDir, 'objects'),
    GIT_NAMESPACE: 'fixture',
    GIT_SHALLOW_FILE: join(gitDir, 'shallow'),
    GIT_GRAFT_FILE: join(gitDir, 'info', 'grafts'),
    GIT_CONFIG: join(gitDir, 'config'),
    GIT_CONFIG_PARAMETERS: "'diff.external=/usr/bin/true'",
    GIT_PREFIX: 'fixture/',
  };
  const script = `
    import { existsSync } from 'node:fs';
    import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
    import { tmpdir } from 'node:os';
    import { join, resolve } from 'node:path';
    await import(${JSON.stringify(pathToFileURL(resolve(HERE, 'isolate.mjs')).href)});
    const { ensureGit } = await import(${JSON.stringify(pathToFileURL(resolve(HERE, 'fixture.mjs')).href)});
    const selectors = ${JSON.stringify(REPO_SELECTORS)};
    const remaining = selectors.filter((name) => process.env[name] !== undefined);
    const root = await mkdtemp(join(tmpdir(), 'simt-isolation-child-'));
    try {
      await writeFile(join(root, 'fixture.txt'), 'fixture\\n');
      await ensureGit(root);
      const child = await import('node:child_process');
      const { promisify } = await import('node:util');
      const exec = promisify(child.execFile);
      const { stdout } = await exec('git', ['-C', root, 'rev-parse', '--absolute-git-dir']);
      const { stdout: head } = await exec('git', ['-C', root, 'rev-parse', 'HEAD']);
      const expected = await realpath(resolve(root, '.git'));
      const ownsGit = await realpath(stdout.trim()) === expected;
      process.stdout.write(JSON.stringify({
        remaining,
        hasGit: existsSync(join(root, '.git')),
        ownsGit,
        head: head.trim(),
      }));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  `;
  const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script], {
    cwd: sentinel,
    env: { ...process.env, ...poisoned },
  });
  const result = JSON.parse(stdout);
  assert.deepEqual(result.remaining, []);
  assert.equal(result.hasGit, true);
  assert.equal(result.ownsGit, true);
  assert.notEqual(result.head, sentinelHead);
  assert.equal((await git(['-C', sentinel, 'rev-parse', 'HEAD'])).stdout.trim(), sentinelHead);
  assert.equal((await git(['-C', sentinel, 'show-ref'])).stdout, sentinelRefs);
});

test('ensureGit gives a nested fixture its own repository instead of adopting its parent', async () => {
  const parent = await tempDir('simt-isolation-parent-');
  await writeFile(join(parent, 'parent.txt'), 'parent\n');
  await ensureGit(parent);
  const parentHead = (await git(['-C', parent, 'rev-parse', 'HEAD'])).stdout.trim();
  const nested = join(parent, 'nested');
  await mkdir(nested);
  await writeFile(join(nested, 'nested.txt'), 'nested\n');

  assert.equal(await gitAvailable(nested), true);
  assert.equal(await ensureGit(nested), true);
  assert.equal(existsSync(join(nested, '.git')), true);
  assert.equal((await git(['-C', nested, 'ls-files'])).stdout, 'nested.txt\n');
  assert.notEqual((await git(['-C', nested, 'rev-parse', 'HEAD'])).stdout.trim(), parentHead);
  assert.equal(await ensureGit(nested), false);
  assert.equal((await git(['-C', parent, 'rev-parse', 'HEAD'])).stdout.trim(), parentHead);
});
