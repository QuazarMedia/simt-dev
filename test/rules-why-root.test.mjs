// `rules why` and `rules show` answer about the repository the working directory
// belongs to. Every other test here ran them from the package root or with `--root`,
// which is why nothing saw them read the package instead (dev:ADR-031). So these run
// with `cwd` inside a staged consumer and never pass `--root`.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { before } from 'node:test';

import { TOOLS } from '../src/mcp/tools.mjs';
import { cmd, ensureGit, simt, tempDir } from './fixture.mjs';

const rulesWhyTool = TOOLS.find((t) => t.name === 'rules_why');

async function consumer(files) {
  const root = await tempDir('simt-why-root-');
  for (const [name, body] of Object.entries(files)) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
  await ensureGit(root);
  return root;
}

const record = (title) => `# ADR-001 — ${title}\n\nStatus: accepted · 2026-11-01\n`;
const profile = (id, body) => `---\nsimt-id: ${id}\nsimt-title: Local ${id}\nsimt-applies: always\n---\n\n${body}\n`;

let root;
let subdirectory;
before(async () => {
  root = await consumer({
    'docs/decisions/ADR-001-a.md': record('Repository record'),
    '.simt/profiles/a-rule.md': profile('a-rule', 'Do the local thing (ADR-001).'),
    '.simt/profiles/core.md': profile('core', 'Replaced core (ADR-001).'),
  });
  subdirectory = join(root, 'src', 'deep');
  await mkdir(subdirectory, { recursive: true });
});

async function answer(args, cwd) {
  const result = await simt(args, { cwd });
  assert.equal(result.code, 0, result.stderr);
  return result.stdout;
}

/** The same command from the root and from a subdirectory must give one answer. */
async function everywhere(args) {
  const top = await answer(args, root);
  assert.equal(await answer(args, subdirectory), top, `${args.join(' ')} differs in a subdirectory`);
  return top;
}

test('rules why reads the repository record, qualified or bare', async () => {
  for (const what of ['repo:ADR-001', 'ADR-001']) {
    const out = await everywhere(['rules', 'why', what]);
    assert.match(out, /^repo:ADR-001 - Repository record$/m);
    assert.doesNotMatch(out, /simt:ADR-001/);
    assert.match(out, /^restates .*\ba-rule, core$/m);
  }
});

test('rules show prints the local profile that shadows a shipped one, and says so', async () => {
  const out = await everywhere(['rules', 'show', 'core']);
  assert.match(out, /^origin {6}local$/m);
  assert.match(out, /^shadows {5}rules\/core\.md$/m);
  assert.match(out, /Replaced core/);

  const doc = JSON.parse(await everywhere(['rules', 'show', 'core', '--json']));
  assert.deepEqual(doc.shadows, ['rules/core.md']);
  assert.deepEqual(doc.decisionKeys, ['repo:ADR-001']);
});

test('rules why and rules show bind a local rule citation to the repository', async () => {
  for (const command of ['why', 'show']) {
    for (const id of ['a-rule', 'core']) {
      const doc = JSON.parse(await everywhere(['rules', command, id, '--json']));
      assert.equal(doc.origin, 'local');
      assert.deepEqual(doc.decisionKeys, ['repo:ADR-001']);
    }
  }
});

test('the CLI and MCP agree without a root', async (t) => {
  const cli = JSON.parse(await answer(['rules', 'why', 'repo:ADR-001', '--json'], root));
  const before = process.cwd();
  t.after(() => process.chdir(before));
  process.chdir(root);
  const mcp = await rulesWhyTool.run({ what: 'repo:ADR-001' });
  assert.equal(mcp.key, cli.key);
  assert.equal(mcp.adr.effective, cli.adr.effective);
  assert.deepEqual(mcp.matches, cli.matches);
});

test('an unknown source prefix names the declared sources and the record that exists', async (t) => {
  const declared = await consumer({
    'simt.json': JSON.stringify({ decisions: { sources: [{ id: 'dev', dir: 'docs/dev-decisions' }] } }),
    'docs/dev-decisions/ADR-001-a.md': record('Dev record'),
  });
  const unknown = /no decision source "repo"; this repository's sources are simt, dev/;

  const found = await simt(['rules', 'why', 'repo:ADR-001'], { cwd: declared });
  assert.equal(found.code, 2);
  assert.match(found.stderr, unknown);
  assert.match(found.stderr, cmd('{cli} rules why dev:ADR-001'));

  const absent = await simt(['rules', 'why', 'repo:ADR-9999'], { cwd: declared });
  assert.match(absent.stderr, unknown);
  assert.match(absent.stderr, cmd('{cli} rules decisions'));

  const before = process.cwd();
  t.after(() => process.chdir(before));
  process.chdir(declared);
  await assert.rejects(rulesWhyTool.run({ what: 'repo:ADR-001' }), unknown);
});
