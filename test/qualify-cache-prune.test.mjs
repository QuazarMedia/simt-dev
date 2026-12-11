import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { pruneCacheKeys } from '../scripts/qualify-cache-prune.mjs';
import { tempDir } from './fixture.mjs';

const key = (n) => String(n).padStart(64, '0');

async function cacheWith(ages) {
  const root = await tempDir('cache-prune-');
  for (const [name, ageSeconds] of Object.entries(ages)) {
    await mkdir(join(root, name, 'abc123'), { recursive: true });
    await writeFile(join(root, name, 'abc123', '.done'), '1\n');
    const when = new Date(Date.now() - ageSeconds * 1000);
    await utimes(join(root, name), when, when);
  }
  return root;
}

test('keeps the current key plus the most recently used others, up to the limit', async () => {
  const root = await cacheWith({ [key(1)]: 400, [key(2)]: 300, [key(3)]: 200, [key(4)]: 100 });
  const removed = await pruneCacheKeys(root, key(1), 2);
  assert.deepEqual(removed.sort(), [key(2), key(3)]);
  assert.ok(existsSync(join(root, key(1))), 'the current key survives however old it was');
  assert.ok(existsSync(join(root, key(4))), 'the newest other key survives');
  assert.ok(!existsSync(join(root, key(2))));
});

test('a current key that does not exist yet is created, so it counts toward the limit', async () => {
  const root = await cacheWith({ [key(1)]: 300, [key(2)]: 200 });
  const removed = await pruneCacheKeys(root, key(9), 2);
  assert.deepEqual(removed, [key(1)]);
  assert.ok(existsSync(join(root, key(9))));
});

test('touches the current key so it outranks keys used after it was built', async () => {
  const root = await cacheWith({ [key(1)]: 500, [key(2)]: 100 });
  await pruneCacheKeys(root, key(1), 2);
  await pruneCacheKeys(root, key(3), 2);
  assert.ok(existsSync(join(root, key(3))));
  assert.ok(existsSync(join(root, key(1))), 'the key touched on its last use is retained over the older key 2');
  assert.ok(!existsSync(join(root, key(2))));
});

test('never removes anything that is not a cache key directory', async () => {
  const root = await cacheWith({ [key(1)]: 300, [key(2)]: 200 });
  const notKeys = ['preindex-worker-0', 'a'.repeat(63), 'A'.repeat(64), `${'a'.repeat(64)}.bak`];
  for (const name of notKeys) await mkdir(join(root, name), { recursive: true });
  await writeFile(join(root, key(7)), 'a file named like a key\n');
  await pruneCacheKeys(root, key(2), 1);
  for (const name of notKeys) assert.ok(existsSync(join(root, name)), `${name} was left alone`);
  assert.ok(existsSync(join(root, key(7))));
  assert.ok(!existsSync(join(root, key(1))));
});

test('rejects a current key that is not a cache key and a limit below one', async () => {
  const root = await cacheWith({ [key(1)]: 100 });
  await assert.rejects(pruneCacheKeys(root, '../escape', 2), /not a cache key/);
  await assert.rejects(pruneCacheKeys(root, key(1), 0), /at least 1/);
  assert.ok(existsSync(join(root, key(1))));
});
