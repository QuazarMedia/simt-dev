import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createWatcher } from '../src/watch/fs-watch.mjs';
import { createIgnoreFilter } from '../src/watch/ignore.mjs';
import { keepTemp } from './fixture.mjs';

async function tempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'simt-watch-fs-'));
  keepTemp(dir);
  return dir;
}

function waitUntil(predicate, what = 'watcher batch', timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error(`Timed out waiting for ${what}`));
      setTimeout(tick, 20);
    };
    tick();
  });
}

test('GH14: ignore filter excludes VCS, .simt, node_modules, .gitignore, and .simtignore patterns', async () => {
  const root = await tempDir();
  await writeFile(join(root, '.gitignore'), '*.log\nbuild/\n');
  await writeFile(join(root, '.simtignore'), 'tmp/\nsecret-*.txt\n');

  const filter = createIgnoreFilter(root);
  assert.equal(filter.isIgnored('.git/HEAD'), true);
  assert.equal(filter.isIgnored('.simt/local/ledger.jsonl'), true);
  assert.equal(filter.isIgnored('node_modules/pkg/index.js'), true);
  assert.equal(filter.isIgnored('app.log'), true);
  assert.equal(filter.isIgnored('build/out.js'), true);
  assert.equal(filter.isIgnored('tmp/scratch.txt'), true);
  assert.equal(filter.isIgnored('secret-1.txt'), true);
  assert.equal(filter.isIgnored('src/index.mjs'), false);
});

test('GH14: coalesces a burst of 20 rapid writes into one sorted batch and skips ignored writes', async () => {
  const root = await tempDir();
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, '.simt', 'local'), { recursive: true });

  const batches = [];
  const watcher = createWatcher({
    root,
    debounceMs: 120,
    onBatch: (batch) => batches.push(batch),
  });
  await watcher.start();
  try {
    await writeFile(join(root, '.simt', 'local', 'ignored.jsonl'), '{"a":1}\n');
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        writeFile(join(root, 'src', `file-${String(i).padStart(2, '0')}.mjs`), `export const n = ${i};\n`),
      ),
    );
    await waitUntil(() => batches.length >= 1);
    // Allow any trailing debounce settle time so we verify burst coalesced cleanly
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(batches.length, 1, `expected 1 coalesced batch, got ${batches.length}: ${JSON.stringify(batches)}`);
    assert.equal(batches[0].seq, 1);
    assert.equal(batches[0].changed.length, 20);
    assert.equal(batches[0].changed[0], 'src/file-00.mjs');
    assert.equal(batches[0].changed[19], 'src/file-19.mjs');
    assert.equal(batches[0].changed.some((p) => p.includes('.simt/')), false);
    assert.deepEqual(batches[0].deleted, [], 'a burst of writes deletes nothing');
  } finally {
    watcher.close();
  }
});

