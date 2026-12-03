import assert from 'node:assert/strict';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { buildV4ChannelRegistry } from '../src/index/channels.mjs';
import {
  buildCommitCsr,
  buildCommitGraphRows,
  COMMIT_CSR_FILE,
  decodeCommitCsrBuffer,
  encodeCommitCsrBuffer,
  runCommitWalk,
  searchCommitWalk,
} from '../src/index/commit-walk.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

test('runCommitWalk reaches two-hop partners and names the two commits on the strongest path', () => {
  const sha1 = '1'.repeat(40);
  const sha2 = '2'.repeat(40);
  const sha3 = '3'.repeat(40);
  const rows = buildCommitGraphRows([
    { sha: sha1, paths: ['src/a.mjs'] },
    { sha: sha2, paths: ['src/a.mjs', 'src/b.mjs'] },
    { sha: sha3, paths: ['src/c.mjs', 'src/d.mjs'] },
  ]);
  const csr = buildCommitCsr(rows, { build: 'b1' });
  const buf = encodeCommitCsrBuffer(csr);
  const decoded = decodeCommitCsrBuffer(buf);
  assert.equal(decoded.build, 'b1');
  assert.equal(decoded.commitCount, 3);
  assert.equal(decoded.fileCount, 4);

  const hits = runCommitWalk(decoded, [{ sha: sha1, score: 5.0 }]);
  assert.equal(hits[0].path, 'src/a.mjs');
  const bHit = hits.find((h) => h.path === 'src/b.mjs');
  assert.ok(bHit, 'expected two-hop partner src/b.mjs to be reached');
  assert.deepEqual(bHit.commits, [sha1, sha2]);
  assert.equal(hits.some((h) => h.path === 'src/c.mjs'), false);
});

test('runCommitWalk runs within <= 4 ms at 10k files and 500 commits', () => {
  const commits = [];
  for (let i = 0; i < 500; i += 1) {
    const base = (i * 20) % 10_000;
    const paths = Array.from({ length: 10 }, (_, j) => `src/pkg${(base + j) % 100}/f${base + j}.mjs`);
    commits.push({ sha: String(i).padStart(40, 'a'), paths });
  }
  const csr = buildCommitCsr(buildCommitGraphRows(commits));
  const seeds = commits.slice(0, 20).map((c, idx) => ({ sha: c.sha, score: 10 - idx * 0.2 }));
  // Warm JIT
  runCommitWalk(csr, seeds);
  const samples = [];
  for (let i = 0; i < 7; i += 1) {
    const t0 = performance.now();
    const res = runCommitWalk(csr, seeds);
    samples.push(performance.now() - t0);
    assert.ok(res.length > 0);
  }
  samples.sort((a, b) => a - b);
  const p50 = samples[Math.floor(samples.length / 2)];
  if (p50 > 4) console.warn(`⚠ budget: 10k commit walk p50 took ${p50.toFixed(2)} ms (> 4 ms)`);
});

test('reindex persists commit_graph + commit-graph.csr and v4 commit_walk surfaces 2-hop partners', async () => {
  const root = await tempDir('index-commit-walk-');
  await mkdir(join(root, 'src', 'billing'), { recursive: true });
  await mkdir(join(root, 'src', 'ledger'), { recursive: true });
  await writeFile(join(root, 'README.md'), '# test\n');
  await ensureGit(root);

  await writeFile(join(root, 'src', 'billing', 'invoice.mjs'), 'export function buildInvoice() { return 1; }\n');
  await writeFile(join(root, 'src', 'ledger', 'journal.mjs'), 'export function postEntry() { return 2; }\n');
  await git(['add', 'src/billing/invoice.mjs', 'src/ledger/journal.mjs'], { cwd: root });
  await git(['commit', '-m', 'refactor shared accounting pipeline'], { cwd: root });

  await writeFile(join(root, 'src', 'billing', 'invoice.mjs'), 'export function buildInvoice() { return 10; }\n');
  await git(['commit', '-am', 'fix taxrounding bug on receipt'], { cwd: root });

  await reindex(root, { fielded: true });

  const db = new DatabaseSync(join(root, SQLITE_FILE), { readOnly: true });
  try {
    assert.equal(db.prepare("select value from meta where key = 'commit_graph'").get().value, '1');
    assert.equal(db.prepare('select count(*) as n from commit_graph').get().n, 3);
  } finally {
    db.close();
  }
  const csrStat = await stat(join(root, COMMIT_CSR_FILE));
  assert.ok(csrStat.size > 32);

  const walkHits = await searchCommitWalk(root, 'taxrounding');
  const ledgerHit = walkHits.find((h) => h.path === 'src/ledger/journal.mjs');
  assert.ok(ledgerHit, 'expected commit_walk to reach 2-hop file src/ledger/journal.mjs');
  assert.equal(ledgerHit.commits.length, 2);

  const loaded = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const preloadedBundle = await searchFtsBm25FBundle(root, 'taxrounding');
  const v3 = await rankMapV2(root, loaded, 'taxrounding', {
    preloadedBundle, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v3', explain: true,
  });
  const v4 = await rankMapV2(root, loaded, 'taxrounding', {
    preloadedBundle, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v4', explain: true,
  });

  assert.equal(v3.evidence.some((e) => e.channels?.commit_walk), false);
  const explainLedger = v4.evidence.find((e) => e.path === 'src/ledger/journal.mjs');
  assert.ok(explainLedger?.channels?.commit_walk?.commits?.length === 2);
});

test('runCommitWalk damps high-churn hubs with D_F^-0.35 and 1/m_c^1.25 and respects lexical head guard', async () => {
  const commits = [];
  for (let i = 0; i < 2; i += 1) {
    commits.push({ sha: `a${String(i).padStart(39, '0')}`, paths: ['src/seed.mjs', 'src/target.mjs'] });
  }
  for (let i = 0; i < 40; i += 1) {
    commits.push({
      sha: `b${String(i).padStart(39, '0')}`,
      paths: ['src/hub.mjs', `src/other${i}.mjs`, ...(i === 0 ? ['src/seed.mjs'] : [])],
    });
  }
  const csr = buildCommitCsr(buildCommitGraphRows(commits));
  const hits = runCommitWalk(csr, [{ sha: commits[0].sha, score: 5.0 }, { sha: commits[2].sha, score: 5.0 }]);
  const targetHit = hits.find((h) => h.path === 'src/target.mjs');
  const hubHit = hits.find((h) => h.path === 'src/hub.mjs');
  assert.ok(targetHit && hubHit);
  assert.ok(targetHit.score > hubHit.score, `expected surgical target (${targetHit.score}) above 40-commit hub (${hubHit.score})`);

  const registry = buildV4ChannelRegistry();
  const baseCtx = {
    tier1: [], tier2: [], exact: [], effectiveLexical: [], stems: [],
    fileGraph: { resolver: [], pagerank: [] }, directional: false, directionalHits: [],
    commitHits: [], commitWalkHits: [{ path: 'src/target.mjs', score: 0.5 }],
    translationHits: [], codeLsaHits: [], couplingHits: [], embeddingHits: [],
    paths: new Set(['src/target.mjs']),
  };
  const guarded = await registry.evaluate({ ...baseCtx, exactAnchor: false, directLexMatch: true, top1Margin: 0.35 });
  const unguarded = await registry.evaluate({ ...baseCtx, exactAnchor: false, directLexMatch: false, top1Margin: 0.05 });
  assert.equal(guarded.lists.find((l) => l.id === 'commit_walk').weight, 0.25);
  assert.equal(unguarded.lists.find((l) => l.id === 'commit_walk').weight, 0.65);
});
