// A citation resolves in its context (ADR-340 ruling 6): a repository's own lookup reaches
// its own record, and shipped text reaches the package's. These run the CLI with `cwd`
// inside a staged consumer and never pass `--root` (dev:ADR-031).
import assert from 'node:assert/strict';
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { before } from 'node:test';
import { pathToFileURL } from 'node:url';

import { CLI } from '../src/name.mjs';
import { copyTree, ensureGit, simt, tempDir } from './fixture.mjs';

const PACKAGE = new URL('..', import.meta.url).pathname;

let root;
before(async () => {
  root = await tempDir('simt-context-');
  await mkdir(join(root, 'docs', 'decisions'), { recursive: true });
  await writeFile(join(root, 'docs/decisions/ADR-001-a.md'), '# ADR-001 — Repository record\n\nStatus: accepted · 2026-11-01\n');
  await ensureGit(root);
});

async function answer(args, options = {}) {
  const result = await simt(args, { cwd: root, ...options });
  assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

const json = async (args, options) => JSON.parse(await answer([...args, '--json'], options));

test('a bare lookup prints the repository record and nothing about the package one', async () => {
  for (const args of [['rules', 'why', 'ADR-001'], ['why', 'ADR-001']]) {
    const out = await answer(args);
    assert.match(out, /^repo:ADR-001 - Repository record$/m);
    assert.doesNotMatch(out, /simt:ADR-001/);
    const doc = await json(args);
    assert.deepEqual(doc.matches.map((match) => match.key).sort(), ['repo:ADR-001', 'simt:ADR-001']);
  }
});

test('a qualified package id prints the package record', async () => {
  const out = await answer(['rules', 'why', 'simt:ADR-001']);
  assert.match(out, /^simt:ADR-001 - /m);
  assert.doesNotMatch(out, /Repository record/);
});

test('a bare citation in a shipped rule binds to the package', async () => {
  const doc = await json(['rules', 'why', 'core']);
  assert.ok(doc.decisionKeys.includes('simt:ADR-001'), doc.decisionKeys.join(', '));
  assert.ok(!doc.decisionKeys.includes('repo:ADR-001'));
});

test('following a citation with the projected instruction reaches the package record', async () => {
  await answer(['sync', '--yes']);
  const region = await readFile(join(root, 'AGENTS.md'), 'utf8');
  const instruction = /Where a rule cites a decision, run `([^`]+)`/.exec(region)?.[1];
  assert.ok(instruction, 'the region carries no reading instruction');
  const cited = /\((ADR-001)\)/.exec(region)?.[1];
  assert.ok(cited, 'the region cites no decision to follow');

  const [command, ...args] = instruction.replace('ADR-NNN', cited).split(' ');
  assert.equal(command, CLI);
  assert.match(await answer(args), new RegExp(`^simt:${cited} - `, 'm'));
});

const shippedParts = async () => JSON.parse(await readFile(join(PACKAGE, 'package.json'), 'utf8')).files;

test('every shipped instruction for reading a citation names a source', async () => {
  const listed = async (dir) => (await readdir(join(PACKAGE, dir), { recursive: true }))
    .filter((name) => /\.mdc?$/.test(name)).map((name) => join(dir, name));
  const shipped = [
    ...(await Promise.all(['rules', 'agents', 'skills'].map(listed))).flat(),
    ...(await shippedParts()).filter((name) => name.startsWith('docs/guides/')),
  ];
  const offenders = [];
  for (const name of shipped) {
    const text = await readFile(join(PACKAGE, name), 'utf8');
    for (const [instruction] of text.matchAll(/rules why <?ADR-[N\d]+/g)) offenders.push(`${name}  ${instruction}`);
  }
  assert.deepEqual(offenders, []);
});

// Shipped rules cite no other source (test/shipped-decisions.test.mjs), so the filter that
// holds for one that does is exercised on an installation whose core rule was given one.
test('another source named in shipped text is never provenance, on any surface', async (t) => {
  const installation = await tempDir('simt-context-package-');
  for (const part of [...await shippedParts(), 'package.json']) {
    await mkdir(dirname(join(installation, part)), { recursive: true });
    await copyTree(join(PACKAGE, part), join(installation, part));
  }
  await appendFile(join(installation, 'rules', 'core.md'), '\nFor example `repo:ADR-001`.\n');
  const bin = join(installation, 'bin', 'simt.mjs');
  const provenance = (keys) => {
    assert.ok(keys.includes('simt:ADR-001'), keys.join(', '));
    assert.deepEqual(keys.filter((key) => !key.startsWith('simt:')), []);
  };

  provenance((await json(['rules', 'show', 'core'], { bin })).decisionKeys);
  provenance((await json(['rules', 'why', 'core'], { bin })).decisionKeys);
  provenance((await json(['rules', 'list'], { bin })).rules.find((rule) => rule.id === 'core').decisionKeys);
  assert.ok(!(await json(['rules', 'why', 'repo:ADR-001'], { bin })).rules.includes('core'));

  const { TOOLS } = await import(pathToFileURL(join(installation, 'src/mcp/tools.mjs')).href);
  const tool = (name) => TOOLS.find((candidate) => candidate.name === name);
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  process.chdir(root);
  provenance((await tool('rules_why').run({ what: 'core' })).decisionKeys);
  provenance((await tool('rules_list').run({})).rules.find((rule) => rule.id === 'core').decisionKeys);
});
