import './isolate.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { assembleBrief } from '../src/brief/assemble.mjs';
import { fitConformalThreshold } from '../src/brief/conformal.mjs';
import { BMW_INDEX_FILE, encodeBmwBuffer } from '../src/index/bmw-index.mjs';
import { fitChannelCalibration } from '../src/index/calibrate.mjs';
import { buildCodeLsa, encodeCodeLsaBuffer, LATENT_SVD_FILE } from '../src/index/code-lsa.mjs';
import { COMMIT_CSR_FILE } from '../src/index/commit-walk.mjs';
import { CSR_FILE } from '../src/index/csr-snapshot.mjs';
import { buildHyperGraph, decodeHyperCsrBuffer, encodeHyperCsrBuffer, HYPER_CSR_FILE } from '../src/index/hyper-csr.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { fitMonotoneGam } from '../src/index/ranker.mjs';
import { retrievalMode } from '../src/index/retrieval-mode.mjs';
import { reindex } from '../src/index/store.mjs';
import { handle } from '../src/mcp/server.mjs';
import { TOOLS } from '../src/mcp/tools.mjs';
import { renderJson, run } from '../src/run.mjs';
import { git } from './fixture.mjs';
import { req } from './mcp-fixture.mjs';

function dumpLearningState(root) {
  const db = new DatabaseSync(join(root, SQLITE_FILE), { readOnly: true });
  try {
    const hasTable = Boolean(
      db.prepare("select 1 from sqlite_master where type = 'table' and name = 'learning_state'").get(),
    );
    if (!hasTable) return [];
    return db.prepare('select key, value from learning_state order by key').all();
  } finally {
    db.close();
  }
}

