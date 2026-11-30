import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { runCcaeExpansion, selectConsensusAnchors } from '../src/index/ccae.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

test('selectConsensusAnchors finds cross-family agreement and vocab-gap fallback seeds', () => {
  const { anchors, mode } = selectConsensusAnchors({
    bm25fHits: [{ path: 'src/a.mjs', score: 0.9 }, { path: 'src/b.mjs', score: 0.8 }],
    commitWalkHits: [{ path: 'src/b.mjs', score: 0.5 }, { path: 'src/c.mjs', score: 0.4 }],
    codeLsaHits: [{ path: 'src/b.mjs', score: 0.6 }, { path: 'src/a.mjs', score: 0.5 }],
  });
  assert.equal(mode, 'consensus');
  assert.equal(anchors[0], 'src/b.mjs');
  assert.ok(anchors.includes('src/a.mjs'));

  const gap = selectConsensusAnchors({
    bm25fHits: [],
    commitWalkHits: [{ path: 'src/target.mjs', score: 0.7 }],
    codeLsaHits: [{ path: 'src/target.mjs', score: 0.8 }, { path: 'src/helper.mjs', score: 0.4 }],
    top1Margin: 0,
  });
  assert.equal(gap.mode, 'vocab-gap-seed');
  assert.equal(gap.anchors[0], 'src/target.mjs');
});

test('CCAE lifts zero-lexical-overlap vocabulary-gap target via non-lexical anchor terms', async () => {
  const allFtsRows = [
    {
      ref: 'src/throttler.mjs',
      path_tokens: 'src throttler mjs',
      symbol_names: 'tokenBucketQuota refillBucket',
      qual_names: 'src throttler tokenBucketQuota',
      signatures: 'tokenBucketQuota(rate)',
      headings: '',
      body: 'token bucket refill rate quota window',
      invocations: '',
      string_literals: '',
    },
    {
      ref: 'src/enforcer.mjs',
      path_tokens: 'src enforcer mjs',
      symbol_names: 'applyBurstQuota',
      qual_names: 'src enforcer applyBurstQuota',
      signatures: 'applyBurstQuota(bucket)',
      headings: '',
      body: 'refill tokenBucketQuota burst limit',
      invocations: '',
      string_literals: '',
    },
    ...Array.from({ length: 16 }, (_, i) => ({
      ref: `src/noise${i}.mjs`,
      path_tokens: `src noise${i} mjs`,
      symbol_names: `noiseFn${i}`,
      qual_names: `src noise${i} noiseFn${i}`,
      signatures: '',
      headings: '',
      body: `unrelated module ${i} handler`,
      invocations: '',
      string_literals: '',
    })),
  ];

  const ccae = await runCcaeExpansion(null, 'prevent sudden spike flooding', {
    bm25fHits: [],
    commitWalkHits: [{ path: 'src/throttler.mjs', score: 0.8 }],
    codeLsaHits: [{ path: 'src/throttler.mjs', score: 0.7 }],
    allFtsRows,
    native: false,
  });
  assert.ok(ccae.ccaeAnchors.includes('src/throttler.mjs'));
  assert.ok(ccae.ccaeTerms.includes('quota'));
  assert.ok(ccae.hits.some((h) => h.path === 'src/enforcer.mjs'), 'expected CCAE to pull src/enforcer.mjs via shared anchor symbol');
});

test('CCAE zero-drift test leaves confident rank-1 untouched and emits explain metadata', async () => {
  const root = await tempDir('ccae-zero-drift-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'exact.mjs'), 'export function exactInvoiceVerify(x) { return x * 2; }\n');
  await writeFile(join(root, 'src', 'other.mjs'), 'export function otherWork(y) { return y + 1; }\n');
  await ensureGit(root);
  await writeFile(join(root, 'src', 'other.mjs'), 'export function otherWork(y) { return y + 2; }\n');
  await git(['commit', '-am', 'otherWork cleanup'], { cwd: root });
  await reindex(root, { fielded: true });

  const ccaeSkip = await runCcaeExpansion(root, 'exactInvoiceVerify', {
    bm25fHits: [{ path: 'src/exact.mjs', score: 5.0 }, { path: 'src/other.mjs', score: 0.2 }],
    commitWalkHits: [{ path: 'src/other.mjs', score: 0.5 }],
  });
  assert.equal(ccaeSkip.hits.length, 0);
  assert.ok(ccaeSkip.weight <= 0.06);

  const live = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const preloadedBundle = await searchFtsBm25FBundle(root, 'exactInvoiceVerify');
  const res = await rankMapV2(root, live, 'exactInvoiceVerify', {
    preloadedBundle,
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    retrieval: 'v5',
    explain: true,
  });
  assert.equal(res.ranked[0].path, 'src/exact.mjs');
  assert.ok(Array.isArray(res.feedback.ccaeAnchors));
  assert.ok(Array.isArray(res.feedback.ccaeTerms));
});
