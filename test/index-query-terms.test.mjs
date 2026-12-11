import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { scoreFtsBm25F } from '../src/index/bm25f.mjs';
import { scoreCommitRows } from '../src/index/commit-ir.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { computeQueryTermWeights, resolveQueryTermWeights, translationEntropyByTerm } from '../src/index/query-terms.mjs';
import { rerankWithSdm } from '../src/index/sdm.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { reverseFtsRowOrder } from './fts-rowid-order.mjs';
import { ensureGit, tempDir } from './fixture.mjs';

test('computeQueryTermWeights ranks domain concepts, scope terms, and identifiers above boilerplate verbs', () => {
  const prompt = 'fix(backoff): please carefully inspect and verify whether retryJitterWindow behaves properly';
  const identVocab = new Set(['retryjitterwindow', 'backoff']);
  const model = [
    { proseTerm: 'retryjitterwindow', codeTerm: 'jitterms', p: 0.95 },
    { proseTerm: 'verify', codeTerm: 'a1', p: 0.25 },
    { proseTerm: 'verify', codeTerm: 'a2', p: 0.25 },
    { proseTerm: 'verify', codeTerm: 'a3', p: 0.25 },
    { proseTerm: 'verify', codeTerm: 'a4', p: 0.25 },
  ];
  const entropy = translationEntropyByTerm(model);
  assert.ok(entropy.get('verify') > entropy.get('retryjitterwindow'));

  const res1 = computeQueryTermWeights(prompt, {
    identVocab,
    translationRows: model,
    stats: { N: 100, df: [10, 5, 40, 40, 50, 1, 30] },
  });
  const res2 = computeQueryTermWeights(prompt, {
    identVocab,
    translationRows: model,
    stats: { N: 100, df: [10, 5, 40, 40, 50, 1, 30] },
  });
  assert.deepEqual(res1, res2);

  assert.ok(res1.weights.get('backoff') > res1.weights.get('verify'));
  assert.ok(res1.weights.get('retryjitterwindow') > res1.weights.get('properly'));
  assert.ok(res1.weights.get('retryjitterwindow') > res1.weights.get('carefully'));
});

test('weighted BM25F, SDM, and commit IR prioritize high-concept terms on verbose queries', () => {
  const task = 'please review verify properly whether retryJitterWindow handles errors';
  const { weights } = computeQueryTermWeights(task, {
    identVocab: new Set(['retryjitterwindow']),
    stats: { N: 50, df: [25, 25, 25, 25, 1, 2, 2, 2, 25, 25] },
  });

  const rows = [
    {
      kind: 'code',
      ref: 'src/noise.mjs',
      path_tokens: 'src noise mjs',
      symbol_names: 'review verify',
      qual_names: 'src noise review',
      signatures: 'review verify',
      headings: '',
      body: 'please review verify properly handles errors',
      invocations: '',
      string_literals: '',
    },
    {
      kind: 'code',
      ref: 'src/retry.mjs',
      path_tokens: 'src retry mjs',
      symbol_names: 'retryjitterwindow',
      qual_names: 'src retry retryjitterwindow',
      signatures: 'retryjitterwindow',
      headings: '',
      body: 'retryjitterwindow backoff',
      invocations: '',
      string_literals: '',
    },
  ];
  const bm25Weighted = scoreFtsBm25F(rows, task, {
    termWeights: weights,
    stats: {
      N: 50,
      avgdl: { path_tokens: 3, symbol_names: 2, qual_names: 3, signatures: 2, headings: 1, body: 6, invocations: 1, string_literals: 1 },
      df: [25, 25, 25, 25, 1, 2, 2, 2, 25, 25],
    },
  });
  assert.equal(bm25Weighted[0].path, 'src/retry.mjs');

  const sdmWeighted = rerankWithSdm(
    [
      { path: 'src/noise.mjs', score: 10 },
      { path: 'src/retry.mjs', score: 9.8 },
    ],
    rows,
    task,
    { termWeights: weights },
  );
  assert.ok(sdmWeighted.length === 2);

  const commits = [
    { sha: '1'.repeat(40), age: 1, fileCount: 1, files: ['src/noise.mjs'], subject: 'review verify properly handles errors', body: '' },
    { sha: '2'.repeat(40), age: 1, fileCount: 1, files: ['src/retry.mjs'], subject: 'update retryjitterwindow retry jitter window', body: '' },
    ...Array.from({ length: 10 }, (_, i) => ({
      sha: String(10 + i).padStart(40, '3'),
      age: 5 + i,
      fileCount: 1,
      files: [`src/bg-${i}.mjs`],
      subject: 'review verify properly handles errors',
      body: '',
    })),
  ];
  const commitHits = scoreCommitRows(commits, task, { termWeights: weights });
  assert.equal(commitHits[0].path, 'src/retry.mjs');
});

