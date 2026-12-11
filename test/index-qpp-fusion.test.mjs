import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { readGraph } from '../src/index/graph-read.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { computeQppMetrics, fuseQppChannels } from '../src/index/qpp.mjs';
import { fuseCalibratedChannels } from '../src/index/calibrate.mjs';
import { CHANNEL_FAMILIES } from '../src/index/cord-calibrate.mjs';
import { reindex } from '../src/index/store.mjs';
import { ensureGit, tempDir } from './fixture.mjs';

test('QPP attenuates flat noisy channels and boosts sharp channels (zero Fusion Tax)', () => {
  const sharp = [
    { path: 'src/target.mjs', score: 12.0 },
    { path: 'src/other-1.mjs', score: 2.0 },
    { path: 'src/other-2.mjs', score: 1.0 },
    { path: 'src/other-3.mjs', score: 0.5 },
    { path: 'src/other-4.mjs', score: 0.4 },
    { path: 'src/other-5.mjs', score: 0.3 },
  ];
  const noisyA = Array.from({ length: 15 }, (_, i) => ({
    path: i === 0 ? 'src/distractor.mjs' : `src/noise-a-${i}.mjs`,
    score: 1.0 - i * 0.002,
  }));
  const noisyB = Array.from({ length: 15 }, (_, i) => ({
    path: i === 0 ? 'src/distractor.mjs' : `src/noise-b-${i}.mjs`,
    score: 1.0 - i * 0.003,
  }));

  const sharpMetrics = computeQppMetrics(sharp, 1.0);
  const noisyMetrics = computeQppMetrics(noisyA, 1.0);
  assert.ok(sharpMetrics.phi > 1.2);
  assert.equal(noisyMetrics.phi, 0.25);

  const fused = fuseQppChannels([
    { id: 'bm25f', weight: 1.0, items: sharp },
    { id: 'noisy_a', weight: 1.0, items: noisyA },
    { id: 'noisy_b', weight: 1.0, items: noisyB },
  ]);
  assert.equal(fused.ranked[0].path, 'src/target.mjs');
  assert.equal(fused.qpp.noisy_a.effectiveWeight, 0.25);
  assert.ok(fused.qpp.bm25f.effectiveWeight > 1.2);
});

test('QPP CombMNZ rewards agreement across confident channels and stays permutation-invariant', () => {
  const chan1 = [
    { path: 'src/only-one.mjs', score: 10.0 },
    { path: 'src/shared.mjs', score: 9.8 },
    { path: 'src/tail-1.mjs', score: 0.5 },
    { path: 'src/tail-2.mjs', score: 0.4 },
    { path: 'src/tail-3.mjs', score: 0.3 },
  ];
  const chan2 = [
    { path: 'src/shared.mjs', score: 10.0 },
    { path: 'src/second.mjs', score: 1.5 },
    { path: 'src/tail-4.mjs', score: 0.5 },
    { path: 'src/tail-5.mjs', score: 0.4 },
    { path: 'src/tail-6.mjs', score: 0.3 },
  ];
  const a = fuseQppChannels([
    { id: 'c1', weight: 1.0, items: chan1 },
    { id: 'c2', weight: 1.0, items: chan2 },
  ]);
  const b = fuseQppChannels([
    { id: 'c2', weight: 1.0, items: chan2 },
    { id: 'c1', weight: 1.0, items: chan1 },
  ]);
  assert.equal(a.ranked[0].path, 'src/shared.mjs');
  assert.deepEqual(a.ranked, b.ranked);
});

