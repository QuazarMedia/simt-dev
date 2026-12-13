import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { buildCodeLsa, encodeCodeLsaBuffer, writeCodeLsa } from '../src/index/code-lsa.mjs';
import { buildV4ChannelRegistry } from '../src/index/channels.mjs';
import { buildCommitCsr, buildCommitGraphRows, encodeCommitCsrBuffer, writeCommitCsr } from '../src/index/commit-walk.mjs';
import { buildCommitFtsRows, writeCommitFts } from '../src/index/commit-ir.mjs';
import { readConceptInputs } from '../src/index/concept-map.mjs';
import { buildHyperGraph, encodeHyperCsrBuffer, writeHyperCsr } from '../src/index/hyper-csr.mjs';
import { readEmbeddingsFromDb } from '../src/index/embed-build.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { reindex } from '../src/index/store.mjs';
import { buildTrainingSet } from '../src/index/training.mjs';
import { buildStaticTrainingContext, createCausalServeEvaluator } from '../src/index/training-channels.mjs';
import { createCausalConceptMaps } from '../src/index/training-concepts.mjs';
import { encodeTrainingQueries } from '../src/index/training-embedding.mjs';
import { createCausalHistoryTerms } from '../src/index/training-history.mjs';
import { embedTaskQuery } from '../src/index/vectors.mjs';
import { writeTranslationModel } from '../src/index/translation.mjs';
import { ensureGit, tempDir } from './fixture.mjs';
import { writeHistoryDerivedTables } from './training-serving-fixture.mjs';

const FILES = [
  ['src/auth/token.mjs', 'export function verifyToken(jwt) { return checkSignature(jwt); }\n'],
  ['src/auth/session.mjs', 'export function refreshSession(tok) { return verifyToken(tok); }\n'],
  ['src/billing/invoice.mjs', 'export function totalInvoice(items) { return items.reduce((a, b) => a + b, 0); }\n'],
  ['src/billing/ledger.mjs', 'export function postLedger(entry) { return totalInvoice(entry.items); }\n'],
  ['src/cache/store.mjs', 'export function evictKey(cache, key) { return cache.delete(key); }\n'],
  ['src/cache/lru.mjs', 'export function touchLru(cache, key) { return evictKey(cache, key); }\n'],
  ['src/router/dispatch.mjs', 'export function dispatchRoute(req) { return req.path; }\n'],
  ['src/net/client.mjs', 'export function sendRequest(req) { return backoff(jitter(req)); } // retry backoff jitter ceiling\n'],
  ['src/net/pool.mjs', 'export function leaseSocket(pool) { return backoff(pool.idle); } // retry backoff idle sockets reuse\n'],
  ['src/net/dns.mjs', 'export function lookupHost(name) { return jitter(name); } // resolve host jitter ttl\n'],
  ['src/metrics/gauge.mjs', 'export function recordGauge(name, val) { return name + val; }\n'],
];

const PARENTS = [
  { sha: 'p-1', paths: ['src/auth/token.mjs', 'src/auth/session.mjs'], subject: 'validate auth session expiry', body: 'enforce verifyToken clock skew', hunks: [{ path: 'src/auth/token.mjs', line: 1, text: 'verifyToken checkSignature' }] },
  { sha: 'p-2', paths: ['src/auth/session.mjs', 'src/auth/token.mjs'], subject: 'renew sliding session ttl', body: 'refreshSession token rotation', hunks: [{ path: 'src/auth/session.mjs', line: 1, text: 'refreshSession verifyToken' }] },
  { sha: 'p-3', paths: ['src/billing/invoice.mjs', 'src/billing/ledger.mjs'], subject: 'fix invoice rounding drift', body: 'totalInvoice decimal precision', hunks: [{ path: 'src/billing/invoice.mjs', line: 1, text: 'totalInvoice postLedger' }] },
  { sha: 'p-4', paths: ['src/cache/store.mjs', 'src/cache/lru.mjs'], subject: 'evict stale lru entries', body: 'evictKey cache capacity', hunks: [{ path: 'src/cache/store.mjs', line: 1, text: 'evictKey touchLru' }] },
  { sha: 'p-5', paths: ['src/billing/ledger.mjs', 'src/billing/invoice.mjs'], subject: 'reconcile ledger tax subtotal', body: 'postLedger totalInvoice', hunks: [{ path: 'src/billing/ledger.mjs', line: 1, text: 'postLedger totalInvoice' }] },
  { sha: 'p-6', paths: ['src/auth/token.mjs', 'src/router/dispatch.mjs'], subject: 'guard route auth token', body: 'verifyToken dispatchRoute', hunks: [{ path: 'src/router/dispatch.mjs', line: 1, text: 'dispatchRoute verifyToken' }] },
];