test('resolveQueryTermWeights reads SQLite symbol vocab and v4 verbose queries keep v3 frozen', async () => {
  const root = await tempDir('index-query-terms-');
  await mkdir(join(root, 'src', 'net'), { recursive: true });
  await mkdir(join(root, 'src', 'docs'), { recursive: true });
  await mkdir(join(root, 'src', 'misc'), { recursive: true });
  for (let i = 0; i < 8; i += 1) {
    await writeFile(
      join(root, 'src', 'misc', `helper-${i}.mjs`),
      `// please review verify properly whether handles errors ${i}\nexport function helper${i}() { return ${i}; }\n`,
    );
  }
  await writeFile(
    join(root, 'src', 'net', 'backoff.mjs'),
    'export function retryJitterWindow(ms) {\n  return ms * 2;\n}\n',
  );
  await writeFile(
    join(root, 'src', 'docs', 'checklist.mjs'),
    'export function verifyChecklist() {\n  // please review verify properly handles errors\n  return true;\n}\n',
  );
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const task = 'please review verify properly whether retryJitterWindow handles errors';
  const preloadedBundle = await searchFtsBm25FBundle(root, task);
  const resolved = await resolveQueryTermWeights(root, task, { stats: preloadedBundle.stats });
  assert.ok(resolved.weights.get('retryjitterwindow') > resolved.weights.get('verify'));

  const loaded = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const v3a = await rankMapV2(root, loaded, task, {
    preloadedBundle, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v3',
  });
  const v4 = await rankMapV2(root, loaded, task, {
    preloadedBundle, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v4',
  });
  assert.equal(v3a.ranked[0].path, 'src/net/backoff.mjs');
  assert.equal(v4.ranked[0].path, 'src/net/backoff.mjs');
});

test('short <= 7 term queries preserve >= 0.80 weight on boilerplate and >= 0.85 on domain/path-stem words', () => {
  const shortRes = computeQueryTermWeights('fix invoice ledger tax rounding', {
    identVocab: new Set(['invoice']),
    stats: { N: 100, df: [40, 2, 3, 2, 4] },
  });
  assert.equal(shortRes.distillation.regime, 'short');
  assert.equal(shortRes.distillation.prunedCount, 0);
  assert.equal(shortRes.weights.get('fix'), 0.80);
  for (const domainWord of ['invoice', 'ledger', 'tax', 'rounding']) {
    assert.ok(shortRes.weights.get(domainWord) >= 0.85, `expected ${domainWord} >= 0.85, got ${shortRes.weights.get(domainWord)}`);
  }

  const stemProtected = computeQueryTermWeights('fix check init', {
    identVocab: new Set(),
    pathStemVocab: new Set(['check', 'init']),
    stats: { N: 100, df: [40, 20, 20] },
  });
  assert.ok(stemProtected.weights.get('check') >= 0.85);
  assert.ok(stemProtected.weights.get('init') >= 0.85);
});

