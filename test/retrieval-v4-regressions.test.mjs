import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { assembleBrief } from '../src/brief/assemble.mjs';
import { BM25F_FIELDS, V3_BM25F_FIELDS, scoreFtsBm25F } from '../src/index/bm25f.mjs';
import { CALIBRATION_ADOPTION_KEY, CALIBRATION_STATE_KEY, RANKER_ADOPTION_KEY, fitChannelCalibration } from '../src/index/calibrate.mjs';
import { buildV4ChannelRegistry } from '../src/index/channels.mjs';
import { computeTop1Margin } from '../src/index/ccae.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { V4_DEFAULT_LEVERS } from '../src/index/retrieval-mode.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { LEARNING_STATE_DDL, writeLearningState } from '../src/index/training.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

export async function stagePlan0008RegressionFixture(prefix = 'plan-0008-reg-') {
  const root = await tempDir(prefix);
  const files = {
    'package.json': JSON.stringify({
      name: 'plan-0008-regression-fixture',
      type: 'module',
      scripts: { test: 'node --test' },
    }, null, 2) + '\n',
    '.gitignore': '.simt/\n',
    'src/parser.mjs': [
      'export function parseTokenStream(input) {',
      '  return String(input ?? "").trim().split(/\\s+/u).filter(Boolean);',
      '}',
      'export function tokenizeEdgeCase(text) {',
      '  return parseTokenStream(text);',
      '}',
    ].join('\n') + '\n',
    'src/scheduler.mjs': [
      'export function scheduleBatch(items) {',
      '  return Array.isArray(items) ? items.slice(0, 8) : [];',
      '}',
    ].join('\n') + '\n',
    'src/billing.mjs': [
      'export function settleLedgerBalance(entries) {',
      '  return entries.reduce((sum, e) => sum + e.amount, 0);',
      '}',
    ].join('\n') + '\n',
    'src/hub.mjs': [
      'export function sharedHubRegistry(name) {',
      '  return { name };',
      '}',
    ].join('\n') + '\n',
    'test/parser.test.mjs': [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { parseTokenStream } from "../src/parser.mjs";',
      'test("parseTokenStream", () => {',
      '  assert.deepEqual(parseTokenStream("a b"), ["a", "b"]);',
      '});',
    ].join('\n') + '\n',
    'test/scheduler.test.mjs': [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { scheduleBatch } from "../src/scheduler.mjs";',
      'test("scheduleBatch", () => {',
      '  assert.deepEqual(scheduleBatch([1]), [1]);',
      '});',
    ].join('\n') + '\n',
    'test/billing.test.mjs': [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { settleLedgerBalance } from "../src/billing.mjs";',
      'test("settleLedgerBalance", () => {',
      '  assert.equal(settleLedgerBalance([{ amount: 5 }]), 5);',
      '});',
    ].join('\n') + '\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, body);
  }
  await ensureGit(root);

  // Build co-change & commit history linking parser + test/parser.test.mjs and
  // making src/hub.mjs a high-churn commit hub mentioning unrelated domain words.
  for (let i = 0; i < 4; i += 1) {
    await writeFile(join(root, 'src/parser.mjs'), files['src/parser.mjs'] + `// parser rev ${i}\n`);
    await writeFile(join(root, 'test/parser.test.mjs'), files['test/parser.test.mjs'] + `// test rev ${i}\n`);
    await git(['add', '--', 'src/parser.mjs', 'test/parser.test.mjs'], { cwd: root });
    await git(['commit', '-qm', `fix(parser): handle delimiter edge case ${i}`], { cwd: root });
  }
  for (let i = 0; i < 6; i += 1) {
    await writeFile(join(root, 'src/hub.mjs'), files['src/hub.mjs'] + `// hub rev ${i}\n`);
    await git(['add', '--', 'src/hub.mjs'], { cwd: root });
    await git(['commit', '-qm', `chore(hub): touch shared registry during settleLedgerBalance batch ${i}`], { cwd: root });
  }
  await reindex(root, { fielded: true });
  return root;
}

