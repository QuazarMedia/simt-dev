import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { runCcaeExpansion, runCcaeExpansionSync, selectConsensusAnchors } from '../src/index/ccae.mjs';
import { buildV4ChannelRegistry } from '../src/index/channels.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { V5_DEFAULT_LEVERS } from '../src/index/retrieval-mode.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { reverseFtsRowOrder } from './fts-rowid-order.mjs';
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
  assert.deepEqual(gap.anchors, ['src/target.mjs']);

  const unsupported = runCcaeExpansionSync('prevent burst spike', {
    commitWalkHits: [{ path: 'src/incident.mjs', score: 1 }],
    commitIrHits: [{ path: 'src/incident.mjs', score: 1 }],
    allFtsRows: [{ ref: 'src/incident.mjs', symbol_names: 'unrelatedIncident' }],
  });
  assert.equal(unsupported.blocked, 'no-cross-family-anchor');
  assert.deepEqual(unsupported.hits, []);
  assert.equal(unsupported.weight, 0);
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
  assert.equal(ccae.weight, 0.5);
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
    levers: [...V5_DEFAULT_LEVERS, 'ccae'],
    explain: true,
  });
  assert.equal(res.ranked[0].path, 'src/exact.mjs');
  assert.ok(Array.isArray(res.feedback.ccaeAnchors));
  assert.ok(Array.isArray(res.feedback.ccaeTerms));
});

test('CCAE enforces multi-anchor support>=2, meta-doc exclusion, monotonic 1-cLex channel weight, and directLex/scope suppression', async () => {
  const rows = [
    {
      ref: 'docs/plans/0001-plan.md',
      path_tokens: 'docs plans 0001 plan md',
      symbol_names: 'planToken sharedToken',
      qual_names: '',
      headings: 'planToken sharedToken',
      body: 'planToken sharedToken',
      invocations: '',
      string_literals: '',
    },
    {
      ref: 'src/a.mjs',
      path_tokens: 'src a mjs',
      symbol_names: 'sharedQuota uniqueFromA',
      qual_names: '',
      headings: '',
      body: 'sharedQuota uniqueFromA',
      invocations: '',
      string_literals: '',
    },
    {
      ref: 'src/b.mjs',
      path_tokens: 'src b mjs',
      symbol_names: 'sharedQuota uniqueFromB',
      qual_names: '',
      headings: '',
      body: 'sharedQuota uniqueFromB',
      invocations: '',
      string_literals: '',
    },
    {
      ref: 'src/target.mjs',
      path_tokens: 'src target mjs',
      symbol_names: 'applySharedQuota',
      qual_names: '',
      headings: '',
      body: 'sharedQuota handler',
      invocations: '',
      string_literals: '',
    },
  ];

  // 1. Meta-doc anchors excluded for code intent, retained for docs intent
  const metaCode = selectConsensusAnchors({
    bm25fHits: [{ path: 'docs/plans/0001-plan.md', score: 1.0 }],
    commitWalkHits: [{ path: 'docs/plans/0001-plan.md', score: 0.9 }],
    intent: 'bugfix',
  });
  assert.equal(metaCode.anchors.includes('docs/plans/0001-plan.md'), false);
  const metaDocs = selectConsensusAnchors({
    bm25fHits: [{ path: 'docs/plans/0001-plan.md', score: 1.0 }],
    commitWalkHits: [{ path: 'docs/plans/0001-plan.md', score: 0.9 }],
    intent: 'docs',
  });
  assert.equal(metaDocs.anchors.includes('docs/plans/0001-plan.md'), true);

  // 2. Multi-anchor requires support >= 2 (uniqueFromA/uniqueFromB filtered out, sharedQuota kept)
  const lowMargin = runCcaeExpansionSync('prevent burst spike', {
    bm25fHits: [{ path: 'src/a.mjs', score: 1.0 }, { path: 'src/b.mjs', score: 0.98 }],
    commitWalkHits: [{ path: 'src/a.mjs', score: 0.8 }, { path: 'src/b.mjs', score: 0.7 }],
    codeLsaHits: [{ path: 'src/a.mjs', score: 0.7 }, { path: 'src/b.mjs', score: 0.6 }],
    allFtsRows: rows,
  });
  assert.ok(lowMargin.ccaeAnchors.length >= 2);
  assert.ok(lowMargin.ccaeTerms.includes('sharedquota'));
  assert.equal(lowMargin.ccaeTerms.includes('uniquefroma'), false);
  assert.equal(lowMargin.ccaeTerms.includes('uniquefromb'), false);

  // 3. Monotonic weight scaling with 1 - cLex and propagation into channels.mjs
  const midMargin = runCcaeExpansionSync('prevent burst spike', {
    bm25fHits: [{ path: 'src/a.mjs', score: 1.0 }, { path: 'src/b.mjs', score: 0.85 }],
    commitWalkHits: [{ path: 'src/a.mjs', score: 0.8 }, { path: 'src/b.mjs', score: 0.7 }],
    codeLsaHits: [{ path: 'src/a.mjs', score: 0.7 }, { path: 'src/b.mjs', score: 0.6 }],
    allFtsRows: rows,
  });
  assert.ok(lowMargin.weight > midMargin.weight);
  assert.ok(midMargin.weight > 0);
  // Hit scores are unscaled raw BM25F scores; channels.mjs scales the channel weight instead
  assert.equal(lowMargin.hits[0].score, midMargin.hits[0].score);

  const registry = buildV4ChannelRegistry();
  const evalBase = {
    tier1: [],
    tier2: [],
    exact: [],
    effectiveLexical: [],
    stems: [],
    fileGraph: { resolver: [], pagerank: [] },
    directional: false,
    directionalHits: [],
    commitHits: [],
    commitWalkHits: [],
    translationHits: [],
    codeLsaHits: [],
    couplingHits: [],
    embeddingHits: [],
    paths: new Set(['src/a.mjs', 'src/b.mjs', 'src/target.mjs']),
  };
  const evalLow = await registry.evaluate({ ...evalBase, ccaeHits: lowMargin.hits, ccaeWeight: lowMargin.weight });
  const evalMid = await registry.evaluate({ ...evalBase, ccaeHits: midMargin.hits, ccaeWeight: midMargin.weight });
  const ccaeChanLow = evalLow.lists.find((l) => l.id === 'ccae');
  const ccaeChanMid = evalMid.lists.find((l) => l.id === 'ccae');
  assert.ok(ccaeChanLow && ccaeChanMid);
  assert.ok(Math.abs(ccaeChanLow.weight - 0.70 * lowMargin.weight) < 1e-6);
  assert.ok(ccaeChanLow.weight > ccaeChanMid.weight);

  // 4. Suppression on directLexMatch, hasScope, or top1Margin >= 0.25
  const suppressedLex = runCcaeExpansionSync('prevent burst spike', {
    bm25fHits: [{ path: 'src/a.mjs', score: 1.0 }, { path: 'src/b.mjs', score: 0.98 }],
    commitWalkHits: [{ path: 'src/a.mjs', score: 0.8 }, { path: 'src/b.mjs', score: 0.7 }],
    allFtsRows: rows,
    directLexMatch: true,
  });
  assert.equal(suppressedLex.hits.length, 0);
  assert.equal(suppressedLex.weight, 0);

  const suppressedScope = runCcaeExpansionSync('fix(rate): prevent burst spike', {
    bm25fHits: [{ path: 'src/a.mjs', score: 1.0 }, { path: 'src/b.mjs', score: 0.98 }],
    commitWalkHits: [{ path: 'src/a.mjs', score: 0.8 }, { path: 'src/b.mjs', score: 0.7 }],
    allFtsRows: rows,
    hasScope: true,
  });
  assert.equal(suppressedScope.hits.length, 0);
  assert.equal(suppressedScope.weight, 0);

  const suppressedMargin = runCcaeExpansionSync('prevent burst spike', {
    bm25fHits: [{ path: 'src/a.mjs', score: 1.0 }, { path: 'src/b.mjs', score: 0.70 }],
    commitWalkHits: [{ path: 'src/a.mjs', score: 0.8 }, { path: 'src/b.mjs', score: 0.7 }],
    allFtsRows: rows,
  });
  assert.equal(suppressedMargin.hits.length, 0);
  assert.equal(suppressedMargin.weight, 0);
});

