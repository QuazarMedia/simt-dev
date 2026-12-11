import './isolate.mjs';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { DatabaseSync } from 'node:sqlite';
import {
  V4_RETRIEVAL_ARMS,
  V5_RETRIEVAL_ARMS,
  runRetrievalAblation,
} from '../packages/bench/src/retrieval-ablation.mjs';
import { readConformalState } from '../src/brief/conformal.mjs';
import { assembleBrief } from '../src/brief/assemble.mjs';
import { assembleScopedBrief } from '../src/brief/local-work.mjs';
import { readCalibrationState } from '../src/index/calibrate.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2, reweightsQueryTerms } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { fitAndPersistLearning, readRankerState } from '../src/index/ranker.mjs';
import { readRankerSupportBatch } from '../src/index/ranker-guard.mjs';
import {
  ALL_LEVERS,
  RETRIEVAL_MODES,
  V4_DEFAULT_LEVERS,
  V4_LEVERS,
  V5_BASE_LEVERS,
  V5_DEFAULT_LEVERS,
  V5_ONLY_LEVERS,
  isModernRetrieval,
  isV3OrHigher,
  isV4OrHigher,
  isV5,
  resolveRetrievalLevers,
  retrievalMode,
} from '../src/index/retrieval-mode.mjs';
import { reindex } from '../src/index/store.mjs';
import { rankCorpus } from '../src/knowledge/query.mjs';
import { rank } from '../src/knowledge/rank.mjs';
import { assertValid } from '../src/mcp/schema.mjs';
import { handle } from '../src/mcp/server.mjs';
import { TOOLS } from '../src/mcp/tools.mjs';
import { git } from './fixture.mjs';
import { req } from './mcp-fixture.mjs';

const SUPERSEDED_V4_LEVERS = [
  'selective-expansion',
  'commit-walk',
  'calibrated-fusion',
  'gam-ranker',
  'diversify',
  'exact-pack',
];

async function withTempRepo(prefix, files, commits, fn) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const abs = join(root, rel);
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, body, 'utf8');
    }
    await git(['init', '-q'], { cwd: root });
    await git(['add', '-A'], { cwd: root });
    await git(['commit', '-qm', 'chore: initial fixture'], { cwd: root });
    for (const { message, edits } of commits) {
      for (const [rel, body] of Object.entries(edits)) {
        const abs = join(root, rel);
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, body, 'utf8');
      }
      await git(['add', '-A'], { cwd: root });
      await git(['commit', '-qm', message], { cwd: root });
    }
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('(a) retrieval-mode.mjs contract enforces v1..v5 predicates and clean v4/v5 lever sets', () => {
  assert.deepEqual(RETRIEVAL_MODES, ['v1', 'v2', 'v3', 'v4', 'v5']);
  assert.equal(retrievalMode(undefined), 'v3');
  for (const mode of RETRIEVAL_MODES) {
    assert.equal(retrievalMode(mode), mode);
  }
  for (const bad of ['v6', 'v0', '', null, 42]) {
    assert.equal(retrievalMode(bad), null);
  }

  for (const mode of RETRIEVAL_MODES) {
    assert.equal(isModernRetrieval(mode), mode !== 'v1');
    assert.equal(isV3OrHigher(mode), mode === 'v3' || mode === 'v4' || mode === 'v5');
    assert.equal(isV4OrHigher(mode), mode === 'v4' || mode === 'v5');
    assert.equal(isV5(mode), mode === 'v5');
  }
  assert.equal(isModernRetrieval(undefined), false);
  assert.equal(isV3OrHigher(undefined), false);
  assert.equal(isV4OrHigher(undefined), false);
  assert.equal(isV5(undefined), false);

  const v4Resolved = resolveRetrievalLevers('v4');
  assert.equal(v4Resolved.size, V4_DEFAULT_LEVERS.length);
  for (const lever of V4_DEFAULT_LEVERS) assert.equal(v4Resolved.has(lever), true);
  for (const lever of V5_ONLY_LEVERS) assert.equal(v4Resolved.has(lever), false, `v4 leaked ${lever}`);

  const v5Resolved = resolveRetrievalLevers('v5');
  assert.equal(v5Resolved.size, V5_DEFAULT_LEVERS.length);
  assert.equal(v5Resolved.has('ccae'), false);
  for (const lever of V5_DEFAULT_LEVERS) assert.equal(v5Resolved.has(lever), true);
  for (const lever of V5_BASE_LEVERS) assert.equal(v5Resolved.has(lever), true);
  for (const lever of SUPERSEDED_V4_LEVERS) assert.equal(v5Resolved.has(lever), false, `v5 kept superseded ${lever}`);

  assert.equal(resolveRetrievalLevers('v3').size, 0);
  assert.equal(resolveRetrievalLevers('v2').size, 0);
  assert.equal(resolveRetrievalLevers('v1').size, 0);

  assert.deepEqual([...resolveRetrievalLevers('v4', ['two-stage', 'exact-pack'])], ['two-stage', 'exact-pack']);
  assert.deepEqual([...resolveRetrievalLevers('v5', ['ccae', 'phase-fusion'])], ['ccae', 'phase-fusion']);
  assert.equal(ALL_LEVERS.length, V4_LEVERS.length + V5_ONLY_LEVERS.length);
});

