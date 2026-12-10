import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { decisionGovernanceInput } from '../src/index/decision-store.mjs';
import { digestOf } from '../src/knowledge/observations.mjs';
import { packageVersion } from '../src/package-version.mjs';
import { sourceRoots } from '../src/index/govern.mjs';
import {
  BASIS_SQL,
  governanceBasis,
  governanceInputState,
  readGovernance,
} from '../src/index/governance-store.mjs';
import { SQLITE_FILE, SCHEMA_V, indexFileFor, readSqliteRows } from '../src/index/persist.mjs';
import { readFiles, reindex } from '../src/index/store.mjs';
import { SPEC_PATHS } from '../src/commands/spec.mjs';
import { ensureGit, git, simt, tempDir, trackedFiles } from './fixture.mjs';
import { cmp } from '../src/util/sort.mjs';

async function put(root, path, body) {
  const absolute = join(root, path);
  await mkdir(dirname(absolute), { recursive: true });
  await writeFile(absolute, body);
  return absolute;
}

function record(id, title, { affects = ['src/target.mjs'], status = 'accepted', supersedes = null } = {}) {
  const fields = [`simt-affects: ${JSON.stringify(affects)}`];
  if (supersedes) fields.push(`simt-supersedes: ${JSON.stringify([supersedes])}`);
  const frontmatter = `---\n${fields.join('\n')}\n---\n`;
  return `${frontmatter}# ${id} — ${title}\n\nStatus: ${status}\n\n## Rulings\n\n1. **${title}.** This ruling is indexed as decision policy.\n`;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

async function manifest(root, decisions) {
  await put(root, 'simt.json', `${JSON.stringify({ id: 'fixture', decisions }, null, 2)}\n`);
}

async function rows(root, sql) {
  return plain((await readSqliteRows(root, sql)).rows);
}

async function context(root) {
  const files = new Set(await trackedFiles(root));
  return { files, commands: new Set(SPEC_PATHS), roots: sourceRoots(files) };
}

test('schema 8 persists package and repository decisions, authority, conflicts, FTS and configured-path metadata', async () => {
  const root = await tempDir('index-decisions-');
  await put(root, 'src/target.mjs', 'export const target = 1;\n');
  await put(root, 'notes/adr/ADR-001-old.md', record('ADR-001', 'Old cache policy', { status: 'superseded by ADR-002' }));
  await put(root, 'notes/adr/ADR-002-current.md', record('ADR-002', 'Current zebra policy', { supersedes: 'ADR-001' }));
  await put(root, 'notes/adr/ADR-003-first.md', record('ADR-003', 'First duplicate'));
  await put(root, 'notes/adr/ADR-003-second.md', record('ADR-003', 'Second duplicate'));
  await manifest(root, { dir: 'notes/adr', index: null });
  await ensureGit(root);

  const ctx = await context(root);
  const targets = new Set(['src/target.mjs']);
  const cold = await readGovernance(root, ctx, targets, { includeCommands: true });
  assert.equal(cold.basis, 'worktree');
  const coldWhy = await simt(['why', 'src/target.mjs', '--json'], { cwd: root });
  assert.equal(coldWhy.code, 0, coldWhy.stderr || coldWhy.stdout);
  await assert.rejects(stat(join(root, SQLITE_FILE)), { code: 'ENOENT' });

  await reindex(root, { fielded: true });
  const dbPath = join(root, SQLITE_FILE);
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(Number(db.prepare('pragma user_version').get().user_version), 8);
    assert.equal(SCHEMA_V, '8');
    const sources = db.prepare('select source_id, kind, authority from decision_sources order by source_id').all();
    assert.deepEqual(plain(sources), [
      { source_id: 'repo', kind: 'repository', authority: 'repository' },
      { source_id: 'simt', kind: 'package', authority: 'baseline' },
    ]);
    const local = plain(db.prepare(`select key, effective, accepted, summary from decision_records
      order by key, path`).all());
    assert.deepEqual(local.filter(({ key }) => key === 'repo:ADR-001').map(({ effective }) => effective), [0]);
    assert.deepEqual(local.filter(({ key }) => key === 'repo:ADR-002').map(({ effective }) => effective), [1], JSON.stringify(local.filter(({ key }) => key.startsWith('repo:'))));
    assert.equal(local.filter(({ key }) => key === 'repo:ADR-003').length, 2);
    // ADR-002, because the baseline assertion needs a record the package still ships.
    assert.ok(local.some(({ key }) => key === 'simt:ADR-002'), 'the package baseline is persisted');
    const packageRecord = db.prepare(`select path from decision_records where key = 'simt:ADR-002'`).get();
    assert.equal(db.prepare(`select count(*) as count from sources where kind = 'blob' and path = ?`).get(packageRecord.path).count, 0);
    assert.match(db.prepare(`select key from decision_fts where source = 'simt' limit 1`).get().key, /^simt:ADR-/);
    const edge = db.prepare(`select src_key, dst_key, kind from decision_edges
      where src_key = 'repo:ADR-002' and dst_key = 'repo:ADR-001'`).get();
    assert.deepEqual(plain(edge), { src_key: 'repo:ADR-002', dst_key: 'repo:ADR-001', kind: 'superseded' });
    const conflicts = plain(db.prepare(`select kind, blocking, keys_json from decision_conflicts
      where kind = 'decision-duplicate-key'`).all());
    assert.equal(conflicts.length, 1, JSON.stringify(plain(db.prepare('select * from decision_conflicts').all())));
    assert.equal(conflicts[0].blocking, 1);
    assert.deepEqual(JSON.parse(conflicts[0].keys_json), ['repo:ADR-003']);
    const fts = plain(db.prepare(`select key, source, authority from decision_fts
      where decision_fts match 'zebra'`).all());
    assert.deepEqual(fts, [{ key: 'repo:ADR-002', source: 'repo', authority: 'effective' }]);
  } finally {
    db.close();
  }

  const fileRows = await readFiles(root);
  const decisionFile = fileRows.find(({ path }) => path === 'notes/adr/ADR-002-current.md');
  assert.equal(JSON.parse(decisionFile.decision).key, 'repo:ADR-002');
  assert.equal(fileRows.find(({ path }) => path === 'src/target.mjs').decision, null);

  const warmContext = await context(root);
  const inputState = await governanceInputState(root);
  const basis = await governanceBasis(root, warmContext, inputState);
  const warm = await readGovernance(root, warmContext, targets, { includeCommands: true, observedBasis: basis, inputState });
  assert.equal(warm.basis, 'sqlite');
  for (const [key, node] of warm.nodes) assert.deepEqual({ key, ...node }, cold.nodes.get(key), key);
  const coldEdges = new Map(cold.edges.map((edge) => [JSON.stringify(edge), edge]));
  for (const edge of warm.edges) assert.deepEqual(edge, coldEdges.get(JSON.stringify(edge)));

  const why = JSON.parse((await simt(['why', 'src/target.mjs', '--json'], { cwd: root })).stdout);
  assert.equal(why.basis, 'sqlite');
  assert.deepEqual(why.items.filter(({ kind, id }) => kind === 'decision' && id.startsWith('repo:')).map(({ id }) => id), ['repo:ADR-002']);
  assert.deepEqual(why.historical.filter(({ id }) => id.startsWith('repo:')).map(({ id }) => id), ['repo:ADR-001', 'repo:ADR-003']);
});

