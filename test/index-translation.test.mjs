import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { openResolvedRead, withReadScope } from '../src/index/sqlite-read.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import {
  buildTranslationObservations,
  enclosingSymbolName,
  fitTranslationModel,
  parseUnifiedHunks,
  scoreTranslationModel,
  searchTranslationChannel,
  TRANSLATION_HUNK_BYTES,
} from '../src/index/translation.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

test('parseUnifiedHunks respects 8 KiB cap and extracts added/removed tokens with line anchors', () => {
  const bigLine = 'x'.repeat(3000);
  const diff = [
    'diff --git a/src/auth.mjs b/src/auth.mjs',
    '--- a/src/auth.mjs',
    '+++ b/src/auth.mjs',
    '@@ -10,2 +10,2 @@ export function refreshToken() {',
    '-const oldExpiry = computeGrace(ttl);',
    '+const slidingWindow = extendSessionTimeout(ttl);',
    '@@ -40,1 +40,1 @@',
    `+${bigLine}`,
    `+${bigLine}`,
    `+${bigLine}`,
    '+const neverReachedAfter8k = 1;',
  ].join('\n');

  assert.ok(Buffer.byteLength(diff) > TRANSLATION_HUNK_BYTES);
  const hunks = parseUnifiedHunks(diff);
  assert.equal(hunks[0].path, 'src/auth.mjs');
  assert.equal(hunks[0].line, 10);
  assert.ok(hunks[0].text.includes('slidingwindow'));
  assert.ok(hunks[0].text.includes('extendsessiontimeout'));
  assert.ok(hunks[0].text.includes('oldexpiry'));
  assert.equal(hunks.some((h) => h.text.includes('neverreachedafter8k')), false);
});

test('enclosingSymbolName and buildTranslationObservations capture binder symbols for untangled commits', () => {
  const syms = [
    { name: 'initAuth', line: 3 },
    { name: 'extendSessionWindow', line: 20 },
    { name: 'revokeToken', line: 50 },
  ];
  assert.equal(enclosingSymbolName(syms, 25), 'extendSessionWindow');
  assert.equal(enclosingSymbolName(syms, 1), null);

  const observations = buildTranslationObservations([
    {
      sha: 'a'.repeat(40),
      paths: ['src/auth.mjs'],
      subject: 'fix premature logout on idle tab',
      body: '',
      hunks: [{ path: 'src/auth.mjs', line: 25, text: 'ttlms graceperiod' }],
    },
    {
      sha: 'b'.repeat(40),
      paths: Array.from({ length: 20 }, (_, i) => `src/f${i}.mjs`),
      subject: 'massive refactor across 20 files',
      body: '',
      hunks: [{ path: 'src/f0.mjs', line: 5, text: 'noiseToken' }],
    },
  ], {
    symbolsByPath: new Map([['src/auth.mjs', syms]]),
  });

  assert.equal(observations.length, 1);
  assert.ok(observations[0].proseTerms.includes('logout'));
  assert.ok(observations[0].codeTerms.includes('extendsessionwindow'));
  assert.ok(observations[0].codeTerms.includes('graceperiod'));
});

test('fitTranslationModel is deterministic, enforces caps/thresholds, and fits 500 commits well under 1.5s', () => {
  const observations = [];
  for (let i = 0; i < 500; i += 1) {
    const group = i % 25;
    observations.push({
      proseTerms: [`symptom${group}`, 'timeout', i % 2 === 0 ? 'retry' : 'backoff'],
      codeTerms: [`handler${group}`, `backoffpolicy${group}`, 'jitterms', 'commonhelper'],
    });
  }
  const t0 = performance.now();
  const fit1 = fitTranslationModel(observations);
  const elapsedMs = performance.now() - t0;
  const fit2 = fitTranslationModel(observations);

  assert.ok(elapsedMs < 1500, `expected <= 1500ms, got ${elapsedMs.toFixed(1)}ms`);
  assert.deepEqual(fit1, fit2);
  assert.equal(JSON.stringify(fit1), JSON.stringify(fit2));
  assert.ok(fit1.every((row) => row.p >= 0.01));

  const perProse = new Map();
  for (const row of fit1) {
    perProse.set(row.proseTerm, (perProse.get(row.proseTerm) ?? 0) + 1);
  }
  assert.ok([...perProse.values()].every((count) => count <= 16));
  const symptom0Targets = fit1.filter((r) => r.proseTerm === 'symptom0').map((r) => r.codeTerm);
  assert.ok(symptom0Targets.includes('handler0') || symptom0Targets.includes('backoffpolicy0'));
});