test('(b) rankMapV2 isolates v4 from v5 CCAE/phase-fusion/code-lsa/hyper-walk and runs v5 without selective-expansion', async () => {
  const files = {
    'package.json': '{"name":"v5-sep-map","type":"module","scripts":{"test":"node --test"}}\n',
    '.gitignore': '.simt/\n',
    'src/auth/session.mjs': [
      '// Keep short-lived browser cookies valid across tab reloads.',
      'import { signCredential } from "./token.mjs";',
      'export function renewCookieLease(state, key) {',
      '  return { ...state, token: signCredential(state.accountId, key) };',
      '}',
    ].join('\n') + '\n',
    'src/auth/token.mjs': [
      '// Verify bearer signature suffix.',
      'export function signCredential(accountId, key) {',
      '  return `${accountId}:${key.length}`;',
      '}',
    ].join('\n') + '\n',
    'src/billing/invoice.mjs': [
      '// Settle quarterly ledger balance and tax rounding.',
      'export function settleStatement(lines) {',
      '  return lines.reduce((sum, line) => sum + line.cents, 0);',
      '}',
    ].join('\n') + '\n',
    'test/session.test.mjs': [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { renewCookieLease } from "../src/auth/session.mjs";',
      'test("renewCookieLease", () => {',
      '  assert.equal(renewCookieLease({ accountId: "a1" }, "k").token, "a1:1");',
      '});',
    ].join('\n') + '\n',
  };
  const commits = [
    {
      message: 'fix(auth): prevent early logout when refreshing browser cookies across tabs',
      edits: {
        'src/auth/session.mjs': `${files['src/auth/session.mjs']}// tab cookie guard\n`,
        'src/auth/token.mjs': `${files['src/auth/token.mjs']}// signature check\n`,
      },
    },
    {
      message: 'fix(billing): reconcile quarterly statement rounding pennies',
      edits: {
        'src/billing/invoice.mjs': `${files['src/billing/invoice.mjs']}// penny guard\n`,
      },
    },
  ];

  await withTempRepo('v5-sep-map-', files, commits, async (root) => {
    await reindex(root, { fielded: true });
    const graph = await loadLiveGraph(root, {
      fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true,
    });
    const query = 'users get logged out unexpectedly while browsing across tabs';
    const baseOpts = {
      explain: true, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true,
    };

    const v4 = await rankMapV2(root, graph, query, { ...baseOpts, retrieval: 'v4' });
    assert.notEqual(v4.feedback.reason, 'ccae');
    assert.equal(v4.feedback.ccaeAnchors, undefined);
    assert.equal('ccaeTerms' in v4.feedback, false);
    for (const entry of v4.evidence) {
      assert.equal(entry.familyConsensusCount, undefined, 'v4 must not activate phase-fusion');
      assert.equal(entry.channels.code_lsa, undefined, 'v4 must not activate code_lsa');
      assert.equal(entry.channels.ccae, undefined, 'v4 must not activate ccae channel');
    }

    const v5 = await rankMapV2(root, graph, query, { ...baseOpts, retrieval: 'v5' });
    assert.equal(v5.feedback.ccaeAnchors, undefined);
    const withExpansion = await rankMapV2(root, graph, query, {
      ...baseOpts, retrieval: 'v5', levers: [...V5_DEFAULT_LEVERS, 'ccae'],
    });
    assert.equal(withExpansion.feedback.reason, 'ccae');
    assert.equal(v5.feedback.selective, undefined, 'v5 must not invoke selective-expansion');
    assert.ok(v5.ranked.length > 0);
    assert.ok(v5.evidence.length > 0);
    for (const entry of v5.evidence) {
      assert.equal(typeof entry.familyConsensusCount, 'number', 'v5 phase-fusion must populate familyConsensusCount');
    }
  });
});

