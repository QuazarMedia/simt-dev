import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

function waitUntil(predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('Timed out waiting for watcher batch'));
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
  } finally {
    watcher.close();
  }
});

test('GH14: per-dir mode watches newly created nested directories and tracks deletions', async () => {
  const root = await tempDir();
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'keep.mjs'), 'export const k = 1;\n');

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
    await mkdir(join(root, 'src', 'nested', 'deep'), { recursive: true });
    await writeFile(join(root, 'src', 'nested', 'deep', 'leaf.mjs'), 'export const leaf = 1;\n');
    await waitUntil(() => batches.some((b) => b.changed.includes('src/nested/deep/leaf.mjs')));

    await rm(join(root, 'src', 'keep.mjs'));
    await waitUntil(() => batches.some((b) => b.deleted.includes('src/keep.mjs')));
  } finally {
    watcher.close();
  }
});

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