test('scoreTranslationModel uses selfP=0.20, requires non-identity pair, shrinks 1-commit pairs on >=30 commits, and damps meta-docs', () => {
  const model = [{ proseTerm: 'logout', codeTerm: 'sessionttl', p: 0.95, support: 4 }];
  const docs = [
    { path: 'src/exact_only.mjs', dl: 20, tf: new Map([['logout', 1]]) },
    { path: 'src/translated.mjs', dl: 20, tf: new Map([['sessionttl', 1]]) },
    { path: 'docs/plans/0001-logout.md', dl: 20, tf: new Map([['sessionttl', 1]]) },
  ];
  const ranked = scoreTranslationModel(docs, 'logout', model, {
    collectionStats: { totalTokens: 400, vocabSize: 100, cf: new Map([['logout', 1], ['sessionttl', 1]]) },
  });
  assert.equal(ranked.some((r) => r.path === 'src/exact_only.mjs'), false, 'pure self-match without translated pair is excluded');
  assert.equal(ranked[0].path, 'src/translated.mjs');
  assert.ok(ranked[0].score > ranked[1].score, 'code file outranks meta-doc via kindPriorFor');
  assert.ok(ranked[0].pairs.some((p) => p.from === 'logout' && p.to === 'sessionttl'));

  // 1-commit pairs are pruned when corpus observations >= 30
  const largeObs = Array.from({ length: 30 }, (_, i) => ({
    proseTerms: i === 0 ? ['rareprose', 'commonprose'] : ['commonprose'],
    codeTerms: i === 0 ? ['rarecode', 'commoncode'] : ['commoncode'],
  }));
  const prunedModel = fitTranslationModel(largeObs);
  assert.equal(prunedModel.some((r) => r.proseTerm === 'rareprose' && r.codeTerm === 'rarecode'), false);
  assert.ok(prunedModel.some((r) => r.proseTerm === 'commonprose' && r.codeTerm === 'commoncode'));
});

