import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { BM25F_FIELDS, V3_BM25F_FIELDS } from '../src/index/bm25f.mjs';
import {
  computeAnchorTerms,
  computeHistoryTerms,
  extractMarkdownLinks,
  syncDocExpansionInDb,
} from '../src/index/doc-expansion.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

test('computeHistoryTerms keeps useful last-20 commit tokens and filters distracting tokens', () => {
  const commits = [];
  for (let i = 0; i < 25; i += 1) {
    commits.push({
      paths: ['src/core.mjs'],
      subject: `commit${i} token${i}`,
    });
  }
  // Distracting token shared across non-gold files that already outscore gold when added
  commits.push({ paths: ['src/gold.mjs'], subject: 'quorum rebalance' });
  commits.push({ paths: ['src/distractor.mjs'], subject: 'quorum' });

  const history = computeHistoryTerms(commits, {
    termDf: new Map([['quorum', 1], ['rebalance', 1]]),
    docCount: 20,
    baseScoresForCommit: (entry) => {
      if (entry.subject === 'quorum rebalance') {
        return new Map([['src/gold.mjs', 0], ['src/distractor.mjs', 0.5]]);
      }
      return new Map();
    },
  });

  const coreTerms = history.get('src/core.mjs').split(' ');
  assert.ok(coreTerms.includes('token0'));
  assert.equal(coreTerms.includes('token24'), false, 'only last 20 untangled commits kept');

  const goldTerms = (history.get('src/gold.mjs') ?? '').split(' ');
  assert.ok(goldTerms.includes('rebalance'));
  assert.equal(goldTerms.includes('quorum'), false, 'distractor-raising token rejected');
});

test('computeAnchorTerms and extractMarkdownLinks gather aliases, importer stems, ADR titles, and doc links', () => {
  const links = extractMarkdownLinks(
    'docs/guide/auth.md',
    'See [sliding session renewal](../../src/auth/ttl.mjs#section) and [ext](https://example.com).',
  );
  assert.deepEqual(links, [{ target: 'src/auth/ttl.mjs', text: 'sliding session renewal' }]);

  const anchors = computeAnchorTerms({
    importEdges: [{ src: 'src/commands/dispatch.mjs', dst: 'src/auth/ttl.mjs' }],
    bindingsByPath: new Map([
      ['src/commands/dispatch.mjs', { namedImports: [{ source: '../auth/ttl.mjs', local: 'refreshGracePeriod' }] }],
    ]),
    resolvedImportsByPath: new Map([
      ['src/commands/dispatch.mjs', new Map([['../auth/ttl.mjs', 'src/auth/ttl.mjs']])],
    ]),
    adrAffects: [{ path: 'src/auth/ttl.mjs', title: 'ADR-001: Sliding Session Policy' }],
    docLinks: links,
  });

  const terms = anchors.get('src/auth/ttl.mjs');
  assert.ok(terms.includes('dispatch'));
  assert.ok(terms.includes('refreshgraceperiod'));
  assert.ok(terms.includes('policy'));
  assert.ok(terms.includes('renewal'));
});

test('reindex populates history_terms and anchor_terms and v4 searches them while v3 ignores them', async () => {
  const root = await tempDir('index-doc-expansion-');
  await mkdir(join(root, 'src', 'core'), { recursive: true });
  await mkdir(join(root, 'src', 'callers'), { recursive: true });
  await mkdir(join(root, 'docs', 'decisions'), { recursive: true });
  await mkdir(join(root, 'docs', 'guide'), { recursive: true });

  await writeFile(join(root, 'src', 'core', 'engine.mjs'), 'export function runStep(v) {\n  return v + 1;\n}\n');
  await writeFile(
    join(root, 'src', 'callers', 'scheduler.mjs'),
    "import { runStep as orchestrateCadence } from '../core/engine.mjs';\nexport function tick() { return orchestrateCadence(1); }\n",
  );
  await writeFile(
    join(root, 'docs', 'guide', 'overview.md'),
    '# Guide\n\nRead [backpressure pipeline](../../src/core/engine.mjs) for details.\n',
  );
  await ensureGit(root);

  await writeFile(join(root, 'src', 'core', 'engine.mjs'), 'export function runStep(v) {\n  return v + 2;\n}\n');
  await git(['commit', '-am', 'prevent thundering herd stalls'], { cwd: root });

  await reindex(root, { fielded: true });

  const db = new DatabaseSync(join(root, SQLITE_FILE), { readOnly: true });
  try {
    assert.equal(db.prepare("select value from meta where key = 'fts_expansion'").get().value, '1');
    const cols = db.prepare('pragma table_info(fts)').all().map((r) => r.name);
    assert.ok(cols.includes('history_terms'));
    assert.ok(cols.includes('anchor_terms'));
  } finally {
    db.close();
  }

  const v3Hit = await searchFtsBm25FBundle(root, 'thundering herd', { fields: V3_BM25F_FIELDS });
  const v4HistoryHit = await searchFtsBm25FBundle(root, 'thundering herd', { fields: BM25F_FIELDS });
  assert.equal(v3Hit.hits.some((h) => h.path === 'src/core/engine.mjs'), false);
  assert.equal(v4HistoryHit.hits[0].path, 'src/core/engine.mjs');

  const v3AnchorHit = await searchFtsBm25FBundle(root, 'backpressure pipeline', { fields: V3_BM25F_FIELDS });
  const v4AnchorHit = await searchFtsBm25FBundle(root, 'backpressure pipeline', { fields: BM25F_FIELDS });
  assert.equal(v3AnchorHit.hits.some((h) => h.path === 'src/core/engine.mjs'), false);
  assert.ok(v4AnchorHit.hits.some((h) => h.path === 'src/core/engine.mjs'));

  const v4AliasHit = await searchFtsBm25FBundle(root, 'orchestrateCadence', { fields: BM25F_FIELDS });
  assert.ok(v4AliasHit.hits.some((h) => h.path === 'src/core/engine.mjs'));
});

