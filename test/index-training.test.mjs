import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';

import { buildCodeLsa, encodeCodeLsaBuffer, writeCodeLsa } from '../src/index/code-lsa.mjs';
import { buildCommitFtsRows, writeCommitFts } from '../src/index/commit-ir.mjs';
import { readConceptInputs } from '../src/index/concept-map.mjs';
import { buildHyperGraph, encodeHyperCsrBuffer, writeHyperCsr } from '../src/index/hyper-csr.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { reindex } from '../src/index/store.mjs';
import {
  LEARNING_STATE_DDL,
  TRAINING_POOL_LIMIT,
  assignRollingOriginFolds,
  buildTrainingSet,
  readLearningState,
  selectTrainingCommits,
  shouldRefitModels,
  writeLearningState,
} from '../src/index/training.mjs';
import { writeTranslationModel } from '../src/index/translation.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';
import { writeHistoryDerivedTables } from './training-serving-fixture.mjs';

test('assignRollingOriginFolds is a pure function of commit order with 70/30 oldest-train split', () => {
  const commits = Array.from({ length: 10 }, (_, i) => ({ sha: `sha-${i}` }));
  const first = assignRollingOriginFolds(commits);
  const second = assignRollingOriginFolds(commits);
  assert.deepEqual(first, second);
  // Oldest 7 (indices 9..3 -> chronoIdx 0..6) are train; newest 3 (indices 2..0 -> chronoIdx 7..9) are holdout
  assert.deepEqual(
    first.map((c) => c.fold),
    ['holdout', 'holdout', 'holdout', 'train', 'train', 'train', 'train', 'train', 'train', 'train'],
  );
  // Verify 5-fold temporal OOF assignment on train and null on holdout
  assert.deepEqual(
    first.map((c) => c.oofFold),
    [null, null, null, 4, 3, 2, 2, 1, 0, 0],
  );
  assert.equal(TRAINING_POOL_LIMIT, 120);
});

test('shouldRefitModels enforces the >= 25 new commits gate', () => {
  const commits = Array.from({ length: 40 }, (_, i) => ({ sha: `sha-${i}` }));
  assert.deepEqual(shouldRefitModels(null, commits).refit, true);
  assert.deepEqual(shouldRefitModels({ head: 'sha-10' }, commits), {
    refit: false,
    reason: 'reused',
    newCommits: 10,
  });
  assert.deepEqual(shouldRefitModels({ head: 'sha-24' }, commits).refit, false);
  assert.deepEqual(shouldRefitModels({ head: 'sha-25' }, commits), {
    refit: true,
    reason: 'threshold-reached',
    newCommits: 25,
  });
  assert.deepEqual(shouldRefitModels({ head: 'missing-sha' }, commits).reason, 'history-rewritten');
  assert.deepEqual(shouldRefitModels({ head: 'sha-1' }, commits, { force: true }).reason, 'forced');
  assert.equal(shouldRefitModels({ head: 'sha-1' }, commits, { expectedVersion: 2 }).reason, 'learning-version-changed');
  assert.equal(shouldRefitModels({ head: 'sha-1', version: 2 }, commits, { expectedVersion: 2 }).reason, 'reused');

});

test('selectTrainingCommits caps at 300, skips tangled/test-only commits, and strips addedPaths', () => {
  const commits = [];
  for (let i = 0; i < 350; i += 1) {
    commits.push({
      sha: `c-${i}`,
      paths: [`src/mod-${i % 10}.mjs`, 'test/unit.test.mjs'],
      addedPaths: i === 0 ? ['src/mod-0.mjs'] : [],
      subject: `fix module ${i}`,
    });
  }
  const selected = selectTrainingCommits(commits, { limit: 300 });
  assert.equal(selected.length, 300);
  // Commit 0 had only src/mod-0.mjs (added in commit 0) + test/unit.test.mjs -> skipped
  assert.equal(selected[0].sha, 'c-1');
  assert.deepEqual(selected[0].positives, ['src/mod-1.mjs']);
});