test('60-word verbose issue boosts subsystem-localized title identifiers >= 2.5x, retains domain terms >24 at soft weight, and prunes only high-df scattered prose', () => {
  const verbosePrompt = [
    'SIMT-E401 treasury reconciliation ledger drift in payoutBatchSettlement.',
    'Please carefully review and inspect whether the config file option value data currently fails',
    'when multiple workers check errors properly after a normal restart because old handlers',
    'keep running background jobs across different modules without clear timeout warnings or status updates',
    'during weekly audit verification passes across staging environments and automated runner queues.',
  ].join(' ');
  const dirCountsByTerm = new Map([
    ['payoutbatchsettlement', new Map([['treasury', 5]])],
    ['treasury', new Map([['treasury', 6]])],
    ['error', new Map([['a', 4], ['b', 4], ['c', 4], ['d', 4], ['e', 4]])],
    ['config', new Map([['a', 3], ['b', 3], ['c', 3], ['d', 3]])],
  ]);
  const res = computeQueryTermWeights(verbosePrompt, {
    identVocab: new Set(['payoutbatchsettlement']),
    pathStemVocab: new Set(['treasury']),
    dirCountsByTerm,
    stats: { N: 200, df: new Array(60).fill(60).map((d, i) => (i < 6 ? 2 : d)) },
  });
  assert.equal(res.distillation.regime, 'verbose');
  assert.ok(res.weights.has('timeout'), 'non-scattered domain term beyond token 24 must be soft-retained');
  assert.ok(res.weights.get('timeout') <= 0.15);
  assert.ok(res.distillation.prunedCount > 0);
  assert.ok(res.weights.pruned.size === res.distillation.prunedCount);
  for (const prunedTok of res.weights.pruned) {
    assert.notEqual(prunedTok, 'timeout');
  }

  const idWeight = res.weights.get('payoutbatchsettlement');
  const proseTerm = res.terms.find((t) => t.token === 'carefully' || t.token === 'please');
  assert.ok(idWeight >= proseTerm.weight * 2.5, `expected ${idWeight} >= 2.5 * ${proseTerm.weight}`);
});

test('resolveQueryTermWeights protects check/init path stems on short queries when src/commands/check.mjs exists', async () => {
  const root = await tempDir('index-qt-short-stems-');
  await mkdir(join(root, 'src', 'commands'), { recursive: true });
  await writeFile(join(root, 'src', 'commands', 'check.mjs'), 'export function runCheck() { return true; }\n');
  await writeFile(join(root, 'src', 'commands', 'init.mjs'), 'export function runInit() { return true; }\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });
  const loaded = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const res = await resolveQueryTermWeights(root, 'fix check init', { csrView: loaded.csrView });
  assert.ok(res.weights.get('check') >= 0.85, `expected check >= 0.85, got ${res.weights.get('check')}`);
  assert.ok(res.weights.get('init') >= 0.85, `expected init >= 0.85, got ${res.weights.get('init')}`);
});

async function stageTiedCorpus(files) {
  const root = await tempDir('index-query-terms-ties-');
  for (const [rel, body] of Object.entries(files)) {
    await mkdir(join(root, rel, '..'), { recursive: true });
    await writeFile(join(root, rel), body);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });
  return root;
}

test('resolveQueryTermWeights ignores rowid order when the verbose FTS probe has more ties than its limit', async () => {
  const files = {};
  for (let i = 0; i < 200; i += 1) {
    const dir = i < 150 ? 'aaa' : 'bbb';
    files[`${dir}/n${String(i).padStart(3, '0')}.mjs`] = '// please review verify properly retryjitterwindow handles errors\nexport const x = 1;\n';
  }
  const task = 'please review verify properly whether retryjitterwindow handles errors';
  const root = await stageTiedCorpus(files);
  const before = await resolveQueryTermWeights(root, task, {});
  reverseFtsRowOrder(root);
  const after = await resolveQueryTermWeights(root, task, {});
  assert.deepEqual(after, before);
});

test('resolveQueryTermWeights ignores rowid order when the short-query stem probe has more ties than its limit', async () => {
  const files = {};
  for (let i = 0; i < 70; i += 1) {
    files[`src/p${String(i).padStart(3, '0')}.mjs`] = '// check check\nexport const a = 1;\n';
  }
  files['src/check.mjs'] = '// other other\nexport const a = 1;\n';
  const root = await stageTiedCorpus(files);
  const stats = { N: 1000, df: [900, 900, 900] };
  const before = await resolveQueryTermWeights(root, 'fix check init', { stats });
  reverseFtsRowOrder(root);
  const after = await resolveQueryTermWeights(root, 'fix check init', { stats });
  assert.deepEqual(after, before);
});
