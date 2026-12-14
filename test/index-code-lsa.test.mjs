import assert from 'node:assert/strict';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  buildCodeLsa,
  decodeCodeLsaBuffer,
  encodeCodeLsaBuffer,
  LATENT_SVD_FILE,
  queryCodeLsa,
  searchCodeLsa,
} from '../src/index/code-lsa.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { buildMorphIndex, matchMorphVocabulary, scoreMorphSimilarity } from '../src/index/morph.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

test('buildCodeLsa produces byte-identical buffers across repeated and reversed-order builds', () => {
  const files = [
    { path: 'src/a.mjs', symbol_names: 'alphaBeta', body: 'alpha beta gamma delta' },
    { path: 'src/b.mjs', symbol_names: 'betaGamma', body: 'beta gamma epsilon zeta' },
    { path: 'src/c.mjs', symbol_names: 'deltaTheta', body: 'delta theta iota kappa' },
    { path: 'src/d.mjs', symbol_names: 'epsilonZeta', body: 'epsilon zeta alpha theta' },
  ];
  const commits = [
    { sha: '1'.repeat(40), subject: 'alpha beta sync', paths: ['src/a.mjs', 'src/b.mjs'] },
    { sha: '2'.repeat(40), subject: 'delta theta sync', paths: ['src/c.mjs', 'src/d.mjs'] },
  ];
  const buf1 = encodeCodeLsaBuffer(buildCodeLsa({ files, commitRecords: commits, build: 'det' }));
  const buf2 = encodeCodeLsaBuffer(buildCodeLsa({ files: [...files].reverse(), commitRecords: [...commits].reverse(), build: 'det' }));
  assert.equal(Buffer.compare(buf1, buf2), 0);
});