test('(c) assembleScopedBrief preserves multi-question splitting and retrieval=v5', async () => {
  const work = { version: 2, scopes: [{ id: 'handbook', paths: ['handbook'], kind: 'document' }] };
  const files = {
    'simt.json': `${JSON.stringify({ work }, null, 2)}\n`,
    'handbook/retention.md': '# Device Retention\n\nDevice checkout retention is 30 days.\n',
    'handbook/backups.md': '# Backup Policy\n\nEncrypted database backups are kept for 90 days.\n',
  };

  await withTempRepo('v5-sep-brief-', files, [], async (root) => {
    const result = await assembleScopedBrief({
      root,
      task: 'What is device checkout retention? How long are database backups kept?',
      budget: 2048,
      workScope: 'handbook',
      retrieval: 'v5',
    });
    assert.equal(result.error, undefined);
    assert.equal(result.retrieval, 'v5');
    assert.ok(Array.isArray(result.proof?.questions));
    assert.equal(result.proof.questions.length, 2);
  });
});

test('(d) rank and rankCorpus with retrieval=v5 run fielded + SDM + QPP ranking and return retrieval=v5', () => {
  const units = [
    {
      id: 'retention.current',
      path: 'handbook/retention.md',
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
      path: 'handbook/backups.md',
      label: 'backups',
      headings: ['Backup Schedule'],
      text: 'Nightly snapshots rotate every 14 days.',
      scope: { jurisdiction: 'DE' },
      language: 'en',
      kind: 'document',
      authority: 2,
      evidence: 0,
    },
  ];
  const ranked = rank(units, { query: 'device checkout retention', scope: { jurisdiction: 'DE' }, retrieval: 'v5' });
  assert.equal(ranked.retrieval, 'v5');
  assert.ok(ranked.qpp, 'rank retrieval=v5 should run QPP fusion');
  assert.equal(ranked.ranked[0]?.id, 'retention.current');

  const corpus = {
    scope: 'handbook',
    artifacts: [
      { id: 'art-ret', path: 'handbook/retention.md', type: 'document', language: 'en', declared: true, authority: 'reviewed', scope: { jurisdiction: 'DE' }, claims: [{ id: 'c1' }] },
      { id: 'art-bak', path: 'handbook/backups.md', type: 'document', language: 'en', declared: true, authority: 'declared', scope: { jurisdiction: 'DE' }, claims: [] },
    ],
    units: [
      { id: 'retention.current', artifact: 'art-ret', path: 'handbook/retention.md', anchor: 'device-checkout-retention', title: 'Retention', headings: ['Device Checkout Retention'], text: 'Device checkout retention is 30 days.', lineStart: 1, lineEnd: 3, byteStart: 0, byteEnd: 60, revision: 'committed:abc', provenance: 'committed' },
      { id: 'backups.current', artifact: 'art-bak', path: 'handbook/backups.md', anchor: 'backup-schedule', title: 'Backups', headings: ['Backup Schedule'], text: 'Nightly snapshots rotate every 14 days.', lineStart: 1, lineEnd: 3, byteStart: 0, byteEnd: 50, revision: 'committed:abc', provenance: 'committed' },
    ],
  };
  const corpusRanked = rankCorpus(corpus, { query: 'device checkout retention', scope: { jurisdiction: 'DE' }, retrieval: 'v5' });
  assert.equal(corpusRanked.retrieval, 'v5');
  assert.ok(corpusRanked.qpp, 'rankCorpus retrieval=v5 should run QPP fusion');
  assert.equal(corpusRanked.ranked[0]?.id, 'retention.current');
});

