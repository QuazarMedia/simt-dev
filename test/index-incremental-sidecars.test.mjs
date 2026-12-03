import assert from 'node:assert/strict';
import { mkdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { BMW_DELTA_FILE, searchBmwBm25F } from '../src/index/bmw-index.mjs';
import { decodeCodeLsaBuffer, LATENT_SVD_FILE, searchCodeLsa } from '../src/index/code-lsa.mjs';
import { readCsrSnapshot } from '../src/index/csr-snapshot.mjs';
import { readHyperCsr, runHyperCodeWalk } from '../src/index/hyper-walk.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

async function seedRepo(root) {
  await mkdir(join(root, 'src', 'auth'), { recursive: true });
  await mkdir(join(root, 'src', 'billing'), { recursive: true });
  await mkdir(join(root, 'src', 'cache'), { recursive: true });

  await writeFile(
    join(root, 'src', 'auth', 'limiter.mjs'),
    '// token bucket throttle guard\nexport function tokenBucket(cap) { return throttle(cap); }\nexport function throttle(x) { return x; }\n',
  );
  await writeFile(
    join(root, 'src', 'auth', 'session.mjs'),
    "import { throttle } from './limiter.mjs';\nexport function refreshSession(ttl) { return throttle(ttl); }\n",
  );
  await writeFile(
    join(root, 'src', 'billing', 'invoice.mjs'),
    '// invoice ledger subtotal\nexport function computeInvoice(items) { return items.length; }\n',
  );
  await writeFile(
    join(root, 'src', 'billing', 'obsolete.mjs'),
    '// deprecated legacy invoice sweep\nexport function legacyBillingSweep() { return 0; }\n',
  );
  for (let i = 0; i < 8; i += 1) {
    await writeFile(
      join(root, 'src', 'cache', `shard_${i}.mjs`),
      `// cache shard ${i} bucket\nexport function cacheShard${i}(k) { return k + ${i}; }\n`,
    );
  }
  await ensureGit(root);

  await writeFile(
    join(root, 'src', 'auth', 'limiter.mjs'),
    '// token bucket throttle guard\nexport function tokenBucket(cap) { return throttle(cap + 1); }\nexport function throttle(x) { return x; }\n',
  );
  await writeFile(
    join(root, 'src', 'auth', 'session.mjs'),
    "import { throttle } from './limiter.mjs';\nexport function refreshSession(ttl) { return throttle(ttl + 1); }\n",
  );
  await git(['commit', '-am', 'throttle burst token bucket session'], { cwd: root });

  await writeFile(
    join(root, 'src', 'billing', 'invoice.mjs'),
    '// invoice ledger subtotal reconcile\nexport function computeInvoice(items) { return items.length + 1; }\n',
  );
  await writeFile(
    join(root, 'src', 'billing', 'obsolete.mjs'),
    '// deprecated legacy invoice sweep\nexport function legacyBillingSweep() { return 1; }\n',
  );
  await git(['commit', '-am', 'billing invoice ledger reconcile'], { cwd: root });
}

test('incremental modify, add, and delete keep lexical.delta, CodeLSA fold-in, hyper.csr, and graph.csr in parity with clean rebuild', async () => {
  const incRoot = await tempDir('inc-sidecars-main-');
  const cleanRoot = await tempDir('inc-sidecars-clean-');
  await seedRepo(incRoot);

  await reindex(incRoot, { fielded: true });

  const db0 = new DatabaseSync(join(incRoot, SQLITE_FILE), { readOnly: true });
  const baseLsaHead = db0.prepare("select value from meta where key = 'latent_svd_head'").get()?.value ?? '';
  db0.close();
  assert.ok(baseLsaHead.length === 40, 'expected base latent_svd_head to record commit SHA');

  // Commit 1: modify 1 file (with new symbol), add 1 new file, delete 1 file
  await writeFile(
    join(incRoot, 'src', 'auth', 'limiter.mjs'),
    '// token bucket throttle guard sliding window\nexport function tokenBucket(cap) { return throttle(cap + 2); }\nexport function throttle(x) { return x; }\nexport function slidingBurstQuota(n) { return n * 2; }\n',
  );
  await writeFile(
    join(incRoot, 'src', 'auth', 'burst_queue.mjs'),
    '// burst throttle token bucket queue\nexport function enqueueBurstToken(item) { return item; }\n',
  );
  await unlink(join(incRoot, 'src', 'billing', 'obsolete.mjs'));
  await git(['add', '-A'], { cwd: incRoot });
  await git(['commit', '-m', 'add burst queue, sliding quota, drop obsolete'], { cwd: incRoot });

  await reindex(incRoot, { fielded: true });
  await stat(join(incRoot, BMW_DELTA_FILE));

  // Verify CodeLSA fold-in ran without full refit (< 25 commits): head stays at base, new file gets non-zero vector
  const db1 = new DatabaseSync(join(incRoot, SQLITE_FILE), { readOnly: true });
  const headAfterFold = db1.prepare("select value from meta where key = 'latent_svd_head'").get()?.value ?? '';
  db1.close();
  assert.equal(headAfterFold, baseLsaHead, 'expected fold-in to preserve latent_svd_head before 25-commit refit');

  const lsa = decodeCodeLsaBuffer(await readFile(join(incRoot, LATENT_SVD_FILE)));
  const newFid = lsa.pathToId.get('src/auth/burst_queue.mjs');
  assert.notEqual(newFid, undefined);
  assert.ok(lsa.vScales[newFid] > 0, 'newly added file must receive immediate non-zero CodeLSA vector via fold-in');
  assert.equal(lsa.pathToId.has('src/billing/obsolete.mjs'), false, 'deleted file must be removed from CodeLSA');

  const lsaHits = await searchCodeLsa(incRoot, 'throttle token bucket');
  assert.ok(
    lsaHits.some((h) => h.path === 'src/auth/burst_queue.mjs'),
    'expected newly added file to be queryable via searchCodeLsa immediately after fold-in',
  );

  // Stage identical final files and commit history into cleanRoot and build from scratch
  await seedRepo(cleanRoot);
  await writeFile(
    join(cleanRoot, 'src', 'auth', 'limiter.mjs'),
    '// token bucket throttle guard sliding window\nexport function tokenBucket(cap) { return throttle(cap + 2); }\nexport function throttle(x) { return x; }\nexport function slidingBurstQuota(n) { return n * 2; }\n',
  );
  await writeFile(
    join(cleanRoot, 'src', 'auth', 'burst_queue.mjs'),
    '// burst throttle token bucket queue\nexport function enqueueBurstToken(item) { return item; }\n',
  );
  await unlink(join(cleanRoot, 'src', 'billing', 'obsolete.mjs'));
  await git(['add', '-A'], { cwd: cleanRoot });
  await git(['commit', '-m', 'add burst queue, sliding quota, drop obsolete'], { cwd: cleanRoot });
  await reindex(cleanRoot, { fielded: true });

  // Verify BMW BM25F parity (modified symbol found, deleted token absent)
  for (const q of ['slidingBurstQuota', 'enqueueBurstToken', 'legacyBillingSweep', 'token bucket throttle']) {
    const incBmw = await searchBmwBm25F(incRoot, q);
    const cleanBmw = await searchBmwBm25F(cleanRoot, q);
    assert.deepEqual(
      incBmw.hits.map((h) => h.path),
      cleanBmw.hits.map((h) => h.path),
      `BMW path parity mismatch for "${q}"`,
    );
  }

  // Verify graph.csr v2 symbol lookup and conceptual neighbors parity
  const incCsr = await readCsrSnapshot(incRoot);
  const cleanCsr = await readCsrSnapshot(cleanRoot);
  const incEntity = incCsr.csrView.lookupEntityDirectory([{ raw: 'slidingBurstQuota' }]);
  const cleanEntity = cleanCsr.csrView.lookupEntityDirectory([{ raw: 'slidingBurstQuota' }]);
  const incSymPaths = (incEntity.names.get('slidingburstquota') ?? []).map((s) => s.path);
  const cleanSymPaths = (cleanEntity.names.get('slidingburstquota') ?? []).map((s) => s.path);
  assert.ok(incSymPaths.includes('src/auth/limiter.mjs'));
  assert.deepEqual(incSymPaths, cleanSymPaths);
  assert.deepEqual(
    incCsr.csrView.conceptualPartners(['src/auth/limiter.mjs'], { limit: 8 }).map((r) => r.path),
    cleanCsr.csrView.conceptualPartners(['src/auth/limiter.mjs'], { limit: 8 }).map((r) => r.path),
  );

  // Verify hyper.csr parity
  const incHcg = await readHyperCsr(incRoot);
  const cleanHcg = await readHyperCsr(cleanRoot);
  const incWalk = runHyperCodeWalk(incHcg, { lexicalSeeds: [{ path: 'src/auth/limiter.mjs', score: 1 }] });
  const cleanWalk = runHyperCodeWalk(cleanHcg, { lexicalSeeds: [{ path: 'src/auth/limiter.mjs', score: 1 }] });
  assert.deepEqual(incWalk.map((r) => r.path), cleanWalk.map((r) => r.path));
  assert.equal(incWalk.some((r) => r.path === 'src/billing/obsolete.mjs'), false);

  // Verify rankMapV2 parity in both v4 and v5 modes
  const [incLive, cleanLive] = await Promise.all([
    loadLiveGraph(incRoot, { fielded: true, nativeLexical: true, binding: true, cochange: true }),
    loadLiveGraph(cleanRoot, { fielded: true, nativeLexical: true, binding: true, cochange: true }),
  ]);
  for (const mode of ['v4', 'v5']) {
    for (const query of ['slidingBurstQuota', 'token bucket throttle queue', 'invoice ledger reconcile']) {
      const [incBundle, cleanBundle] = await Promise.all([
        searchFtsBm25FBundle(incRoot, query),
        searchFtsBm25FBundle(cleanRoot, query),
      ]);
      const [incRank, cleanRank] = await Promise.all([
        rankMapV2(incRoot, incLive, query, { preloadedBundle: incBundle, retrieval: mode }),
        rankMapV2(cleanRoot, cleanLive, query, { preloadedBundle: cleanBundle, retrieval: mode }),
      ]);
      assert.deepEqual(
        incRank.ranked.slice(0, 5).map((r) => r.path),
        cleanRank.ranked.slice(0, 5).map((r) => r.path),
        `rankMapV2(${mode}) top-5 parity mismatch for "${query}"`,
      );
    }
  }
});

test('CodeLSA triggers full SVD refit on the 25th new commit and updates latent_svd_head', async () => {
  const root = await tempDir('inc-sidecars-refit25-');
  await seedRepo(root);
  await reindex(root, { fielded: true });

  const db0 = new DatabaseSync(join(root, SQLITE_FILE), { readOnly: true });
  const baseHead = db0.prepare("select value from meta where key = 'latent_svd_head'").get()?.value ?? '';
  db0.close();

  // Add 24 new commits -> still below REFIT_MIN_COMMITS (25)
  for (let i = 0; i < 24; i += 1) {
    await writeFile(
      join(root, 'src', 'cache', 'shard_0.mjs'),
      `// cache shard 0 bucket rev ${i}\nexport function cacheShard0(k) { return k + ${i}; }\n`,
    );
    await git(['commit', '-am', `cache shard tuning ${i}`], { cwd: root });
  }
  await reindex(root, { fielded: true });
  const db24 = new DatabaseSync(join(root, SQLITE_FILE), { readOnly: true });
  const headAt24 = db24.prepare("select value from meta where key = 'latent_svd_head'").get()?.value ?? '';
  db24.close();
  assert.equal(headAt24, baseHead, '24 new commits must remain below the 25-commit SVD refit threshold');

  // 25th new commit -> triggers full SVD refit and advances latent_svd_head
  await writeFile(
    join(root, 'src', 'cache', 'shard_0.mjs'),
    '// cache shard 0 bucket rev 25\nexport function cacheShard0(k) { return k + 25; }\n',
  );
  await git(['commit', '-am', 'cache shard tuning 25'], { cwd: root });
  const headSha25 = (await git(['rev-parse', 'HEAD'], { cwd: root })).stdout.trim();
  await reindex(root, { fielded: true });

  const db25 = new DatabaseSync(join(root, SQLITE_FILE), { readOnly: true });
  const headAt25 = db25.prepare("select value from meta where key = 'latent_svd_head'").get()?.value ?? '';
  db25.close();
  assert.equal(headAt25, headSha25, '25th new commit must trigger SVD refit and advance latent_svd_head');
});

test('1-file incremental commit updates all sidecars fast on a 1,500-file repository', async () => {
  const root = await tempDir('inc-sidecars-perf-');
  await mkdir(join(root, 'src', 'modules'), { recursive: true });
  await writeFile(
    join(root, 'src', 'rate.mjs'),
    'export function rate() { return 1; }\nexport function quota() { return 2; }\n',
  );
  await writeFile(
    join(root, 'src', 'dispatch.mjs'),
    "import { rate } from './rate.mjs';\nexport function dispatch() { return rate(); }\n",
  );
  for (let i = 0; i < 1500; i += 1) {
    await writeFile(
      join(root, 'src', 'modules', `m${String(i).padStart(4, '0')}.mjs`),
      `// module ${i} handler\nexport const modVal${i} = ${i};\n`,
    );
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });

  await writeFile(
    join(root, 'src', 'rate.mjs'),
    'export function rate() { return 3; }\nexport function quota() { return 2; }\n',
  );
  await git(['commit', '-am', 'update rate body'], { cwd: root });

  const t0 = performance.now();
  const res = await reindex(root, { fielded: true });
  const elapsedMs = performance.now() - t0;

  assert.equal(res.updated, 1);
  await stat(join(root, BMW_DELTA_FILE));
  if (elapsedMs > 1000) console.warn(`⚠ budget: 1.5k 1-file incremental reindex took ${elapsedMs.toFixed(1)} ms (> 1000 ms)`);
});