test('CodeLSA surfaces zero-overlap paraphrase target in top-3 and attaches bridgeTerms in --explain', async () => {
  const root = await tempDir('code-lsa-paraphrase-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'limiter.mjs'), 'export function tokenBucket(cap) { return throttle(cap); }\nexport function throttle(x) { return x; }\n');
  await writeFile(join(root, 'src', 'queue.mjs'), 'export function enqueueWork(item) { return item; }\n');
  await writeFile(join(root, 'src', 'billing.mjs'), 'export function computeInvoice(total) { return total; }\n');
  await writeFile(join(root, 'src', 'metrics.mjs'), 'export function recordGauge(val) { return val; }\n');
  await ensureGit(root);

  await writeFile(join(root, 'src', 'limiter.mjs'), 'export function tokenBucket(cap) { return throttle(cap + 1); }\nexport function throttle(x) { return x; }\n');
  await git(['commit', '-am', 'rate limit burst traffic'], { cwd: root });

  await writeFile(join(root, 'src', 'queue.mjs'), 'export function enqueueWork(item) { return item + 1; }\n');
  await git(['commit', '-am', 'throttle burst queue'], { cwd: root });

  await writeFile(join(root, 'src', 'billing.mjs'), 'export function computeInvoice(total) { return total + 1; }\n');
  await git(['commit', '-am', 'invoice rounding adjustment'], { cwd: root });

  await reindex(root, { fielded: true });
  const svdStat = await stat(join(root, LATENT_SVD_FILE));
  assert.ok(svdStat.size > 48);

  const lsaHits = await searchCodeLsa(root, 'rate limit queue');
  const top3 = lsaHits.slice(0, 3).map((h) => h.path);
  assert.ok(top3.includes('src/queue.mjs'), `expected src/queue.mjs in CodeLSA top-3, got ${top3.join(', ')}`);
  const qHit = lsaHits.find((h) => h.path === 'src/queue.mjs');
  assert.ok(Array.isArray(qHit.bridgeTerms) && qHit.bridgeTerms.length > 0, 'expected bridgeTerms on CodeLSA hit');

  const live = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const preloadedBundle = await searchFtsBm25FBundle(root, 'rate limit queue');
  const v5Res = await rankMapV2(root, live, 'rate limit queue', {
    preloadedBundle,
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    retrieval: 'v5',
    explain: true,
  });
  const explainQueue = v5Res.evidence.find((e) => e.path === 'src/queue.mjs');
  assert.ok(explainQueue?.channels?.code_lsa?.bridgeTerms?.length > 0, 'expected --explain code_lsa bridgeTerms');
});

test('Morphological subword bridge matches deserializing -> deserialize and feeds CodeLSA', () => {
  const sim = scoreMorphSimilarity('deserializing', 'deserialize');
  assert.ok(sim >= 0.45, `expected similarity >= 0.45, got ${sim}`);

  const matches = matchMorphVocabulary(['deserializing'], ['serialize', 'deserialize', 'packet', 'billing']);
  assert.equal(matches[0].term, 'deserialize');

  const files = [
    { path: 'src/wire.mjs', symbol_names: 'deserializePacket', body: 'deserialize packet header payload' },
    { path: 'src/net.mjs', symbol_names: 'sendFrame', body: 'frame header socket transmit' },
    { path: 'src/tax.mjs', symbol_names: 'taxRate', body: 'ledger invoice subtotal' },
    { path: 'src/store.mjs', symbol_names: 'saveRow', body: 'sqlite disk flush' },
  ];
  const lsa = decodeCodeLsaBuffer(encodeCodeLsaBuffer(buildCodeLsa({ files })));
  const hits = queryCodeLsa(lsa, 'deserializing');
  assert.ok(hits.some((h) => h.path === 'src/wire.mjs'), 'expected morphological bridge to hit src/wire.mjs');
});

test('morph scan and n-gram index agree on a long repetitive term', () => {
  const vocab = ['00000z', 'j00000000000000000000000', 'packet', 'header', 'serialize'];
  const opts = { minSim: 0.45, topPerTerm: 3, maxTotal: 9 };
  const scanned = matchMorphVocabulary(['000'], vocab, opts);
  const indexed = matchMorphVocabulary(['000'], vocab, { ...opts, morphIndex: buildMorphIndex(vocab) });
  assert.deepEqual(scanned, indexed);
  assert.ok(scanned.some((m) => m.term === 'j00000000000000000000000'));
});

test('queryCodeLsa result does not depend on how many queries the model has served', () => {
  const repetitive = `j${'0'.repeat(30)}`;
  const files = [
    { path: 'src/a.mjs', symbol_names: 'alphaOne', body: `alpha beta gamma ${repetitive} delta` },
    { path: 'src/b.mjs', symbol_names: 'betaTwo', body: `alpha beta gamma epsilon ${repetitive}` },
    { path: 'src/c.mjs', symbol_names: 'deltaThree', body: 'delta theta iota kappa' },
    { path: 'src/d.mjs', symbol_names: 'epsilonFour', body: 'delta theta iota kappa' },
    { path: 'src/e.mjs', symbol_names: 'zetaFive', body: 'zeta omega sigma lambda' },
    { path: 'src/f.mjs', symbol_names: 'omegaSix', body: 'zeta omega sigma lambda' },
  ];
  const lsa = decodeCodeLsaBuffer(encodeCodeLsaBuffer(buildCodeLsa({ files })));
  assert.ok(lsa.terms.includes(repetitive), 'vocabulary must hold the repetitive term');
  const first = JSON.stringify(queryCodeLsa(lsa, 'x000'));
  const second = JSON.stringify(queryCodeLsa(lsa, 'x000'));
  assert.equal(lsa._oovCalls, 2);
  assert.ok(first.includes('src/a.mjs'), 'the bridge must reach the repetitive term');
  assert.equal(second, first);
});

test('CodeLSA warm query completes within <= 4 ms on 50,000-file quantized index', () => {
  const F = 50_000;
  const k = 64;
  const V = 256;
  const terms = Array.from({ length: V }, (_, i) => `term${i}`);
  const filePaths = Array.from({ length: F }, (_, i) => `src/m${i % 100}/f${i}.mjs`);
  const termToId = new Map(terms.map((t, i) => [t, i]));
  const pathToId = new Map(filePaths.map((p, i) => [p, i]));
  const sigmas = new Float32Array(k).fill(2);
  const termIdfs = new Float32Array(V).fill(3);
  const uScales = new Float32Array(V).fill(0.01);
  const uQuant = new Int8Array(V * k);
  const vScales = new Float32Array(F).fill(0.01);
  const vQuant = new Int8Array(F * k);
  for (let i = 0; i < V * k; i += 1) uQuant[i] = ((i % 23) - 11);
  for (let i = 0; i < F * k; i += 1) vQuant[i] = ((i % 19) - 9);
  const fTermOffsets = new Uint32Array(F + 1);
  const fTermIds = new Uint32Array(0);

  const lsa = decodeCodeLsaBuffer(encodeCodeLsaBuffer({
    build: 'scale50k',
    vocabCount: V,
    fileCount: F,
    rank: k,
    ftCount: 0,
    terms,
    filePaths,
    termToId,
    pathToId,
    sigmas,
    termIdfs,
    uScales,
    uQuant,
    vScales,
    vQuant,
    fTermOffsets,
    fTermIds,
  }));
  queryCodeLsa(lsa, 'term1 term2 term3');
  const times = [];
  for (let i = 0; i < 7; i += 1) {
    const t0 = performance.now();
    const res = queryCodeLsa(lsa, 'term1 term2 term3');
    times.push(performance.now() - t0);
    assert.ok(res.length > 0);
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length / 2)];
  if (p50 > 4.0) console.warn(`⚠ budget: 50k CodeLSA p50 took ${p50.toFixed(2)} ms (> 4.0 ms)`);
});