test('(e) MCP brief, skills_brief, and impact tools accept retrieval=v5 and pass schema validation', async () => {
  for (const name of ['brief', 'skills_brief', 'impact']) {
    const tool = TOOLS.find((entry) => entry.name === name);
    assert.ok(tool, `expected MCP tool ${name}`);
    const retrievalEnum = tool.inputSchema?.properties?.retrieval?.enum;
    assert.ok(Array.isArray(retrievalEnum) && retrievalEnum.includes('v5'), `${name} inputSchema must allow retrieval=v5`);
  }

  const files = {
    'package.json': '{"name":"v5-sep-mcp","type":"module","scripts":{"test":"node --test"}}\n',
    '.gitignore': '.simt/\n',
    'src/rate.mjs': 'export function computeRate() { return 1; }\n',
    'test/rate.test.mjs': 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { computeRate } from "../src/rate.mjs";\ntest("rate", () => assert.equal(computeRate(), 1));\n',
  };

  await withTempRepo('v5-sep-mcp-', files, [], async (root) => {
    await reindex(root, { fielded: true });

    const calls = [
      ['brief', { root, task: 'update computeRate', retrieval: 'v5' }],
      ['skills_brief', { root, task: 'update computeRate', retrieval: 'v5' }],
      ['impact', { root, targets: ['src/rate.mjs'], retrieval: 'v5' }],
    ];
    for (const [name, args] of calls) {
      const tool = TOOLS.find((entry) => entry.name === name);
      assertValid(args, tool.inputSchema, `${name}.input`);
      const reply = await handle(req('tools/call', { name, arguments: args }), TOOLS);
      assert.equal(reply.error, undefined, `${name} returned RPC error: ${JSON.stringify(reply.error)}`);
      assert.equal(reply.result?.isError, false, `${name} failed: ${JSON.stringify(reply.result)}`);
    }
  });
});