test('X01(a): refused GAM adoption preserves deterministic v4 channels instead of falling back to v3', async () => {
  const root = await stagePlan0008RegressionFixture('x01-gam-cliff-');
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    db.exec(LEARNING_STATE_DDL);
    writeLearningState(db, RANKER_ADOPTION_KEY, {
      adopted: 0,
      reason: 'holdout-regression-gate',
      holdoutCount: 40,
    });
  } finally {
    db.close();
  }

  const graph = await loadLiveGraph(root, {
    fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true,
  });
  const v4Opts = {
    retrieval: 'v4',
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    explain: true,
  };
  const v4Res = await rankMapV2(root, graph, 'delimiter edge case', v4Opts);
  const v4DetRes = await rankMapV2(root, graph, 'delimiter edge case', {
    ...v4Opts,
    v4Levers: ['two-stage', 'selective-expansion', 'translation', 'commit-walk', 'change-grammar', 'query-terms', 'doc-expansion', 'diversify', 'family-pooling'],
  });
  assert.deepEqual(v4Res.ranked, v4DetRes.ranked);
  assert.ok(v4Res.evidence.some((e) => e.channels.commit_walk || e.channels.change_grammar || e.channels.translation));
  assert.equal(v4Res.evidence[0].gamContribs, undefined);
});

test('X01(b): preloaded v4 bundle never leaks history_terms or anchor_terms into v3', async () => {
  const root = await stagePlan0008RegressionFixture('x01-preload-leak-');
  const graph = await loadLiveGraph(root, {
    fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true,
  });
  const task = 'shared registry settleLedgerBalance';
  const v4Bundle = await searchFtsBm25FBundle(root, task, { fields: BM25F_FIELDS });
  assert.deepEqual(v4Bundle.fields, BM25F_FIELDS);

  const v3WithV4Bundle = await rankMapV2(root, graph, task, {
    retrieval: 'v3',
    preloadedBundle: v4Bundle,
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    explain: true,
  });
  const expectedHits = scoreFtsBm25F(v4Bundle.rows, task, {
    fields: V3_BM25F_FIELDS,
    stats: v4Bundle.stats,
  });
  const expectedBm25fBundle = { ...v4Bundle, fields: V3_BM25F_FIELDS, hits: expectedHits };
  const v3Clean = await rankMapV2(root, graph, task, {
    retrieval: 'v3',
    preloadedBundle: expectedBm25fBundle,
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    explain: true,
  });
  assert.deepEqual(v3WithV4Bundle, v3Clean);
  for (const row of v3WithV4Bundle.evidence) {
    const fields = row.channels.bm25f?.matchedFields ?? [];
    assert.ok(!fields.includes('history_terms'), 'v3 must never report history_terms');
    assert.ok(!fields.includes('anchor_terms'), 'v3 must never report anchor_terms');
  }
});

