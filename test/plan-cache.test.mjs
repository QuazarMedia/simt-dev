import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  getPlanCacheStats,
  invalidatePlanCache,
  resetPlanCacheStats,
} from '../src/plan/cache.mjs';
import { loadPlanState, planDone } from '../src/plan/index.mjs';
import { keepTemp } from './fixture.mjs';

async function repo(files) {
  const root = await mkdtemp(join(tmpdir(), 'simt-plan-cache-'));
  keepTemp(root);
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
  return root;
}

test('plan cache hits on unchanged basis and invalidates on tracker, manifest, add/delete, and planDone (PS06)', async () => {
  invalidatePlanCache();
  resetPlanCacheStats();

  const root = await repo({
    'simt.json': JSON.stringify({ id: 'cache-test' }),
    '.simt/docs/plans/0001-one.md': `# One

| ID | Slice | Depends on | State | SHA |
| --- | --- | --- | --- | --- |
| A1 | first | — | Queued | — |
| A2 | second | A1 | Queued | — |
`,
  });

  const first = await loadPlanState(root);
  assert.equal(first.slices.length, 2);
  assert.equal(getPlanCacheStats().misses, 1);
  assert.equal(getPlanCacheStats().hits, 0);

  const second = await loadPlanState(root);
  assert.strictEqual(second, first);
  assert.equal(getPlanCacheStats().hits, 1);

  // Edit tracker file -> invalidates cache.
  await writeFile(
    join(root, '.simt/docs/plans/0001-one.md'),
    `# One

| ID | Slice | Depends on | State | SHA |
| --- | --- | --- | --- | --- |
| A1 | first updated | — | Queued | — |
| A2 | second | A1 | Queued | — |
`,
  );
  const third = await loadPlanState(root);
  assert.notStrictEqual(third, first);
  assert.equal(third.slices[0].title, 'first updated');
  assert.equal(getPlanCacheStats().misses, 2);

  // Add another tracker file -> invalidates cache.
  await writeFile(
    join(root, '.simt/docs/plans/0002-two.md'),
    `# Two

| ID | Slice | Depends on | State |
| --- | --- | --- | --- |
| B1 | added | — | Queued |
| B2 | added 2 | B1 | Queued |
`,
  );
  const fourth = await loadPlanState(root);
  assert.equal(fourth.slices.length, 4);
  assert.equal(getPlanCacheStats().misses, 3);

  // Edit simt.json -> invalidates cache.
  await writeFile(join(root, 'simt.json'), JSON.stringify({ id: 'cache-test', plans: { selection: { strategy: 'critical-path' } } }));
  const fifth = await loadPlanState(root);
  assert.equal(fifth.config.selection.strategy, 'critical-path');
  assert.equal(getPlanCacheStats().misses, 4);

  // planDone --yes writes and invalidates immediately.
  const done = await planDone(root, 'A1', { sha: 'abcdef1', dryRun: false });
  assert.equal(done.changed, true);
  const sixth = await loadPlanState(root);
  assert.equal(sixth.slices.find((s) => s.id === 'A1').state, 'complete');
  assert.equal(getPlanCacheStats().misses, 5);

  // Delete a tracker file -> invalidates cache.
  await rm(join(root, '.simt/docs/plans/0002-two.md'));
  const seventh = await loadPlanState(root);
  assert.equal(seventh.slices.length, 2);
  assert.equal(getPlanCacheStats().misses, 6);
});