test('(f) V4_RETRIEVAL_ARMS and V5_RETRIEVAL_ARMS include clean arms without broken lever names', async () => {
  assert.equal(V4_RETRIEVAL_ARMS.includes('full-v3'), true);
  assert.equal(V4_RETRIEVAL_ARMS.includes('full-v4'), true);
  assert.equal(V4_RETRIEVAL_ARMS.includes('full-v5'), false);
  for (const arm of V4_RETRIEVAL_ARMS) {
    if (arm.startsWith('+')) assert.equal(V4_LEVERS.includes(arm.slice(1)), true, `bad v4 +arm ${arm}`);
    if (arm.startsWith('full-v4-no-')) assert.equal(V4_DEFAULT_LEVERS.includes(arm.slice('full-v4-no-'.length)), true, `bad v4 -arm ${arm}`);
  }

  assert.equal(V5_RETRIEVAL_ARMS.includes('full-v3'), true);
  assert.equal(V5_RETRIEVAL_ARMS.includes('full-v4'), true);
  assert.equal(V5_RETRIEVAL_ARMS.includes('full-v5'), true);
  for (const arm of V5_RETRIEVAL_ARMS) {
    if (arm.startsWith('+')) assert.equal(V5_ONLY_LEVERS.includes(arm.slice(1)), true, `bad v5 +arm ${arm}`);
    if (arm.startsWith('full-v5-no-')) assert.equal(V5_DEFAULT_LEVERS.includes(arm.slice('full-v5-no-'.length)), true, `bad v5 -arm ${arm}`);
  }

  const seenFeatures = new Map();
  const report = await runRetrievalAblation({
    tasks: [{ id: 't1', stratum: 'lexical', prompt: 'update rate' }],
    gold: { t1: { files: ['src/rate.mjs'] } },
    files: { 'src/rate.mjs': 'export const rate = 1;\n' },
    suite: 'v5',
    selected: ['full-v3', 'full-v4', 'full-v5', 'full-v5+ccae', 'full-v5-no-ccae'],
    samples: 10,
    evaluate({ arm, features }) {
      seenFeatures.set(arm, [...features]);
      return { ranking: ['src/rate.mjs'] };
    },
  });
  assert.deepEqual(report.arms.map((a) => a.name), ['full-v3', 'full-v4', 'full-v5', 'full-v5+ccae', 'full-v5-no-ccae']);
  for (const lever of V5_ONLY_LEVERS) {
    assert.equal(seenFeatures.get('full-v4').includes(lever), false);
    assert.equal(seenFeatures.get('full-v5+ccae').includes(lever), true);
  }
  assert.deepEqual(seenFeatures.get('full-v5+ccae'), [...seenFeatures.get('full-v5'), 'ccae']);
  assert.deepEqual(seenFeatures.get('full-v5-no-ccae'), seenFeatures.get('full-v5'));
  for (const lever of SUPERSEDED_V4_LEVERS) {
    assert.equal(seenFeatures.get('full-v5').includes(lever), false);
  }
});