test('the governance projection version rejects caches written before authority-edge replacements', async () => {
  const root = await tempDir('index-decisions-basis-');
  await put(root, 'src/target.mjs', 'export const target = 1;\n');
  await put(root, 'docs/decisions/ADR-001-policy.md', record('ADR-001', 'Basis policy'));
  await ensureGit(root);
  await reindex(root);

  const ctx = await context(root);
  const inputState = await governanceInputState(root);
  const current = await governanceBasis(root, ctx, inputState);
  const { dir, revisions, signals, decisions } = inputState;
  const legacy = digestOf(JSON.stringify([2, packageVersion(), new Date().toISOString().slice(0, 10), dir,
    decisions, revisions, [...ctx.files].sort(cmp), [...ctx.commands].sort(cmp), [...signals].sort(cmp)]));
  assert.notEqual(current.basis, legacy);

  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    db.prepare("update meta set value = ? where key = 'governance_basis'").run(legacy);
  } finally {
    db.close();
  }
  const stale = await readGovernance(root, ctx, new Set(['src/target.mjs']), {
    includeCommands: true, observedBasis: current.basis, inputState,
  });
  assert.equal(stale.basis, 'worktree');
});

test('staged, unstaged and untracked ADRs invalidate governance without read-only cache writes', async () => {
  const root = await tempDir('index-decisions-dirty-');
  await put(root, 'src/target.mjs', 'export const target = 1;\n');
  const decision = await put(root, 'docs/decisions/ADR-001-policy.md', record('ADR-001', 'Committed policy'));
  await ensureGit(root);
  await reindex(root);
  const dbPath = join(root, SQLITE_FILE);
  const before = await readFile(dbPath);
  const beforeStat = await stat(dbPath);

  async function why() {
    const result = await simt(['why', 'src/target.mjs', '--json'], { cwd: root });
    assert.equal(result.code, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  }
  assert.equal((await why()).basis, 'sqlite');

  await writeFile(decision, record('ADR-001', 'Unstaged policy'));
  const unstaged = await why();
  assert.equal(unstaged.basis, 'worktree');
  assert.ok(unstaged.items.some(({ id, detail }) => id === 'repo:ADR-001' && detail === 'Unstaged policy'));
  assert.deepEqual(await readFile(dbPath), before);
  assert.equal((await stat(dbPath)).mtimeMs, beforeStat.mtimeMs);

  await git(['add', 'docs/decisions/ADR-001-policy.md'], { cwd: root });
  const staged = await why();
  assert.equal(staged.basis, 'worktree');
  assert.ok(staged.items.some(({ detail }) => detail === 'Unstaged policy'));
  assert.deepEqual(await readFile(dbPath), before);

  await put(root, 'docs/decisions/ADR-002-untracked.md', record('ADR-002', 'Untracked policy'));
  const untracked = await why();
  assert.equal(untracked.basis, 'worktree');
  assert.ok(untracked.items.some(({ id }) => id === 'repo:ADR-002'));
  assert.deepEqual(await readFile(dbPath), before);

  await reindex(root);
  const persisted = await why();
  assert.equal(persisted.basis, 'sqlite');
  assert.ok(persisted.items.some(({ id }) => id === 'repo:ADR-002'));
  assert.deepEqual(await rows(root, `select key from decision_records where key = 'repo:ADR-002'`), [{ key: 'repo:ADR-002' }]);
  assert.equal((await readFiles(root)).some(({ path }) => path === 'docs/decisions/ADR-002-untracked.md'), false);
});

test('source, profile, template, config and record edits invalidate the decision basis', async () => {
  const root = await tempDir('index-decisions-invalidation-');
  await put(root, 'src/target.mjs', 'export const target = 1;\n');
  const profile = {
    version: 1,
    file: { style: 'numbered-dashed' },
    heading: { style: 'adr-space-colon', prefix: 'ADR' },
    status: { label: 'Status' },
    sections: { rulings: ['Decision'], rejected: ['Rejected'], consequences: ['Consequences'] },
  };
  const profilePath = await put(root, 'profiles/adr.json', JSON.stringify(profile));
  const templatePath = await put(root, 'templates/adr.md', '# {{id}} — {{title}}\n');
  await put(root, 'notes/adr/001-policy.md', '# ADR 001: Stable policy\n\nStatus: accepted\n\n## Decision\n\n1. **Stable.** Keep this policy.\n');
  await manifest(root, { dir: 'notes/adr', sourceId: 'repo', profile: 'profiles/adr.json', template: 'templates/adr.md', index: null });
  await ensureGit(root);
  await reindex(root);

  const ctx = await context(root);
  async function basis() {
    return (await governanceBasis(root, ctx, await governanceInputState(root))).basis;
  }
  const initial = await basis();
  const facts = await decisionGovernanceInput(root);
  const packageFact = facts.sources.find(({ source }) => source.id === 'simt');
  assert.ok(packageFact.files.length > 0);
  assert.ok(packageFact.files.every(({ state, digest }) => state === 'read' && /^sha256:[0-9a-f]{64}$/.test(digest)));
  assert.match(packageFact.source.configDigest, /^[0-9a-f]{64}$/);

  await writeFile(templatePath, '# {{id}} — {{title}}\n\nTemplate revision.\n');
  const templateBasis = await basis();
  assert.notEqual(templateBasis, initial);
  assert.equal((await simt(['why', 'src/target.mjs', '--json'], { cwd: root })).stdout.includes('"basis":"worktree"'), true);
  await reindex(root);

  profile.heading.prefix = 'DECISION';
  await writeFile(profilePath, JSON.stringify(profile));
  assert.notEqual(await basis(), templateBasis);
  assert.equal((await reindex(root)).updated, 0, 'a profile edit reuses unchanged source blobs');
  assert.deepEqual(await rows(root, `select key from decision_records where source_id = 'repo'`), []);

  profile.heading.prefix = 'ADR';
  await writeFile(profilePath, JSON.stringify(profile));
  await manifest(root, { dir: 'notes/adr', sourceId: 'platform', profile: 'profiles/adr.json', template: 'templates/adr.md', index: null, maxRecordBytes: 4096 });
  const configBasis = await basis();
  assert.notEqual(configBasis, initial);
  await reindex(root);
  assert.deepEqual(await rows(root, `select source_id from decision_sources where kind = 'repository'`), [{ source_id: 'platform' }]);
  assert.deepEqual(await rows(root, `select key from decision_records where source_id = 'platform'`), [{ key: 'platform:ADR-001' }]);

  await put(root, 'notes/adr/001-policy.md', '---\nsimt-affects: ["src/target.mjs"]\n---\n# ADR 001: Revised policy\n\nStatus: accepted\n\n## Decision\n\n1. **Revised.** Keep this policy.\n');
  assert.notEqual(await basis(), configBasis);
  await reindex(root);
  assert.equal((await rows(root, `select title from decision_records where key = 'platform:ADR-001'`))[0].title, 'Revised policy');
});

test('schema 7 migrates to the decision catalog without re-extracting unchanged blobs', async () => {
  const root = await tempDir('index-decisions-v7-');
  await put(root, 'src/target.mjs', 'export const target = 1;\n');
  await put(root, 'docs/decisions/ADR-001-policy.md', record('ADR-001', 'Migration policy'));
  await ensureGit(root);
  await reindex(root);
  const file = join(root, SQLITE_FILE);
  const db = new DatabaseSync(file);
  try {
    db.exec(`
      drop table decision_fts;
      drop table decision_edges;
      drop table decision_conflicts;
      drop table decision_records;
      drop table decision_sources;
      drop table governance_nodes;
      create table governance_nodes(
        key text primary key, kind text not null, id text not null, detail text not null, superseded_by text
      ) without rowid;
      drop table governance_edges;
      create table governance_edges(
        src text not null, kind text not null, dst text not null, primary key(src, kind, dst)
      ) without rowid;
      delete from meta where key in ('governance_basis', 'governance_signals');
      update meta set value = '7' where key = 'schema';
      pragma user_version = 7;
    `);
  } finally {
    db.close();
  }

  const migrated = await reindex(root);
  assert.equal(migrated.updated, 0);
  const after = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(Number(after.prepare('pragma user_version').get().user_version), 8);
    assert.equal(after.prepare("select value from meta where key = 'schema'").get().value, '8');
    assert.deepEqual(plain(after.prepare(`select key from decision_records where key = 'repo:ADR-001'`).all()), [{ key: 'repo:ADR-001' }]);
    const columns = after.prepare('pragma table_info(governance_nodes)').all().map(({ name }) => name);
    for (const name of ['source', 'authority', 'effective', 'conflicts']) assert.ok(columns.includes(name), name);
    assert.ok(after.prepare(`select value from meta where key = 'governance_basis'`).get());
  } finally {
    after.close();
  }
  const why = await simt(['why', 'src/target.mjs', '--json'], { cwd: root });
  assert.equal(why.code, 0, why.stderr || why.stdout);
  assert.equal(JSON.parse(why.stdout).basis, 'sqlite');
});