test('incremental 1-file commit doc expansion stays fast at 50k SQLite rows and 1k git repo', async () => {
  const root = await tempDir('index-doc-exp-scale-');
  await mkdir(join(root, 'src'), { recursive: true });
  for (let i = 0; i < 1000; i += 1) {
    writeFileSync(join(root, 'src', `mod-${i}.mjs`), `export function fn${i}(x) { return x + ${i}; }\n`);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });

  writeFileSync(join(root, 'src', 'mod-0.mjs'), 'export function fn0(x) { return x * 2; }\n');
  await git(['add', 'src/mod-0.mjs'], { cwd: root });
  await git(['commit', '-m', 'tune mod0 rateLimitCheck'], { cwd: root });

  const tGit = performance.now();
  const res = await reindex(root, { fielded: true });
  const gitMs = performance.now() - tGit;
  assert.equal(res.updated, 1);
  assert.ok(gitMs <= 2000, `expected 1-file git reindex <= 2000ms, got ${gitMs.toFixed(1)}ms`);

  // Verify incremental syncDocExpansionInDb scales to 50,000 rows within <= 1000 ms
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      create table sources(id integer primary key, kind text, path text, lang text, props text);
      create table nodes(id integer primary key, key text, kind text, source_id integer);
      create table edges(src_id integer, kind text, dst_key text, dst_id integer);
      create table file_terms(source_id integer, term text);
      create table lexical_files(source_id integer primary key);
      create table term_stats(term text primary key, df integer);
      create virtual table fts using fts5(${BM25F_FIELDS.join(', ')}, node_id unindexed, kind unindexed);
    `);
    const ids = new Map();
    const firstFtsRowidBySource = new Map();
    const addSrc = db.prepare("insert into sources(id, kind, path, lang, props) values (?, 'blob', ?, 'javascript', '{}')");
    const addNode = db.prepare("insert into nodes(id, key, kind, source_id) values (?, ?, 'file', ?)");
    const addLex = db.prepare('insert into lexical_files(source_id) values (?)');
    const addFts = db.prepare(`insert into fts(${BM25F_FIELDS.join(', ')}, node_id, kind) values (?, '', '', '', '', '', '', '', '', '', ?, 'code')`);
    db.exec('begin');
    for (let i = 1; i <= 50_000; i += 1) {
      const p = `src/p${i}.mjs`;
      addSrc.run(i, p);
      addNode.run(i, `file:${p}`, i);
      addLex.run(i);
      const r = addFts.run(`p${i}`, i);
      ids.set(p, { sourceId: i, nodeId: i });
      firstFtsRowidBySource.set(i, Number(r.lastInsertRowid));
    }
    db.exec('commit');
    syncDocExpansionInDb(db, { ids, firstFtsRowidBySource, rebuildAll: true });
    const t50k = performance.now();
    syncDocExpansionInDb(db, {
      ids,
      changedPaths: ['src/p1.mjs'],
      commitRecords: [{ paths: ['src/p1.mjs'], subject: 'throttle spike guard' }],
      firstFtsRowidBySource,
    });
    const syncMs = performance.now() - t50k;
    assert.ok(syncMs <= 1000, `expected 50k 1-file syncDocExpansionInDb <= 1000ms, got ${syncMs.toFixed(1)}ms`);
  } finally {
    db.close();
  }
});

test('LF03: computeAnchorTerms skips >=8-importer hubs, ignores plan/review links on code, drops own tokens, and scales cap by inDegree', () => {
  const importEdges = Array.from({ length: 8 }, (_, i) => ({ src: `src/caller${i}.mjs`, dst: 'src/hub.mjs' }));
  const anchors = computeAnchorTerms({
    importEdges: [
      ...importEdges,
      { src: 'src/adapter.mjs', dst: 'src/leaf.mjs' },
      { src: 'src/runner.mjs', dst: 'src/leaf.mjs' },
    ],
    docLinks: [
      { src: 'docs/plans/0015-plan.md', target: 'src/leaf.mjs', text: 'plan noise token' },
      { src: 'docs/reviews/0001-review.md', target: 'src/leaf.mjs', text: 'review noise token' },
      { src: 'docs/guides/leaf.md', target: 'src/leaf.mjs', text: 'leaf customHelper canonical guide' },
    ],
    ownIdentTokensByPath: new Map([
      ['src/leaf.mjs', new Set(['customhelper', 'leaf'])],
    ]),
    eligible: new Set(['src/hub.mjs', 'src/leaf.mjs']),
  });
  assert.equal(anchors.has('src/hub.mjs'), false);
  const leafTokens = (anchors.get('src/leaf.mjs') ?? '').split(' ').filter(Boolean);
  assert.ok(leafTokens.includes('adapter'));
  assert.ok(leafTokens.includes('canonical'));
  assert.equal(leafTokens.includes('plan'), false);
  assert.equal(leafTokens.includes('review'), false);
  assert.equal(leafTokens.includes('customhelper'), false);
  assert.equal(leafTokens.includes('leaf'), false);
});