test('(g) learning_state persists independent v4 and v5 keys with mode-isolated readers and fallback', async () => {
  const files = {
    'package.json': '{"name":"v5-sep-keys","type":"module","scripts":{"test":"node --test"}}\n',
    '.gitignore': '.simt/\n',
    'src/a.mjs': 'export function alphaKey(x) { return x + 1; }\n',
    'src/b.mjs': 'export function betaKey(x) { return x + 2; }\n',
    'src/c.mjs': 'export function gammaKey(x) { return x + 3; }\n',
  };
  const commits = Array.from({ length: 12 }, (_, i) => ({
    message: `fix(core): alphaKey betaKey step ${i}`,
    edits: { [i % 2 === 0 ? 'src/a.mjs' : 'src/b.mjs']: `export function k${i}(x) { return x + ${i}; }\n` },
  }));

  await withTempRepo('v5-sep-keys-', files, commits, async (root) => {
    await reindex(root, { fielded: true });
    const db = new DatabaseSync(join(root, SQLITE_FILE));
    let keys;
    try {
      const ftsRows = db.prepare(
        'select f.kind, substr(n.key, 6) as ref, f.path_tokens, f.symbol_names, f.qual_names, f.signatures, f.headings, f.body, f.invocations, f.string_literals, f.history_terms, f.anchor_terms from fts f join nodes n on n.id = f.node_id order by ref, f.rowid',
      ).all();
      const srcFiles = db.prepare("select path, bytes, json_extract(props, '$.lines') as lines from sources where kind = 'blob' order by path").all();
      const commitRecords = JSON.parse(db.prepare("select value from meta where key = 'commit_ir_records'").get().value);
      fitAndPersistLearning(db, { root, commitRecords, ftsRows, files: srcFiles, force: true });
      keys = new Set(db.prepare('select key from learning_state').all().map((r) => r.key));
    } finally {
      db.close();
    }

    for (const expectedKey of [
      'calibration_v4', 'cal_adoption_v4', 'ranker_v4', 'ranker_adoption_v4', 'conformal_v4',
      'calibration_v5', 'cal_adoption_v5', 'ranker_v5', 'ranker_adoption_v5', 'conformal_v5',
    ]) {
      assert.equal(keys.has(expectedKey), true, `missing learning_state key ${expectedKey}`);
    }

    // Mutate v5 keys and confirm v4 readers stay strictly isolated while v5 readers see v5 keys
    const db2 = new DatabaseSync(join(root, SQLITE_FILE));
    try {
      db2.prepare("update learning_state set value = ? where key = 'ranker_adoption_v5'")
        .run(JSON.stringify({ adopted: 1, eta: 0.75, familyWeights: { F_lex: 1.2, F_hist: 1, F_sem: 1, F_graph: 1 } }));
      db2.prepare("update learning_state set value = ? where key = 'ranker_adoption_v4'")
        .run(JSON.stringify({ adopted: 0, eta: 0 }));
      db2.prepare("update learning_state set value = ? where key = 'conformal_v5'")
        .run(JSON.stringify({ version: 2, alpha: 0.1, tau: 0.2, threshold: 0.8, sampleCount: 25, top1Ece: 0.02 }));
      db2.prepare("update learning_state set value = ? where key = 'conformal_v4'")
        .run(JSON.stringify({ version: 2, alpha: 0.1, tau: 0.4, threshold: 0.6, sampleCount: 25, top1Ece: 0.03 }));
    } finally {
      db2.close();
    }

    const rV4 = await readRankerState(root, { mode: 'v4' });
    const rV5 = await readRankerState(root, { mode: 'v5' });
    assert.equal(rV4.adopted, false);
    assert.equal(rV5.adopted, true);
    assert.equal(rV5.adoption.eta, 0.75);

    const bV4 = await readRankerSupportBatch(root, { needCalibration: true, needRanker: true, mode: 'v4' });
    const bV5 = await readRankerSupportBatch(root, { needCalibration: true, needRanker: true, mode: 'v5' });
    assert.equal(bV4.ranker.adopted, false);
    assert.equal(bV5.ranker.adopted, true);

    const cV4 = await readConformalState(root, { mode: 'v4' });
    const cV5 = await readConformalState(root, { mode: 'v5' });
    assert.equal(cV4.tau, 0.4);
    assert.equal(cV5.tau, 0.2);

    const calV4 = await readCalibrationState(root, { mode: 'v4' });
    const calV5 = await readCalibrationState(root, { mode: 'v5' });
    assert.equal(calV4.mode, 'v4');
    assert.equal(calV5.mode, 'v5');
  });
});

test('(h) v5 hyper-walk does not re-emit a documentation path the S02 guard removed from commit_ir', async () => {
  const files = {
    'package.json': '{"name":"v5-doc-guard","type":"module"}\n',
    '.gitignore': '.simt/\n',
    'src/ledger/rounding.mjs': 'export function roundLedgerCents(value) {\n  return Math.round(value);\n}\n',
    'src/ledger/format.mjs': 'export function formatLedger(value) {\n  return String(value);\n}\n',
    'docs/research/old-note.md': '# Scratch\n\nUnrelated archive.\n',
  };
  const commits = [{
    message: 'fix(ledger): reconcile penny drift in quarterly statements',
    edits: {
      'docs/research/old-note.md': '# Scratch\n\nUnrelated archive.\nPenny drift remark.\n',
      'src/ledger/rounding.mjs': `${files['src/ledger/rounding.mjs']}// penny drift\n`,
    },
  }];
  await withTempRepo('v5-doc-guard-', files, commits, async (root) => {
    await reindex(root, { fielded: true });
    const graph = await loadLiveGraph(root, {
      fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true,
    });
    const query = 'quarterly statements penny drift reconcile';
    const opts = {
      explain: true, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v5',
    };
    const v5 = await rankMapV2(root, graph, query, opts);
    const channelOf = (res, path) => res.evidence.find((e) => e.path === path)?.channels ?? {};
    const doc = 'docs/research/old-note.md';
    assert.equal(channelOf(v5, doc).commit_ir, undefined, 'guard must drop the doc from commit_ir');
    assert.equal(channelOf(v5, doc).commit_walk, undefined, 'hyper-walk must not re-emit the guarded doc');
    assert.equal(v5.ranked[0].path, 'src/ledger/rounding.mjs');
  });
});