test('CCAE reads the margin it is given instead of re-deriving one from its own list', () => {
  const hits = [{ path: 'src/a.mjs', score: 1.0 }, { path: 'src/b.mjs', score: 0.98 }];
  const derived = runCcaeExpansionSync('prevent burst spike', { bm25fHits: hits });
  const shared = runCcaeExpansionSync('prevent burst spike', { bm25fHits: hits, top1Margin: 0.9 });
  assert.notEqual(derived.blocked, 'lexical-margin');
  assert.equal(shared.blocked, 'lexical-margin');
  assert.equal(shared.cLex, 1);
});

test('CCAE candidate probe returns the same hits whatever order the store holds tied rows in', async () => {
  const groups = ['quotaa', 'quotab', 'quotac', 'quotad'];
  const root = await tempDir('ccae-rowid-order-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'anchor.mjs'), groups.map((g, i) => `export const ${g} = ${i};\n`).join(''));
  for (const [g, word] of groups.entries()) {
    for (let i = 0; i < 60; i += 1) {
      await writeFile(join(root, 'src', `${String.fromCharCode(98 + g)}${String(i).padStart(3, '0')}.mjs`), `// ${word}\nexport const a = 1;\n`);
    }
  }
  // Rare-term df must stay under the 15% cutoff, so the corpus needs filler beyond the tied candidates candidates.
  for (let i = 0; i < 300; i += 1) {
    await writeFile(join(root, 'src', `z${String(i).padStart(3, '0')}.mjs`), `// filler${i}\nexport const a = 1;\n`);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const run = () => runCcaeExpansion(root, 'prevent sudden spike flooding', {
    commitWalkHits: [{ path: 'src/anchor.mjs', score: 0.8 }],
    codeLsaHits: [{ path: 'src/anchor.mjs', score: 0.7 }],
  });
  const before = await run();
  assert.ok(before.ccaeTerms.length > 0, 'fixture must reach the candidate probe');
  assert.ok(before.hits.length > 0, 'fixture must produce candidate hits');
  reverseFtsRowOrder(root);
  assert.deepEqual(await run(), before);
});