test('rankMapV2 emits QPP channel diagnostics in --explain when qppFusion is enabled', async () => {
  const root = await tempDir('index-qpp-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'retry.mjs'), 'export function retryBackoff(attempt) { return attempt * 100; }\n');
  await writeFile(join(root, 'src', 'metrics.mjs'), 'export function recordMetric(name) { return name; }\n');
  await ensureGit(root);
  await reindex(root);
  const graph = await readGraph(root);

  const res = await rankMapV2(root, graph, 'retry backoff', { qppFusion: true, explain: true });
  assert.equal(res.ranked[0].path, 'src/retry.mjs');
  assert.ok(res.qpp?.bm25f);
  for (const meta of Object.values(res.qpp)) {
    assert.ok(typeof meta.baseWeight === 'number');
    assert.ok(typeof meta.nqc === 'number');
    assert.ok(typeof meta.topGap === 'number');
    assert.ok(typeof meta.effectiveWeight === 'number');
  }
  const ev = res.evidence.find((row) => row.path === 'src/retry.mjs');
  assert.ok(ev?.channels.bm25f?.qpp);
});

const sharpList = (top, ids) => [top, ...ids].map((path, i) => ({ path, score: 12 / (i + 1) ** 2 }));
const historyLists = () => ['commit_ir', 'commit_walk', 'translation'].map((id) => ({
  id, weight: 1, items: sharpList('src/distractor.mjs', [`src/${id}-1.mjs`, `src/${id}-2.mjs`, `src/${id}-3.mjs`, `src/${id}-4.mjs`]),
}));
const leaderList = { id: 'bm25f', weight: 2.35, items: sharpList('src/leader.mjs', ['src/l1.mjs', 'src/l2.mjs', 'src/l3.mjs', 'src/l4.mjs']) };

test('family pooling keeps three correlated history lists from outvoting a lexical leader', () => {
  const lists = [leaderList, ...historyLists()];
  assert.equal(fuseQppChannels(lists).ranked[0].path, 'src/distractor.mjs');
  const pooled = fuseQppChannels(lists, { families: CHANNEL_FAMILIES });
  assert.equal(pooled.ranked[0].path, 'src/leader.mjs');
  assert.deepEqual(Object.keys(pooled.qpp).sort(), ['bm25f', 'commit_ir', 'commit_walk', 'translation']);
});

test('family pooling counts a family once and damps its secondary lists', () => {
  const [one] = historyLists();
  const single = fuseQppChannels([one], { families: CHANNEL_FAMILIES }).ranked[0].rank;
  const triple = fuseQppChannels(historyLists(), { families: CHANNEL_FAMILIES }).ranked[0].rank;
  const unpooled = fuseQppChannels(historyLists()).ranked[0].rank;
  assert.ok(triple > single && triple < 2.5 * single);
  assert.ok(unpooled > 2.5 * single);
});

test('family pooling over lists that share no family equals the unpooled fusion in order', () => {
  const lists = [leaderList, { id: 'directional', weight: 0.9, maxPhi: 1.0, items: sharpList('src/other.mjs', ['src/l1.mjs', 'src/l2.mjs']) }];
  const plain = fuseQppChannels(lists).ranked;
  const pooled = fuseQppChannels(lists, { families: CHANNEL_FAMILIES }).ranked;
  assert.deepEqual(pooled.map((r) => r.path), plain.map((r) => r.path));
  assert.deepEqual(pooled.map((r) => r.rank), plain.map((r) => r.rank));
});

test('an adopted calibration blends a family-pooled baseline when given the family table', () => {
  // No fitted channels: the calibrated order is the blended QPP baseline alone.
  const model = { curves: {}, channels: [], baseRate: 0.05 };
  const lists = [leaderList, ...historyLists()];
  assert.equal(fuseCalibratedChannels(lists, model, { adopted: true }).ranked[0].path, 'src/distractor.mjs');
  const pooled = fuseCalibratedChannels(lists, model, { adopted: true, families: CHANNEL_FAMILIES });
  assert.equal(pooled.ranked[0].path, 'src/leader.mjs');
});

test('family pooling reports every channel share damped as pooled, adding up to the rank', () => {
  const pooled = fuseQppChannels([leaderList, ...historyLists()], { families: CHANNEL_FAMILIES });
  for (const { path, rank } of pooled.ranked) {
    const total = Object.values(pooled.contribs.get(path)).reduce((sum, v) => sum + v, 0);
    assert.ok(Math.abs(total - rank) < 1e-5, `${path}: ${total} vs ${rank}`);
  }
  // Three equal history lists rank the distractor first: the first keeps its share, the rest are halved.
  const shares = pooled.contribs.get('src/distractor.mjs');
  assert.ok(Math.abs(shares.commit_ir - 2 * shares.commit_walk) < 1e-5);
  assert.equal(shares.commit_walk, shares.translation);
});
