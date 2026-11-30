import assert from 'node:assert/strict';
import { stat, writeFile, unlink, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import {
  BM25F_FIELDS, V3_BM25F_FIELDS, fieldTokens, scoreFtsBm25F,
} from '../src/index/bm25f.mjs';
import {
  BMW_DELTA_FILE, BMW_INDEX_FILE, encodeBmwBuffer, searchBmwBm25F,
} from '../src/index/bmw-index.mjs';
import { readFieldedFts, reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

function makeSyntheticCorpus(numFiles = 2000) {
  const vocab = [
    'token', 'bucket', 'quota', 'limiter', 'rate', 'window', 'burst', 'sliding',
    'auth', 'session', 'refresh', 'expiry', 'grace', 'ttl', 'cookie', 'hmac',
    'billing', 'invoice', 'ledger', 'payout', 'reconcile', 'stripe', 'webhook', 'idempotent',
    'parser', 'lexer', 'ast', 'syntax', 'import', 'export', 'symbol', 'binding',
    'sqlite', 'index', 'posting', 'block', 'wand', 'bm25f', 'cursor', 'offset',
  ];
  const rows = [];
  let rowid = 1;
  for (let i = 0; i < numFiles; i += 1) {
    const dir = `src/mod${i % 25}`;
    const ref = `${dir}/file_${i}.mjs`;
    const t1 = vocab[i % vocab.length];
    const t2 = vocab[(i * 7 + 3) % vocab.length];
    const t3 = vocab[(i * 13 + 5) % vocab.length];
    const t4 = vocab[(i * 19 + 11) % vocab.length];
    const rare = i % 97 === 0 ? `rare_${i % 13}` : '';
    const extraBody = Array.from({ length: 12 + (i % 18) }, (_, j) => vocab[(i + j * 3) % vocab.length]).join(' ');
    rows.push({
      rowid: rowid++,
      kind: 'code',
      ref,
      path_tokens: fieldTokens(ref),
      symbol_names: fieldTokens(`${t1}Handler ${t2}Service`),
      qual_names: fieldTokens(`${ref}.${t1}Handler`),
      signatures: fieldTokens(`${t1}Handler(${t2}, ${t3})`),
      headings: i % 10 === 0 ? `${t1} ${t4}` : '',
      body: `${t1} ${t2} ${t3} ${t4} ${rare} ${extraBody}`.trim(),
      invocations: `${t2} ${t3}`,
      string_literals: i % 5 === 0 ? `${t1} ${t4}` : '',
      history_terms: i % 7 === 0 ? `${t2} ${rare}`.trim() : '',
      anchor_terms: i % 11 === 0 ? `${t1} ${t3}` : '',
    });
    // Add a second section on every 20th file to verify multi-section bestFieldHits collapse
    if (i % 20 === 0) {
      rows.push({
        rowid: rowid++,
        kind: 'code',
        ref,
        path_tokens: '',
        symbol_names: '',
        qual_names: '',
        signatures: '',
        headings: `${t4} deepSection`,
        body: `${t4} ${t4} ${t1} deep section implementation ${rare}`.trim(),
        invocations: `${t4}`,
        string_literals: '',
        history_terms: '',
        anchor_terms: '',
      });
    }
  }
  return rows;
}

test('encodeBmwBuffer is byte-deterministic regardless of input row order', () => {
  const rows = makeSyntheticCorpus(150);
  const a = encodeBmwBuffer(rows, { build: 'b1', tree: 't1' });
  const b = encodeBmwBuffer([...rows].reverse(), { build: 'b1', tree: 't1' });
  assert.equal(Buffer.compare(a, b), 0);
});

test('searchBmwBm25F matches exhaustive scoreFtsBm25F within 1e-5 across 2000 files and 1-to-20 term queries', async () => {
  const root = await tempDir('bmw-oracle-');
  await mkdir(join(root, 'src'), { recursive: true });
  // Create tiny repo with 60 files via reindex? Better: create 40 files in git and also test 2000-file direct SQLite+BMW!
  const rows = makeSyntheticCorpus(2000);
  const { DatabaseSync } = await import('node:sqlite');
  const { writeBmwSidecar } = await import('../src/index/bmw-index.mjs');
  const { SCHEMA_V, FTS_SCHEMA } = await import('../src/index/persist.mjs');
  await mkdir(join(root, '.simt', 'local'), { recursive: true });
  const dbPath = join(root, '.simt', 'local', 'index.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    pragma user_version = 8;
    create table if not exists meta(key text primary key, value text);
    create table if not exists sources(id integer primary key, kind text, path text);
    create table if not exists nodes(id integer primary key, key text, kind text, source_id integer);
    ${FTS_SCHEMA}
  `);
  const insSrc = db.prepare("insert into sources(kind, path) values('blob', ?)");
  const insNode = db.prepare("insert into nodes(key, kind, source_id) values('file:' || ?, 'file', ?)");
  const insFts = db.prepare(`insert into fts(${BM25F_FIELDS.join(', ')}, node_id, kind) values (${BM25F_FIELDS.map(() => '?').join(', ')}, ?, ?)`);
  const nodeByRef = new Map();
  const sumLens = new Float64Array(BM25F_FIELDS.length);
  db.exec('begin');
  for (const row of rows) {
    let nid = nodeByRef.get(row.ref);
    if (!nid) {
      const sid = Number(insSrc.run(row.ref).lastInsertRowid);
      nid = Number(insNode.run(row.ref, sid).lastInsertRowid);
      nodeByRef.set(row.ref, nid);
    }
    const res = insFts.run(...BM25F_FIELDS.map((f) => row[f] ?? ''), nid, row.kind);
    row.rowid = Number(res.lastInsertRowid);
    BM25F_FIELDS.forEach((f, fi) => {
      if (row[f]) sumLens[fi] += row[f].split(' ').filter(Boolean).length;
    });
  }
  const avgdl = Object.fromEntries(BM25F_FIELDS.map((f, fi) => [f, sumLens[fi] / rows.length || 1]));
  const insMeta = db.prepare('insert into meta(key, value) values(?, ?)');
  insMeta.run('schema', SCHEMA_V);
  insMeta.run('fts_fields', '1');
  insMeta.run('build', 'oracle-build');
  insMeta.run('tree', 'oracle-tree');
  insMeta.run('fts_field_stats', JSON.stringify({ N: rows.length, avgdl }));
  db.exec('commit');
  db.close();

  const bmwBuf = encodeBmwBuffer(rows, { build: 'oracle-build', tree: 'oracle-tree', avgdl });
  await writeBmwSidecar(root, bmwBuf);

  const queries = [
    'token',
    'tokenBucketQuota',
    'auth session refresh',
    'billing invoice reconcile',
    'deepSection',
    'token bucket quota limiter rate window',
    'auth session refresh expiry grace ttl cookie hmac',
    'billing invoice ledger payout reconcile stripe webhook idempotent parser lexer ast',
    'token bucket quota limiter rate window burst sliding auth session refresh expiry grace ttl cookie hmac billing invoice ledger payout',
  ];

  for (const fields of [BM25F_FIELDS, V3_BM25F_FIELDS, ['body']]) {
    for (const q of queries) {
      const oracle = scoreFtsBm25F(rows, q, { limit: 200, fields });
      const bmw = await searchBmwBm25F(root, q, { limit: 200, fields, hydrateRows: false });
      assert.ok(bmw, `expected BMW response for ${q}`);
      assert.equal(bmw.hits.length, oracle.length, `hit count mismatch for "${q}" (${fields.length} fields)`);
      for (let i = 0; i < oracle.length; i += 1) {
        assert.equal(bmw.hits[i].path, oracle[i].path, `rank ${i} path mismatch for "${q}"`);
        assert.ok(
          Math.abs(bmw.hits[i].score - oracle[i].score) <= 1e-5,
          `rank ${i} score mismatch for "${q}": ${bmw.hits[i].score} vs ${oracle[i].score}`,
        );
      }
    }
  }

  // Verify termWeights (including pruned terms + > 1.0 boost)
  const wMap = new Map([['token', 0.45], ['quota', 1.35], ['limiter', 1.0]]);
  wMap.pruned = new Set(['rate']);
  const q5 = 'token quota limiter rate window';
  const oracleW = scoreFtsBm25F(rows, q5, { limit: 200, fields: BM25F_FIELDS, termWeights: wMap });
  const bmwW = await searchBmwBm25F(root, q5, { limit: 200, fields: BM25F_FIELDS, termWeights: wMap, hydrateRows: false });
  assert.equal(bmwW.hits.length, oracleW.length);
  for (let i = 0; i < oracleW.length; i += 1) {
    assert.equal(bmwW.hits[i].path, oracleW[i].path);
    assert.ok(Math.abs(bmwW.hits[i].score - oracleW[i].score) <= 1e-5);
  }
});

test('incremental lexical.delta updates 1 modified, 1 added, and 1 deleted file and matches full rebuild', async () => {
  const root = await tempDir('bmw-delta-');
  await mkdir(join(root, 'src'), { recursive: true });
  for (let i = 0; i < 20; i += 1) {
    await writeFile(
      join(root, 'src', `m${i}.mjs`),
      `export function handler${i}(req) { return req.item${i} + ${i}; }\n`,
    );
  }
  await writeFile(join(root, 'src', 'modify_me.mjs'), 'export function staleAlphaToken() { return 1; }\n');
  await writeFile(join(root, 'src', 'delete_me.mjs'), 'export function deletedOmegaToken() { return 2; }\n');
  await ensureGit(root);

  await reindex(root, { fielded: true });
  await stat(join(root, BMW_INDEX_FILE));

  // Modify 1 file, add 1 file, delete 1 file
  await writeFile(join(root, 'src', 'modify_me.mjs'), 'export function freshBetaSymbol() { return 10; }\n');
  await writeFile(join(root, 'src', 'added_new.mjs'), 'export function addedGammaHook() { return 20; }\n');
  await unlink(join(root, 'src', 'delete_me.mjs'));
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-m', 'modify add delete'], { cwd: root });

  const incStats = await reindex(root, { fielded: true });
  assert.ok(incStats.updated >= 2);
  await stat(join(root, BMW_DELTA_FILE));

  // Deleted token gone, stale token gone, fresh + added tokens found via BMW delta
  const qDeleted = await searchFtsBm25FBundle(root, 'deletedOmegaToken', { fields: BM25F_FIELDS });
  assert.equal(qDeleted.fromBmw, true);
  assert.equal(qDeleted.hits.length, 0);

  const qStale = await searchFtsBm25FBundle(root, 'staleAlphaToken', { fields: BM25F_FIELDS });
  assert.equal(qStale.hits.length, 0);

  const qFresh = await searchFtsBm25FBundle(root, 'freshBetaSymbol', { fields: BM25F_FIELDS });
  assert.equal(qFresh.fromBmw, true);
  assert.equal(qFresh.hits[0]?.path, 'src/modify_me.mjs');

  const qAdded = await searchFtsBm25FBundle(root, 'addedGammaHook', { fields: BM25F_FIELDS });
  assert.equal(qAdded.fromBmw, true);
  assert.equal(qAdded.hits[0]?.path, 'src/added_new.mjs');

  // Compare against oracle scoreFtsBm25F over SQLite rows
  const allRows = await readFieldedFts(root);
  for (const q of ['freshBetaSymbol', 'addedGammaHook', 'handler3 req item3', 'deletedOmegaToken']) {
    const oracle = scoreFtsBm25F(allRows, q, { fields: BM25F_FIELDS });
    const bundle = await searchFtsBm25FBundle(root, q, { fields: BM25F_FIELDS });
    assert.equal(bundle.fromBmw, true);
    assert.equal(bundle.hits.length, oracle.length, `delta vs oracle len mismatch for ${q}`);
    for (let i = 0; i < oracle.length; i += 1) {
      assert.equal(bundle.hits[i].path, oracle[i].path);
      assert.ok(Math.abs(bundle.hits[i].score - oracle[i].score) <= 1e-5);
    }
  }
});