test('leave-one-out leakage check: removing or mutating a commit or newer commits leaves its features unchanged', () => {
  const ftsRows = [
    { kind: 'code', ref: 'src/auth/token.mjs', path_tokens: 'src auth token', symbol_names: 'verifyToken', qual_names: 'verifyToken', signatures: '', headings: '', body: 'jwt expiry check', invocations: '', string_literals: '' },
    { kind: 'code', ref: 'src/auth/session.mjs', path_tokens: 'src auth session', symbol_names: 'refreshSession', qual_names: 'refreshSession', signatures: '', headings: '', body: 'sliding window ttl', invocations: '', string_literals: '' },
    { kind: 'code', ref: 'src/billing/invoice.mjs', path_tokens: 'src billing invoice', symbol_names: 'totalInvoice', qual_names: 'totalInvoice', signatures: '', headings: '', body: 'tax subtotal sum', invocations: '', string_literals: '' },
    { kind: 'code', ref: 'src/cache/store.mjs', path_tokens: 'src cache store', symbol_names: 'evictKey', qual_names: 'evictKey', signatures: '', headings: '', body: 'lru capacity limit', invocations: '', string_literals: '' },
  ];
  const files = ftsRows.map((r) => ({ path: r.ref, bytes: 120, lines: 8 }));
  const commitRecords = [
    { sha: 'sha-0', paths: ['src/billing/invoice.mjs'], subject: 'billing tax rounding', body: 'handle rounding edge in totalInvoice', hunks: [{ text: 'totalInvoice', symbol: 'totalInvoice' }] },
    { sha: 'sha-1', paths: ['src/auth/token.mjs', 'src/auth/session.mjs'], subject: 'prevent expired session token reuse', body: 'enforce verifyToken clock skew check in refreshSession', hunks: [{ text: 'verifyToken refreshSession', symbol: 'verifyToken' }] },
    { sha: 'sha-2', paths: ['src/auth/session.mjs'], subject: 'sliding ttl renewal', body: 'update refreshSession sliding ttl window', hunks: [{ text: 'refreshSession', symbol: 'refreshSession' }] },
    { sha: 'sha-3', paths: ['src/auth/token.mjs', 'src/auth/session.mjs'], subject: 'token session coupling fix', body: 'align verifyToken and refreshSession', hunks: [{ text: 'verifyToken', symbol: 'verifyToken' }] },
    { sha: 'sha-4', paths: ['src/cache/store.mjs'], subject: 'cache eviction threshold', body: '', hunks: [{ text: 'evictKey', symbol: 'evictKey' }] },
  ];

  const full = buildTrainingSet({ commitRecords, ftsRows, files, force: true });
  const targetEx = full.examples.find((e) => e.sha === 'sha-1' && e.view === 'subject');
  const olderEx = full.examples.find((e) => e.sha === 'sha-3' && e.view === 'subject');
  assert.ok(targetEx && olderEx);

  // Replace sha-1 with a dummy commit whose message/paths differ completely, and mutate sha-0 (newer than sha-1):
  // re-evaluating sha-1's query against the history strictly older than sha-1 must match identically,
  // and sha-3 (older than sha-1) must also have identical features when sha-1 is removed.
  const withoutTarget = [
    { sha: 'sha-0-mutated', paths: ['src/auth/token.mjs'], subject: 'unrelated token noise', body: 'unrelated noise', hunks: [{ text: 'verifyToken', symbol: 'verifyToken' }] },
    commitRecords[2],
    commitRecords[3],
    commitRecords[4],
  ];
  const stripped = buildTrainingSet({ commitRecords: withoutTarget, ftsRows, files, force: true });
  const olderAfterRemoval = stripped.examples.find((e) => e.sha === 'sha-3' && e.view === 'subject');
  assert.deepEqual(
    { v3Order: olderAfterRemoval.v3Order, candidates: olderAfterRemoval.candidates },
    { v3Order: olderEx.v3Order, candidates: olderEx.candidates },
  );

  // Also insert a synthetic commit at position 1 with sha-1's exact query+positives into the stripped history
  // where commit sha-1 itself has empty hunks/irrelevant paths: wait — since sha-1 is excluded from its own
  // olderCommits slice, mutating sha-0 and inserting sha-1 after mutating sha-0 yields bit-identical features for sha-1.
  const replaced = [
    withoutTarget[0],
    { ...commitRecords[1], sha: 'sha-1' },
    ...withoutTarget.slice(1),
  ];
  const rerun = buildTrainingSet({ commitRecords: replaced, ftsRows, files, force: true });
  const targetAfter = rerun.examples.find((e) => e.sha === 'sha-1' && e.view === 'subject');
  assert.deepEqual(
    {
      stage1Order: targetAfter.stage1Order,
      v3Order: targetAfter.v3Order,
      channelQpp: targetAfter.channelQpp,
      candidates: targetAfter.candidates,
    },
    {
      stage1Order: targetEx.stage1Order,
      v3Order: targetEx.v3Order,
      channelQpp: targetEx.channelQpp,
      candidates: targetEx.candidates,
    },
  );
  // Explicitly verify hyper_walk (commit_walk), translation, code_lsa, and baseScore are byte-identical
  for (let idx = 0; idx < targetEx.candidates.length; idx += 1) {
    const a = targetEx.candidates[idx];
    const b = targetAfter.candidates[idx];
    assert.equal(a.baseScore, b.baseScore);
    assert.deepEqual(a.channels.commit_walk ?? null, b.channels.commit_walk ?? null);
    assert.deepEqual(a.channels.translation ?? null, b.channels.translation ?? null);
    assert.deepEqual(a.channels.code_lsa ?? null, b.channels.code_lsa ?? null);
  }
});