test('X04(c): 30-commit churn hub with incidental commit words never hijacks direct code definition', async () => {
  const root = await tempDir('x04-churn-hub-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'billing.mjs'), 'export function reconcilePayoutBatch(items) {\n  return items.length;\n}\n');
  await writeFile(join(root, 'src', 'hub.mjs'), 'export function sharedBootHelper() {\n  return true;\n}\n');
  for (let i = 0; i < 16; i += 1) {
    await writeFile(join(root, 'src', `worker${i}.mjs`), `export function work${i}() { return ${i}; }\n`);
  }
  await ensureGit(root);

  for (let i = 0; i < 30; i += 1) {
    await writeFile(join(root, 'src', 'hub.mjs'), `export function sharedBootHelper() {\n  return ${i};\n}\n`);
    await git(['commit', '-am', `chore(hub): touch shared router near reconcilePayoutBatch rev ${i}`], { cwd: root });
  }
  await reindex(root, { fielded: true });

  const bm25Bundle = await searchFtsBm25FBundle(root, 'reconcilePayoutBatch', { fields: BM25F_FIELDS });
  assert.equal(bm25Bundle.hits[0].path, 'src/billing.mjs', 'BM25F must rank direct code definition #1 over 30-commit churn hub');

  const graph = await loadLiveGraph(root, {
    fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true,
  });
  for (const opts of [
    { retrieval: 'v4', calibration: null, ranker: null },
    {
      retrieval: 'v5',
      calibration: null,
      ranker: null,
      v4Levers: ['two-stage', 'translation', 'hyper-walk', 'code-lsa', 'ccae', 'change-grammar', 'query-terms', 'doc-expansion', 'diversify'],
    },
  ]) {
    const res = await rankMapV2(root, graph, 'reconcilePayoutBatch', {
      ...opts,
      commitIr: true,
      conceptMap: true,
      qppFusion: true,
      sdm: true,
      hitsWalk: true,
      explain: true,
    });
    assert.equal(res.ranked[0].path, 'src/billing.mjs', `expected src/billing.mjs #1 under ${opts.retrieval}, got ${res.ranked[0]?.path}`);
  }
});

test('X13(e): real-composite mixed code+tests subtask protects rank-1 code file and places test partner second', async () => {
  const root = await stagePlan0008RegressionFixture('x13-mixed-role-');
  const task = [
    '- fix(parser): tokenizeEdgeCase delimiter edge case with tests.',
    '- fix(scheduler): scheduleBatch bounded slice.',
  ].join('\n');
  const res = await assembleBrief({ root, task, retrieval: 'v5', budget: 2048 });
  assert.equal(res.composite.subtasks.length, 2);
  const t1Paths = res.composite.subtasks[0].files.map((f) => f.path);
  assert.equal(t1Paths[0], 'src/parser.mjs', `expected src/parser.mjs at slot 1, got ${JSON.stringify(t1Paths)}`);
  assert.equal(t1Paths[1], 'test/parser.test.mjs', `expected test/parser.test.mjs at slot 2, got ${JSON.stringify(t1Paths)}`);
});

test('X13(f): inter-subtask hub deduplication preserves disjoint gold anchors across 3 concatenated subtasks', async () => {
  const root = await tempDir('x13-hub-dedup-');
  const files = {
    'package.json': JSON.stringify({ name: 'x13-hub-dedup', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
    '.gitignore': '.simt/\n',
    'src/parser.mjs': 'export function parseStreamTokens(text) { return String(text).split(" "); }\n',
    'src/scheduler.mjs': 'export function scheduleQueueBatch(jobs) { return jobs.slice(0, 4); }\n',
    'src/billing.mjs': 'export function settleInvoiceLedger(rows) { return rows.length; }\n',
    'src/hub.mjs': 'export function sharedRegistryDispatch(x) { return x; }\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, body);
  }
  await ensureGit(root);
  for (let i = 0; i < 6; i += 1) {
    await writeFile(
      join(root, 'src/hub.mjs'),
      `// hub touches parseStreamTokens scheduleQueueBatch settleInvoiceLedger rev ${i}\nexport function sharedRegistryDispatch(x) { return x; }\n`,
    );
    await git(['add', '--', 'src/hub.mjs'], { cwd: root });
    await git(['commit', '-qm', `chore(hub): shared dispatch for parseStreamTokens scheduleQueueBatch settleInvoiceLedger ${i}`], { cwd: root });
  }
  await reindex(root, { fielded: true });

  const task = [
    '- fix(parser): parseStreamTokens handling.',
    '- fix(scheduler): scheduleQueueBatch limit.',
    '- fix(billing): settleInvoiceLedger count.',
  ].join('\n');
  const res = await assembleBrief({ root, task, retrieval: 'v5', budget: 2048 });
  assert.equal(res.composite.subtasks.length, 3);
  assert.equal(res.composite.subtasks[0].files[0].path, 'src/parser.mjs');
  assert.equal(res.composite.subtasks[1].files[0].path, 'src/scheduler.mjs');
  assert.equal(res.composite.subtasks[2].files[0].path, 'src/billing.mjs');
  const filesText = (res.sections.FILES ?? []).join('\n');
  assert.ok(filesText.includes('src/parser.mjs'), filesText);
  assert.ok(filesText.includes('src/scheduler.mjs'), filesText);
  assert.ok(filesText.includes('src/billing.mjs'), filesText);
});

test('X18(g): verbose query with distilled pruned terms scores commit_ir without throwing', async () => {
  const root = await stagePlan0008RegressionFixture('x18-pruned-commit-ir-');
  const graph = await loadLiveGraph(root, {
    fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true,
  });
  const verboseTask = [
    'Please investigate and refactor the parser delimiter handling for tokenizeEdgeCase',
    'when multiple whitespace tokens appear across paragraphs in real user requests.',
    'Also verify scheduler batching, billing ledger totals, documentation guides, and',
    'regression coverage without breaking unrelated modules or introducing regressions',
    'in downstream consumers across packages, tools, hooks, and CI checks.',
  ].join(' ');
  const res = await rankMapV2(root, graph, verboseTask, {
    retrieval: 'v5',
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
  });
  assert.ok(res.ranked.length > 0, 'verbose query with pruned terms must return ranked hits');
  assert.equal(res.ranked[0].path, 'src/parser.mjs');
});

test('LF02: +two-stage preserves v3 quadratic kindPrior suppression against meta-doc inflation', async () => {
  const root = await tempDir('lf02-kind-prior-');
  const files = {
    'package.json': '{"name":"lf02-kind-prior","type":"module","scripts":{"test":"node --test"}}\n',
    '.gitignore': '.simt/\n',
    'src/session.mjs': 'export function refreshSessionToken(tok) { return tok; }\n',
    'docs/plans/0001-session.md': '# Plan 0001\n\nrefreshSessionToken refreshSessionToken refreshSessionToken\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, body);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });
  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const v3 = await rankMapV2(root, graph, 'fix refreshSessionToken', {
    retrieval: 'v3', commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, explain: true,
  });
  const twoStageOnly = await rankMapV2(root, graph, 'fix refreshSessionToken', {
    retrieval: 'v4', v4Levers: ['two-stage'], commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, explain: true,
  });
  assert.equal(v3.ranked[0].path, 'src/session.mjs');
  assert.equal(twoStageOnly.ranked[0].path, 'src/session.mjs');
  const v3Doc = v3.evidence.find((e) => e.path === 'docs/plans/0001-session.md')?.channels?.bm25f?.score ?? 0;
  const tsDoc = twoStageOnly.evidence.find((e) => e.path === 'docs/plans/0001-session.md')?.channels?.bm25f?.score ?? 0;
  assert.ok(Math.abs(tsDoc - v3Doc) < 1e-6, `expected meta-doc score parity with v3 (${v3Doc}), got ${tsDoc}`);
});

test('LF08: v4 calibrated-fusion honors independent cal_adoption_v4 and preserves .score & top-1 margin', async () => {
  const root = await stagePlan0008RegressionFixture('lf08-cal-v4-');
  const examples = Array.from({ length: 24 }, (_, idx) => ({
    fold: idx < 16 ? 'train' : 'holdout',
    oofFold: idx < 16 ? idx % 4 : null,
    positives: ['src/parser.mjs'],
    channelQpp: { bm25f: { phi: 1.0 } },
    candidates: [
      { path: 'src/parser.mjs', label: 1, baseScore: 3, channels: { bm25f: { rank: 1, score: 10 } } },
      { path: 'src/scheduler.mjs', label: 0, baseScore: 1, channels: { bm25f: { rank: 2, score: 2 } } },
    ],
  }));
  const model = fitChannelCalibration(examples, { channels: ['bm25f'] });
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    db.exec(LEARNING_STATE_DDL);
    writeLearningState(db, CALIBRATION_STATE_KEY, model);
    writeLearningState(db, RANKER_ADOPTION_KEY, { adopted: 0 });
    writeLearningState(db, CALIBRATION_ADOPTION_KEY, { adopted: 1 });
  } finally {
    db.close();
  }
  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const res = await rankMapV2(root, graph, 'parseTokenStream', {
    retrieval: 'v4',
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    explain: true,
  });
  assert.equal(res.ranked[0].path, 'src/parser.mjs');
  assert.ok(typeof res.ranked[0].score === 'number' && res.ranked[0].score > 0);
  assert.ok(res.evidence[0].natsExplain.includes('nats'));
});

test('v4 and v5 corroborate history at a lexical lead and keep translation for vocabulary gaps', async () => {
  const root = await tempDir('historical-evidence-');
  const target = 'invoice.mjs';
  const stale = 'legacy.mjs';
  const notes = 'docs/history.md';
  await mkdir(join(root, 'docs'));
  await writeFile(join(root, notes), '# Old instructions\n');
  await writeFile(join(root, target), 'export function invoice() { return "invoice reconciliation"; }\n');
  await writeFile(join(root, stale), 'export function refundHandler() { return "deprecated"; }\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    const insert = db.prepare('insert into translation_model(prose_term, code_term, p, support) values (?, ?, ?, ?)');
    insert.run('reconciliation', 'refund', 0.9, 10);
    insert.run('chargeback', 'refund', 0.9, 10);
  } finally {
    db.close();
  }
  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true });
  const commitRows = [{ sha: 'history', age: 0, fileCount: 2, files: [stale, notes], subject: 'invoice reconciliation' }];
  for (const retrieval of ['v4', 'v5']) {
    const opts = {
      retrieval, commitIr: true, commitRows, explain: true,
      levers: ['two-stage', 'translation'], calibration: null, ranker: null,
    };
    const decisive = await rankMapV2(root, graph, 'invoice reconciliation', opts);
    assert.equal(decisive.ranked[0].path, target);
    assert.equal(decisive.evidence.find(({ path }) => path === stale)?.channels.translation, undefined);
    assert.equal(decisive.evidence.find(({ path }) => path === stale)?.channels.commit_ir, undefined);
    const codeQuery = await rankMapV2(root, graph, 'reconciliation ledger', opts);
    assert.equal(codeQuery.ranked[0].path, target);
    assert.equal(codeQuery.evidence.find(({ path }) => path === notes)?.channels.commit_ir, undefined);
    const docsQuery = await rankMapV2(root, graph, 'guide for reconciliation ledger', opts);
    // The leader's margin alone guards history now: a missing stem match no longer lets a
    // single-commit documentation hit through behind a decisive lexical lead.
    assert.equal(docsQuery.evidence.find(({ path }) => path === notes)?.channels.commit_ir, undefined);
    const independentHistory = await rankMapV2(root, graph, 'reconciliation ledger', {
      ...opts,
      commitRows: [...commitRows, { sha: 'another', age: 1, fileCount: 1, files: [notes], subject: 'reconciliation ledger' }],
    });
    assert.equal(independentHistory.evidence.find(({ path }) => path === notes)?.channels.commit_ir, undefined);
    const gap = await rankMapV2(root, graph, 'chargeback', opts);
    assert.equal(gap.ranked[0].path, stale);
    assert.ok(gap.evidence[0].channels.translation);
  }
  const frozen = await rankMapV2(root, graph, 'invoice reconciliation', {
    retrieval: 'v3', commitIr: true, commitRows, explain: true,
  });
  assert.ok(frozen.evidence.find(({ path }) => path === stale)?.channels.commit_ir);
});

// Replaces the history and directional lists with a fixed set so the test names the
// evidence the composite case turns on instead of depending on what a fixture's commits yield.
function registryWithFixedLists(overrides) {
  const real = buildV4ChannelRegistry();
  return {
    ...real,
    async evaluate(context) {
      const evaluated = await real.evaluate(context);
      const injected = Object.entries(overrides).map(([id, { weight, items }]) => ({ id, weight, items }));
      return { lists: injected, stage1Pool: evaluated.stage1Pool };
    },
  };
}

async function stageComposite() {
  const root = await tempDir('rv15-composite-');
  const files = {
    'package.json': JSON.stringify({ name: 'rv15', type: 'module' }) + '\n',
    '.gitignore': '.simt/\n',
    'src/dedupe.mjs': 'export function dedupeOrders(clicks) { return [...new Set(clicks)]; }\n',
    'src/impl/unit11.mjs': 'export function unitEleven(x) { return x; }\n',
    'src/impl/unit12.mjs': 'export function unitTwelve(x) { return x; }\n',
    'src/impl/unit13.mjs': 'export function unitThirteen(x) { return x; }\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), body);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });
  return root;
}

test('RV15: pooled history evidence leaves a confident lexical leader first under v4', async () => {
  const root = await stageComposite();
  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true });
  const distractor = 'src/impl/unit11.mjs';
  const history = (path) => [path, 'src/impl/unit12.mjs', 'src/impl/unit13.mjs'].map((p, i) => ({ path: p, score: 10 / (i + 1) ** 2 }));
  const channels = registryWithFixedLists({
    bm25f: {
      weight: 2.35,
      items: [['src/dedupe.mjs', 12], ['src/impl/unit12.mjs', 2], ['src/impl/unit13.mjs', 1.5], [distractor, 1.2]].map(([path, score]) => ({ path, score })),
    },
    commit_ir: { weight: 0.7, items: history(distractor) },
    commit_walk: { weight: 0.65, items: history(distractor) },
    translation: { weight: 0.4, items: history(distractor) },
    directional: { weight: 0.9, items: [{ path: distractor, score: 4 }, { path: 'src/dedupe.mjs', score: 3 }, { path: 'src/impl/unit12.mjs', score: 1 }] },
  });
  const task = 'Fix the symptom where double-clicking a button creates two orders in dedupe.mjs.';
  const run = (levers) => rankMapV2(root, graph, task, {
    retrieval: 'v4', qppFusion: true, calibration: null, ranker: null, channels, levers,
  });
  // The exact anchor pins gold to the head of the served order, so the fused score is
  // what shows whether history evidence outvoted the leader.
  const fused = (res, path) => res.ranked.find((row) => row.path === path).rank;
  const pooled = await run(V4_DEFAULT_LEVERS);
  assert.equal(pooled.ranked[0].path, 'src/dedupe.mjs');
  assert.ok(fused(pooled, 'src/dedupe.mjs') > fused(pooled, distractor));
  const unpooled = await run(V4_DEFAULT_LEVERS.filter((lever) => lever !== 'family-pooling'));
  assert.ok(fused(unpooled, 'src/dedupe.mjs') < fused(unpooled, distractor), 'without the lever the correlated history channels outvote the leader');
});