const QUERIES = {
  direct: 'invoice ledger rounding',
  prf: 'jitter reuse ttl idle',
  tier2: 'src/billing/invoice.mjs postLedger',
};

const round = (v) => Math.round(v * 1e5) / 1e5;
const listKey = (l, n) => `${l.id}${l.qppId && l.qppId !== l.id ? `:${l.qppId}` : ''}#${n}`;

/** Every disagreement between two list sets, one short line each, so a failure names the list. */
function diffLists(train, served) {
  const out = [];
  const index = (lists) => {
    const seen = new Map();
    return new Map((lists ?? []).map((l) => {
      const n = (seen.get(l.id) ?? 0) + 1;
      seen.set(l.id, n);
      return [listKey(l, n), l];
    }));
  };
  const t = index(train);
  const v = index(served);
  for (const key of new Set([...t.keys(), ...v.keys()])) {
    const a = t.get(key);
    const b = v.get(key);
    if (!a || !b) { out.push(`${key}: only in ${a ? 'training' : 'serving'}`); continue; }
    if (round(a.weight) !== round(b.weight) || (a.maxPhi ?? null) !== (b.maxPhi ?? null)) out.push(`${key}: weight ${a.weight}/${b.weight}`);
    const order = (l) => l.items.map((i) => i.path).join(',');
    if (order(a) !== order(b)) { out.push(`${key}: order train=[${order(a)}] serve=[${order(b)}]`); continue; }
    // Scores are rounded to six places by both paths; nothing looser than that is tolerated.
    const slack = 1e-5;
    a.items.forEach((item, i) => {
      const x = item.score ?? 0;
      const y = b.items[i].score ?? 0;
      if (Math.abs(x - y) > slack * Math.max(1, Math.abs(y))) out.push(`${key}: ${item.path} score train=${round(x)} serve=${round(y)}`);
    });
  }
  return out;
}

// Everything serving derives from the history is rewritten from `records`, so the index reads
// as one built when `records` was the whole history.
async function writeServingHistory(env, records) {
  const db = new DatabaseSync(join(env.root, SQLITE_FILE));
  try {
    await writeHistoryDerivedTables(db, env.root, records);
    writeCommitFts(db, buildCommitFtsRows(records, { root: env.root }));
    writeTranslationModel(db, records, { root: env.root });
    const lsa = buildCodeLsa({ files: env.ftsRows.map((r) => ({ ...r, path: r.ref })), commitRecords: records, root: env.root });
    await writeCodeLsa(env.root, encodeCodeLsaBuffer(lsa));
    const csr = buildCommitCsr(buildCommitGraphRows(records, { root: env.root }));
    await writeCommitCsr(env.root, encodeCommitCsrBuffer(csr));
    const hcg = buildHyperGraph({ filePaths: env.files.map((f) => f.path), commitRecords: records, symbols: env.symbols, edges: env.edges, root: env.root });
    await writeHyperCsr(env.root, encodeHyperCsrBuffer(hcg));
  } finally {
    db.close();
  }
}