test('a newer canonical database keeps its bytes while schema 8 decisions live in the sidecar', async () => {
  const root = await tempDir('index-decisions-newer-');
  await put(root, 'src/target.mjs', 'export const target = 1;\n');
  await put(root, 'docs/decisions/ADR-001-policy.md', record('ADR-001', 'Sidecar policy'));
  await ensureGit(root);
  await reindex(root);
  const canonical = join(root, SQLITE_FILE);
  const newer = new DatabaseSync(canonical);
  newer.exec("update meta set value = '99' where key = 'schema'; pragma user_version = 99");
  newer.close();
  const saved = await readFile(canonical);
  await reindex(root);
  assert.deepEqual(await readFile(canonical), saved);
  const sidecar = indexFileFor(root, '99');
  assert.notEqual(sidecar, canonical);
  const db = new DatabaseSync(sidecar, { readOnly: true });
  try {
    assert.equal(Number(db.prepare('pragma user_version').get().user_version), 8);
    assert.deepEqual(plain(db.prepare(`select key from decision_records where key = 'repo:ADR-001'`).all()), [{ key: 'repo:ADR-001' }]);
  } finally {
    db.close();
  }
  const { rows } = await readSqliteRows(root, BASIS_SQL);
  assert.equal(rows.length, 1);
});