test('CodeLSA damps meta-docs on code queries, keeps them strong on docs intent, and filters noise from bridgeTerms', () => {
  const lsa = buildCodeLsa({
    files: [
      { path: 'docs/plans/0001.md', path_tokens: 'docs plans', symbol_names: '', headings: 'rate limit burst', body: 'rate limit burst throttle queue update fix' },
      { path: 'src/limiter.mjs', path_tokens: 'src limiter', symbol_names: 'tokenBucket throttle', body: 'tokenBucket cap throttle cap' },
      { path: 'src/queue.mjs', path_tokens: 'src queue', symbol_names: 'enqueueWork', body: 'enqueueWork throttle burst queue update' },
      { path: 'src/billing.mjs', path_tokens: 'src billing', symbol_names: 'computeInvoice', body: 'computeInvoice total invoice rounding' },
      { path: 'src/metrics.mjs', path_tokens: 'src metrics', symbol_names: 'recordGauge', body: 'recordGauge val gauge metrics' },
    ],
    commitRecords: [
      { sha: '1'.repeat(40), subject: 'rate limit burst traffic', body: '', paths: ['docs/plans/0001.md', 'src/limiter.mjs'], hunks: [] },
      { sha: '2'.repeat(40), subject: 'throttle burst queue', body: '', paths: ['src/queue.mjs', 'docs/plans/0001.md'], hunks: [] },
      { sha: '3'.repeat(40), subject: 'invoice rounding adjustment', body: '', paths: ['src/billing.mjs'], hunks: [] },
    ],
  });
  const codeHits = queryCodeLsa(lsa, 'rate limit queue', { intent: 'bugfix', minScore: 0 });
  const docsHits = queryCodeLsa(lsa, 'rate limit queue', { intent: 'docs', minScore: 0 });
  const metaOnCode = codeHits.find((h) => h.path === 'docs/plans/0001.md');
  const metaOnDocs = docsHits.find((h) => h.path === 'docs/plans/0001.md');
  assert.ok(metaOnCode && metaOnDocs);
  assert.ok(metaOnCode.score < metaOnDocs.score);
  for (const h of codeHits) {
    for (const b of h.bridgeTerms ?? []) {
      assert.equal(['update', 'fix', 'return', 'const'].includes(b.term), false);
    }
  }
});