async function stage({ extraFiles = [], extraParents = [], configure = null } = {}) {
  const root = await tempDir('rv12-parity-');
  for (const [rel, body] of [...FILES, ...extraFiles]) {
    await mkdir(join(root, rel.split('/').slice(0, -1).join('/')), { recursive: true });
    await writeFile(join(root, rel), body, 'utf8');
  }
  await ensureGit(root);
  const indexed = configure ? await configure(root) : await reindex(root);
  const headCommit = {
    sha: 'head-0',
    paths: ['src/auth/token.mjs', 'src/auth/session.mjs'],
    subject: 'fix expired jwt verifyToken session refresh',
    body: '',
    hunks: [{ path: 'src/auth/token.mjs', line: 1, text: 'verifyToken refreshSession' }],
  };
  const parents = [...PARENTS, ...extraParents];
  const commitRecords = [headCommit, ...parents];
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  let tables;
  try {
    const ftsRows = db.prepare(
      `select f.kind, substr(n.key, 6) as ref, f.path_tokens, f.symbol_names, f.qual_names,
              f.signatures, f.headings, f.body, f.invocations, f.string_literals,
              f.history_terms, f.anchor_terms
       from fts f join nodes n on n.id = f.node_id order by ref, f.rowid`,
    ).all();
    const files = db.prepare("select path, bytes, json_extract(props, '$.lines') as lines, json_extract(props, '$.decision') as decision from sources where kind = 'blob' order by path").all();
    const symbols = db.prepare("select s.path, n.name, n.line, json_extract(n.props, '$.exported') as exported from nodes n join sources s on s.id = n.source_id where s.kind = 'blob' and n.kind = 'symbol' order by s.path, n.line, n.name").all();
    const edges = db.prepare("select substr(ns.key, 6) as src, e.dst_key as dst, e.kind, e.weight from edges e join nodes ns on ns.id = e.src_id where coalesce(e.props, '') = '' order by src, dst, e.kind").all();
    const symbolEdges = db.prepare("select src.key as src, e.kind, e.dst_key as dst, s.path from edges e join nodes src on src.id = e.src_id join sources s on s.id = e.owner_source_id where e.props is not null and e.props != '' order by src, dst, e.kind").all();
    tables = { ftsRows, files, symbols, edges, symbolEdges, conceptInputs: readConceptInputs(db) };
  } finally {
    db.close();
  }
  const env = { root, headCommit, commitRecords, parents, indexed, ...tables };
  await writeServingHistory(env, parents);
  return env;
}

// The commit is scored at the live tree's own history position, with the serving
// options, so any difference left is the training path's and not the inputs'.
async function trainAndServe(env, query, mode, { historyIndex = 0, embedding = null, embed = false, queryVector = null } = {}) {
  const staticCtx = buildStaticTrainingContext({
    root: env.root, ftsRows: env.ftsRows, files: env.files, symbols: env.symbols,
    edges: env.edges, symbolEdges: env.symbolEdges,
  });
  const evaluate = createCausalServeEvaluator(
    staticCtx, env.commitRecords, staticCtx.paths, new Map(env.commitRecords.map((_, i) => [i, new Set()])),
    { mode, conceptInputs: env.conceptInputs, embedding },
  );
  const train = evaluate({ historyIndex }, query);

  const registry = buildV4ChannelRegistry();
  let servedCtx = null;
  let servedLists = null;
  const liveGraph = await loadLiveGraph(env.root, { nativeLexical: true, binding: true, ...(embed ? { embed: true } : {}) });
  const live = await rankMapV2(env.root, liveGraph, query, {
    retrieval: mode,
    embed,
    ...(queryVector ? { queryVector } : {}),
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    explain: true,
    calibration: null,
    ranker: null,
    grammarRows: [],
    channels: {
      async evaluate(ctx) {
        servedCtx = ctx;
        const out = await registry.evaluate(ctx);
        servedLists = out.lists;
        return out;
      },
    },
  });
  return { train, live, servedCtx, servedLists };
}