async function withStagedV5Repo(fn) {
  const root = await mkdtemp(join(tmpdir(), 'v5-determinism-'));
  try {
    const files = {
      'package.json': `${JSON.stringify({ name: 'v5-det-fixture', type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
      '.gitignore': '.simt/\n',
      'src/auth/session.mjs': [
        'import { issueToken, verifySignature } from "./token.mjs";',
        'export function refreshSession(accountId, secret) {',
        '  const token = issueToken(accountId, secret);',
        '  return { accountId, active: verifySignature(token, secret), token };',
        '}',
        'export function revokeSession(sessionState) {',
        '  return { ...sessionState, active: false };',
        '}',
      ].join('\n') + '\n',
      'src/auth/token.mjs': [
        'export function issueToken(accountId, secret) {',
        '  return `${accountId}:${secret.length}:v1`;',
        '}',
        'export function verifySignature(token, secret) {',
        '  return token.endsWith(`:${secret.length}:v1`);',
        '}',
      ].join('\n') + '\n',
      'src/billing/invoice.mjs': [
        'export function computeInvoice(items) {',
        '  return items.reduce((sum, item) => sum + Math.round(item.cents), 0);',
        '}',
        'export function applyTaxRounding(cents, rateBps) {',
        '  return Math.round((cents * rateBps) / 10000);',
        '}',
      ].join('\n') + '\n',
      'src/billing/ledger.mjs': [
        'import { applyTaxRounding, computeInvoice } from "./invoice.mjs";',
        'export function postLedger(items, rateBps = 500) {',
        '  const subtotal = computeInvoice(items);',
        '  const tax = applyTaxRounding(subtotal, rateBps);',
        '  return { subtotal, tax, total: subtotal + tax };',
        '}',
      ].join('\n') + '\n',
      'src/ledger/reconcile.mjs': [
        'import { postLedger } from "../billing/ledger.mjs";',
        'export function reconcileStatement(entries) {',
        '  return entries.map((entry) => postLedger(entry.items, entry.rateBps));',
        '}',
      ].join('\n') + '\n',
      'test/session.test.mjs': [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { refreshSession, revokeSession } from "../src/auth/session.mjs";',
        'test("session lifecycle", () => {',
        '  const s = refreshSession("acct1", "key123");',
        '  assert.equal(s.active, true);',
        '  assert.equal(revokeSession(s).active, false);',
        '});',
      ].join('\n') + '\n',
      'test/invoice.test.mjs': [
        'import assert from "node:assert/strict";',
        'import { test } from "node:test";',
        'import { postLedger } from "../src/billing/ledger.mjs";',
        'test("ledger posting", () => {',
        '  assert.equal(postLedger([{ cents: 1000 }], 500).total, 1050);',
        '});',
      ].join('\n') + '\n',
      'docs/auth-architecture.md': [
        '# Authentication Architecture',
        '',
        'Session renewal delegates credential signing to [token](../src/auth/token.mjs) via [session](../src/auth/session.mjs).',
      ].join('\n') + '\n',
      'docs/billing-architecture.md': [
        '# Billing Architecture',
        '',
        'Ledger settlement combines [invoice](../src/billing/invoice.mjs) rounding and [ledger](../src/billing/ledger.mjs) posting.',
      ].join('\n') + '\n',
    };

    for (const [rel, text] of Object.entries(files)) {
      const abs = join(root, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, text, 'utf8');
    }

    const baseTime = Date.UTC(2026, 2, 1, 0, 0, 0) / 1000;
    const envAt = (step) => {
      const stamp = `${baseTime + step * 60} +0000`;
      return { GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp };
    };

    await git(['init', '-q'], { cwd: root });
    await git(['add', '-A'], { cwd: root });
    await git(['commit', '-qm', 'chore: initial fixture'], { cwd: root, env: envAt(0) });

    const commits = [
      ['fix(auth): keep session active when cookie lease refreshes', {
        'src/auth/session.mjs': (s) => `${s}// refresh lease guard 1\n`,
        'src/auth/token.mjs': (s) => `${s}// signature length guard 1\n`,
      }],
      ['feat(auth): propagate accountId through issueToken and refreshSession', {
        'src/auth/session.mjs': (s) => `${s}// propagate accountId 2\n`,
        'test/session.test.mjs': (s) => `${s}// assert accountId 2\n`,
      }],
      ['fix(billing): round invoice cents before applying tax rounding', {
        'src/billing/invoice.mjs': (s) => `${s}// integer cents rounding 3\n`,
        'src/billing/ledger.mjs': (s) => `${s}// subtotal rounding alignment 3\n`,
      }],
      ['feat(ledger): reconcile statement batches through postLedger', {
        'src/billing/ledger.mjs': (s) => `${s}// ledger batch hook 4\n`,
        'src/ledger/reconcile.mjs': (s) => `${s}// statement batch reconcile 4\n`,
      }],
      ['docs(auth): document token signature validation in session flow', {
        'docs/auth-architecture.md': (s) => `${s}\nSignature checks preserve cookie integrity across reloads.\n`,
        'src/auth/token.mjs': (s) => `${s}// documented signature check 5\n`,
      }],
      ['fix(auth): clear active flag during revokeSession transition', {
        'src/auth/session.mjs': (s) => `${s}// revoke active flag 6\n`,
        'test/session.test.mjs': (s) => `${s}// cover revokeSession 6\n`,
      }],
      ['fix(billing): stabilize basis point rounding in applyTaxRounding', {
        'src/billing/invoice.mjs': (s) => `${s}// bps tax guard 7\n`,
        'test/invoice.test.mjs': (s) => `${s}// assert tax rounding 7\n`,
      }],
      ['docs(billing): link statement reconciliation to ledger settlement', {
        'docs/billing-architecture.md': (s) => `${s}\nReconciliation runs in [reconcile](../src/ledger/reconcile.mjs).\n`,
        'src/ledger/reconcile.mjs': (s) => `${s}// linked to architecture doc 8\n`,
      }],
      ['fix(auth): reject empty secret in verifySignature', {
        'src/auth/token.mjs': (s) => `${s}// non-empty secret guard 9\n`,
        'src/auth/session.mjs': (s) => `${s}// verify non-empty secret 9\n`,
      }],
      ['feat(billing): include rateBps default in postLedger calculations', {
        'src/billing/ledger.mjs': (s) => `${s}// default rateBps 10\n`,
        'src/billing/invoice.mjs': (s) => `${s}// match rateBps scale 10\n`,
      }],
      ['test(ledger): verify reconcileStatement tax totals across entries', {
        'src/ledger/reconcile.mjs': (s) => `${s}// multi-entry tax total 11\n`,
        'test/invoice.test.mjs': (s) => `${s}// multi-entry check 11\n`,
      }],
      ['fix(auth): keep token suffix check deterministic across reloads', {
        'src/auth/token.mjs': (s) => `${s}// deterministic suffix 12\n`,
        'src/auth/session.mjs': (s) => `${s}// deterministic reload 12\n`,
      }],
      ['fix(billing): avoid negative cent drift in computeInvoice', {
        'src/billing/invoice.mjs': (s) => `${s}// non-negative cents 13\n`,
        'src/billing/ledger.mjs': (s) => `${s}// ledger non-negative check 13\n`,
      }],
      ['docs(auth): clarify refreshSession lease expiry invariants', {
        'docs/auth-architecture.md': (s) => `${s}\nLease expiry checks run on every token refresh.\n`,
        'src/auth/session.mjs': (s) => `${s}// lease expiry invariant 14\n`,
      }],
    ];

    for (let i = 0; i < commits.length; i += 1) {
      const [msg, edits] = commits[i];
      const touched = [];
      for (const [rel, fn] of Object.entries(edits)) {
        files[rel] = fn(files[rel]);
        await writeFile(join(root, rel), files[rel], 'utf8');
        touched.push(rel);
      }
      await git(['add', ...touched], { cwd: root });
      await git(['commit', '-qm', msg], { cwd: root, env: envAt(i + 1) });
    }

    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
}