async function stageNoDirectMatchLeader() {
  const root = await tempDir('rv16-leader-');
  const files = {
    'package.json': JSON.stringify({ name: 'rv16', type: 'module' }) + '\n',
    '.gitignore': '.simt/\n',
    // The query terms sit in a comment, so no file-name or symbol stem matches them.
    'src/zeta.mjs': 'export function zeta() { return 1; }\n// reconcile ledger balances: reconcile every ledger entry against the ledger\n',
    'src/other.mjs': 'export function other() { return "ledger"; }\n',
    'src/impl/unit11.mjs': 'export function unitEleven(x) { return x; }\n',
    'src/impl/unit12.mjs': 'export function unitTwelve(x) { return x; }\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(dirname(join(root, rel)), { recursive: true });
    await writeFile(join(root, rel), body);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    db.prepare('insert into translation_model(prose_term, code_term, p, support) values (?, ?, ?, ?)').run('reconcile', 'unitEleven', 0.9, 10);
  } finally {
    db.close();
  }
  return root;
}

test('RV16: a lexical leader with no stem or resolver match still guards the history channels', async () => {
  const root = await stageNoDirectMatchLeader();
  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true });
  const distractor = 'src/impl/unit11.mjs';
  const commitRows = [{ sha: 'h', age: 0, fileCount: 1, files: [distractor], subject: 'reconcile ledger' }];
  for (const retrieval of ['v4', 'v5']) {
    const real = buildV4ChannelRegistry();
    let seen = null;
    const channels = {
      ...real,
      async evaluate(context) {
        seen = context;
        return real.evaluate(context);
      },
    };
    const res = await rankMapV2(root, graph, 'reconcile ledger', {
      retrieval, commitIr: true, commitRows, channels, calibration: null, ranker: null,
    });
    assert.equal(seen.directLexMatch, false, 'the fixture must not match by stem or resolver');
    assert.ok(seen.top1Margin >= 0.30);
    assert.equal(seen.commitHits.length, 0, `${retrieval}: uncorroborated commit_ir hits are dropped behind the leader`);
    assert.equal(seen.translationHits.some(({ path }) => path === distractor), false);
    assert.equal(res.ranked[0].path, 'src/zeta.mjs');
  }
});

test('RV16: the guard reads the raw non-meta bm25f margin, not the effective lexical one', async () => {
  const root = await stageNoDirectMatchLeader();
  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true });
  const task = 'reconcile ledger';
  const bundle = await searchFtsBm25FBundle(root, task, { fields: BM25F_FIELDS });
  const raw = computeTop1Margin(scoreFtsBm25F(bundle.rows, task, { fields: BM25F_FIELDS, stats: bundle.stats })
    .filter(({ path }) => !path.startsWith('docs/')));
  const real = buildV4ChannelRegistry();
  let seen = null;
  const channels = { ...real, async evaluate(context) { seen = context; return real.evaluate(context); } };
  await rankMapV2(root, graph, task, { retrieval: 'v4', channels, calibration: null, ranker: null });
  assert.ok(Math.abs(seen.top1Margin - raw) < 1e-9, `shared margin ${seen.top1Margin} should equal raw ${raw}`);
  assert.notEqual(seen.top1Margin, computeTop1Margin(seen.effectiveLexical), 'the effective list applies priors the shared margin must not');
});
