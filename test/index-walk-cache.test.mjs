import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  buildCodeLsa, encodeCodeLsaBuffer, readCodeLsa, writeCodeLsa,
} from '../src/index/code-lsa.mjs';
import {
  buildCommitCsr, buildCommitGraphRows, encodeCommitCsrBuffer, readCommitCsr, runCommitWalk,
  writeCommitCsr,
} from '../src/index/commit-walk.mjs';
import { buildHyperGraph, encodeHyperCsrBuffer, readHyperCsr, writeHyperCsr } from '../src/index/hyper-walk.mjs';
import { buildMorphIndex, matchMorphVocabulary } from '../src/index/morph.mjs';
import { LOCAL_DIR } from '../src/state.mjs';
import { cmp, topK } from '../src/util/sort.mjs';
import { tempDir } from './fixture.mjs';

const SHA = (n) => String(n).padStart(40, '0');

function commitRecords(extra = 0) {
  return Array.from({ length: 6 + extra }, (_, i) => ({
    sha: SHA(i + 1), paths: [`src/f${i}.mjs`, `src/f${i + 1}.mjs`],
  }));
}

async function sidecarRoot() {
  const root = await tempDir('walk-cache-');
  await mkdir(join(root, LOCAL_DIR), { recursive: true });
  return root;
}

test('a second read of an unchanged commit CSR reuses the decoded graph and its derived arrays', async () => {
  const root = await sidecarRoot();
  const csr = buildCommitCsr(buildCommitGraphRows(commitRecords()), { build: 'b1' });
  await writeCommitCsr(root, encodeCommitCsrBuffer(csr));

  const first = await readCommitCsr(root);
  const second = await readCommitCsr(root);
  assert.equal(second, first);

  const seeds = [{ sha: SHA(1), score: 2 }];
  const before = runCommitWalk(first, seeds);
  assert.deepEqual(runCommitWalk(second, seeds), before);
  assert.deepEqual(runCommitWalk(await readCommitCsr(root), seeds), before);
});

test('a rewritten commit CSR invalidates the cache even at an equal size', async () => {
  const root = await sidecarRoot();
  const write = (build) => writeCommitCsr(
    root,
    encodeCommitCsrBuffer(buildCommitCsr(buildCommitGraphRows(commitRecords()), { build })),
  );
  await write('aaaa');
  const first = await readCommitCsr(root);
  await write('bbbb');
  const second = await readCommitCsr(root);
  assert.notEqual(second, first);
  assert.equal(second.build, 'bbbb');
  assert.equal(first.build, 'aaaa');
});

test('a missing or removed sidecar reads as null rather than a stale graph', async () => {
  const root = await sidecarRoot();
  assert.equal(await readCommitCsr(root), null);
  assert.equal(await readHyperCsr(root), null);
  assert.equal(await readCodeLsa(root), null);
});

test('the hyper CSR and the code LSA are cached and reloaded on rewrite', async () => {
  const root = await sidecarRoot();
  const files = [
    { path: 'src/a.mjs', symbol_names: 'alphaBeta', body: 'alpha beta gamma delta' },
    { path: 'src/b.mjs', symbol_names: 'betaGamma', body: 'beta gamma epsilon zeta' },
    { path: 'src/c.mjs', symbol_names: 'deltaTheta', body: 'delta theta iota kappa' },
  ];
  const records = [
    { sha: SHA(1), paths: ['src/a.mjs', 'src/b.mjs'] },
    { sha: SHA(2), paths: ['src/b.mjs', 'src/c.mjs'] },
  ];
  const hyper = (build) => encodeHyperCsrBuffer(buildHyperGraph({ files: files.map((f) => f.path), commitRecords: records, build }));
  const lsa = (build) => encodeCodeLsaBuffer(buildCodeLsa({ files, commitRecords: records, build }));

  await writeHyperCsr(root, hyper('h1'));
  await writeCodeLsa(root, lsa('l1'));
  const h1 = await readHyperCsr(root);
  const l1 = await readCodeLsa(root);
  assert.equal(await readHyperCsr(root), h1);
  assert.equal(await readCodeLsa(root), l1);
  assert.equal(l1.build, 'l1');

  await writeHyperCsr(root, hyper('h2'));
  await writeCodeLsa(root, lsa('l2'));
  assert.equal((await readHyperCsr(root)).build, 'h2');
  assert.equal((await readCodeLsa(root)).build, 'l2');
});

test('the cache holds a bounded number of sidecars', async () => {
  const roots = [];
  for (let i = 0; i < 6; i += 1) {
    const root = await sidecarRoot();
    await writeCommitCsr(root, encodeCommitCsrBuffer(buildCommitCsr(buildCommitGraphRows(commitRecords()), { build: `b${i}` })));
    roots.push(root);
  }
  const first = await readCommitCsr(roots[0]);
  for (const root of roots.slice(1)) await readCommitCsr(root);
  assert.notEqual(await readCommitCsr(roots[0]), first);
});

test('topK matches a full stable sort and slice, ties included', () => {
  const items = [];
  let seed = 7;
  for (let i = 0; i < 400; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    items.push({ path: `p${seed % 90}`, score: (seed >> 8) % 6 });
  }
  const compare = (a, b) => b.score - a.score || cmp(a.path, b.path);
  for (const limit of [0, 1, 5, 80, 399, 400, 401, 1000]) {
    assert.deepEqual(topK([...items], limit, compare), [...items].sort(compare).slice(0, limit), `limit ${limit}`);
  }
});

// The cached LSA object keeps queryCodeLsa's morph index across queries, so a served
// query takes the index path or the full scan depending on what ran before it in the
// process. Rankings stay independent of that history only while the two paths agree.
test('the morph index finds the same bridges as the full vocabulary scan', () => {
  const stems = ['commit', 'walk', 'calibrate', 'ranker', 'session', 'cookie', 'lease', 'refresh',
    'index', 'sidecar', 'decode', 'query', 'expand', 'term', 'gate', 'push', 'evidence', 'dispatch'];
  const vocab = [...new Set(stems.flatMap((w) => [w, `${w}s`, `${w}ed`, `${w}ing`, `${w}er`, w.slice(0, 4)]))].sort(cmp);
  const queries = ['commiting', 'walkers', 'calibratio', 'rankr', 'sesion', 'cookies', 'leasing', 'refrsh',
    'indexes', 'sidecars', 'decoder', 'queries', 'expansion', 'terms', 'gating', 'pushed', 'evidenc', 'dispatcher'];
  const morphIndex = buildMorphIndex(vocab);
  let bridges = 0;
  for (const minSim of [0.3, 0.45, 0.6]) {
    for (let i = 0; i < queries.length; i += 3) {
      const terms = queries.slice(i, i + 3);
      const opts = { minSim, topPerTerm: 3, maxTotal: 9 };
      const scan = matchMorphVocabulary(terms, vocab, opts);
      assert.deepEqual(matchMorphVocabulary(terms, vocab, { ...opts, morphIndex }), scan, `${terms} at ${minSim}`);
      bridges += scan.length;
    }
  }
  assert.ok(bridges > 50, `only ${bridges} bridges: the comparison is vacuous`);
});