for (const mode of ['v4', 'v5']) {
  test(`RV12 parity (${mode}): training and serving agree on lists, direct-lexical flag and scores`, async () => {
    const env = await stage();
    const diffs = [];
    for (const [name, query] of Object.entries(QUERIES)) {
      const { train, live, servedCtx, servedLists } = await trainAndServe(env, query, mode);
      const label = `${mode}/${name}`;
      if (name === 'tier2') assert.ok(servedCtx.tier2.length > 0 && servedCtx.tier1.length > 0, `${label}: probe must reach tiers 1 and 2`);
      if (name === 'prf') assert.ok(!servedCtx.directLexMatch && !servedCtx.exactAnchor, `${label}: probe must have no direct lexical match`);
      if (name === 'direct') assert.ok(servedCtx.directLexMatch, `${label}: probe must have a direct lexical match`);
      if (train.directLexMatch !== servedCtx.directLexMatch) diffs.push(`${label}: directLexMatch train=${train.directLexMatch} serve=${servedCtx.directLexMatch}`);
      for (const d of diffLists(train.lists, servedLists)) diffs.push(`${label}: ${d}`);
      if (process.env.RV12_PROBE) console.log(label, JSON.stringify({ reason: live.feedback.reason, exp: live.feedback.expansion.map((e) => e.term ?? e), concept: live.feedback.conceptExpansions }));
      const liveScore = new Map(live.ranked.map((r) => [r.path, r.rank]));
      for (const row of train.stage1Sorted) {
        if (Math.abs(row.rank - (liveScore.get(row.path) ?? 0)) > 1e-5) diffs.push(`${label}: baseScore ${row.path} train=${row.rank} serve=${liveScore.get(row.path) ?? 0}`);
      }
    }
    assert.deepEqual(diffs, []);
  });
}

test('RV12 examples: tier-2 entity ranks restart at 1 and v4 examples carry the serving lists', async () => {
  const env = await stage();
  const commit = {
    sha: 'tier2-0',
    paths: ['src/billing/invoice.mjs', 'src/billing/ledger.mjs'],
    subject: QUERIES.tier2,
    body: '',
    hunks: [{ path: 'src/billing/invoice.mjs', line: 1, text: 'totalInvoice postLedger' }],
  };
  const built = buildTrainingSet({
    root: env.root, commitRecords: [commit, ...PARENTS], ftsRows: env.ftsRows, files: env.files,
    symbols: env.symbols, edges: env.edges, symbolEdges: env.symbolEdges, force: true, mode: 'both',
  });
  const v4 = built.examplesV4.find((e) => e.sha === 'tier2-0' && e.view === 'subject');
  const v5 = built.examplesV5.find((e) => e.sha === 'tier2-0' && e.view === 'subject');
  for (const ex of [v4, v5]) {
    const lists = ex.v4Lists ?? ex.lists;
    const entity = lists.filter((l) => l.id === 'entity');
    assert.equal(entity.length, 2, 'a tier-1 and a tier-2 entity list');
    const tier2Path = entity[1].items[0].path;
    const cand = ex.candidates.find((c) => c.path === tier2Path);
    assert.equal(cand.channels.entity.rank, 1, 'serving numbers the tier-2 list from 1');
  }
  assert.ok(Array.isArray(v4.v4Lists) && v4.v4Lists.length > 0);
  assert.equal(v4.lists, undefined);
});