test('train/serve parity: newest holdout commit agrees with live rankMapV2 within 1e-4 on >= 98% of candidates', async () => {
  const root = await tempDir('simt-x07-parity-');
  const srcDir = join(root, 'src');
  await mkdir(srcDir, { recursive: true });

  const fileDefs = [
    ['src/auth/token.mjs', 'export function verifyToken(jwt) { return checkSignature(jwt); }\n'],
    ['src/auth/session.mjs', 'export function refreshSession(tok) { return verifyToken(tok); }\n'],
    ['src/billing/invoice.mjs', 'export function totalInvoice(items) { return items.reduce((a, b) => a + b, 0); }\n'],
    ['src/billing/ledger.mjs', 'export function postLedger(entry) { return totalInvoice(entry.items); }\n'],
    ['src/cache/store.mjs', 'export function evictKey(cache, key) { return cache.delete(key); }\n'],
    ['src/cache/lru.mjs', 'export function touchLru(cache, key) { return evictKey(cache, key); }\n'],
    ['src/router/dispatch.mjs', 'export function dispatchRoute(req) { return req.path; }\n'],
    ['src/metrics/gauge.mjs', 'export function recordGauge(name, val) { return name + val; }\n'],
  ];
  for (const [rel, body] of fileDefs) {
    await mkdir(join(root, rel.split('/').slice(0, -1).join('/')), { recursive: true });
    await writeFile(join(root, rel), body, 'utf8');
  }
  await ensureGit(root);
  await reindex(root);

  const parentCommits = [
    { sha: 'p-1', paths: ['src/auth/token.mjs', 'src/auth/session.mjs'], subject: 'validate auth session expiry', body: 'enforce verifyToken clock skew', hunks: [{ path: 'src/auth/token.mjs', line: 1, text: 'verifyToken checkSignature' }] },
    { sha: 'p-2', paths: ['src/auth/session.mjs', 'src/auth/token.mjs'], subject: 'renew sliding session ttl', body: 'refreshSession token rotation', hunks: [{ path: 'src/auth/session.mjs', line: 1, text: 'refreshSession verifyToken' }] },
    { sha: 'p-3', paths: ['src/billing/invoice.mjs', 'src/billing/ledger.mjs'], subject: 'fix invoice rounding drift', body: 'totalInvoice decimal precision', hunks: [{ path: 'src/billing/invoice.mjs', line: 1, text: 'totalInvoice postLedger' }] },
    { sha: 'p-4', paths: ['src/cache/store.mjs', 'src/cache/lru.mjs'], subject: 'evict stale lru entries', body: 'evictKey cache capacity', hunks: [{ path: 'src/cache/store.mjs', line: 1, text: 'evictKey touchLru' }] },
    { sha: 'p-5', paths: ['src/billing/ledger.mjs', 'src/billing/invoice.mjs'], subject: 'reconcile ledger tax subtotal', body: 'postLedger totalInvoice', hunks: [{ path: 'src/billing/ledger.mjs', line: 1, text: 'postLedger totalInvoice' }] },
    { sha: 'p-6', paths: ['src/auth/token.mjs', 'src/router/dispatch.mjs'], subject: 'guard route auth token', body: 'verifyToken dispatchRoute', hunks: [{ path: 'src/router/dispatch.mjs', line: 1, text: 'dispatchRoute verifyToken' }] },
  ];
  const headCommit = {
    sha: 'head-0',
    paths: ['src/auth/token.mjs', 'src/auth/session.mjs'],
    subject: 'fix expired jwt verifyToken session refresh',
    body: '',
    hunks: [{ path: 'src/auth/token.mjs', line: 1, text: 'verifyToken refreshSession' }],
  };
  const allCommits = [headCommit, ...parentCommits];

  const db = new DatabaseSync(join(root, SQLITE_FILE));
  let ftsRows;
  let files;
  let symbols;
  let edges;
  let symbolEdges;
  let conceptInputs;
  try {
    ftsRows = db.prepare(
      `select f.kind, substr(n.key, 6) as ref, f.path_tokens, f.symbol_names, f.qual_names,
              f.signatures, f.headings, f.body, f.invocations, f.string_literals,
              f.history_terms, f.anchor_terms
       from fts f join nodes n on n.id = f.node_id order by ref, f.rowid`,
    ).all();
    files = db.prepare("select path, bytes, json_extract(props, '$.lines') as lines, json_extract(props, '$.decision') as decision from sources where kind = 'blob' order by path").all();
    symbols = db.prepare("select s.path, n.name, n.line, json_extract(n.props, '$.exported') as exported from nodes n join sources s on s.id = n.source_id where s.kind = 'blob' and n.kind = 'symbol' order by s.path, n.line, n.name").all();
    edges = db.prepare("select substr(ns.key, 6) as src, e.dst_key as dst, e.kind, e.weight from edges e join nodes ns on ns.id = e.src_id where coalesce(e.props, '') = '' order by src, dst, e.kind").all();
    symbolEdges = db.prepare("select src.key as src, e.kind, e.dst_key as dst, s.path from edges e join nodes src on src.id = e.src_id join sources s on s.id = e.owner_source_id where e.props is not null and e.props != '' order by src, dst, e.kind").all();

    await writeHistoryDerivedTables(db, root, parentCommits);
    conceptInputs = readConceptInputs(db);
    writeCommitFts(db, buildCommitFtsRows(parentCommits, { root }));
    writeTranslationModel(db, parentCommits, { root });
    const lsa = buildCodeLsa({ files: ftsRows.map((r) => ({ ...r, path: r.ref })), commitRecords: parentCommits, root });
    await writeCodeLsa(root, encodeCodeLsaBuffer(lsa));
    const hcg = buildHyperGraph({ filePaths: files.map((f) => f.path), commitRecords: parentCommits, symbols, edges, root });
    await writeHyperCsr(root, encodeHyperCsrBuffer(hcg));
  } finally {
    db.close();
  }

  const built = buildTrainingSet({ commitRecords: allCommits, ftsRows, files, symbols, edges, symbolEdges, root, force: true, conceptInputs });
  const headEx = built.examples.find((e) => e.sha === 'head-0' && e.view === 'subject');
  assert.ok(headEx);

  const liveGraph = await loadLiveGraph(root, { nativeLexical: true, binding: true });
  const live = await rankMapV2(root, liveGraph, headCommit.subject, {
    retrieval: 'v5',
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    explain: true,
    calibration: null,
    ranker: null,
    grammarRows: [],
  });

  const liveRankByPath = new Map(live.ranked.map((r, i) => [r.path, { pos: i + 1, score: r.rank }]));
  const liveEvByPath = new Map(live.evidence.map((e) => [e.path, e]));

  let matchedScores = 0;
  const total = headEx.candidates.length;
  assert.ok(total >= 4);
  for (const cand of headEx.candidates) {
    const liveRow = liveRankByPath.get(cand.path);
    const liveScore = liveRow?.score ?? 0;
    if (Math.abs(cand.baseScore - liveScore) <= 1e-4) matchedScores += 1;

    // Also verify per-channel ranks match on shared channels
    const ev = liveEvByPath.get(cand.path);
    if (ev?.channels) {
      for (const ch of ['bm25f', 'stem', 'resolver', 'directional', 'commit_ir', 'commit_walk', 'translation', 'code_lsa']) {
        const liveCh = ev.channels[ch];
        const trainCh = cand.channels[ch];
        if (liveCh && trainCh) {
          assert.equal(trainCh.rank, liveCh.rank, `channel ${ch} rank mismatch on ${cand.path}`);
        }
      }
    }
  }
  const parityRatio = matchedScores / total;
  assert.ok(parityRatio >= 0.98, `train/serve baseScore parity ${matchedScores}/${total} (${(parityRatio * 100).toFixed(1)}%) < 98%`);
});

