import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  buildHyperGraph,
  decodeHyperCsrBuffer,
  encodeHyperCsrBuffer,
  HYPER_CSR_FILE,
  runHyperCodeWalk,
  searchHyperWalk,
} from '../src/index/hyper-walk.mjs';
import { guardHistoricalHits } from '../src/index/channels.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

test('HyperCodeWalk suppresses 40-commit hub below 2-commit surgical partner', () => {
  const files = ['src/seed.mjs', 'src/target.mjs', 'src/hub.mjs'];
  for (let i = 0; i < 40; i += 1) files.push(`src/other${i}.mjs`);

  const commitRecords = [];
  for (let i = 0; i < 2; i += 1) {
    commitRecords.push({
      sha: `a${String(i).padStart(39, '0')}`,
      age: i + 1,
      paths: ['src/seed.mjs', 'src/target.mjs'],
    });
  }
  for (let i = 0; i < 40; i += 1) {
    commitRecords.push({
      sha: `b${String(i).padStart(39, '0')}`,
      age: i + 3,
      paths: ['src/hub.mjs', `src/other${i}.mjs`, ...(i === 0 ? ['src/seed.mjs'] : [])],
    });
  }

  const graph = buildHyperGraph({ files, commitRecords, build: 'hub-test' });
  const buf = encodeHyperCsrBuffer(graph);
  const decoded = decodeHyperCsrBuffer(buf);
  const hits = runHyperCodeWalk(decoded, {
    seeds: [{ sha: commitRecords[0].sha, score: 5.0 }],
    lexicalSeeds: [{ path: 'src/seed.mjs', score: 1.0 }],
  });

  const targetIdx = hits.findIndex((h) => h.path === 'src/target.mjs');
  const hubIdx = hits.findIndex((h) => h.path === 'src/hub.mjs');
  assert.ok(targetIdx !== -1, 'expected target.mjs in HyperCodeWalk hits');
  assert.ok(hubIdx === -1 || targetIdx < hubIdx, `expected target.mjs (idx ${targetIdx}) above hub.mjs (idx ${hubIdx})`);
});

test('HyperCodeWalk surfaces doc links and repo ADR governance targets with zero lexical overlap', async () => {
  const root = await tempDir('hyper-walk-doc-adr-');
  await mkdir(join(root, 'src', 'payments'), { recursive: true });
  await mkdir(join(root, 'docs', 'guides'), { recursive: true });
  await mkdir(join(root, 'docs', 'decisions'), { recursive: true });

  await writeFile(
    join(root, 'src', 'payments', 'settlement.mjs'),
    'export function settleInvoiceLedger(amount) { return amount * 2; }\n',
  );
  await ensureGit(root);
  await writeFile(
    join(root, 'docs', 'guides', 'treasury-workflow.md'),
    '# Treasury Workflow\n\nSee [settlement](../../src/payments/settlement.mjs) for details.\n',
  );
  await git(['add', 'docs/guides/treasury-workflow.md'], { cwd: root });
  await git(['commit', '-m', 'docs: add treasury workflow guide'], { cwd: root });
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-001-reconciliation-policy.md'),
    [
      '---',
      'simt-affects: [src/payments/settlement.mjs]',
      '---',
      '# ADR-001 — Reconciliation Policy',
      '',
      'Status: Accepted',
      '',
      'All payout batches reconcile asynchronously.',
    ].join('\n') + '\n',
  );
  await git(['add', 'docs/decisions/ADR-001-reconciliation-policy.md'], { cwd: root });
  await git(['commit', '-m', 'docs: record reconciliation ADR'], { cwd: root });
  await reindex(root, { fielded: true });

  const csrStat = await stat(join(root, HYPER_CSR_FILE));
  assert.ok(csrStat.size > 64);

  const hits = await searchHyperWalk(root, 'settleInvoiceLedger', {
    lexicalSeeds: [{ path: 'src/payments/settlement.mjs', score: 1.0 }],
  });
  const docHit = hits.find((h) => h.path === 'docs/guides/treasury-workflow.md');
  const adrHit = hits.find((h) => h.path === 'docs/decisions/ADR-001-reconciliation-policy.md');
  assert.ok(docHit, 'expected markdown doc link target to be reached');
  assert.ok(adrHit, 'expected repository ADR governed target to be reached');
  assert.equal(docHit.witness.steps.some((s) => s.kind === 'doc_link'), true);
  assert.equal(adrHit.witness.steps.some((s) => s.kind === 'doc_link'), true);

  const live = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const preloadedBundle = await searchFtsBm25FBundle(root, 'settleInvoiceLedger');
  const v5Res = await rankMapV2(root, live, 'settleInvoiceLedger', {
    preloadedBundle,
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    retrieval: 'v5',
    explain: true,
  });
  const top10 = v5Res.ranked.slice(0, 10).map((r) => r.path);
  assert.ok(top10.includes('docs/guides/treasury-workflow.md'), `expected doc in top 10: ${top10.join(', ')}`);
  assert.ok(top10.includes('docs/decisions/ADR-001-reconciliation-policy.md'), `expected ADR in top 10: ${top10.join(', ')}`);
});