// Serving fetches the 200 documents holding most target-term tokens and nothing else, so
// the longest document sits outside its candidates while the corpus-wide maximum would
// still count it, and every translation score moves with it.
test('RV33 parity: translation caps its candidates as serving does', async () => {
  const bulk = [];
  for (let i = 0; i < 230; i += 1) {
    bulk.push([`src/bulk/m${String(i).padStart(3, '0')}.mjs`, `export const m${i} = settleLedger + settleLedger;\n`]);
  }
  bulk.push(['src/bulk/zlong.mjs', `export const long = settleLedger; // ${Array.from({ length: 400 }, (_, i) => `pad${i}`).join(' ')}\n`]);
  const extraParents = Array.from({ length: 4 }, (_, i) => ({
    sha: `bulk-${i}`,
    paths: [`src/bulk/m00${i}.mjs`],
    subject: 'reconcile ledger',
    body: '',
    hunks: [{ path: `src/bulk/m00${i}.mjs`, line: 1, text: 'settleLedger' }],
  }));
  const env = await stage({ extraFiles: bulk, extraParents });
  const { train, servedLists } = await trainAndServe(env, 'reconcile', 'v4');
  const served = servedLists.find((l) => l.id === 'translation');
  assert.ok(served && served.items.length > 0, 'probe must reach the translation channel');
  assert.deepEqual(diffLists(train.lists, servedLists), []);
});

test('RV33 serving carries the anchor and bm25f score CORD reads on v4 and v5 rows, and not on v3', async () => {
  const env = await stage();
  const graph = await loadLiveGraph(env.root, { nativeLexical: true, binding: true });
  const v3 = await rankMapV2(env.root, graph, QUERIES.tier2, { retrieval: 'v3' });
  assert.ok(v3.ranked.length > 0);
  assert.ok(v3.ranked.every((row) => !('tier1Anchor' in row) && !('bm25fScore' in row)));
  for (const mode of ['v4', 'v5']) {
    const { live, servedCtx } = await trainAndServe(env, QUERIES.tier2, mode);
    const tier1 = new Set(servedCtx.tier1.map(({ path }) => path));
    assert.ok(tier1.size > 0);
    for (const row of live.ranked) {
      assert.equal(row.tier1Anchor, tier1.has(row.path), `${mode} ${row.path}`);
      assert.equal(typeof row.bm25fScore, 'number');
    }
    assert.ok(live.ranked.some((row) => row.bm25fScore > 0), `${mode}: some row has a bm25f score`);
  }
});

// A history long enough for the corpus-wide and spread filters of `history_terms` to bite (31
// files, 30 older commits), with one pair of prose terms repeated over one file's commits alone,
// so the history column keeps it and the concept map learns it.
const COLORS = ['amber', 'basalt', 'cobalt', 'dune', 'ember', 'fjord', 'garnet', 'harbor', 'indigo', 'juniper', 'kelp', 'lagoon',
  'marble', 'nectar', 'onyx', 'pewter', 'quartz', 'russet', 'saffron', 'tundra', 'umber', 'velvet', 'willow'];
const HISTORY_FILES = Array.from({ length: 20 }, (_, i) => [`src/mod/m${i}.mjs`, `export const m${i} = ${i};\n`]);
const HISTORY_PARENTS = Array.from({ length: 24 }, (_, i) => ({
  sha: `h-${i}`,
  paths: i < 3 ? ['src/net/pool.mjs'] : [`src/mod/m${i % 20}.mjs`],
  subject: i < 3 ? 'throttle backlog' : `retune ${COLORS[i - 3]} gauge`,
  body: '',
  hunks: [{ path: i < 3 ? 'src/net/pool.mjs' : `src/mod/m${i % 20}.mjs`, line: 1, text: i < 3 ? 'leaseSocket' : `m${i % 20}` }],
}));
const HISTORY_QUERIES = {
  hist: 'throttle backlog',
  concept: 'throttle',
  direct: QUERIES.direct,
  prf: QUERIES.prf,
};

function historyProbe(env) {
  const db = new DatabaseSync(join(env.root, SQLITE_FILE));
  try {
    const history = new Map(db.prepare("select s.path, f.history_terms as terms from fts f join nodes n on n.id = f.node_id join sources s on s.id = n.source_id where f.history_terms != ''").all().map((r) => [r.path, r.terms]));
    const df = new Map();
    for (const terms of history.values()) {
      for (const term of terms.split(' ')) df.set(term, db.prepare('select count(*) as n from fts where fts match ?').get(`"${term}"`).n);
    }
    return {
      history,
      df,
      stats: JSON.parse(db.prepare("select value from meta where key = 'fts_field_stats'").get().value),
      concept: db.prepare('select prose_term, code_term, ppmi, support from concept_map order by prose_term, code_term').all(),
    };
  } finally {
    db.close();
  }
}

