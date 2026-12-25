import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { listUntangledCommits } from '../packages/bench/src/mine.mjs';
import { buildRealCompositeTasks } from '../packages/bench/src/multitask-corpus.mjs';
import { git, tempDir } from './fixture.mjs';

async function commit(repo, subject, files) {
  for (const [path, body] of Object.entries(files)) {
    await mkdir(dirname(join(repo, path)), { recursive: true });
    await writeFile(join(repo, path), body);
  }
  await git(['add', '-A'], { cwd: repo });
  await git(['commit', '-q', '-m', subject], { cwd: repo });
  const { stdout } = await git(['rev-parse', 'HEAD'], { cwd: repo });
  return stdout.trim();
}

async function inHistoryOf(repo, ancestor, descendant) {
  try {
    await git(['merge-base', '--is-ancestor', ancestor, descendant], { cwd: repo });
    return true;
  } catch (error) {
    if (error.code === 1) return false;
    throw error;
  }
}

test('a composite task is indexed before every commit its prompt quotes', async () => {
  const repo = await tempDir('composite-leak-');
  await git(['init', '-q', '-b', 'main'], { cwd: repo });
  const root = await commit(repo, 'chore: seed the repository', {
    'src/ledger/round.mjs': 'export const round = 1;\n',
    'src/session/expiry.mjs': 'export const expiry = 1;\n',
  });
  const quoted = new Map();
  const record = async (subject, files) => quoted.set(subject, await commit(repo, subject, files));
  await record('fix: stop penny drift in the ledger', { 'src/ledger/round.mjs': 'export const round = 2;\n' });
  await record('fix: stop sessions expiring early', { 'src/session/expiry.mjs': 'export const expiry = 2;\n' });
  await commit(repo, 'feat: add the retry queue', { 'src/queue/retry.mjs': 'export const retry = 1;\n' });
  const late = 'fix: damp the upstream retry storm';
  await record(late, { 'src/queue/retry.mjs': 'export const retry = 2;\n' });

  const mined = await listUntangledCommits(repo, { firstParent: true });
  assert.equal(mined.ok, true);
  const { tasks } = await buildRealCompositeTasks(repo, mined.commits);

  assert.ok(tasks.length > 0);
  for (const task of tasks) {
    for (const clause of task.prompt.split('\n')) {
      const subject = clause.slice('- '.length, -'.'.length);
      const sha = quoted.get(subject);
      assert.ok(sha, `${task.id} quotes an unknown commit: ${subject}`);
      assert.equal(await inHistoryOf(repo, sha, task.base), false, `${task.id} indexes the commit it quotes: ${subject}`);
    }
  }
  // The newest commit's file does not exist before the older commit it is paired with.
  assert.ok(tasks.every(({ prompt }) => !prompt.includes(late)));
  assert.deepEqual(tasks.map(({ base }) => base), [root]);
});
