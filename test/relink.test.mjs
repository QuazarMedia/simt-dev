// What `plan archive` does to the references to the document it moves (ADR-335).
//
// A rewrite that guesses is worse than a link left broken and reported, so most of these
// cases are about what must not change: a path inside a longer path, a link that was
// already broken, a name inside a command, fenced code, a generated region, source files.

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { planArchive } from '../src/plan/archive.mjs';
import { undoLastJournalSet } from '../src/journal.mjs';
import { BEGIN, END } from '../src/projection/markers.mjs';
import { relinkText } from '../src/plan/relink.mjs';
import { git, simt, tempDir } from './fixture.mjs';

const ENV = { SIMT_DEV_WORKSPACE: 'off' };
const FROM = 'docs/plans/0002-done-plan.md';
const TO = 'docs/plans/archive/0002-done-plan.md';

const files = {
  [FROM]: `# Plan 0002 — done

Status: open

Reads [the guide](../guide.md#top), [a gap](../missing.md), [itself](0002-done-plan.md#rows), [the web](https://example.org/a.md),
[an anchor](#rows), [root-relative](/docs/guide.md) and [a folder](../research/).
It is also called \`docs/plans/0002-done-plan.md\`.

| # | Slice | State |
| --- | --- | --- |
| Q1 | first | Complete |
`,
  'docs/guide.md': `# Guide

- [plan](plans/0002-done-plan.md#rows)
- [titled](./plans/0002-done-plan.md "the plan")
- [wrapped](<plans/0002-done-plan.md>)
- [gone](docs/plans/0002-done-plan.md) was already broken: it points at docs/docs/plans.
- [other](plans/0001-other-plan.md)

[ref]: plans/0002-done-plan.md

\`\`\`md
[example](plans/0002-done-plan.md)
\`\`\`
`,
  'docs/research/index.md': '# Research\n',
  'docs/plans/0003-sibling.md': '# Plan 0003\n\nAfter [the first](0002-done-plan.md) and [again](./0002-done-plan.md).\n',
  'docs/plans/archive/0000-old.md': '# Plan 0000\n\nBefore [it](../0002-done-plan.md).\n',
  'README.md': `# Repo

The plan is docs/plans/0002-done-plan.md, or \`docs/plans/0002-done-plan.md#rows\`.
Not this: old/docs/plans/0002-done-plan.md, docs/plans/0002-done-plan.md.bak, docs/plans/0002-done-plan.md-draft.
Close it with: simt plan archive 0002-done-plan.md --yes
Written ./docs/plans/0002-done-plan.md here.
`,
  'AGENTS.md': `# Agents

${BEGIN}
Generated: docs/plans/0002-done-plan.md
${END}
`,
  'src/code.mjs': "// see docs/plans/0002-done-plan.md\nexport const x = 1;\n",
};

async function repo(extra = {}, { init = true } = {}) {
  const root = await tempDir('relink-');
  for (const [path, body] of Object.entries({ 'simt.json': '{"id":"relink","stack":["node"]}\n', ...files, ...extra })) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), body);
  }
  if (init) {
    await git(['-C', root, 'init', '-q']);
    await git(['-C', root, 'add', '-A']);
  }
  return root;
}

const read = (root, path) => readFile(join(root, path), 'utf8');
const snapshot = async (root, paths) => Object.fromEntries(await Promise.all(paths.map(async (path) => [path, await read(root, path)])));

test('a preview names every change and leaves every file as it was', async () => {
  const root = await repo();
  const before = await snapshot(root, Object.keys(files));
  const dry = await planArchive(root, 'Q1', { at: Date.UTC(2026, 11, 13) });
  assert.equal(dry.error, undefined);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(await snapshot(root, Object.keys(files)), before);

  assert.equal(dry.links.checked, true);
  assert.deepEqual(
    dry.links.files.map((entry) => entry.file),
    [TO, 'README.md', 'docs/guide.md', 'docs/plans/0003-sibling.md', 'docs/plans/archive/0000-old.md'],
    'the moved document first, then the others in path order',
  );
  assert.equal(dry.links.changes, 12);
});

test('links that resolve to the moved document follow it, in the style they were written', async () => {
  const root = await repo();
  const result = await planArchive(root, 'Q1', { dryRun: false, at: Date.UTC(2026, 11, 13) });
  assert.equal(result.error, undefined);

  assert.equal(
    await read(root, 'docs/guide.md'),
    files['docs/guide.md']
      .replace('(plans/0002-done-plan.md#rows)', '(plans/archive/0002-done-plan.md#rows)')
      .replace('(./plans/0002-done-plan.md "the plan")', '(./plans/archive/0002-done-plan.md "the plan")')
      .replace('(<plans/0002-done-plan.md>)', '(<plans/archive/0002-done-plan.md>)')
      .replace('[ref]: plans/0002-done-plan.md', '[ref]: plans/archive/0002-done-plan.md'),
    'a link that was already broken, another plan and a code block are untouched',
  );
  assert.equal(
    await read(root, 'docs/plans/0003-sibling.md'),
    '# Plan 0003\n\nAfter [the first](archive/0002-done-plan.md) and [again](./archive/0002-done-plan.md).\n',
  );
  assert.equal(await read(root, 'docs/plans/archive/0000-old.md'), '# Plan 0000\n\nBefore [it](0002-done-plan.md).\n');
});

