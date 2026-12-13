import assert from 'node:assert/strict';
import { mkdir, mkdtemp, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { CHECK_NON_BLOCKING } from '../src/commands/sync.mjs';
import { EXPLAIN_CODES } from '../src/explain.mjs';
import { reindex, SQLITE_FILE } from '../src/index/store.mjs';
import { runDeclaredChecks } from '../src/kernel/checks.mjs';
import { manifestProblems } from '../src/manifest/schema.mjs';
import { cyclicComponents } from '../src/util/components.mjs';
import { git } from './fixture.mjs';

async function repo(files) {
  const root = await mkdtemp(join(tmpdir(), 'simt-graph-checks-'));
  await git(['init', '-q', root]);
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}

const check = (root, graph) => runDeclaredChecks(root, [], { limits: { graph } });
const importing = (path) => `import "./${path}";\n`;

test('cycle witnesses start at the smallest component member and legacy paths can be excluded', async () => {
  const root = await repo({
    'a.mjs': importing('b.mjs') + importing('c.mjs'),
    'b.mjs': importing('a.mjs'),
    'c.mjs': importing('d.mjs'),
    'd.mjs': importing('a.mjs'),
    'e.mjs': importing('f.mjs'),
    'f.mjs': importing('g.mjs'),
    'g.mjs': importing('e.mjs'),
  });
  assert.deepEqual(await check(root), []);
  const rows = await check(root, { cycles: true, maxFanIn: 1, maxFanOut: 1 });
  assert.deepEqual(rows.filter(({ status }) => status === 'import-cycle').map(({ witness }) => witness),
    [['a.mjs', 'b.mjs', 'a.mjs'], ['e.mjs', 'f.mjs', 'g.mjs', 'e.mjs']]);
  assert.deepEqual(rows.filter(({ status }) => status.startsWith('hub-')).map(({ file, status }) => [file, status]),
    [['a.mjs', 'hub-fanin-warn'], ['a.mjs', 'hub-fanout-warn']]);
  const excluded = await check(root, { cycles: { exclude: ['b.mjs', 'e.mjs'] } });
  assert.deepEqual(excluded.map(({ witness }) => witness), [['a.mjs', 'c.mjs', 'd.mjs', 'a.mjs']]);
});

test('Tarjan tolerates dependency chains longer than the call stack', () => {
  const count = 12_000;
  const edges = new Map(Array.from({ length: count }, (_, i) => [String(i), [String(i + 1)]]));
  edges.set(String(count - 1), [String(count - 2)]);
  assert.deepEqual(cyclicComponents(edges), [[String(count - 2), String(count - 1)]]);
});

test('a worktree deletion breaks a relative import, including before a commit', async () => {
  const root = await repo({
    'a.mjs': '\nimport { target } from "./b.mjs";\nimport "external";\n' + importing('generated.mjs'),
    'b.mjs': 'export const target = 1;\n',
    '.gitignore': 'generated.mjs\n',
    'generated.mjs': '',
  });
  await git(['-C', root, 'add', '.']);
  await git(['-C', root, 'commit', '-qm', 'fixture']);
  assert.deepEqual(await check(root, { brokenImports: true }), []);
  await unlink(join(root, 'b.mjs'));
  const [hit, ...other] = await check(root, { brokenImports: true });
  assert.deepEqual(other, []);
  assert.deepEqual([hit.file, hit.status, hit.line, hit.specifier], ['a.mjs', 'broken-relative-import', 2, './b.mjs']);
  assert.equal(CHECK_NON_BLOCKING.has(hit.status), false);
});

test('dead exports require entrypoints and sufficient language binding coverage', async () => {
  const root = await repo({
    'entry.mjs': 'import { used } from "./library.mjs";\nexport const publicName = used;\n',
    'library.mjs': 'export const used = 1;\nexport const unused = 2;\n',
    'public.mjs': 'export const api = true;\n',
    'package.json': '{"exports": {"./public": "./public.mjs"}}',
    'helper.py': 'def uncertain():\n    pass\n',
  });
  const rows = await check(root, { deadExports: true, entrypoints: ['entry.mjs'] });
  assert.deepEqual(rows.map(({ file, status }) => [file, status]),
    [['simt.json', 'graph-coverage-warn'], ['library.mjs', 'dead-export']]);
  assert.match(rows[0].detail, /python.*below 0.9/);
  assert.match(rows[1].detail, /unused at line 2/);
  assert.ok(rows.every(({ status }) => CHECK_NON_BLOCKING.has(status)));
  await unlink(join(root, 'package.json'));
  const unconfigured = await check(root, { deadExports: true });
  assert.match(unconfigured[0].detail, /requires explicit entrypoints/);
  assert.equal(unconfigured.length, 1);
});

test('graph limit settings validate before reaching the checkers', () => {
  assert.deepEqual(manifestProblems({ limits: { graph: { maxFanOut: 0, cycles: { exclude: ['legacy/**'] } } } }), []);
  for (const graph of [[], { cycles: { exclude: ['../x'] } }, { brokenImports: 'true' }, { maxFanIn: -1 }]) {
    assert.match(manifestProblems({ limits: { graph } })[0], /^limits.graph/);
  }
});

// Review 0007 CL07: a graph check says what it cannot see, and its remedies resolve.
const advisories = (rows) => rows.filter(({ status }) => status === 'graph-coverage-warn');

test('a language with no import extractor is named when a graph policy is on', async () => {
  const root = await repo({
    'a.c': '#include "b.h"\n',
    'b.h': '#include "a.c"\n',
    'one.php': '<?php\nrequire_once "two.php";\n',
    'two.php': '<?php\nrequire_once "one.php";\n',
    'ok.mjs': 'export const ok = 1;\n',
  });
  assert.deepEqual(advisories(await check(root)), [], 'no policy, no advisory');
  const rows = await check(root, { cycles: true, brokenImports: true });
  const found = advisories(rows);
  assert.deepEqual(found.map(({ detail }) => detail.match(/tracked (\w+) file/)[1]), ['c', 'php']);
  assert.match(found[0].detail, /2 tracked c files \(a\.c, b\.h\)/);
  assert.match(found[0].detail, /javascript, typescript/);
  assert.equal(found[0].file, 'simt.json');
  assert.ok(found.every(({ status }) => CHECK_NON_BLOCKING.has(status)));
  assert.ok(found.every((row) => row.remedy.length > 0));
  assert.deepEqual(rows.filter(({ status }) => status === 'import-cycle'), [], 'the cycle itself is still invisible, which is the point');
  assert.deepEqual(advisories(await runDeclaredChecks(root, [], { limits: { graph: { maxFanIn: 1 } } })).length, 2);
});

test('a changed-files run names only the blind languages it touched', async () => {
  const root = await repo({ 'a.c': 'int a;\n', 'one.php': '<?php\n', 'ok.mjs': 'export const ok = 1;\n' });
  await git(['-C', root, 'add', '.']);
  await git(['-C', root, 'commit', '-qm', 'fixture']);
  await writeFile(join(root, 'a.c'), 'int b;\n');
  const rows = await runDeclaredChecks(root, [], { limits: { graph: { cycles: true } } }, { changed: true });
  assert.deepEqual(advisories(rows).map(({ detail }) => detail.match(/tracked (\w+) file/)[1]), ['c']);
});

test('an unreadable index reports its own error and the file to delete', async () => {
  const root = await repo({ 'a.mjs': importing('b.mjs'), 'b.mjs': 'export const b = 1;\n' });
  await git(['-C', root, 'add', '.']);
  await git(['-C', root, 'commit', '-qm', 'fixture']);
  await reindex(root);
  await writeFile(join(root, SQLITE_FILE), Buffer.alloc(4096, 7));
  const [hit, ...others] = await check(root, { cycles: true });
  assert.deepEqual(others, []);
  assert.equal(hit.status, 'invalid');
  assert.equal(hit.file, SQLITE_FILE);
  assert.match(hit.detail, /cannot read the import graph: the index file is corrupt/);
  assert.match(hit.remedy, new RegExp(`delete ${SQLITE_FILE.replaceAll('.', '\\.')}`));
  assert.match(hit.remedy, /simt index/);
  await unlink(join(root, SQLITE_FILE));
  assert.deepEqual(await check(root, { cycles: true }), []);
});

test('each graph remedy names the key it edits, and explain says the same thing', async () => {
  const root = await repo({
    'a.mjs': importing('b.mjs') + importing('c.mjs'),
    'b.mjs': importing('a.mjs'),
    'c.mjs': 'export const c = 1;\n',
    'lib/x.mjs': 'export const unused = 1;\n',
    'lib/y.mjs': 'export const y = 1;\n',
  });
  const rows = await check(root, { cycles: true, maxFanIn: 0, maxFanOut: 1, deadExports: true });
  const expected = {
    'import-cycle': ['limits.graph.cycles.exclude'],
    'hub-fanin-warn': ['limits.graph.maxFanIn'],
    'hub-fanout-warn': ['limits.graph.maxFanOut'],
    'graph-coverage-warn': ['limits.graph.entrypoints'],
  };
  for (const [status, keys] of Object.entries(expected)) {
    const row = rows.find((candidate) => candidate.status === status && candidate.remedy);
    assert.ok(row, `${status} was not emitted`);
    for (const key of keys) {
      assert.ok(row.remedy.includes(key), `${status} remedy names ${key}: ${row.remedy}`);
      assert.ok(EXPLAIN_CODES[status].fix.includes(key), `explain ${status} names ${key}`);
    }
    assert.ok(row.remedy.includes('simt.json'), `${status} remedy names the file it edits`);
  }
});