// A long, padded query: its filler terms are what query-term reweighting down-weights, so the
// reweighted bm25f scores differ from the raw ones whenever the lever applies.
const VERBOSE_QUERY = 'please carefully inspect and verify whether spool flush buffer behaves properly when retryJitterWindow is used around the window and the many other filler words appear here today again';

async function rankWithAndWithoutQueryTerms(rivalBody, fn) {
  const lead = '// spool spool spool flush buffer please carefully inspect verify whether behaves properly\n'
    + 'export function spoolFlush(buffer) { return buffer; }\n';
  const files = {
    'package.json': '{"name":"v5-qterms","type":"module"}\n',
    '.gitignore': '.simt/\n',
    'src/lead/spool.mjs': lead,
    'src/rival/other.mjs': rivalBody,
    'src/misc/a.mjs': '// flush\nexport function a() { return 1; }\n',
    'src/misc/b.mjs': '// buffer\nexport function b() { return 1; }\n',
  };
  const commits = [
    { message: 'fix(lead): flush spool buffer carefully', edits: { 'src/lead/spool.mjs': `${lead}// flush\n` } },
    { message: 'fix(rival): retry jitter window flush', edits: { 'src/rival/other.mjs': `${rivalBody}// retry\n` } },
    { message: 'chore: window buffer filler words appear', edits: { 'src/misc/a.mjs': '// flush\nexport function a() { return 2; }\n' } },
  ];
  await withTempRepo('v5-qterms-', files, commits, async (root) => {
    await reindex(root, { fielded: true });
    const graph = await loadLiveGraph(root, {
      fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true,
    });
    const opts = { explain: true, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v5' };
    const on = await rankMapV2(root, graph, VERBOSE_QUERY, opts);
    const off = await rankMapV2(root, graph, VERBOSE_QUERY, {
      ...opts, levers: V5_DEFAULT_LEVERS.filter((lever) => lever !== 'query-terms'),
    });
    await fn(on, off);
  });
}

const channelScores = (res, id) => res.evidence
  .map((e) => [e.path, e.channels[id]?.score ?? null])
  .sort((a, b) => (a[0] < b[0] ? -1 : 1));

// Unweighted margins on this fixture: 0.33 behind CONFIDENT_RIVAL (above the 0.30 threshold) and
// 0.18 behind CLOSE_RIVAL.
const CONFIDENT_RIVAL = '// spool flush buffer retry jitter window carefully inspect verify behaves\nexport function retryJitterWindow(a) { return a; }\n';
const CLOSE_RIVAL = '// window\nexport function retryJitterWindow(a) { return a; }\n';

test('(i) reweighting is gated on the unweighted margin for a short query, never for a verbose one', async () => {
  const seven = 'spool flush buffer retry jitter window cache';
  assert.equal(reweightsQueryTerms(seven, 0.33), false);
  assert.equal(reweightsQueryTerms(seven, 0.30), false);
  assert.equal(reweightsQueryTerms(seven, 0.18), true);
  assert.equal(reweightsQueryTerms(`${seven} ledger`, 0.9), true);
  // The verbose query distils even behind a confident unweighted leader (margin 0.33).
  await rankWithAndWithoutQueryTerms(CONFIDENT_RIVAL, (on, off) => {
    assert.equal(on.ranked[0].path, 'src/lead/spool.mjs');
    assert.notDeepEqual(channelScores(on, 'bm25f'), channelScores(off, 'bm25f'));
  });
});

test('(j) below the confident margin query-term reweighting still rescores bm25f', async () => {
  await rankWithAndWithoutQueryTerms(CLOSE_RIVAL, (on, off) => {
    assert.notDeepEqual(channelScores(on, 'bm25f'), channelScores(off, 'bm25f'));
  });
});

test('(k) commit_ir scores come from SQLite bm25 whatever the query-term weights are', async () => {
  await rankWithAndWithoutQueryTerms(CLOSE_RIVAL, (on, off) => {
    const commitIr = channelScores(off, 'commit_ir');
    assert.ok(commitIr.some(([, score]) => score !== null), 'fixture must produce commit_ir hits');
    assert.deepEqual(channelScores(on, 'commit_ir'), commitIr);
  });
});

test('(m) every lever in ALL_LEVERS is read by the source, so no name can be a no-op in a lever list', async () => {
  const sources = [];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.name.endsWith('.mjs') && entry.name !== 'retrieval-mode.mjs') sources.push(await readFile(path, 'utf8'));
    }
  };
  await walk(new URL('../src', import.meta.url).pathname);
  const text = sources.join('\n');
  for (const lever of ALL_LEVERS) {
    assert.ok(text.includes(`'${lever}'`), `lever ${lever} is listed in retrieval-mode.mjs but nothing reads it`);
  }
});

