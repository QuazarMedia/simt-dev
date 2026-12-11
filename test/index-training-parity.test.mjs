import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { buildCodeLsa, encodeCodeLsaBuffer, writeCodeLsa } from '../src/index/code-lsa.mjs';
import { buildV4ChannelRegistry } from '../src/index/channels.mjs';
import { buildCommitCsr, buildCommitGraphRows, encodeCommitCsrBuffer, writeCommitCsr } from '../src/index/commit-walk.mjs';
import { buildCommitFtsRows, writeCommitFts } from '../src/index/commit-ir.mjs';
import { buildHyperGraph, encodeHyperCsrBuffer, writeHyperCsr } from '../src/index/hyper-csr.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { reindex } from '../src/index/store.mjs';
import { buildTrainingSet } from '../src/index/training.mjs';
import { buildStaticTrainingContext, createCausalServeEvaluator } from '../src/index/training-channels.mjs';
import { writeTranslationModel } from '../src/index/translation.mjs';
import { ensureGit, tempDir } from './fixture.mjs';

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

async function stage({ extraFiles = [], extraParents = [] } = {}) {
  const root = await tempDir('rv12-parity-');
  for (const [rel, body] of [...FILES, ...extraFiles]) {
    await mkdir(join(root, rel.split('/').slice(0, -1).join('/')), { recursive: true });
    await writeFile(join(root, rel), body, 'utf8');
  }
  await ensureGit(root);
  await reindex(root);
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
    tables = { ftsRows, files, symbols, edges, symbolEdges };
    writeCommitFts(db, buildCommitFtsRows(parents, { root }));
    writeTranslationModel(db, parents, { root });
    const lsa = buildCodeLsa({ files: ftsRows.map((r) => ({ ...r, path: r.ref })), commitRecords: parents, root });
    await writeCodeLsa(root, encodeCodeLsaBuffer(lsa));
    const csr = buildCommitCsr(buildCommitGraphRows(parents, { root }));
    await writeCommitCsr(root, encodeCommitCsrBuffer(csr));
    const hcg = buildHyperGraph({ filePaths: files.map((f) => f.path), commitRecords: PARENTS, symbols, edges, root });
    await writeHyperCsr(root, encodeHyperCsrBuffer(hcg));
  } finally {
    db.close();
  }
  return { root, headCommit, commitRecords, ...tables };
}

// The commit is scored at the live tree's own history position, with the serving
// options, so any difference left is the training path's and not the inputs'.
async function trainAndServe(env, query, mode) {
  const staticCtx = buildStaticTrainingContext({
    root: env.root, ftsRows: env.ftsRows, files: env.files, symbols: env.symbols,
    edges: env.edges, symbolEdges: env.symbolEdges,
  });
  const evaluate = createCausalServeEvaluator(
    staticCtx, env.commitRecords, staticCtx.paths, new Map(env.commitRecords.map((_, i) => [i, new Set()])), { mode },
  );
  const train = evaluate({ historyIndex: 0 }, query);

  const registry = buildV4ChannelRegistry();
  let servedCtx = null;
  let servedLists = null;
  const liveGraph = await loadLiveGraph(env.root, { nativeLexical: true, binding: true });
  const live = await rankMapV2(env.root, liveGraph, query, {
    retrieval: mode,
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