test('RV35 parity: history_terms, their BM25F statistics and the concept map follow the checkpoint', async () => {
  const env = await stage({ extraFiles: HISTORY_FILES, extraParents: HISTORY_PARENTS });
  const staticCtx = buildStaticTrainingContext({
    root: env.root, ftsRows: env.ftsRows, files: env.files, symbols: env.symbols, edges: env.edges, symbolEdges: env.symbolEdges,
  });
  const historyFor = createCausalHistoryTerms(staticCtx);
  const conceptFor = createCausalConceptMaps({ ...env.conceptInputs, root: env.root });
  const diffs = [];
  let sawHistory = 0;
  let sawConcept = 0;
  const concepts = { v4: 0, v5: 0 };
  for (const historyIndex of [0, 8, 20]) {
    const slice = env.commitRecords.slice(historyIndex + 1);
    await writeServingHistory(env, slice);
    const served = historyProbe(env);

    // The column itself: the strings an index built at this checkpoint holds.
    const trained = historyFor(slice);
    sawHistory += trained.size;
    assert.deepEqual([...trained].sort(), [...served.history].sort(), `history_terms at ${historyIndex}`);
    // The statistics it adds to the rows built without it.
    const overlay = staticCtx.historyOverlay(trained);
    assert.equal(round(overlay.avgdl), round(served.stats.avgdl.history_terms), `avgdl at ${historyIndex}`);
    for (const [term, delta] of overlay.dfDelta) {
      assert.equal((staticCtx.termDf.get(term) ?? 0) + delta, served.df.get(term), `df of ${term} at ${historyIndex}`);
    }
    // The map: every row's PPMI and support.
    const rows = [...conceptFor(slice, undefined).values()].flat()
      .map((r) => [r.proseTerm, r.codeTerm, round(r.ppmi), r.support]).sort();
    sawConcept += rows.length;
    assert.deepEqual(rows, served.concept.map((r) => [r.prose_term, r.code_term, round(r.ppmi), r.support]).sort(), `concept map at ${historyIndex}`);

    for (const mode of ['v4', 'v5']) {
      for (const [name, query] of Object.entries(HISTORY_QUERIES)) {
        const { train, live, servedCtx, servedLists } = await trainAndServe(env, query, mode, { historyIndex });
        const label = `${mode}/${name}@${historyIndex}`;
        if (train.directLexMatch !== servedCtx.directLexMatch) diffs.push(`${label}: directLexMatch`);
        for (const d of diffLists(train.lists, servedLists)) diffs.push(`${label}: ${d}`);
        const liveScore = new Map(live.ranked.map((r) => [r.path, r.rank]));
        for (const row of train.stage1Sorted) {
          if (Math.abs(row.rank - (liveScore.get(row.path) ?? 0)) > 1e-5) diffs.push(`${label}: baseScore ${row.path} train=${row.rank} serve=${liveScore.get(row.path) ?? 0}`);
        }
        if (live.feedback.conceptExpansions?.length) concepts[mode] += 1;
        if (name === 'hist' && historyIndex === 0) {
          assert.ok(servedLists.find((l) => l.id === 'bm25f')?.items.some((i) => i.path === 'src/net/pool.mjs'), `${label}: the history column reaches the lexical list`);
        }
      }
    }
  }
  assert.deepEqual(diffs, []);
  assert.ok(sawHistory > 0 && sawConcept > 0, 'probe must reach history_terms and the concept map');
  assert.ok(concepts.v4 > 0 && concepts.v5 > 0, `concept expansion must fire in both modes: ${JSON.stringify(concepts)}`);
});

