import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { BM25F_FIELDS, scoreFtsBm25F } from '../src/index/bm25f.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { interpolate, searchWithFeedback } from '../src/index/prf.mjs';
import { readFieldedFts, readGraph, reindex, searchFtsBm25F } from '../src/index/store.mjs';
import { ensureGit, tempDir } from './fixture.mjs';

const query = 'login timeout';

async function fixture() {
  const root = await tempDir('index-expansion-scorer-');
  const files = {
    'src/first.mjs': '// login timeout login timeout ttl jwt\n',
    'src/second.mjs': '// login timeout login timeout ttl jwt\n',
    'src/renew.mjs': 'export function rotateTtlJwt() { return true; }\n',
    'src/other.mjs': '// ttl ttl jwt unrelated\nexport const ttlOnly = 1;\n',
  };
  for (let i = 0; i < 40; i += 1) files[`src/neutral-${i}.mjs`] = '// isolated notes\n';
  for (let i = 0; i < 26; i += 1) {
    files[`src/decoy-${i}.mjs`] = `// login timeout\n${'// filler verbose placeholder unrelated\n'.repeat(180)}`;
  }
  for (const [file, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });
  return root;
}

// With the FTS5 table gone, only the sidecar can still score a term.
function dropFts(root) {
  const db = new DatabaseSync(join(root, '.simt', 'local', 'index.sqlite'));
  db.exec('drop table fts');
  db.close();
}

test('the bmw scorer ranks each expansion term exactly over all postings', async () => {
  const root = await fixture();
  const graph = await readGraph(root);
  const ranking = await searchFtsBm25F(root, query);
  const rows = await readFieldedFts(root);
  const result = await searchWithFeedback(root, query, { ranking, graph, scorer: 'bmw', fields: BM25F_FIELDS });
  assert.equal(result.reason, null);
  assert.ok(result.expansion.length > 0);
  const oracle = result.expansion.map(({ term }) => scoreFtsBm25F(rows, term, { fields: BM25F_FIELDS }));
  const expected = interpolate(ranking, result.expansion, oracle);
  assert.deepEqual(result.ranking.map(({ path }) => path), expected.map(({ path }) => path));
  for (const [index, row] of result.ranking.entries()) {
    assert.ok(Math.abs(row.score - expected[index].score) <= 1e-5, `${row.path}: ${row.score} vs ${expected[index].score}`);
  }
});

test('the scorer option selects the path: fts needs the FTS5 table, bmw needs only the sidecar', async () => {
  const root = await fixture();
  const graph = await readGraph(root);
  const ranking = await searchFtsBm25F(root, query);
  const meta = new DatabaseSync(join(root, '.simt', 'local', 'index.sqlite'));
  const stamp = Object.fromEntries(meta.prepare("select key, value from meta where key in ('build','tree')").all().map((r) => [r.key, r.value]));
  meta.close();
  const options = { ranking, graph, fields: BM25F_FIELDS, expectedBuild: stamp.build, expectedTree: stamp.tree };
  const before = await searchWithFeedback(root, query, { ...options, scorer: 'fts' });
  assert.equal(before.reason, null);
  dropFts(root);
  const viaFts = await searchWithFeedback(root, query, { ...options, scorer: 'fts' });
  assert.equal(viaFts.reason, 'index-unavailable');
  const viaBmw = await searchWithFeedback(root, query, { ...options, scorer: 'bmw' });
  assert.equal(viaBmw.reason, null);
  assert.deepEqual(viaBmw.expansion.map(({ term }) => term), before.expansion.map(({ term }) => term));
});

test('rankMapV2 expands through FTS5 in v3 and through the sidecar in v4 and v5', async () => {
  const root = await fixture();
  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const options = { explain: false, conceptMap: false };
  const fts = {};
  for (const retrieval of ['v3', 'v4', 'v5']) {
    fts[retrieval] = (await rankMapV2(root, graph, query, { ...options, retrieval })).feedback;
  }
  assert.equal(fts.v3.reason, null);
  assert.ok(fts.v3.expansion.length > 0);
  dropFts(root);
  const after = {};
  for (const retrieval of ['v3', 'v4', 'v5']) {
    after[retrieval] = (await rankMapV2(root, graph, query, { ...options, retrieval })).feedback;
  }
  assert.equal(after.v3.reason, 'index-unavailable');
  for (const retrieval of ['v4', 'v5']) {
    assert.ok(fts[retrieval].expansion.length > 0, `${retrieval} must expand`);
    assert.equal(after[retrieval].reason, fts[retrieval].reason, retrieval);
    assert.deepEqual(after[retrieval].expansion, fts[retrieval].expansion, retrieval);
  }
});