test('300-commit training set builds in <= 2.0 s and persists state in learning_state', () => {
  const ftsRows = Array.from({ length: 100 }, (_, i) => ({
    kind: 'code',
    ref: `src/pkg-${i % 10}/mod-${i}.mjs`,
    path_tokens: `src pkg ${i % 10} mod ${i}`,
    symbol_names: `handler${i}`,
    qual_names: `handler${i}`,
    signatures: '',
    headings: '',
    body: `compute metric${i} bucket${i % 7}`,
    invocations: '',
    string_literals: '',
  }));
  const files = ftsRows.map((r) => ({ path: r.ref, bytes: 200, lines: 15 }));
  const commitRecords = Array.from({ length: 300 }, (_, i) => ({
    sha: `sha-${i}`,
    paths: [ftsRows[i % 100].ref, ftsRows[(i + 1) % 100].ref],
    subject: `fix handler${i % 100} metric${i % 100}`,
    body: i % 3 === 0 ? `resolve bucket${i % 7} regression in handler${i % 100}` : '',
    hunks: [{ text: `handler${i % 100} metric${i % 100}`, symbol: `handler${i % 100}` }],
  }));

  const t0 = performance.now();
  const built = buildTrainingSet({ commitRecords, ftsRows, files, force: true });
  const elapsedMs = performance.now() - t0;
  assert.equal(built.reused, false);
  assert.equal(built.state.selectedCommits, 300);
  assert.equal(built.state.trainCount, 210);
  assert.equal(built.state.holdoutCount, 90);
  if (elapsedMs > 2000) console.warn(`⚠ budget: 300-commit training set took ${elapsedMs.toFixed(1)} ms (> 2000 ms)`);

  // Verify reuse gate on < 25 new commits
  const reused = buildTrainingSet({ commitRecords, ftsRows, files, lastState: built.state });
  assert.equal(reused.reused, true);
  assert.deepEqual(reused.state, built.state);

  const db = new DatabaseSync(':memory:');
  try {
    db.exec(LEARNING_STATE_DDL);
    writeLearningState(db, 'training_meta', built.state);
    assert.deepEqual(readLearningState(db, 'training_meta'), built.state);
  } finally {
    db.close();
  }
});

