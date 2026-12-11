import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DENSE_BASE_WEIGHT, DENSE_CONFIDENCE_A, DENSE_CONFIDENCE_B, DENSE_FUSED_LIMIT, DENSE_LEXICAL_BACKOFF,
  DENSE_TOP1_CONFIDENCE, buildV4ChannelRegistry, denseConfidence, guardDenseTop1,
} from '../src/index/channels.mjs';
import { PHASE_MAX_PHI, fusePhaseChannels } from '../src/index/phase-fusion.mjs';
import { computeQppMetrics, fuseQppChannels } from '../src/index/qpp.mjs';
import { rankByCosine } from '../src/index/vectors.mjs';

const withStats = (hits, sigma) => Object.defineProperty(hits, 'stats', { value: { sigma } });
const cosHits = (scores, sigma) => withStats(scores.map((score, i) => ({ path: `src/d${i}.mjs`, score })), sigma);

// A bm25f lead 'lead' that a disagreeing dense channel ranks 'rival' over.
function fixture(denseScores, sigma) {
  const bm25f = [{ path: 'src/lead.mjs', score: 10 }, { path: 'src/rival.mjs', score: 9.5 },
    ...Array.from({ length: 8 }, (_, i) => ({ path: `src/b${i}.mjs`, score: 3 - i * 0.2 }))];
  const stems = [{ path: 'src/lead.mjs', score: 4 }, { path: 'src/rival.mjs', score: 3.9 }];
  const dense = denseScores.map((score, i) => ({ path: i === 0 ? 'src/rival.mjs' : `src/d${i}.mjs`, score }));
  return { bm25f, stems, dense: withStats(dense, sigma) };
}

async function listsFor({ bm25f, stems, dense }, extra = {}) {
  const ctx = {
    exactAnchor: false, top1Margin: 0.12, hasScope: false, tier1: [], tier2: [], effectiveLexical: bm25f, stems,
    fileGraph: { resolver: [], pagerank: [] }, directionalHits: [], commitHits: [], couplingHits: [],
    embeddingHits: dense, embeddingConfidence: denseConfidence(dense), ...extra,
  };
  return buildV4ChannelRegistry().evaluate(ctx);
}

const topOf = (fuse, lists) => fuse(lists).ranked[0].path;
const v4 = (lists) => fuseQppChannels(lists);
const v5 = (lists) => fusePhaseChannels(lists);

const FLAT = [0.52, 0.51, 0.51, 0.50, 0.50, 0.50, 0.49, 0.49, 0.49, 0.48];
const PEAKED = [0.85, 0.3, 0.29, 0.28, 0.27, 0.26, 0.25, 0.25, 0.24, 0.24];

describe('dense confidence from the cosine gap', () => {
  it('dev:ADR-304 pins the fitted constants', () => {
    assert.deepEqual(
      [DENSE_CONFIDENCE_A, DENSE_CONFIDENCE_B, DENSE_TOP1_CONFIDENCE, DENSE_BASE_WEIGHT, DENSE_LEXICAL_BACKOFF, DENSE_FUSED_LIMIT, PHASE_MAX_PHI.embedding],
      [2.0, 3.0, 0.6, 1.5, 0.4, 20, 1.0],
    );
  });

  it('is 0 for a flat curve and 1 for a clearly peaked one', () => {
    assert.equal(denseConfidence(cosHits(FLAT, 0.08)), 0);
    assert.equal(denseConfidence(cosHits(PEAKED, 0.08)), 1);
  });

  it('is 0 without scan statistics or a gap to read', () => {
    assert.equal(denseConfidence(PEAKED.map((score, i) => ({ path: `p${i}`, score }))), 0);
    assert.equal(denseConfidence(cosHits([0.9], 0.1)), 0);
    assert.equal(denseConfidence(cosHits(PEAKED, 0)), 0);
    assert.equal(denseConfidence([]), 0);
  });

  it('takes sigma over every scanned cosine, not only the accepted ones', () => {
    const rows = [[1, 0], [0.9, 0.1], [0, 1], [-1, 0], [0.5, 0.5]].map((vec, i) => ({ path: `f${i}.mjs`, vec, dims: 2, encoder: null }));
    const hits = rankByCosine(rows, [1, 0], { accept: (path) => path !== 'f3.mjs' });
    assert.equal(hits.stats.scanned, 5);
    const cosines = [1, 0.9939, 0, -1, 0.7071];
    const mean = cosines.reduce((a, b) => a + b, 0) / 5;
    const sigma = Math.sqrt(cosines.reduce((a, b) => a + (b - mean) ** 2, 0) / 5);
    assert.ok(Math.abs(hits.stats.sigma - sigma) < 1e-3);
  });
});