test('an exact path is rewritten, a longer path, a name in a command and a ./ prefix are not', async () => {
  const root = await repo();
  const result = await planArchive(root, 'Q1', { dryRun: false });
  assert.equal(
    await read(root, 'README.md'),
    `# Repo

The plan is ${TO}, or \`${TO}#rows\`.
Not this: old/docs/plans/0002-done-plan.md, docs/plans/0002-done-plan.md.bak, docs/plans/0002-done-plan.md-draft.
Close it with: simt plan archive 0002-done-plan.md --yes
Written ./docs/plans/0002-done-plan.md here.
`,
  );
  const strays = result.links.left.filter((entry) => entry.file === 'README.md').map((entry) => entry.line);
  assert.deepEqual(strays, [4, 6], 'what it would not touch it reports, by line');
});

test('the moved document keeps its own links true from the directory it lands in', async () => {
  const root = await repo();
  await planArchive(root, 'Q1', { dryRun: false, at: Date.UTC(2026, 11, 13) });
  const moved = await read(root, TO);
  assert.match(moved, /\[the guide\]\(\.\.\/\.\.\/guide\.md#top\)/, 'a relative link is re-based');
  assert.match(moved, /\[a gap\]\(\.\.\/missing\.md\)/, 'a link to nothing is not repaired into something else');
  assert.match(moved, /\[itself\]\(0002-done-plan\.md#rows\)/, 'a link to itself still names itself');
  assert.match(moved, /\[the web\]\(https:\/\/example\.org\/a\.md\)/);
  assert.match(moved, /\[an anchor\]\(#rows\)/);
  assert.match(moved, /\[root-relative\]\(\/docs\/guide\.md\)/);
  assert.match(moved, /\[a folder\]\(\.\.\/\.\.\/research\/\)/, 'a folder keeps its trailing slash');
  assert.match(moved, new RegExp(`It is also called \`${TO}\`\\.`));
  assert.match(moved, /^Status: \*\*closed\*\*/m);
});

test('code blocks, generated regions and files that are not Markdown are reported, never edited', async () => {
  const root = await repo();
  const result = await planArchive(root, 'Q1', { dryRun: false });
  assert.equal(await read(root, 'src/code.mjs'), files['src/code.mjs']);
  assert.equal(await read(root, 'AGENTS.md'), files['AGENTS.md']);
  const left = result.links.left.map((entry) => `${entry.file}:${entry.line} ${entry.reason}`);
  assert.ok(left.includes('src/code.mjs:1 not a Markdown file'), left.join('\n'));
  assert.ok(left.includes('AGENTS.md:4 inside a generated region'), left.join('\n'));
  assert.ok(left.includes('docs/guide.md:12 inside a code block'), left.join('\n'));
});

test('the text report groups changes by file before --yes and after it', async () => {
  const root = await repo();
  const dry = await simt(['plan', 'archive', 'Q1', '--root', root], { env: ENV });
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /links\s+12 to update in 5 file\(s\)/);
  assert.match(dry.stdout, /\n {2}docs\/plans\/0003-sibling\.md\n {4}line 3\s+link\s+0002-done-plan\.md -> archive\/0002-done-plan\.md/);
  assert.match(dry.stdout, /left\s+\d+ reference\(s\) not changed/);
  assert.match(dry.stdout, /\n {2}src\/code\.mjs:1\s+not a Markdown file/);
  assert.match(dry.stdout, /apply\s+run: simt plan archive Q1 --yes/);

  const applied = await simt(['plan', 'archive', 'Q1', '--root', root, '--yes'], { env: ENV });
  assert.equal(applied.code, 0, applied.stderr);
  assert.match(applied.stdout, /archived\s+docs\/plans\/0002-done-plan\.md -> docs\/plans\/archive\/0002-done-plan\.md/);
  assert.match(applied.stdout, /links\s+12 updated in 5 file\(s\)/);
  assert.equal(applied.stdout.includes('apply '), false);
});

test('the same repository always yields the same plan, and a second run has nothing left to do', async () => {
  const root = await repo();
  const first = await planArchive(root, 'Q1');
  const second = await planArchive(root, 'Q1');
  assert.deepEqual(second.links, first.links);
  await planArchive(root, 'Q1', { dryRun: false });
  const again = await planArchive(root, 'Q1');
  assert.match(again.error, /already in an archive directory/);
});

test('one undo restores the moved document and every file that was rewritten', async () => {
  const root = await repo();
  const before = await snapshot(root, Object.keys(files));
  await planArchive(root, 'Q1', { dryRun: false });
  assert.notDeepEqual(await snapshot(root, ['README.md']), { 'README.md': before['README.md'] });
  await undoLastJournalSet(root);
  assert.deepEqual(await snapshot(root, Object.keys(files)), before);
});

test('without a git index the move still happens, and the report says the links were not checked', async () => {
  const root = await repo({}, { init: false });
  const result = await planArchive(root, 'Q1', { dryRun: false });
  assert.equal(result.error, undefined);
  assert.equal(result.links.checked, false);
  assert.equal(await read(root, 'README.md'), files['README.md'], 'nothing else was touched');
  const text = await simt(['plan', 'archive', 'Q1', '--root', await repo({}, { init: false })], { env: ENV });
  assert.match(text.stdout, /links\s+not checked: this is not a git repository/);
});

test('relinkText leaves a file with no reference byte for byte, CRLF included', () => {
  const context = {
    rewrite: true,
    from: FROM,
    to: TO,
    dir: 'docs',
    newDir: 'docs',
    exists: () => true,
    mention: /(?!)/g,
  };
  const text = '# t\r\n\r\n[a](other.md) and `code`\r\n';
  const outcome = relinkText(text, context);
  assert.equal(outcome.text, text);
  assert.deepEqual(outcome.changes, []);
});