test('HyperCodeWalk reaches unseen {x} grammar partner with grammar_virtual witness', () => {
  const files = [
    'src/handlers/alpha.mjs',
    'docs/specs/alpha_ref.md',
    'src/handlers/beta.mjs',
    'docs/specs/beta_ref.md',
    'src/handlers/gamma.mjs',
    'docs/specs/gamma_ref.md',
    'src/handlers/bar.mjs',
    'docs/specs/bar_ref.md',
  ];
  const grammarRules = [
    {
      lhs: 'src/handlers/{x}.mjs',
      rhs: 'docs/specs/{x}_ref.md',
      support: 3,
      confidence: 0.9,
      lift: 3.2,
    },
  ];
  const graph = buildHyperGraph({ files, grammarRules, build: 'grammar-test' });
  const decoded = decodeHyperCsrBuffer(encodeHyperCsrBuffer(graph));
  const hits = runHyperCodeWalk(decoded, {
    lexicalSeeds: [{ path: 'src/handlers/bar.mjs', score: 1.0 }],
  });
  const barDoc = hits.find((h) => h.path === 'docs/specs/bar_ref.md');
  assert.ok(barDoc, 'expected unseen template partner docs/specs/bar_ref.md');
  assert.equal(barDoc.witness.steps.some((s) => s.kind === 'grammar_virtual'), true);
});