// Per-dir mode is the Linux engine, forced here on every platform. On macOS a non-recursive
// fs.watch rides one FSEvents stream per process, rebuilt whenever a watch is added or closed,
// and an event that lands while it is rebuilt is dropped: plain fs.watch on a root and then on
// src/ misses a mkdir that follows at once in 3 runs of 30, and this test lost the new directory
// in about half its runs on a loaded machine. So every step below waits for a watch to prove
// it is live before the change it must see, and a nested tree arrives whole, by rename, so
// the attach-time scan finds its file whether or not the platform reports it afterwards. It
// leaves by `rm -r`, whose first event closes the watch on deep/: the rebuild that close
// causes swallowed src/'s event for nested/ in 2 runs of 35, and the watcher's sweep of its
// vanished watches is what still prunes nested/.
async function touchUntilSeen(batches, root, rel, timeoutMs = 10000) {
  const start = Date.now();
  while (!batches.some((b) => b.changed.includes(rel))) {
    if (Date.now() - start > timeoutMs) throw new Error(`the watcher never reported ${rel}`);
    await writeFile(join(root, rel), `export const t = ${Date.now()};\n`);
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

test('GH14: per-dir mode attaches a nested directory that appears, reports its files, and prunes it when it goes', async () => {
  const root = await tempDir();
  const stage = await tempDir();
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'keep.mjs'), 'export const k = 1;\n');
  await mkdir(join(stage, 'nested', 'deep'), { recursive: true });
  await writeFile(join(stage, 'nested', 'deep', 'leaf.mjs'), 'export const leaf = 1;\n');

  const batches = [];
  const watcher = createWatcher({
    root,
    debounceMs: 80,
    forcePerDir: true,
    onBatch: (batch) => batches.push(batch),
  });
  await watcher.start();
  assert.equal(watcher.mode, 'per-dir');
  try {
    assert.equal(watcher.watchedDirs, 2, 'the root and src/ are watched from the start');
    await touchUntilSeen(batches, root, 'src/ready.mjs');

    await rename(join(stage, 'nested'), join(root, 'src', 'nested'));
    await waitUntil(
      () => batches.some((b) => b.changed.includes('src/nested/deep/leaf.mjs')),
      'the attach-time scan to report src/nested/deep/leaf.mjs',
    );
    assert.equal(watcher.watchedDirs, 4, 'src/nested and src/nested/deep are attached');
    await touchUntilSeen(batches, root, 'src/nested/deep/later.mjs');

    await rm(join(root, 'src', 'keep.mjs'));
    await waitUntil(() => batches.some((b) => b.deleted.includes('src/keep.mjs')), 'src/keep.mjs to be deleted');

    await rm(join(root, 'src', 'nested'), { recursive: true });
    await waitUntil(
      () => batches.some((b) => b.deleted.includes('src/nested')) && watcher.watchedDirs === 2,
      'src/nested to be deleted and both of its watches pruned',
    );

    // A watch names its own directory when that directory changes; read as a child, that
    // was a deletion of src/src, src/nested/deep/deep and the like that never happened.
    const real = new Set(['src/keep.mjs', 'src/nested', 'src/nested/deep', 'src/nested/deep/leaf.mjs', 'src/nested/deep/later.mjs']);
    const phantoms = batches.flatMap((b) => b.deleted).filter((path) => !real.has(path));
    assert.deepEqual(phantoms, [], 'every deletion reported is of a path that existed');
  } finally {
    watcher.close();
  }
});

test('GH14: a watch does not read its own directory as a deleted child of itself', async () => {
  // macOS names a watched directory by its own basename whenever an entry in it is added or
  // removed, in the recursive watch over a root as in a per-directory one: before this test,
  // every top-level write in a repository reported the repository's own name as deleted.
  const root = await tempDir();
  await mkdir(join(root, 'src'), { recursive: true });

  const batches = [];
  const watcher = createWatcher({ root, debounceMs: 80, onBatch: (batch) => batches.push(batch) });
  await watcher.start();
  try {
    await touchUntilSeen(batches, root, 'top.mjs');
    await touchUntilSeen(batches, root, 'src/a.mjs');
    await rm(join(root, 'top.mjs'));
    await waitUntil(() => batches.some((b) => b.deleted.includes('top.mjs')), 'top.mjs to be deleted');
    assert.deepEqual(batches.flatMap((b) => b.deleted), ['top.mjs'], `${watcher.mode} mode deleted only top.mjs`);
  } finally {
    watcher.close();
  }
});

for (const forcePerDir of [false, true]) {
  test(`GH14: a real child named after its directory is still reported when deleted (forcePerDir: ${forcePerDir})`, async () => {
    // A self-named event is a child only once such a child was seen to exist. The watcher must
    // still see one that predates it, or ignoring phantoms would drop a real deletion.
    const root = await tempDir();
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'src'), 'pre-existing\n');

    const batches = [];
    const watcher = createWatcher({ root, debounceMs: 80, forcePerDir, onBatch: (batch) => batches.push(batch) });
    await watcher.start();
    try {
      await touchUntilSeen(batches, root, 'ready.mjs');
      await rm(join(root, 'src', 'src'));
      await waitUntil(() => batches.some((b) => b.deleted.includes('src/src')), 'src/src to be deleted');
    } finally {
      watcher.close();
    }
  });
}

test('GH14: polling fallback detects added, modified, and deleted files', async () => {
  const root = await tempDir();
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'a.mjs'), 'export const a = 1;\n');

  const batches = [];
  const watcher = createWatcher({
    root,
    debounceMs: 40,
    pollMs: 60,
    forcePoll: true,
    onBatch: (batch) => batches.push(batch),
  });
  await watcher.start();
  assert.equal(watcher.mode, 'poll');
  try {
    await writeFile(join(root, 'src', 'b.mjs'), 'export const b = 2;\n');
    await waitUntil(() => batches.some((b) => b.changed.includes('src/b.mjs')));

    await rm(join(root, 'src', 'a.mjs'));
    await waitUntil(() => batches.some((b) => b.deleted.includes('src/a.mjs')));
  } finally {
    watcher.close();
  }
});