const SIDECARS = [
  { file: BMW_INDEX_FILE, magic: 'SIMTBMW1', label: 'lexical.bmw' },
  { file: CSR_FILE, magic: 'SIMTCSR2', label: 'graph.csr' },
  { file: HYPER_CSR_FILE, magic: 'SIMTHCG1', label: 'hyper.csr' },
  { file: LATENT_SVD_FILE, magic: 'SIMTSVD1', label: 'latent.svd' },
  { file: COMMIT_CSR_FILE, magic: 'SIMTCW01', label: 'commit-graph.csr' },
];

test('1. repeated reindex builds produce byte-identical binary sidecars and learning_state rows', async () => {
  await withStagedV5Repo(async (root) => {
    await reindex(root, { fielded: true });

    const sidecars1 = {};
    for (const { file, magic, label } of SIDECARS) {
      const buf = await readFile(join(root, file));
      assert.equal(buf.subarray(0, 8).toString('ascii'), magic, `${label} magic mismatch`);
      assert.ok(buf.byteLength > 64, `${label} should be non-trivially populated`);
      sidecars1[label] = buf;
    }

    const hyper1 = decodeHyperCsrBuffer(sidecars1['hyper.csr']);
    assert.ok(hyper1 && hyper1.commitCount >= 10, 'hyper.csr must populate commit hyperedges');
    assert.ok(hyper1.docOffsets[hyper1.fileCount] > 0, 'hyper.csr must populate doc anchor links');

    const learning1 = dumpLearningState(root);
    const keys1 = learning1.map((r) => r.key);
    for (const expectedKey of [
      'calibration_v4', 'cal_adoption_v4', 'ranker_v4', 'ranker_adoption_v4', 'conformal_v4',
      'calibration_v5', 'cal_adoption_v5', 'ranker_v5', 'ranker_adoption_v5', 'conformal_v5',
      'file_recency',
    ]) {
      assert.ok(keys1.includes(expectedKey), `missing learning_state key ${expectedKey}`);
    }

    await rm(join(root, '.simt'), { recursive: true, force: true });
    await reindex(root, { fielded: true });

    for (const { file, label } of SIDECARS) {
      const buf2 = await readFile(join(root, file));
      assert.equal(
        sidecars1[label].equals(buf2),
        true,
        `${label} must be 100% byte-identical across clean reindex runs`,
      );
    }

    const learning2 = dumpLearningState(root);
    assert.deepEqual(learning2, learning1);
  });
});

