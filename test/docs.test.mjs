// The command reference and the front page (review 0003 Q90).
//
// A generated reference is worth nothing unless something fails when the rendered bytes and
// the files on disk disagree — that is the whole difference between a generator and a
// script somebody ran once. The README is checked for the two properties that made it
// unreadable: it must stay short, and every link it carries must resolve.
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { SPEC } from '../src/commands/spec.mjs';
import {
  BEGIN,
  END,
  renderCommandBlock,
  renderCommandPages,
  renderReferencePages,
} from '../scripts/docs/commands.mjs';

const exec = promisify(execFile);
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const README = join(ROOT, 'README.md');
const BIN = fileURLToPath(new URL('../bin/simt.mjs', import.meta.url));
const SCRIPT = fileURLToPath(new URL('../scripts/docs-commands.mjs', import.meta.url));
const REMEDY = 'run: node scripts/docs-commands.mjs --yes';

/** Run the renderer against `root`, answering with the exit code rather than throwing. */
async function render(root, ...args) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [SCRIPT, '--root', root, ...args]);
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('docs/commands is exactly what the spec renders', async () => {
  const pages = renderCommandPages();
  const onDisk = new Set((await readdir(join(ROOT, 'docs/commands'))).map((name) => `docs/commands/${name}`));
  assert.deepEqual([...onDisk].sort(), [...pages.keys()].sort(), REMEDY);
  for (const [path, text] of renderReferencePages()) {
    assert.equal(await readFile(join(ROOT, path), 'utf8'), text, `${path} is stale: ${REMEDY}`);
  }
  for (const [path, text] of pages) {
    assert.equal(await readFile(join(ROOT, path), 'utf8'), text, `${path} is stale: ${REMEDY}`);
  }
});

test('every command the spec declares appears in its group page', async () => {
  const pages = renderCommandPages();
  const missing = SPEC.filter((row) => {
    const group = row.path.split(' ')[0];
    return !pages.get(`docs/commands/${group}.md`).includes(`simt ${row.path}`);
  }).map((row) => row.path);
  assert.deepEqual(missing, [], 'commands absent from the reference');
});

test('the index carries the flat list, so a reader who knows the name lands there', () => {
  const index = renderCommandPages().get('docs/commands/README.md');
  assert.ok(index.includes(BEGIN) && index.includes(END), 'the index carries the rendered list');
  assert.equal(index.slice(index.indexOf(BEGIN), index.indexOf(END) + END.length), renderCommandBlock());
});

test('a summary is one line, because every page is one row per command', () => {
  const broken = SPEC.filter((row) => row.summary.includes('\n')).map((row) => row.path);
  assert.deepEqual(broken, []);
});

test('the README stays short enough to be a front page', async () => {
  const text = await readFile(README, 'utf8');
  const lines = text.split('\n').length;
  assert.ok(lines <= 150, `README.md is ${lines} lines; the reference belongs in docs/commands/`);
});

test('every relative link in the README resolves', async () => {
  const text = await readFile(README, 'utf8');
  const targets = [...text.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)]
    .map((m) => m[1])
    .filter((href) => !/^[a-z]+:/i.test(href));
  const broken = [];
  for (const href of targets) {
    try {
      await stat(join(dirname(README), href));
    } catch {
      broken.push(href);
    }
  }
  assert.deepEqual(broken, [], 'the README links to files that are not there');
});

test('the renderer previews without --yes and writes with it', async () => {
  // A writer is behaviour, not a rendering: the plan has to be the bytes `--yes` would
  // write, and a run without the flag has to leave the tree exactly as it found it.
  const dir = await mkdtemp(join(tmpdir(), 'simt-docs-'));
  try {
    const first = await render(dir);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /plan {3}docs\/commands\/README\.md {2}\(create\)/);
    await assert.rejects(stat(join(dir, 'docs', 'commands', 'README.md')));

    const written = await render(dir, '--yes');
    assert.equal(written.code, 0, written.stderr);
    assert.match(written.stdout, /write {2}docs\/commands\/README\.md/);
    assert.equal(await readFile(join(dir, 'docs', 'commands', 'README.md'), 'utf8'), renderCommandPages().get('docs/commands/README.md'));

    const again = await render(dir);
    assert.match(again.stdout, /current {2}docs\/commands/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('--check fails on a stale page and passes on a current one, writing nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'simt-docs-'));
  try {
    const stale = await render(dir, '--check');
    assert.equal(stale.code, 1, 'a missing reference is stale');
    assert.match(stale.stdout, /apply with: node scripts\/docs-commands\.mjs --yes/);
    await assert.rejects(stat(join(dir, 'docs', 'commands')));

    await render(dir, '--yes');
    const current = await render(dir, '--check');
    assert.equal(current.code, 0, current.stdout);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a page the spec no longer renders is removed, not left to fail the suite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'simt-docs-'));
  try {
    await render(dir, '--yes');
    await writeFile(join(dir, 'docs', 'commands', 'retired.md'), '# simt retired\n');
    const run = await render(dir, '--yes');
    assert.match(run.stdout, /write {2}docs\/commands\/retired\.md {2}\(remove\)/);
    await assert.rejects(stat(join(dir, 'docs', 'commands', 'retired.md')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the renderer is not a command the binary ships', async () => {
  // The pages describe simt-dev itself; an adopting repository has no use for them, so
  // the writer is a script in this checkout and the binary answers `unknown command`.
  const failed = await exec(process.execPath, [BIN, 'docs', 'commands']).then(
    () => null,
    (error) => error,
  );
  assert.ok(failed, '`simt docs commands` still dispatches');
  assert.equal(failed.code, 2);
  assert.match(failed.stderr, /unknown command `docs/);
  assert.ok(!SPEC.some((row) => row.path.split(' ')[0] === 'docs'), 'the spec still declares a docs group');
});

test('the support page lists every command and every library export (PR29)', async () => {
  // The dispositions are rendered; this holds the rendered bytes to the two lists a
  // reader is promised them from. A path added to the spec without classification fails
  // in src/surface.mjs first, and a page that stopped printing it fails here.
  const { API_EXPORTS } = await import('../src/surface.mjs');
  const text = await readFile(join(ROOT, 'docs/reference/surface.md'), 'utf8');
  const missing = SPEC.map((row) => row.path).filter((path) => !text.includes('`simt ' + path + '`'));
  assert.deepEqual(missing, [], 'commands absent from the surface page');
  const exports = API_EXPORTS.map((entry) => entry.name).filter((name) => !text.includes('`' + name + '`'));
  assert.deepEqual(exports, [], 'library exports absent from the surface page');
});

test('the MCP reference lists every tool, so a reader sees the whole surface', async () => {
  const { TOOLS } = await import('../src/mcp/tools.mjs');
  const text = await readFile(join(ROOT, 'docs/reference/mcp.md'), 'utf8');
  const missing = TOOLS.map((tool) => tool.name).filter((name) => !text.includes('`' + name + '`'));
  assert.deepEqual(missing, [], 'docs/reference/mcp.md is stale: regenerate its table from TOOLS');
});
