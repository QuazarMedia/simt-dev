import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import {
  abstractCochangePair,
  applySetCompletion,
  completeChangeSet,
  mineChangeGrammar,
} from '../src/index/change-grammar.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

test('abstractCochangePair and mineChangeGrammar extract {x} templates and fixed singleton rules', () => {
  const pairs = abstractCochangePair('src/commands/brief.mjs', 'docs/commands/brief.md');
  assert.ok(pairs.some((r) => r.lhs === 'src/commands/{x}.mjs' && r.rhs === 'docs/commands/{x}.md'));

  const commits = [
    ['src/commands/alpha.mjs', 'docs/commands/alpha.md', 'src/commands/spec.mjs'],
    ['src/commands/beta.mjs', 'docs/commands/beta.md', 'src/commands/spec.mjs'],
    ['src/commands/gamma.mjs', 'docs/commands/gamma.md', 'src/commands/spec.mjs'],
    ['src/other/u1.mjs', 'src/other/v1.mjs'],
    ['src/other/w1.mjs', 'src/other/z1.mjs'],
    ['src/other/p1.mjs', 'src/other/q1.mjs'],
    ['src/other/r1.mjs', 'src/other/s1.mjs'],
  ];
  const rules = mineChangeGrammar(commits);
  const templateRule = rules.find((r) => r.lhs === 'src/commands/{x}.mjs' && r.rhs === 'docs/commands/{x}.md');
  assert.ok(templateRule);
  assert.equal(templateRule.support, 3);
  assert.equal(templateRule.confidence, 1);
  assert.ok(templateRule.lift >= 2);

  const singletonRule = rules.find((r) => r.lhs === 'src/commands/{x}.mjs' && r.rhs === 'src/commands/spec.mjs');
  assert.ok(singletonRule);
  assert.equal(singletonRule.support, 3);
});

test('setCompletion completes never-co-changed {x} pairs and never inserts above rank 3', () => {
  const rules = [
    { lhs: 'src/commands/{x}.mjs', rhs: 'docs/commands/{x}.md', support: 4, confidence: 0.9, lift: 3.5 },
  ];
  const existing = new Set([
    'src/commands/delta.mjs',
    'docs/commands/delta.md',
    'src/lib/one.mjs',
    'src/lib/two.mjs',
    'src/lib/three.mjs',
  ]);
  const fused = [
    { path: 'src/commands/delta.mjs', rank: 1.0, score: 10, resolver: 1 },
    { path: 'src/lib/one.mjs', rank: 0.8, score: 8, resolver: 0 },
    { path: 'src/lib/two.mjs', rank: 0.6, score: 6, resolver: 0 },
    { path: 'src/lib/three.mjs', rank: 0.4, score: 4, resolver: 0 },
  ];
  const completions = completeChangeSet(fused, rules, existing);
  assert.equal(completions.length, 1);
  assert.equal(completions[0].path, 'docs/commands/delta.md');

  const { ranked, applied } = applySetCompletion(fused, completions, { protectedHead: 3 });
  assert.equal(applied.length, 1);
  assert.deepEqual(ranked.slice(0, 3).map((r) => r.path), fused.slice(0, 3).map((r) => r.path));
  assert.ok(ranked.slice(3, 10).some((r) => r.path === 'docs/commands/delta.md'));
});