// An encoder whose vectors are a pure function of the text: letter trigrams hashed into 32 bins,
// so a file and a query that share spelling are near each other and the ranking is not flat.
function trigramVector(text) {
  const vec = new Array(32).fill(0);
  const t = String(text).toLowerCase().replace(/[^a-z]+/g, ' ');
  for (let i = 0; i + 3 <= t.length; i += 1) {
    let h = 0;
    for (const ch of t.slice(i, i + 3)) h = (h * 31 + ch.charCodeAt(0)) % 32;
    vec[h] += 1;
  }
  return vec;
}

async function encoderServer() {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const input = [].concat(JSON.parse(body).input);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'test-embed', data: input.map((text, index) => ({ index, embedding: trigramVector(text) })) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}/v1` };
}

test('RV35 parity: an installed encoder trains the embedding channel as serving ranks it; without one it is flagged untrained', async () => {
  const { server, url } = await encoderServer();
  try {
    const env = await stage({
      configure: async (root) => {
        await writeFile(join(root, 'simt.json'), JSON.stringify({ local: { embed: { url, model: 'test-embed' } } }));
        return reindex(root, { embed: true });
      },
    });
    const db = new DatabaseSync(join(env.root, SQLITE_FILE));
    let encoded;
    try {
      encoded = await encodeTrainingQueries(db, env.root, env);
    } finally {
      db.close();
    }
    assert.equal(encoded.state.trained, true);
    assert.ok(encoded.rows.length > 0);

    // Training scores the vector the encoder gives a query; the probes are not commit queries.
    const embedding = { ...encoded, vectors: new Map() };
    for (const query of Object.values(QUERIES)) embedding.vectors.set(query, await embedTaskQuery(env.root, query, { embed: true }));
    // The manifest is an untracked file of the work tree, which serving counts among its paths and
    // training does not; the query vectors are already in hand.
    await rm(join(env.root, 'simt.json'));
    const diffs = [];
    let dense = 0;
    for (const mode of ['v4', 'v5']) {
      for (const [name, query] of Object.entries(QUERIES)) {
        const { train, servedLists } = await trainAndServe(env, query, mode, { embedding, embed: true, queryVector: embedding.vectors.get(query) });
        for (const d of diffLists(train.lists, servedLists)) diffs.push(`${mode}/${name}: ${d}`);
        if (servedLists.some((l) => l.id === 'embedding')) {
          dense += 1;
          assert.ok(train.lists.some((l) => l.id === 'embedding'), `${mode}/${name}: training ranks the embedding channel`);
        }
      }
    }
    assert.deepEqual(diffs, []);
    assert.ok(dense > 0, 'probe must reach the embedding channel');

    // The encoder gone, the vectors are still stored: the channel cannot be trained, and says so.
    await writeFile(join(env.root, 'simt.json'), JSON.stringify({}));
    const gone = new DatabaseSync(join(env.root, SQLITE_FILE));
    try {
      assert.deepEqual((await encodeTrainingQueries(gone, env.root, env)).state, { trained: false, reason: 'no-encoder' });
      assert.ok(readEmbeddingsFromDb(gone).length > 0);
    } finally {
      gone.close();
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('RV35: an index with no vectors leaves the embedding channel untrained and records why', async () => {
  const env = await stage();
  const db = new DatabaseSync(join(env.root, SQLITE_FILE));
  let encoded;
  try {
    encoded = await encodeTrainingQueries(db, env.root, env);
  } finally {
    db.close();
  }
  assert.deepEqual(encoded.state, { trained: false, reason: 'no-vectors' });
  const built = buildTrainingSet({
    root: env.root, commitRecords: [env.headCommit, ...PARENTS], ftsRows: env.ftsRows, files: env.files,
    symbols: env.symbols, edges: env.edges, symbolEdges: env.symbolEdges, force: true, embedding: encoded,
  });
  assert.deepEqual(built.state.embedding, { trained: false, reason: 'no-vectors' });
  assert.ok(built.examples.every((ex) => ex.candidates.every((c) => !c.channels.embedding)));
});