test('hyper.csr is byte-deterministic and runs <= 3 ms warm p50 at 10k files', async () => {
  const root = await tempDir('hyper-det-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'a.mjs'), 'export function aFn() { return 1; }\n');
  await writeFile(join(root, 'src', 'b.mjs'), 'export function bFn() { return 2; }\n');
  await ensureGit(root);
  await writeFile(join(root, 'src', 'a.mjs'), 'export function aFn() { return 3; }\n');
  await writeFile(join(root, 'src', 'b.mjs'), 'export function bFn() { return 4; }\n');
  await git(['commit', '-am', 'pair update'], { cwd: root });
  await reindex(root, { fielded: true });
  const bufA = await readFile(join(root, HYPER_CSR_FILE));
  await reindex(root, { fielded: true, force: true });
  const bufB = await readFile(join(root, HYPER_CSR_FILE));
  assert.equal(Buffer.compare(bufA, bufB), 0);

  const forward = encodeHyperCsrBuffer(buildHyperGraph({
    filePaths: ['src/a.mjs', 'src/b.mjs', 'docs/a.md'],
    commitRecords: [{ sha: 'a'.repeat(40), age: 1, paths: ['src/b.mjs', 'src/a.mjs'] }],
    docAnchorRefs: [{ src: 'docs/a.md', target: 'src/a.mjs' }],
  }));
  const reversed = encodeHyperCsrBuffer(buildHyperGraph({
    filePaths: ['docs/a.md', 'src/b.mjs', 'src/a.mjs'],
    commitRecords: [{ sha: 'a'.repeat(40), age: 1, paths: ['src/a.mjs', 'src/b.mjs'] }],
    docAnchorRefs: [{ src: 'docs/a.md', target: 'src/a.mjs' }],
  }));
  assert.equal(Buffer.compare(forward, reversed), 0);

  const files = [];
  for (let i = 0; i < 10_000; i += 1) files.push(`src/pkg${i % 100}/file${i}.mjs`);
  const commitRecords = [];
  for (let i = 0; i < 500; i += 1) {
    const base = (i * 19) % 10_000;
    const paths = Array.from({ length: 6 }, (_, j) => files[(base + j) % 10_000]);
    commitRecords.push({ sha: String(i).padStart(40, 'c'), age: i + 1, paths });
  }
  const bigGraph = decodeHyperCsrBuffer(encodeHyperCsrBuffer(buildHyperGraph({ files, commitRecords })));
  const seeds = commitRecords.slice(0, 15).map((c, idx) => ({ sha: c.sha, score: 10 - idx * 0.2 }));
  const lexSeeds = files.slice(0, 8).map((p, idx) => ({ path: p, score: 1 - idx * 0.05 }));
  runHyperCodeWalk(bigGraph, { seeds, lexicalSeeds: lexSeeds });
  const times = [];
  for (let i = 0; i < 7; i += 1) {
    const t0 = performance.now();
    const res = runHyperCodeWalk(bigGraph, { seeds, lexicalSeeds: lexSeeds });
    times.push(performance.now() - t0);
    assert.ok(res.length > 0);
  }
  times.sort((a, b) => a - b);
  const p50 = times[Math.floor(times.length / 2)];
  assert.ok(p50 <= 3.0, `expected 10k HyperCodeWalk p50 <= 3.0 ms, got ${p50.toFixed(2)} ms`);
});

test('HyperCodeWalk never penalizes 1-hop commit match below lexical seed and excludes/damps meta-doc hubs on code queries', () => {
  const hg = buildHyperGraph({
    filePaths: ['src/commit-hit.mjs', 'src/commit-partner.mjs', 'src/lex-hit.mjs', 'src/neighbor.mjs'],
    commitRecords: [
      { sha: 's1', paths: ['src/commit-hit.mjs', 'src/commit-partner.mjs'], hunks: [] },
      { sha: 's2', paths: ['src/lex-hit.mjs', 'src/neighbor.mjs'], hunks: [] },
    ],
  });
  const hits = runHyperCodeWalk(hg, {
    commitSeeds: [{ sha: 's1', score: 1.0 }],
    lexicalSeeds: [{ path: 'src/lex-hit.mjs', score: 1.0 }],
  });
  const cHit = hits.find((h) => h.path === 'src/commit-hit.mjs');
  const lHit = hits.find((h) => h.path === 'src/lex-hit.mjs');
  assert.ok(cHit && lHit);
  assert.ok(cHit.score >= lHit.score, `expected commit seed (${cHit.score}) >= lex seed (${lHit.score})`);

  // docs/plans, docs/reviews, docs/research are excluded from auto-linked doc hubs, and ADR doc_link is 0.05x damped on code intent
  const docHg = buildHyperGraph({
    filePaths: [
      'src/payments/settlement.mjs',
      'src/payments/ledger.mjs',
      'docs/plans/0001-settlement.md',
      'docs/decisions/ADR-001-settlement.md',
    ],
    commitRecords: [
      { sha: 'c1', paths: ['src/payments/settlement.mjs', 'src/payments/ledger.mjs'], hunks: [] },
    ],
    docAnchorRefs: [
      { src: 'docs/plans/0001-settlement.md', target: 'src/payments/settlement.mjs' },
      { src: 'docs/decisions/ADR-001-settlement.md', target: 'src/payments/settlement.mjs' },
    ],
  });
  const codeWalk = runHyperCodeWalk(docHg, {
    commitSeeds: [{ sha: 'c1', score: 1.0 }],
    lexicalSeeds: [{ path: 'src/payments/settlement.mjs', score: 1.0 }],
  }, { intent: 'bugfix' });
  assert.equal(codeWalk.some((h) => h.path === 'docs/plans/0001-settlement.md'), false);
  const ledgerCode = codeWalk.find((h) => h.path === 'src/payments/ledger.mjs');
  const adrCode = codeWalk.find((h) => h.path === 'docs/decisions/ADR-001-settlement.md');
  assert.ok(ledgerCode && adrCode);
  assert.ok(ledgerCode.score > adrCode.score * 5);

  const docsWalk = runHyperCodeWalk(docHg, {
    lexicalSeeds: [{ path: 'src/payments/settlement.mjs', score: 1.0 }],
  }, { intent: 'docs' });
  const adrDocs = docsWalk.find((h) => h.path === 'docs/decisions/ADR-001-settlement.md');
  assert.ok(adrDocs && adrDocs.score > adrCode.score);
});

test('guardHistoricalHits names exactly the documentation paths it removes from commit_ir', () => {
  const lexical = [{ path: 'src/a.mjs', score: 1 }, { path: 'src/b.mjs', score: 0.9 }];
  const commitHits = [
    { path: 'docs/research/old-note.md', score: 2, commits: ['c1'] },
    { path: 'src/c.mjs', score: 1, commits: ['c1'] },
  ];
  const run = (intent) => guardHistoricalHits({
    exactAnchor: false, directLexMatch: false, top1Margin: 0.1, tier1: [], lexical, commitHits, translationHits: [], intent,
  });
  const guarded = run('bugfix');
  assert.deepEqual([...guarded.guardedDocPaths], ['docs/research/old-note.md']);
  for (const path of guarded.guardedDocPaths) {
    assert.equal(guarded.commitHits.some((h) => h.path === path), false, 'a named path must be absent from commit_ir');
  }
  assert.equal(guarded.guardedDocPaths.has('src/c.mjs'), false, 'code paths are never named');
  assert.equal(run('docs').guardedDocPaths.size, 0, 'a docs-intent query keeps documentation');
});