test('2. reversed input order yields byte-identical Plan 0008 pure sidecar buffers and learning models', () => {
  // 2a. encodeBmwBuffer
  const bmwRows = [
    {
      rowid: 1,
      kind: 'code',
      ref: 'src/auth/session.mjs',
      path_tokens: 'src auth session mjs',
      symbol_names: 'refreshSession revokeSession',
      qual_names: 'session.refreshSession',
      signatures: 'refreshSession(accountId, secret)',
      imports_exports: 'refreshSession revokeSession issueToken',
      headings: '',
      body: 'refreshSession accountId active verifySignature token',
      invocations: 'issueToken verifySignature',
      string_literals: '',
      history_terms: 'cookie lease refresh',
      anchor_terms: 'auth architecture',
    },
    {
      rowid: 2,
      kind: 'code',
      ref: 'src/billing/invoice.mjs',
      path_tokens: 'src billing invoice mjs',
      symbol_names: 'computeInvoice applyTaxRounding',
      qual_names: 'invoice.computeInvoice',
      signatures: 'computeInvoice(items) applyTaxRounding(cents, rateBps)',
      imports_exports: 'computeInvoice applyTaxRounding',
      headings: '',
      body: 'computeInvoice cents round applyTaxRounding rateBps',
      invocations: 'reduce round',
      string_literals: '',
      history_terms: 'penny rounding tax',
      anchor_terms: 'billing ledger',
    },
    {
      rowid: 3,
      kind: 'docs',
      ref: 'docs/auth-architecture.md',
      path_tokens: 'docs auth architecture md',
      symbol_names: '',
      qual_names: '',
      signatures: '',
      imports_exports: '',
      headings: 'Authentication Architecture',
      body: 'Session renewal delegates credential signing to token via session',
      invocations: '',
      string_literals: '',
      history_terms: 'lease expiry signature',
      anchor_terms: 'session token',
    },
  ];
  const bmwFwd = encodeBmwBuffer(bmwRows, { build: 'b1', tree: 't1' });
  const bmwRev = encodeBmwBuffer([...bmwRows].reverse(), { build: 'b1', tree: 't1' });
  assert.equal(bmwFwd.subarray(0, 8).toString('ascii'), 'SIMTBMW1');
  assert.equal(bmwFwd.equals(bmwRev), true, 'encodeBmwBuffer must be invariant to row order');

  // 2b. buildHyperGraph + encodeHyperCsrBuffer
  const filePaths = [
    'src/auth/session.mjs',
    'src/auth/token.mjs',
    'src/billing/invoice.mjs',
    'src/billing/ledger.mjs',
    'docs/auth-architecture.md',
  ];
  const commitRecords = [
    {
      sha: 'aaaa0001',
      paths: ['src/auth/session.mjs', 'src/auth/token.mjs'],
      hunks: [
        { path: 'src/auth/session.mjs', line: 2 },
        { path: 'src/auth/token.mjs', line: 1 },
      ],
    },
    {
      sha: 'aaaa0002',
      paths: ['src/billing/invoice.mjs', 'src/billing/ledger.mjs'],
      hunks: [
        { path: 'src/billing/invoice.mjs', line: 2 },
        { path: 'src/billing/ledger.mjs', line: 2 },
      ],
    },
    {
      sha: 'aaaa0003',
      paths: ['src/auth/session.mjs', 'docs/auth-architecture.md'],
      hunks: [{ path: 'src/auth/session.mjs', line: 6 }],
    },
  ];
  const symbols = [
    { path: 'src/auth/session.mjs', name: 'refreshSession', line: 2 },
    { path: 'src/auth/session.mjs', name: 'revokeSession', line: 6 },
    { path: 'src/auth/token.mjs', name: 'issueToken', line: 1 },
    { path: 'src/billing/invoice.mjs', name: 'computeInvoice', line: 2 },
    { path: 'src/billing/ledger.mjs', name: 'postLedger', line: 2 },
  ];
  const edges = [
    { src: 'src/auth/session.mjs', dst: 'src/auth/token.mjs', kind: 'import' },
    { src: 'src/billing/ledger.mjs', dst: 'src/billing/invoice.mjs', kind: 'import' },
  ];
  const docAnchorRefs = [
    { src: 'docs/auth-architecture.md', target: 'src/auth/session.mjs' },
    { src: 'docs/auth-architecture.md', target: 'src/auth/token.mjs' },
  ];
  const governanceLinks = [
    { src: 'docs/auth-architecture.md', dst: 'src/auth/token.mjs' },
  ];
  const changeGrammar = [
    { lhs: 'src/auth/{x}.mjs', rhs: 'docs/{x}-architecture.md', support: 4, confidence: 0.75, lift: 3.1 },
  ];

  const hcgFwd = encodeHyperCsrBuffer(buildHyperGraph({
    filePaths,
    commitRecords,
    symbols,
    edges,
    docAnchorRefs,
    governanceLinks,
    changeGrammar,
    build: 'b1',
  }));
  const hcgRev = encodeHyperCsrBuffer(buildHyperGraph({
    filePaths: [...filePaths].reverse(),
    commitRecords: commitRecords.map((rec) => ({
      ...rec,
      paths: [...rec.paths].reverse(),
      hunks: [...rec.hunks].reverse(),
    })),
    symbols: [...symbols].reverse(),
    edges: [...edges].reverse(),
    docAnchorRefs: [...docAnchorRefs].reverse(),
    governanceLinks: [...governanceLinks].reverse(),
    changeGrammar: [...changeGrammar].reverse(),
    build: 'b1',
  }));
  assert.equal(hcgFwd.subarray(0, 8).toString('ascii'), 'SIMTHCG1');
  assert.equal(hcgFwd.equals(hcgRev), true, 'hyper.csr must be byte-identical under reversed inputs');

  // 2c. buildCodeLsa + encodeCodeLsaBuffer
  const lsaFiles = [
    {
      path: 'src/auth/session.mjs',
      path_tokens: 'src auth session',
      symbol_names: 'refreshSession revokeSession',
      qual_names: 'session refreshSession',
      headings: '',
      body: 'session token lease cookie verifySignature active accountId',
      string_literals: '',
    },
    {
      path: 'src/auth/token.mjs',
      path_tokens: 'src auth token',
      symbol_names: 'issueToken verifySignature',
      qual_names: 'token issueToken',
      headings: '',
      body: 'issueToken verifySignature cookie secret signature accountId',
      string_literals: '',
    },
    {
      path: 'src/billing/invoice.mjs',
      path_tokens: 'src billing invoice',
      symbol_names: 'computeInvoice applyTaxRounding',
      qual_names: 'invoice computeInvoice',
      headings: '',
      body: 'invoice cents subtotal applyTaxRounding rateBps statement',
      string_literals: '',
    },
    {
      path: 'src/billing/ledger.mjs',
      path_tokens: 'src billing ledger',
      symbol_names: 'postLedger',
      qual_names: 'ledger postLedger',
      headings: '',
      body: 'ledger subtotal applyTaxRounding computeInvoice statement cents',
      string_literals: '',
    },
  ];
  const lsaCommits = [
    {
      sha: 'c1',
      subject: 'fix(auth): keep cookie lease active on token refresh',
      body: 'verifySignature checks accountId cookie lease',
      paths: ['src/auth/session.mjs', 'src/auth/token.mjs'],
      hunks: [{ path: 'src/auth/session.mjs', tokens: ['lease', 'cookie', 'refresh'] }],
    },
    {
      sha: 'c2',
      subject: 'fix(billing): round invoice subtotal cents in postLedger',
      body: 'applyTaxRounding rateBps statement cents',
      paths: ['src/billing/invoice.mjs', 'src/billing/ledger.mjs'],
      hunks: [{ path: 'src/billing/invoice.mjs', tokens: ['cents', 'subtotal', 'rounding'] }],
    },
  ];
  const lsaObjFwd = buildCodeLsa({ files: lsaFiles, commitRecords: lsaCommits, build: 'b1' });
  const lsaObjRev = buildCodeLsa({
    files: [...lsaFiles].reverse(),
    commitRecords: [...lsaCommits].reverse().map((rec) => ({
      ...rec,
      paths: [...rec.paths].reverse(),
      hunks: [...rec.hunks].reverse(),
    })),
    build: 'b1',
  });
  assert.ok(lsaObjFwd.rank > 0, 'CodeLSA rank must be non-zero for non-trivial input');
  const lsaBufFwd = encodeCodeLsaBuffer(lsaObjFwd);
  const lsaBufRev = encodeCodeLsaBuffer(lsaObjRev);
  assert.equal(lsaBufFwd.subarray(0, 8).toString('ascii'), 'SIMTSVD1');
  assert.equal(lsaBufFwd.equals(lsaBufRev), true, 'latent.svd must be byte-identical under reversed inputs');

  // 2d. fitChannelCalibration, fitMonotoneGam, fitConformalThreshold
  const sampleExamples = Array.from({ length: 12 }, (_, idx) => {
    const fold = idx < 8 ? 'train' : 'holdout';
    const oofFold = fold === 'train' ? idx % 4 : null;
    const posFirst = idx % 2 === 0;
    const c1 = {
      path: posFirst ? 'src/auth/session.mjs' : 'src/billing/invoice.mjs',
      label: 1,
      baseScore: 2.2 - idx * 0.05,
      familyConsensusCount: 3,
      channels: {
        bm25f: { rank: 1, score: 4.5 },
        commit_ir: { rank: 1, score: 1.8 },
        commit_walk: { rank: 2, score: 0.45 },
        code_lsa: { rank: 1, score: 0.6 },
        entity: { rank: 1, score: 1.2 },
      },
      features: { tier1Anchor: 1, symbolDirectHit: 1, grammarConf: 0.7, keyConceptCoverage: 0.8, recency: 0.9 },
    };
    const c2 = {
      path: posFirst ? 'src/billing/invoice.mjs' : 'src/auth/session.mjs',
      label: 0,
      baseScore: 0.4 + idx * 0.02,
      familyConsensusCount: 1,
      channels: {
        bm25f: { rank: 4, score: 1.1 },
        commit_ir: { rank: 5, score: 0.3 },
      },
      features: { tier1Anchor: 0, symbolDirectHit: 0, grammarConf: 0.1, keyConceptCoverage: 0.2, recency: 0.2 },
    };
    return {
      fold,
      oofFold,
      positives: [c1.path],
      v3Order: [c1.path, c2.path],
      stage1Order: [c1.path, c2.path],
      channelQpp: {
        bm25f: { phi: 0.8 + idx * 0.03 },
        commit_ir: { phi: 0.5 + idx * 0.02 },
        commit_walk: { phi: 0.4 },
      },
      candidates: [c1, c2],
    };
  });

  const reversedCandidatesExamples = sampleExamples.map((ex) => ({
    ...ex,
    candidates: [...ex.candidates].reverse(),
  }));

  const calFwd = fitChannelCalibration(sampleExamples);
  const calRev = fitChannelCalibration(reversedCandidatesExamples);
  assert.equal(JSON.stringify(calFwd), JSON.stringify(calRev), 'fitChannelCalibration must be order-invariant');

  const gamFwd = fitMonotoneGam(sampleExamples, calFwd);
  const gamRev = fitMonotoneGam(reversedCandidatesExamples, calRev);
  assert.equal(JSON.stringify(gamFwd), JSON.stringify(gamRev), 'fitMonotoneGam must be order-invariant');

  const confSamples = sampleExamples.map((ex, idx) => ({
    positives: ex.positives,
    candidates: ex.candidates.map((c) => ({ path: c.path, prob: c.label ? (0.92 - idx * 0.03) : 0.15 })),
  }));
  const confFwd = fitConformalThreshold(confSamples, { alpha: 0.1 });
  const confRev = fitConformalThreshold(
    [...confSamples].reverse().map((ex) => ({ ...ex, candidates: [...ex.candidates].reverse() })),
    { alpha: 0.1 },
  );
  assert.equal(JSON.stringify(confFwd), JSON.stringify(confRev), 'fitConformalThreshold must be order-invariant');
});