describe('a low-confidence dense channel cannot overturn a bm25f and stem lead', () => {
  it('holds under v4 and v5 fusion on a flat curve, where an unweighted dense list flips it', async () => {
    const f = fixture(FLAT, 0.08);
    const { lists } = await listsFor(f);
    assert.ok(!lists.some(({ id }) => id === 'embedding'));
    const legacy = [...lists, { id: 'embedding', weight: 1.5, items: f.dense }];
    for (const fuse of [v4, v5]) {
      assert.equal(topOf(fuse, lists), 'src/lead.mjs');
      assert.equal(topOf(fuse, legacy), 'src/rival.mjs');
    }
  });

  it('holds under v4 and v5 fusion on a low-confidence peaked curve', async () => {
    const f = fixture([0.85, 0.3, 0.29, 0.28, 0.27, 0.26, 0.25, 0.25, 0.24, 0.24], 0.6);
    assert.equal(denseConfidence(f.dense), 0);
    const { lists } = await listsFor(f);
    for (const fuse of [v4, v5]) assert.equal(topOf(fuse, lists), 'src/lead.mjs');
  });

  it('lets a confident peaked curve move the lead when the lexical margin is thin', async () => {
    const f = fixture(PEAKED, 0.08);
    const { lists } = await listsFor(f);
    const dense = lists.find(({ id }) => id === 'embedding');
    assert.ok(dense.weight > 1);
    for (const fuse of [v4, v5]) assert.equal(topOf(fuse, lists), 'src/rival.mjs');
  });

  it('backs the dense weight off when the lexical lead is confident', async () => {
    const f = fixture(PEAKED, 0.08);
    const open = (await listsFor(f)).lists.find(({ id }) => id === 'embedding').weight;
    const confident = (await listsFor(f, { top1Margin: 0.5 })).lists.find(({ id }) => id === 'embedding').weight;
    assert.ok(confident < open * 0.5);
  });
});

describe('dense phi carries no floor and a ceiling of 1', () => {
  const flat = Array.from({ length: 12 }, (_, i) => ({ path: `p${i}`, score: 0.5 - i * 0.001 }));

  it('computeQppMetrics honours a zero floor', () => {
    assert.equal(computeQppMetrics(flat, 1).phi, 0.25);
    assert.ok(computeQppMetrics(flat, 1, { minPhi: 0 }).phi < 0.1);
  });

  it('both fusers read minPhi from the list and cap embedding at 1', () => {
    const sharp = Array.from({ length: 12 }, (_, i) => ({ path: `p${i}`, score: i === 0 ? 5 : 0.2 }));
    const lists = (items) => [{ id: 'embedding', weight: 1, minPhi: 0, items }];
    assert.ok(fuseQppChannels(lists(flat)).qpp.embedding.phi < 0.1);
    assert.ok(fusePhaseChannels(lists(flat)).qpp.embedding.phi < 0.1);
    assert.equal(fusePhaseChannels(lists(sharp)).qpp.embedding.phi, 1);
    assert.equal(fusePhaseChannels([{ id: 'embedding', weight: 1, items: flat }]).qpp.embedding.phi, 0.25);
  });
});

describe('counterfactual top-1 guard', () => {
  const rows = (...paths) => paths.map((path) => ({ path }));

  it('keeps the sparse top-1 when dense is not confident', () => {
    const guarded = guardDenseTop1(rows('b', 'a', 'c'), rows('a', 'b', 'c'), DENSE_TOP1_CONFIDENCE - 0.01);
    assert.deepEqual(guarded.map(({ path }) => path), ['a', 'b', 'c']);
  });

  it('lets a confident dense channel change the top-1', () => {
    const fused = rows('b', 'a', 'c');
    assert.equal(guardDenseTop1(fused, rows('a', 'b', 'c'), DENSE_TOP1_CONFIDENCE), fused);
  });

  it('leaves an agreeing ranking alone', () => {
    const fused = rows('a', 'b');
    assert.equal(guardDenseTop1(fused, rows('a', 'c'), 0), fused);
  });
});

describe('dense ranks beyond the fused limit feed only the stage-1 pool', () => {
  it('lists twenty hits and pools all of them', async () => {
    const f = fixture(Array.from({ length: 80 }, (_, i) => 0.9 - i * 0.01), 0.02);
    const { lists, stage1Pool } = await listsFor(f);
    assert.equal(lists.find(({ id }) => id === 'embedding').items.length, DENSE_FUSED_LIMIT);
    assert.ok(stage1Pool.has('src/d79.mjs'));
  });

  it('keeps every hit for a caller that measured no confidence', async () => {
    const f = fixture(Array.from({ length: 80 }, (_, i) => 0.9 - i * 0.01), 0.02);
    const { lists } = await listsFor(f, { embeddingConfidence: undefined });
    const dense = lists.find(({ id }) => id === 'embedding');
    assert.equal(dense.items.length, 80);
    assert.equal(dense.weight, 1.5);
  });
});