test('reindex persists translation_model and v4 map --explain emits top translation pairs without changing v3', async () => {
  const root = await tempDir('index-translation-');
  await mkdir(join(root, 'src', 'auth'), { recursive: true });
  await mkdir(join(root, 'src', 'misc'), { recursive: true });
  for (let i = 0; i < 8; i += 1) {
    await writeFile(
      join(root, 'src', 'misc', `mod-${i}.mjs`),
      `export function miscHelper${i}(x) { return x + ${i}; }\n`,
    );
  }
  await ensureGit(root);

  await writeFile(
    join(root, 'src', 'auth', 'ttl.mjs'),
    'export function computeGraceWindow(ttlMs) {\n  return ttlMs + 1000;\n}\n',
  );
  await git(['add', 'src/auth/ttl.mjs'], { cwd: root });
  await git(['commit', '-m', 'prevent premature signout during idle refresh'], { cwd: root });

  await writeFile(
    join(root, 'src', 'auth', 'ttl.mjs'),
    'export function computeGraceWindow(ttlMs) {\n  const graceWindow = ttlMs + 5000;\n  return graceWindow;\n}\n',
  );
  await git(['commit', '-am', 'stop unexpected signout after background sleep'], { cwd: root });

  await writeFile(
    join(root, 'src', 'auth', 'ttl.mjs'),
    'export function computeGraceWindow(ttlMs) {\n  const graceWindow = ttlMs + 15000;\n  return graceWindow;\n}\n',
  );
  await git(['commit', '-am', 'fix signout race when sliding window renews'], { cwd: root });

  await reindex(root, { fielded: true });

  const db = new DatabaseSync(join(root, SQLITE_FILE), { readOnly: true });
  try {
    assert.equal(db.prepare("select value from meta where key = 'translation_model'").get().value, '1');
    const rows = db.prepare("select * from translation_model where prose_term = 'signout'").all();
    assert.ok(rows.length > 0);
  } finally {
    db.close();
  }

  const hits = await searchTranslationChannel(root, 'signout');
  assert.ok(hits.some((h) => h.path === 'src/auth/ttl.mjs'));
  const ttlHit = hits.find((h) => h.path === 'src/auth/ttl.mjs');
  assert.ok(ttlHit.pairs.length >= 1 && ttlHit.pairs.length <= 3);

  const loaded = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const preloadedBundle = await searchFtsBm25FBundle(root, 'signout');
  const v3a = await rankMapV2(root, loaded, 'signout', {
    preloadedBundle, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v3',
  });
  const v4 = await rankMapV2(root, loaded, 'signout', {
    preloadedBundle, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v4', explain: true,
  });

  assert.equal(v3a.evidence?.some((e) => e.channels?.translation), false);
  assert.ok(v4.ranked.slice(0, 3).some((r) => r.path === 'src/auth/ttl.mjs'));
  const explainTtl = v4.evidence.find((e) => e.path === 'src/auth/ttl.mjs');
  assert.ok(explainTtl?.channels?.translation?.pairs?.length >= 1);
  assert.ok(explainTtl.channels.translation.pairs.length <= 3);
});

test('translation scores identically from the stored document length and from a summed one', async () => {
  const root = await tempDir('index-translation-doclen-');
  await mkdir(join(root, 'src'), { recursive: true });
  for (let i = 0; i < 6; i += 1) {
    await writeFile(join(root, 'src', `mod-${i}.mjs`), `export function sessionHelper${i}(x) { return x + ${i}; }\n`);
  }
  await ensureGit(root);
  for (const [message, body] of [
    ['prevent premature signout during idle refresh', 'return ttlMs + 1000;'],
    ['stop unexpected signout after background sleep', 'return ttlMs + 5000;'],
    ['fix signout race when sliding window renews', 'return ttlMs + 15000;'],
  ]) {
    await writeFile(join(root, 'src', 'ttl.mjs'), `export function computeGraceWindow(ttlMs) {\n  ${body}\n}\n`);
    await git(['add', 'src/ttl.mjs'], { cwd: root });
    await git(['commit', '-m', message], { cwd: root });
  }
  await reindex(root, { fielded: true });

  const stored = await searchTranslationChannel(root, 'signout');
  assert.ok(stored.some((hit) => hit.path === 'src/ttl.mjs'));

  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    db.exec('alter table lexical_files drop column doc_len');
  } finally {
    db.close();
  }
  assert.deepEqual(await searchTranslationChannel(root, 'signout'), stored);
});

test('a read scope hands every reader of its root one connection and one transaction', async () => {
  const root = await tempDir('index-read-scope-');
  await writeFile(join(root, 'a.mjs'), 'export const a = 1;\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const outside = await openResolvedRead(root);
  const again = await openResolvedRead(root);
  assert.notEqual(outside.db, again.db);
  outside.db.close();
  again.db.close();

  await withReadScope(root, async () => {
    const first = await openResolvedRead(root);
    const second = await openResolvedRead(root);
    assert.equal(first.db, second.db);
    first.db.exec('begin');
    first.db.close();
    assert.ok(second.db.prepare('select count(*) as n from sources').get().n >= 1);
    assert.equal(second.db.prepare('select count(*) as n from sources').get().n, first.db.prepare('select count(*) as n from sources').get().n);
  });
});