test('3. cold v7/v8 SQLite upgrade, transparent sidecar deletion fallback, and zero-rebuild regeneration', async () => {
  await withStagedV5Repo(async (root) => {
    await reindex(root, { fielded: true });

    const task = 'keep session active when cookie lease refreshes';
    const mapOpts = { explain: true, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true };
    const graphOpts = {
      fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true,
    };

    const preMap = {};
    const preBrief = {};
    const graphBefore = await loadLiveGraph(root, graphOpts);
    for (const mode of ['v3', 'v4', 'v5']) {
      preMap[mode] = (await rankMapV2(root, graphBefore, task, { ...mapOpts, retrieval: mode }))
        .ranked.map(({ path, rank }) => ({ path, rank }));
      const briefRes = await assembleBrief({ root, task, retrieval: mode, build: false });
      assert.equal(briefRes.error, undefined);
      preBrief[mode] = { sections: briefRes.sections, text: briefRes.packed.text };
    }

    // Delete all 4 v8/v5 binary sidecars while keeping index.sqlite intact.
    for (const rel of [BMW_INDEX_FILE, CSR_FILE, HYPER_CSR_FILE, LATENT_SVD_FILE]) {
      await rm(join(root, rel), { force: true });
    }

    // Transparent SQLite fallback must succeed across v3, v4, and v5 without throwing.
    const graphFallback = await loadLiveGraph(root, graphOpts);
    for (const mode of ['v3', 'v4', 'v5']) {
      const fbMap = await rankMapV2(root, graphFallback, task, { ...mapOpts, retrieval: mode });
      assert.ok(fbMap.ranked.length > 0, `fallback rankMapV2(${mode}) must return ranked paths`);
      const fbBrief = await assembleBrief({ root, task, retrieval: mode, build: false });
      assert.equal(fbBrief.error, undefined, `fallback assembleBrief(${mode}) must succeed`);
      assert.ok(fbBrief.packed.text.length > 0);
    }

    // Simulate a schema 7 SQLite database upgraded in place alongside sidecar regeneration (ADR-115 / ADR-274).
    const db = new DatabaseSync(join(root, SQLITE_FILE));
    try {
      db.exec("update meta set value = '7' where key = 'schema'; pragma user_version = 7;");
    } finally {
      db.close();
    }

    const upgraded = await reindex(root, { fielded: true });
    assert.equal(upgraded.updated, 0, 'in-place upgrade must not re-extract unchanged blobs');

    for (const { file, magic, label } of SIDECARS.slice(0, 4)) {
      const buf = await readFile(join(root, file));
      assert.equal(buf.subarray(0, 8).toString('ascii'), magic, `${label} must regenerate with valid magic`);
    }

    const graphAfter = await loadLiveGraph(root, graphOpts);
    for (const mode of ['v3', 'v4', 'v5']) {
      const postMap = (await rankMapV2(root, graphAfter, task, { ...mapOpts, retrieval: mode }))
        .ranked.map(({ path, rank }) => ({ path, rank }));
      assert.deepEqual(postMap, preMap[mode], `rankMapV2(${mode}) after sidecar rebuild must match pre-deletion`);

      const postBrief = await assembleBrief({ root, task, retrieval: mode, build: false });
      assert.equal(postBrief.error, undefined);
      assert.deepEqual(
        { sections: postBrief.sections, text: postBrief.packed.text },
        preBrief[mode],
        `assembleBrief(${mode}) after sidecar rebuild must match pre-deletion`,
      );
    }
  });
});