// Levers whose removal visibly changes the rank or the brief on this one fixture. The others in
// V5_DEFAULT_LEVERS act only on trained state or on a corpus past a stage-1 cap, which this
// fixture does not have, so they are not asserted here.
const LEVERS_MOVING_THE_FIXTURE = ['translation', 'query-terms', 'doc-expansion', 'role-projection', 'hyper-walk', 'code-lsa', 'phase-fusion'];

test('(n) removing each of these V5_DEFAULT_LEVERS changes the ranking or the brief', async () => {
  for (const lever of LEVERS_MOVING_THE_FIXTURE) assert.ok(V5_DEFAULT_LEVERS.includes(lever), `${lever} is not a default v5 lever`);
  const session = [
    '// Keep short-lived browser cookies valid across tab reloads.',
    'import { signCredential } from "./token.mjs";',
    'export function renewCookieLease(state, key) {',
    '  return { ...state, token: signCredential(state.accountId, key) };',
    '}',
  ].join('\n') + '\n';
  const files = {
    'package.json': '{"name":"v5-sweep","type":"module","scripts":{"test":"node --test"}}\n',
    '.gitignore': '.simt/\n',
    'src/auth/session.mjs': session,
    'src/auth/token.mjs': '// Verify bearer signature suffix.\nexport function signCredential(accountId, key) {\n  return `${accountId}:${key.length}`;\n}\n',
    'src/billing/invoice.mjs': '// Settle quarterly ledger balance and tax rounding.\nexport function settleStatement(lines) {\n  return lines.reduce((sum, line) => sum + line.cents, 0);\n}\n',
    'test/session.test.mjs': 'import { renewCookieLease } from "../src/auth/session.mjs";\n',
    'docs/auth.md': '# Auth\n\nCookie lease renewal across tabs.\n',
  };
  const commits = [{
    message: 'fix(auth): prevent early logout when refreshing browser cookies across tabs',
    edits: { 'src/auth/session.mjs': `${session}// tab cookie guard\n` },
  }];
  await withTempRepo('v5-sweep-', files, commits, async (root) => {
    await reindex(root, { fielded: true });
    const graph = await loadLiveGraph(root, {
      fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true,
    });
    const query = 'users get logged out unexpectedly while browsing across tabs';
    const multi = 'Fix the logout across tabs. Also update billing rounding in the invoice statement. Add tests.';
    const opts = { explain: true, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v5' };
    const snapshot = async (levers) => {
      const map = await rankMapV2(root, graph, query, { ...opts, levers });
      const brief = await assembleBrief({ root, task: multi, retrieval: 'v5', levers, build: false, federate: false, recordSeen: false });
      return JSON.stringify([map, brief.items ?? brief]);
    };
    const base = await snapshot(V5_DEFAULT_LEVERS);
    for (const lever of LEVERS_MOVING_THE_FIXTURE) {
      assert.notEqual(await snapshot(V5_DEFAULT_LEVERS.filter((l) => l !== lever)), base, `removing ${lever} changed nothing`);
    }
  });
});