test('reindex persists change_grammar and v4 damps meta-doc completion on code intent while lifting on docs intent', async () => {
  const root = await tempDir('index-change-grammar-');
  await mkdir(join(root, 'src', 'commands'), { recursive: true });
  await mkdir(join(root, 'docs', 'plans'), { recursive: true });
  await mkdir(join(root, 'src', 'misc'), { recursive: true });

  await writeFile(join(root, 'README.md'), '# grammar test\n');
  for (let i = 0; i < 12; i += 1) {
    await writeFile(
      join(root, 'src', 'misc', `m${i}.mjs`),
      i < 2
        ? `export function computeZirconiumToken${i}() { return ${i}; }\nexport function computeZirconiumToken() { return ${i}; }\n`
        : `// uses computeZirconiumToken helper ${i}\nexport function m${i}() { return ${i}; }\n`,
    );
  }
  await ensureGit(root);

  for (const name of ['alpha', 'beta', 'gamma']) {
    await writeFile(join(root, 'src', 'commands', `${name}.mjs`), `export function run${name}() { return '${name}'; }\n`);
    await writeFile(join(root, 'docs', 'plans', `${name}.md`), `# ${name}\n\nGuide.\n`);
    await git(['add', `src/commands/${name}.mjs`, `docs/plans/${name}.md`], { cwd: root });
    await git(['commit', '-m', `feat(commands): add ${name}`], { cwd: root });
  }
  // Background multi-file commits in unrelated subsystems so lift >= 2.0 holds.
  for (let i = 0; i < 4; i += 1) {
    await writeFile(join(root, 'src', 'misc', `m${i}.mjs`), `export function m${i}() { return ${i + 10}; }\n`);
    await writeFile(join(root, 'src', 'misc', `m${i + 1}.mjs`), `export function m${i + 1}() { return ${i + 20}; }\n`);
    await git(['add', `src/misc/m${i}.mjs`, `src/misc/m${i + 1}.mjs`], { cwd: root });
    await git(['commit', '-m', `chore(misc): update pair ${i}`], { cwd: root });
  }

  // Never-co-changed pair `delta`: added in two separate commits, doc uses a generic heading
  // with zero mention of the query token `computeZirconiumToken` (nor the stem `delta`).
  await writeFile(join(root, 'src', 'commands', 'delta.mjs'), 'export function computeZirconiumToken() { return 42; }\n');
  await git(['add', 'src/commands/delta.mjs'], { cwd: root });
  await git(['commit', '-m', 'add delta handler'], { cwd: root });

  await writeFile(join(root, 'docs', 'plans', 'delta.md'), '# Plan\n\nOperational reference page.\n');
  await git(['add', 'docs/plans/delta.md'], { cwd: root });
  await git(['commit', '-m', 'document manual'], { cwd: root });

  await reindex(root, { fielded: true });

  const db = new DatabaseSync(join(root, SQLITE_FILE), { readOnly: true });
  try {
    assert.equal(db.prepare("select value from meta where key = 'change_grammar'").get().value, '1');
    const rule = db.prepare(
      "select * from change_grammar where lhs = 'src/commands/{x}.mjs' and rhs = 'docs/plans/{x}.md'",
    ).get();
    assert.ok(rule && rule.support === 3);
  } finally {
    db.close();
  }

  const loaded = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const preloadedBundle = await searchFtsBm25FBundle(root, 'computeZirconiumToken');
  const v3 = await rankMapV2(root, loaded, 'computeZirconiumToken', {
    preloadedBundle, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v3',
  });
  const v4 = await rankMapV2(root, loaded, 'computeZirconiumToken', {
    preloadedBundle, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v4', explain: true,
  });

  assert.equal(v3.ranked.slice(0, 10).some((r) => r.path === 'docs/plans/delta.md'), false);
  assert.equal(v4.ranked[0].path, 'src/commands/delta.mjs');
  const explainDoc = v4.evidence.find((e) => e.path === 'docs/plans/delta.md');
  assert.equal(explainDoc?.channels?.change_grammar?.lhs, 'src/commands/{x}.mjs');

  const docsQuery = 'adr computeZirconiumToken';
  const docsBundle = await searchFtsBm25FBundle(root, docsQuery);
  const v4Docs = await rankMapV2(root, loaded, docsQuery, {
    preloadedBundle: docsBundle, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v4', explain: true,
  });
  assert.ok(v4Docs.ranked.slice(3, 10).some((r) => r.path === 'docs/plans/delta.md'));
  const codeRank = v4.ranked.findIndex((r) => r.path === 'docs/plans/delta.md');
  const docsRank = v4Docs.ranked.findIndex((r) => r.path === 'docs/plans/delta.md');
  assert.ok(docsRank !== -1 && (codeRank === -1 || docsRank <= codeRank));
});

test('completeChangeSet damps meta-doc RHS on code intent and smooths low-support/low-lift rules', () => {
  const fused = [{ path: 'src/auth/login.mjs', rank: 10 }];
  const rules = [
    { lhs: 'src/auth/{x}.mjs', rhs: 'docs/plans/{x}.md', support: 6, confidence: 0.9, lift: 4.0 },
    { lhs: 'src/auth/{x}.mjs', rhs: 'src/auth/{x}.test.mjs', support: 6, confidence: 0.85, lift: 4.0 },
    { lhs: 'src/auth/login.mjs', rhs: 'src/auth/noisy.mjs', support: 2, confidence: 0.9, lift: 2.2 },
  ];
  const existing = new Set(['src/auth/login.mjs', 'docs/plans/login.md', 'src/auth/login.test.mjs', 'src/auth/noisy.mjs']);
  const codeHits = completeChangeSet(fused, rules, existing, { intent: 'bugfix' });
  const docsHits = completeChangeSet(fused, rules, existing, { intent: 'docs' });

  // High-support {x} template outranks low-support/low-lift singleton
  assert.equal(codeHits[0].path, 'src/auth/login.test.mjs');
  const noisy = codeHits.find((h) => h.path === 'src/auth/noisy.mjs');
  assert.ok(codeHits[0].weight > noisy.weight);

  // Meta-doc damped 0.25x on code intent, full strength on docs intent
  const metaCode = codeHits.find((h) => h.path === 'docs/plans/login.md');
  const metaDocs = docsHits.find((h) => h.path === 'docs/plans/login.md');
  assert.ok(metaCode && metaDocs);
  assert.ok(Math.abs(metaCode.weight - metaDocs.weight * 0.25) < 1e-5);
});