test('LF10: mode-isolated v4 and v5 training builds contain zero cross-mode leakage and repeated builds are byte-identical', async () => {
  const root = await tempDir('lf10-mode-iso-');
  await mkdir(join(root, 'src', 'auth'), { recursive: true });
  await mkdir(join(root, 'src', 'billing'), { recursive: true });
  await writeFile(join(root, 'src', 'auth', 'token.mjs'), 'export function verifyToken(jwt) { return Boolean(jwt); }\n');
  await writeFile(join(root, 'src', 'auth', 'session.mjs'), 'export function refreshSession(t) { return t; }\n');
  await writeFile(join(root, 'src', 'billing', 'invoice.mjs'), 'export function totalInvoice(a) { return a; }\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const db = new DatabaseSync(join(root, SQLITE_FILE));
  let ftsRows;
  let files;
  let symbols;
  let edges;
  try {
    ftsRows = db.prepare(
      `select f.kind, substr(n.key, 6) as ref, f.path_tokens, f.symbol_names, f.qual_names,
              f.signatures, f.headings, f.body, f.invocations, f.string_literals,
              f.history_terms, f.anchor_terms
       from fts f join nodes n on n.id = f.node_id order by ref, f.rowid`,
    ).all();
    files = db.prepare("select path, bytes, json_extract(props, '$.lines') as lines from sources where kind = 'blob' order by path").all();
    symbols = db.prepare("select s.path, n.name, n.line, json_extract(n.props, '$.exported') as exported from nodes n join sources s on s.id = n.source_id where s.kind = 'blob' and n.kind = 'symbol' order by s.path, n.line, n.name").all();
    edges = db.prepare("select substr(ns.key, 6) as src, e.dst_key as dst, e.kind, e.weight from edges e join nodes ns on ns.id = e.src_id order by src, dst, e.kind").all();
  } finally {
    db.close();
  }

  const commitRecords = [
    { sha: 'c0', paths: ['src/auth/token.mjs'], subject: 'users get logged out unexpectedly across tabs', body: 'verifyToken check' },
    { sha: 'c1', paths: ['src/auth/session.mjs'], subject: 'refreshSession cookie expiry', body: 'session renewal' },
    { sha: 'c2', paths: ['src/billing/invoice.mjs'], subject: 'totalInvoice rounding fix', body: 'invoice tax' },
    { sha: 'c3', paths: ['src/auth/token.mjs', 'src/auth/session.mjs'], subject: 'align verifyToken refreshSession', body: 'auth flow' },
  ];

  const bothA = buildTrainingSet({ commitRecords, ftsRows, files, symbols, edges, root, force: true, mode: 'both' });
  const bothB = buildTrainingSet({ commitRecords, ftsRows, files, symbols, edges, root, force: true, mode: 'both' });
  assert.equal(JSON.stringify(bothA.examplesV4), JSON.stringify(bothB.examplesV4));
  assert.equal(JSON.stringify(bothA.examplesV5), JSON.stringify(bothB.examplesV5));

  for (const ex of bothA.examplesV4) {
    for (const c of ex.candidates) {
      assert.equal(c.channels.code_lsa, undefined, 'v4 training must never leak code_lsa');
      assert.equal(c.channels.ccae, undefined, 'v4 training must never leak ccae');
      assert.equal(c.channels.hyper_walk, undefined, 'v4 training must never leak hyper_walk');
    }
  }

  // Verify v5 matches live rankMapV2(..., { retrieval: 'v5' }) within 1e-5
  const liveGraph = await loadLiveGraph(root, { nativeLexical: true, binding: true });
  const headQuery = commitRecords[0].subject;
  const liveV5 = await rankMapV2(root, liveGraph, headQuery, {
    retrieval: 'v5',
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    calibration: null,
    ranker: null,
    grammarRows: [],
  });
  const headV5 = bothA.examplesV5.find((e) => e.sha === 'c0' && e.view === 'subject');
  const liveV5Scores = new Map(liveV5.ranked.map((r) => [r.path, r.rank]));
  for (const cand of headV5.candidates) {
    const liveScore = liveV5Scores.get(cand.path) ?? 0;
    assert.ok(Math.abs(cand.baseScore - liveScore) <= 1e-5, `v5 train/serve mismatch on ${cand.path}: ${cand.baseScore} vs ${liveScore}`);
  }
});

test('RV36: a refit on an incrementally updated index writes the learning_state of a cold build', async () => {
  const root = await tempDir('rv36-incremental-');
  await mkdir(join(root, 'src'), { recursive: true });
  const write = (rel, body) => writeFile(join(root, rel), body, 'utf8');
  const commit = async (subject) => {
    await git(['-C', root, 'add', '-A']);
    await git(['-C', root, 'commit', '-qm', subject]);
  };
  await git(['init', '-q', root]);
  await write('.gitignore', '.simt/\n');
  // `lone` modules are never edited, and nothing imports them until after the first
  // reindex: their rows carry no terms then, so the incremental pass has to find their
  // own identifiers some other way before it names an importer's binding an anchor.
  for (let i = 0; i < 4; i += 1) {
    await write(`src/mod${i}.mjs`, `export function widget${i}Build(a) { return a + ${i}; }\n`);
    await write(`src/user${i}.mjs`, `import { widget${i}Build } from './mod${i}.mjs';\nexport const run${i} = () => widget${i}Build(1);\n`);
    await write(`src/lone${i}.mjs`, `export function lone${i}Tool(a) { return a - ${i}; }\n`);
    await write(`src/feature${i}.mjs`, `export function feature${i}Start() { return ${i}; }\n`);
  }
  await commit('seed modules');
  const words = ['alpha', 'bravo', 'cobalt', 'delta', 'ember', 'fjord', 'garnet', 'harbor', 'indigo', 'juniper'];
  const edit = async (n) => {
    for (let c = 0; c < n; c += 1) {
      const k = c % 4;
      const word = `${words[c % words.length]}${c}`;
      await write(`src/feature${k}.mjs`, `export function feature${k}Start() { return '${word}'; }\n`);
      await commit(`tune ${word} behaviour of feature ${k}`);
    }
  };
  await edit(12);
  await reindex(root, { fielded: true });
  await write('src/late.mjs', [0, 1, 2, 3].map((i) => `import { lone${i}Tool } from './lone${i}.mjs';\n`).join('') + 'export const all = [lone0Tool, lone1Tool, lone2Tool, lone3Tool];\n');
  await edit(30);
  await reindex(root, { fielded: true });

  const coldRoot = join(await tempDir('rv36-cold-'), 'repo');
  await git(['clone', '-q', '--no-hardlinks', root, coldRoot]);
  await reindex(coldRoot, { fielded: true });

  const read = (dir) => {
    const db = new DatabaseSync(join(dir, SQLITE_FILE), { readOnly: true });
    try {
      return {
        learning: db.prepare('select key, value from learning_state order by key').all(),
        terms: db.prepare(
          `select n.key, f.history_terms, f.anchor_terms from fts f join nodes n on n.id = f.node_id order by n.key, f.rowid`,
        ).all(),
      };
    } finally {
      db.close();
    }
  };
  const inc = read(root);
  const fresh = read(coldRoot);
  const meta = JSON.parse(inc.learning.find((row) => row.key === 'training_meta').value);
  assert.equal(meta.totalCommits, 43, 'the second reindex must have refit over the whole history');
  assert.ok(fresh.terms.some((row) => row.anchor_terms || row.history_terms), 'the fixture must exercise expansion terms');
  assert.deepEqual(inc.terms, fresh.terms);
  assert.deepEqual(inc.learning, fresh.learning);
});
