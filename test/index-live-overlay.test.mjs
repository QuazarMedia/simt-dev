import assert from 'node:assert/strict';
import { mkdir, readFile, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { loadLiveGraph } from '../src/index/live.mjs';
import { indexFreshness } from '../src/index/freshness.mjs';
import { runDeclaredChecks } from '../src/kernel/checks.mjs';
import { SQLITE_FILE, reindex } from '../src/index/store.mjs';
import { ensureGit, git, simt, tempDir } from './fixture.mjs';

test('overlays source, lexical rows and cross-file bindings while preserving the staged database', async () => {
  const root = await tempDir('index-live-overlay-');
  await writeFile(join(root, 'source.mjs'), 'export function previous() {}');
  await writeFile(join(root, 'caller.mjs'), "import { previous } from './source.mjs';\nexport function caller() { previous(); }");
  await writeFile(join(root, 'old.mjs'), 'export function renameMe() {}');
  await ensureGit(root);
  await reindex(root, { fielded: true });
  const file = join(root, SQLITE_FILE);
  const before = await readFile(file);
  const stamp = (await stat(file)).mtimeMs;
  await writeFile(join(root, 'source.mjs'), 'export function current() {}\n// unusual searchable marker');
  await writeFile(join(root, 'caller.mjs'), "import { current } from './source.mjs';\nexport function caller() { current(); }");
  await git(['mv', 'old.mjs', 'new.mjs'], { cwd: root });
  await symlink('source.mjs', join(root, 'link.mjs'));
  const graph = await loadLiveGraph(root, { text: true, fielded: true, binding: true });
  assert.deepEqual(graph.files.map(({ path }) => path), ['caller.mjs', 'new.mjs', 'source.mjs']);
  assert.equal(graph.files.find(({ path }) => path === 'source.mjs').provenance, 'worktree');
  assert.ok(graph.fieldedRows.some(({ ref, body }) => ref === 'source.mjs' && body.includes('searchable')));
  assert.ok(graph.symbolGraph.edges.some(({ kind, dst, provenance }) => kind === 'calls_symbol' && dst === 'sym:source.mjs#current@1' && provenance === 'worktree'));
  assert.equal(graph.symbolGraph.edges.some(({ dst }) => dst.includes('#previous@')), false);
  assert.deepEqual(graph.basis.overlay.unreadable, ['link.mjs']);
  assert.deepEqual(await readFile(file), before);
  assert.equal((await stat(file)).mtimeMs, stamp);
});

test('brief, impact, gate and tests observe dirty imports and exports on their normal CLI paths', async () => {
  const root = await tempDir('index-live-cli-');
  await mkdir(join(root, 'test'));
  await writeFile(join(root, 'package.json'), '{"scripts":{"test":"node --test"}}');
  await writeFile(join(root, 'old.mjs'), 'export const old = 1;\n');
  await writeFile(join(root, 'current.mjs'), 'export function previous() {}\n');
  await writeFile(join(root, 'test', 'dependent.test.mjs'), "import '../old.mjs';\n");
  await ensureGit(root);
  await reindex(root);
  await writeFile(join(root, 'current.mjs'), 'export function markerCurrent() {}\n');
  await writeFile(join(root, 'test', 'dependent.test.mjs'), "import '../current.mjs';\n");

  const file = join(root, SQLITE_FILE);
  const before = await readFile(file);
  const brief = await simt(['brief', 'inspect markerCurrent', '--json'], { cwd: root });
  assert.equal(brief.code, 0, brief.stderr);
  assert.match(brief.stdout, /current\.mjs/);
  const impact = await simt(['impact', 'markerCurrent', '--json'], { cwd: root });
  assert.equal(impact.code, 0, impact.stdout + impact.stderr);
  assert.deepEqual(JSON.parse(impact.stdout).tests, ['test/dependent.test.mjs']);
  const tests = await simt(['tests', 'current.mjs', '--json'], { cwd: root });
  assert.equal(tests.code, 0, tests.stderr);
  assert.deepEqual(JSON.parse(tests.stdout).tests, ['test/dependent.test.mjs']);
  const gate = await simt(['gate', 'current.mjs', '--json'], { cwd: root });
  assert.equal(gate.code, 0, gate.stdout);
  assert.deepEqual(JSON.parse(gate.stdout).selected, ['test/dependent.test.mjs']);
  assert.deepEqual(await readFile(file), before);
});

test('transient reads use changed blobs after a commit and leave clean reads cold without a cache', async () => {
  const root = await tempDir('index-live-cold-');
  await writeFile(join(root, 'source.mjs'), 'export function beforeCommit() {}\n');
  await ensureGit(root);
  assert.equal((await loadLiveGraph(root, { build: false })).cold, true);
  assert.ok((await loadLiveGraph(root)).symbols.some(({ name }) => name === 'beforeCommit'));
  await assert.rejects(stat(join(root, SQLITE_FILE)), { code: 'ENOENT' });
  await reindex(root);
  const old = await readFile(join(root, SQLITE_FILE));
  await writeFile(join(root, 'source.mjs'), 'export function afterCommit() {}\n');
  await git(['commit', '-am', 'edit source'], { cwd: root });
  const graph = await loadLiveGraph(root);
  assert.deepEqual(graph.symbols.map(({ name }) => name), ['afterCommit']);
  assert.deepEqual(graph.basis.overlay.readPaths, []);
  assert.equal(graph.files[0].provenance, 'committed');
  assert.deepEqual(await readFile(join(root, SQLITE_FILE)), old);
});

test('a cold live graph keeps binary blob metadata and leaves it out of the search index', async () => {
  const root = await tempDir('index-live-binary-');
  const body = Buffer.from([0xff, 0, 0x12]);
  await writeFile(join(root, 'asset.bin'), body);
  await ensureGit(root);
  const graph = await loadLiveGraph(root, { text: true, binding: true });
  assert.equal(graph.files.find(({ path }) => path === 'asset.bin').bytes, body.length);
  assert.deepEqual(graph.fts, []);
  assert.equal(graph.stale, false);
});

test('why and file checks can address a newly created path', async () => {
  const root = await tempDir('index-live-paths-');
  await writeFile(join(root, 'existing.mjs'), '// existing\n');
  await ensureGit(root);
  await writeFile(join(root, 'draft.mjs'), 'export const draft = true;\n// line two\n// line three\n');
  const why = await simt(['why', 'draft.mjs', '--json'], { cwd: root });
  assert.equal(why.code, 0, why.stdout);
  assert.equal(JSON.parse(why.stdout).path, 'draft.mjs');
  const findings = await runDeclaredChecks(root, [{
    id: 'length',
    source: 'AGENTS.md',
    body: '- Limit file lines. <!-- simt-check: max-file-lines -->',
  }], { limits: { fileLines: { warn: 1, error: 2 } } });
  assert.ok(findings.some(({ file, status }) => file === 'draft.mjs' && status === 'file-lines'));
});

test('a git index written moments ago does not break the stamp-fast snapshot read', async () => {
  const root = await tempDir('index-live-unsafe-stamp-');
  await writeFile(join(root, 'a.mjs'), 'import "./b.mjs";\nexport function a() { return 1; }\n');
  await writeFile(join(root, 'b.mjs'), 'import "./a.mjs";\nexport function b() { return 1; }\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });
  // Force the racy-git window: a stamp git wrote within the last second is unsafe, so the
  // stamp-fast path must fall through to the slow snapshot that computes a tree digest.
  const now = new Date();
  await utimes(join(root, '.git', 'index'), now, now);
  const graph = await loadLiveGraph(root, { text: false, fielded: true, nativeLexical: true, binding: true });
  assert.ok(!graph.broken);
  assert.ok(!graph.indexError);
  assert.deepEqual(graph.files.map(({ path }) => path).sort(), ['a.mjs', 'b.mjs']);
});

test('worktree changes are named from the root, whatever the repository top level', async () => {
  const { readWorktreeState } = await import('../src/index/live.mjs');
  const top = await tempDir('index-live-prefix-');
  await mkdir(join(top, 'pkg', 'src'), { recursive: true });
  await writeFile(join(top, 'pkg', 'src', 'tracked.mjs'), 'export const a = 1;\n');
  await writeFile(join(top, 'pkg', 'gone.mjs'), 'export const b = 1;\n');
  await writeFile(join(top, 'outside.mjs'), 'export const c = 1;\n');
  await ensureGit(top);
  await writeFile(join(top, 'pkg', 'src', 'tracked.mjs'), 'export const a = 2;\n');
  await writeFile(join(top, 'pkg', 'fresh.mjs'), 'export const d = 1;\n');
  await writeFile(join(top, 'outside.mjs'), 'export const c = 2;\n');
  await rm(join(top, 'pkg', 'gone.mjs'));
  const [listed, changes] = await readWorktreeState(join(top, 'pkg'));
  assert.deepEqual(listed.map(({ path }) => path).sort(), ['gone.mjs', 'src/tracked.mjs']);
  assert.deepEqual(changes.sort((a, b) => a.path.localeCompare(b.path)), [
    { path: 'fresh.mjs', status: 'modified' },
    { path: 'gone.mjs', status: 'deleted' },
    { path: 'src/tracked.mjs', status: 'modified' },
  ]);
});

test('brief reads tracked documents under .simt/docs and still never runtime state under .simt', async () => {
  const root = await tempDir('index-live-documents-');
  await writeFile(join(root, 'package.json'), '{"scripts":{"test":"node --test"}}');
  await writeFile(join(root, 'auth.mjs'), 'export function login() {}\n');
  await ensureGit(root);
  await mkdir(join(root, '.simt', 'docs', 'plans'), { recursive: true });
  await mkdir(join(root, '.simt', 'local'), { recursive: true });
  await writeFile(join(root, '.simt', 'docs', 'plans', '0001-zebra-migration.md'), '# Zebra ledger migration\n\nMove the zebra ledger to the giraffe store.\n');
  await writeFile(join(root, '.simt', 'local', 'zebra-notes.md'), '# Zebra ledger notes\n\nThe zebra ledger giraffe store.\n');
  // Committed on purpose: the runtime file must stay out because of where it lives, not
  // because git happens not to list it.
  await git(['-C', root, 'add', '-f', '.simt/docs', '.simt/local/zebra-notes.md']);
  await git(['-C', root, 'commit', '-qm', 'tracked plan']);
  const brief = await simt(['brief', 'zebra ledger migration to the giraffe store', '--budget', '8000', '--json'], { cwd: root });
  assert.equal(brief.code, 0, brief.stderr);
  const { text } = JSON.parse(brief.stdout);
  assert.match(text, /\.simt\/docs\/plans\/0001-zebra-migration\.md/);
  assert.doesNotMatch(text, /\.simt\/local/);
});

test('a built index holds the same paths a cold read may see, and drops refused rows on the next build', async () => {
  const root = await tempDir('index-build-scope-');
  await writeFile(join(root, 'auth.mjs'), 'export function login() {}\n');
  await ensureGit(root);
  const refused = ['.simt/local/zebra.md', 'pkg/.simt/local/zebra.md', 'node_modules/z/zebra.md', '.env'];
  const plan = '.simt/docs/plans/0001-zebra.md';
  for (const path of [...refused, plan]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), '# zebra\n');
  }
  await git(['-C', root, 'add', '-f', ...refused, plan]);
  await git(['-C', root, 'commit', '-qm', 'tracked state']);
  await reindex(root);
  assert.equal((await indexFreshness(root)).state, 'current');

  const { DatabaseSync } = await import('node:sqlite');
  const indexed = () => {
    const db = new DatabaseSync(join(root, SQLITE_FILE));
    try { return db.prepare("SELECT path FROM sources WHERE kind = 'blob' ORDER BY path").all().map(({ path }) => path); } finally { db.close(); }
  };
  assert.deepEqual(indexed(), [plan, 'auth.mjs']);

  // The row an earlier build stored for a path this one refuses.
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  db.exec("INSERT INTO sources (kind, path, revision) VALUES ('blob', '.simt/local/zebra.md', 'old')");
  db.close();
  const rebuilt = await reindex(root);
  assert.deepEqual(indexed(), [plan, 'auth.mjs']);
  assert.equal(rebuilt.removed, 1);
  assert.equal(rebuilt.updated, 0);
});