test('4. CLI and MCP parity holds across v1-v5 for brief, impact, map, and knowledge rank and default stays v3', async () => {
  assert.equal(retrievalMode(), 'v3', 'ADR-291 retains v3 as default retrieval mode');
  await withStagedV5Repo(async (root) => {
    await reindex(root, { fielded: true });

    const unitsFile = join(root, 'units-input.json');
    await writeFile(unitsFile, JSON.stringify({
      scope: { jurisdiction: 'DE' },
      units: [
        {
          id: 'retention.current',
          path: 'docs/auth-architecture.md',
          label: 'retention',
          headings: ['Device Checkout Retention'],
          text: 'Device checkout retention is 30 days for all enrolled devices.',
          scope: { jurisdiction: 'DE' },
          language: 'en',
          kind: 'document',
          authority: 3,
          evidence: 1,
        },
        {
          id: 'backups.current',
          path: 'docs/billing-architecture.md',
          label: 'backups',
          headings: ['Backup Schedule'],
          text: 'Nightly snapshots rotate every 14 days.',
          scope: { jurisdiction: 'DE' },
          language: 'en',
          kind: 'document',
          authority: 2,
          evidence: 0,
        },
      ],
    }), 'utf8');

    const briefTask = 'keep session active when cookie lease refreshes';
    const impactTask = 'update src/auth/session.mjs';

    for (const mode of ['v1', 'v2', 'v3', 'v4', 'v5']) {
      // 4a. brief parity
      const cliBrief = await run('brief', { root, args: [briefTask], flags: { json: true, retrieval: mode } });
      assert.equal(cliBrief.ok, true, `CLI brief(${mode}) failed: ${JSON.stringify(cliBrief.error)}`);
      const cliBriefDoc = renderJson(cliBrief);

      const mcpBriefReply = await handle(
        req('tools/call', { name: 'brief', arguments: { root, task: briefTask, retrieval: mode } }),
        TOOLS,
      );
      assert.equal(mcpBriefReply.error, undefined, `MCP brief(${mode}) RPC error`);
      assert.equal(mcpBriefReply.result?.isError, false, `MCP brief(${mode}) tool error`);
      const mcpBriefDoc = mcpBriefReply.result.structuredContent;

      assert.deepEqual(cliBriefDoc.sections, mcpBriefDoc.sections, `brief(${mode}) sections parity`);
      assert.equal(cliBriefDoc.text, mcpBriefDoc.text, `brief(${mode}) text parity`);
      assert.equal(mcpBriefDoc.retrieval, cliBriefDoc.retrieval, `brief(${mode}) retrieval field parity`);
      if (mode !== 'v1' && mode !== 'v2') assert.equal(cliBriefDoc.retrieval, mode);

      // 4b. impact parity (v1 uses explicit file targets; v2-v5 accept --task)
      const cliImpact = mode === 'v1'
        ? await run('impact', { root, args: ['src/auth/session.mjs'], flags: { json: true, retrieval: mode } })
        : await run('impact', { root, args: [], flags: { json: true, task: impactTask, retrieval: mode } });
      assert.equal(cliImpact.ok, true, `CLI impact(${mode}) failed: ${JSON.stringify(cliImpact.error)}`);
      const cliImpactDoc = renderJson(cliImpact);

      const mcpImpactArgs = mode === 'v1'
        ? { root, targets: ['src/auth/session.mjs'], retrieval: mode }
        : { root, task: impactTask, retrieval: mode };
      const mcpImpactReply = await handle(
        req('tools/call', { name: 'impact', arguments: mcpImpactArgs }),
        TOOLS,
      );
      assert.equal(mcpImpactReply.error, undefined, `MCP impact(${mode}) RPC error`);
      assert.equal(mcpImpactReply.result?.isError, false, `MCP impact(${mode}) tool error`);
      const mcpImpactDoc = mcpImpactReply.result.structuredContent;

      assert.deepEqual(cliImpactDoc.targets, mcpImpactDoc.targets, `impact(${mode}) targets parity`);
      assert.deepEqual(cliImpactDoc.importers, mcpImpactDoc.importers, `impact(${mode}) importers parity`);
      assert.deepEqual(cliImpactDoc.tests, mcpImpactDoc.tests, `impact(${mode}) tests parity`);

      // 4c. map & knowledge rank CLI execution
      const cliMap = await run('map', { root, args: [], flags: { json: true, task: briefTask, retrieval: mode } });
      assert.equal(cliMap.ok, true, `CLI map(${mode}) failed: ${JSON.stringify(cliMap.error)}`);
      const cliMapDoc = renderJson(cliMap);
      if (mode !== 'v1') assert.equal(cliMapDoc.retrieval, mode);
      assert.ok(cliMapDoc.files.length > 0, `CLI map(${mode}) must return ranked files`);

      const cliKrank = await run('knowledge rank', {
        root,
        args: [],
        flags: { json: true, input: unitsFile, query: 'device checkout retention', retrieval: mode },
      });
      assert.equal(cliKrank.ok, true, `CLI knowledge rank(${mode}) failed: ${JSON.stringify(cliKrank.error)}`);
      const cliKrankDoc = renderJson(cliKrank);
      if (mode !== 'v1') assert.equal(cliKrankDoc.retrieval, mode);
      assert.ok(cliKrankDoc.ranked.length > 0, `CLI knowledge rank(${mode}) must rank units`);
    }
  });
});
