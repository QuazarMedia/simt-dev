// Undeclared decision sources, run the way a consumer runs them: from inside a repository
// that has no simt.json, with no --root (dev:ADR-031, ADR-340 rulings 1-3).

import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { cmd, ensureGit, simt, tempDir } from './fixture.mjs';
import { loadDecisionCatalog } from '../src/decisions/catalog.mjs';

const ENV = { SIMT_DEV_WORKSPACE: 'off' };

async function put(root, path, body) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, body);
}

const numbered = (number, title) =>
  `# ADR ${number}: ${title}\n\nStatus: accepted\n\n## Decision\n\n1. ${title}.\n`;
const dashed = (number, title) =>
  `# ADR-${number} — ${title}\n\nStatus: accepted\n\n## Ruling\n\n1. ${title}.\n`;

async function consumer(files = {}) {
  const root = await tempDir('simt-detect-');
  await put(root, 'README.md', '# consumer\n');
  for (const [path, body] of Object.entries(files)) await put(root, path, body);
  await ensureGit(root);
  return root;
}

const run = (root, args) => simt(args, { cwd: root, env: ENV });

async function json(root, args) {
  const result = await run(root, [...args, '--json']);
  return { ...result, payload: JSON.parse(result.stdout) };
}

const repoKeys = (payload) => payload.decisions.filter((row) => row.origin === 'repo').map((row) => row.key);

async function repoSource(root) {
  const { payload } = await json(root, ['conf', 'show']);
  return payload.resolved.sources.find((source) => source.kind === 'repository');
}

async function refusal(root) {
  const catalog = await loadDecisionCatalog(root);
  return {
    codes: catalog.findings.filter((finding) => finding.blocking).map((finding) => finding.code),
    repository: catalog.records.filter((record) => record.sourceKind === 'repository'),
    package: catalog.records.filter((record) => record.sourceKind === 'package'),
  };
}

test('numbered records are read, shown as detected, and decide follows their convention', async () => {
  const root = await consumer({
    'docs/adr/001-a.md': numbered('001', 'a'),
    'docs/adr/002-b.md': numbered('002', 'b'),
  });
  const listed = await json(root, ['rules', 'decisions']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(repoKeys(listed.payload), ['repo:ADR-001', 'repo:ADR-002']);

  const shown = await run(join(root, 'docs'), ['conf', 'show']);
  assert.match(shown.stdout, /docs\/adr \(detected\)  profile=numbered \(detected\)/);

  const scaffold = await json(root, ['decide', 'x']);
  assert.equal(scaffold.code, 0, scaffold.stderr);
  assert.equal(scaffold.payload.path, 'docs/adr/003-x.md');
  const text = await run(root, ['decide', 'x']);
  assert.match(text.stdout, /^# ADR 003: x$/m);

  const doctor = await run(root, ['doctor']);
  assert.match(doctor.stdout, /repo\(numbered \(detected\):docs\/adr \(detected\), 0 unrecognized\)/);
});

test('the adr-tools directory is detected', async () => {
  const root = await consumer({ 'doc/adr/0001-a.md': numbered('0001', 'a') });
  const source = await repoSource(root);
  assert.equal(source.dir, 'doc/adr');
  assert.equal(source.dirOrigin, 'detected');
  assert.equal(source.profile, 'numbered');
});

test('the candidate that holds records wins over an earlier empty one', async () => {
  const root = await consumer({ 'docs/decisions/README.md': '# none yet\n', 'docs/adr/001-a.md': numbered('001', 'a') });
  assert.equal((await repoSource(root)).dir, 'docs/adr');
});

test('a repository with no records defaults and says so', async () => {
  const source = await repoSource(await consumer());
  assert.deepEqual(
    [source.dir, source.dirOrigin, source.profile, source.profileOrigin],
    ['docs/decisions', 'default', 'simt', 'default'],
  );
});

test('two populated candidates are ambiguous, read nothing, and name the remedy', async () => {
  const root = await consumer({
    'docs/adr/001-a.md': numbered('001', 'a'),
    'doc/adr/0001-b.md': numbered('0001', 'b'),
  });
  const read = await refusal(root);
  assert.deepEqual(read.codes, ['decision-source-ambiguous']);
  assert.deepEqual(read.repository, []);
  assert.ok(read.package.length > 0);

  for (const args of [['conf', 'lint'], ['decide', 'lint'], ['check'], ['doctor'], ['rules', 'decisions'], ['decide', 'x']]) {
    const result = await run(root, args);
    assert.notEqual(result.code, 0, args.join(' '));
    assert.match(result.stdout + result.stderr, cmd('{cli} conf set decisions.dir <path> --yes'), args.join(' '));
  }

  const set = await run(root, ['conf', 'set', 'decisions.dir', 'docs/adr', '--yes']);
  assert.equal(set.code, 0, set.stderr);
  assert.deepEqual((await refusal(root)).codes, []);
});

test('a lookup in an ambiguous repository is refused with the remedy, and package records answer', async () => {
  const root = await consumer({
    'docs/adr/001-a.md': numbered('001', 'a'),
    'doc/adr/0001-b.md': numbered('0001', 'b'),
  });
  for (const args of [['rules', 'why', 'repo:ADR-001'], ['rules', 'why', 'ADR-001'], ['why', 'repo:ADR-001'], ['why', 'README.md']]) {
    const result = await run(root, args);
    assert.equal(result.code, 3, args.join(' '));
    assert.match(result.stderr, cmd('{cli} conf set decisions.dir <path> --yes'), args.join(' '));
  }
  const shipped = await run(root, ['rules', 'why', 'simt:ADR-001']);
  assert.equal(shipped.code, 0, shipped.stderr);
  assert.match(shipped.stdout, /^simt:ADR-001 - /m);
});

test('mixed filename styles are ambiguous until a profile is declared', async () => {
  const root = await consumer({
    'docs/adr/ADR-001-a.md': dashed('001', 'a'),
    'docs/adr/002-b.md': numbered('002', 'b'),
  });
  const read = await refusal(root);
  assert.deepEqual(read.codes, ['decision-profile-ambiguous']);
  assert.deepEqual(read.repository, []);
  assert.ok(read.package.length > 0);
  assert.match((await run(root, ['decide', 'lint'])).stdout, /^DECISION-PROFILE-AMBIGUOUS  repo  /m);

  for (const args of [['conf', 'lint'], ['decide', 'lint'], ['check'], ['doctor'], ['rules', 'decisions']]) {
    const result = await run(root, args);
    assert.notEqual(result.code, 0, args.join(' '));
    assert.match(result.stdout + result.stderr, cmd('{cli} conf set decisions.profile <id> --yes'), args.join(' '));
  }

  const set = await run(root, ['conf', 'set', 'decisions.profile', 'numbered', '--yes']);
  assert.equal(set.code, 0, set.stderr);
  assert.deepEqual((await refusal(root)).repository.map((record) => record.key), ['repo:ADR-002']);
});

test('both ambiguities at once can still be resolved one declaration at a time', async () => {
  const root = await consumer({
    'docs/adr/ADR-001-a.md': dashed('001', 'a'),
    'docs/adr/002-b.md': numbered('002', 'b'),
    'doc/adr/0001-c.md': numbered('0001', 'c'),
  });
  const dir = await run(root, ['conf', 'set', 'decisions.dir', 'docs/adr', '--yes']);
  assert.equal(dir.code, 0, dir.stderr);
  const profile = await run(root, ['conf', 'set', 'decisions.profile', 'simt', '--yes']);
  assert.equal(profile.code, 0, profile.stderr);
  assert.deepEqual((await refusal(root)).codes, []);
});

test('an invalid declaration is still refused while the repository is ambiguous', async () => {
  const root = await consumer({ 'docs/adr/001-a.md': numbered('001', 'a'), 'doc/adr/0001-b.md': numbered('0001', 'b') });
  const set = await run(root, ['conf', 'set', 'decisions.template', 'missing.md', '--yes']);
  assert.notEqual(set.code, 0);
  await assert.rejects(readFile(join(root, 'simt.json')), { code: 'ENOENT' });
});

test('a registry source is detected on its own and its remedy keeps the registry form', async () => {
  const root = await consumer({
    'notes/ADR-001-a.md': dashed('001', 'a'),
    'notes/002-b.md': numbered('002', 'b'),
    'other/001-c.md': numbered('001', 'c'),
    'simt.json': `${JSON.stringify({ decisions: { sources: [{ id: 'other', dir: 'other' }] } })}\n`,
  });
  assert.equal((await repoSource(root)).profileOrigin, 'detected');

  await put(root, 'simt.json', `${JSON.stringify({ decisions: { sources: [{ id: 'notes', dir: 'notes' }] } })}\n`);
  const lint = await run(root, ['conf', 'lint']);
  assert.notEqual(lint.code, 0);
  assert.match(lint.stdout, cmd('{cli} conf set decisions.sources <json> --yes, with "profile" set on source `notes`'));
});

test('templates, dated notes and files that are not records are ignored', async () => {
  const root = await consumer({
    'docs/adr/001-a.md': numbered('001', 'a'),
    'docs/adr/README.md': '# readme\n',
    'docs/adr/index.md': '# index\n',
    'docs/adr/adr-template.md': '# template\n',
    'docs/adr/0000-template.md': '# template\n',
    'docs/adr/ADR-000-template.md': '# template\n',
    'docs/adr/2026-01-15-kickoff.md': '# notes\n',
    'docs/adr/2026-02-03-review.md': '# notes\n',
  });
  const source = await repoSource(root);
  assert.equal(source.profile, 'numbered');
  const lint = await json(root, ['decide', 'lint']);
  assert.deepEqual(lint.payload.findings.filter((finding) => finding.source === 'repo'), []);
  assert.deepEqual((await refusal(root)).repository.map((record) => record.key), ['repo:ADR-001']);
});

const unrecognized = (payload) =>
  payload.findings.filter((finding) => finding.code === 'decision-file-unrecognized' || finding.status === 'decision-file-unrecognized');

test('a record-shaped file the profile cannot identify is a warning everywhere', async () => {
  const root = await consumer({ 'docs/adr/001-a.md': numbered('001', 'a'), 'docs/adr/12-x.md': numbered('012', 'x') });
  for (const args of [['conf', 'lint'], ['decide', 'lint']]) {
    const result = await json(root, args);
    assert.equal(result.code, 0, `${args.join(' ')}: ${result.stdout}`);
    assert.equal(unrecognized(result.payload).length, 1, args.join(' '));
  }
  assert.match((await run(root, ['conf', 'lint'])).stdout, /warning  docs\/adr\/12-x\.md/);
  assert.match((await run(root, ['check'])).stdout, /docs\/adr\/12-x\.md/);
  const doctor = await run(root, ['doctor']);
  assert.match(doctor.stdout, /1 unrecognized/);
  assert.match(doctor.stdout, /docs\/adr\/12-x\.md/);
});

test('a declared profile is not replaced by detection', async () => {
  const root = await consumer({
    'docs/adr/001-a.md': numbered('001', 'a'),
    'docs/adr/002-b.md': numbered('002', 'b'),
    'simt.json': `${JSON.stringify({ decisions: { profile: 'simt' } })}\n`,
  });
  const source = await repoSource(root);
  assert.deepEqual(
    [source.dir, source.dirOrigin, source.profile, source.profileOrigin],
    ['docs/adr', 'detected', 'simt', 'declared'],
  );
  const lint = await json(root, ['conf', 'lint']);
  assert.equal(unrecognized(lint.payload).length, 2);
});

test('a declared directory is used as written and its profile detected', async () => {
  const root = await consumer({
    'docs/adr/001-a.md': numbered('001', 'a'),
    'notes/ADR-001-b.md': dashed('001', 'b'),
    'simt.json': `${JSON.stringify({ decisions: { dir: 'notes' } })}\n`,
  });
  const source = await repoSource(root);
  assert.deepEqual(
    [source.dir, source.dirOrigin, source.profile, source.profileOrigin],
    ['notes', 'declared', 'simt', 'detected'],
  );
});

test('a candidate that links outside the repository is never listed', async () => {
  const outside = await tempDir('simt-detect-outside-');
  await put(outside, '001-secret.md', numbered('001', 'secret'));
  const root = await consumer({ 'docs/adr/001-a.md': numbered('001', 'a') });
  await symlink(outside, join(root, 'docs', 'decisions'));
  const source = await repoSource(root);
  assert.equal(source.dir, 'docs/adr');

  await rm(join(root, 'docs', 'adr'), { recursive: true });
  const read = await refusal(root);
  assert.deepEqual(read.codes, ['decision-config-invalid']);
  assert.deepEqual(read.repository, []);
});

test('two names for one directory are one candidate', async () => {
  const root = await consumer({ 'docs/adr/001-a.md': numbered('001', 'a') });
  await symlink('adr', join(root, 'docs', 'adrs'));
  assert.equal((await repoSource(root)).dir, 'docs/adr');
});

test('a warm cache does not hide a new unrecognized file', async () => {
  const root = await consumer({ 'docs/adr/001-a.md': numbered('001', 'a') });
  const indexed = await run(root, ['index']);
  assert.equal(indexed.code, 0, indexed.stderr);
  const why = await run(root, ['why', 'README.md']);
  assert.equal(why.code, 0, why.stderr);
  assert.equal((await json(root, ['doctor'])).payload.decisions.cache, 'warm');

  await put(root, 'docs/adr/12-x.md', numbered('012', 'x'));
  assert.equal((await json(root, ['doctor'])).payload.decisions.cache, 'stale');
});

// A record is one number, however many zeros its filename, heading or a citation writes.

const zeroPadded = [
  ['ADR-NNNN filenames', (n) => `docs/decisions/ADR-${n}-r.md`, (n) => `# ADR-${n} — r${n}`, 'Ruling'],
  ['NNNN filenames', (n) => `doc/adr/${n}-r.md`, (n) => `# ADR ${n}: r${n}`, 'Decision'],
];

for (const [name, path, heading, section] of zeroPadded) {
  const written = (n, { status = 'accepted', front = '' } = {}) =>
    `${front}${heading(n)}\n\nStatus: ${status}\n\n## ${section}\n\n1. This ruling is long enough to be read and cited by its number.\n`;

  test(`every spelling of an id reaches its record: ${name}`, async () => {
    const root = await consumer({
      [path('0001')]: written('0001'),
      [path('0002')]: written('0002', { front: '---\nsimt-supersedes: [{ adr: "ADR-0001", ruling: null }]\n---\n\n' }),
      [path('0003')]: written('0003', { status: 'superseded by ADR-0002' }),
      '.simt/profiles/a-rule.md': '---\nsimt-id: a-rule\nsimt-title: Local\nsimt-applies: always\n---\n\nDo it (ADR-0001).\n',
    });
    for (const id of ['ADR-001', 'ADR-0001', 'repo:ADR-001', 'repo:ADR-0001']) {
      const rules = await json(root, ['rules', 'why', id]);
      assert.equal(rules.code, 0, `rules why ${id}: ${rules.stderr}`);
      assert.equal(rules.payload.key, 'repo:ADR-001', id);
      assert.equal(rules.payload.adr.supersededBy, 'repo:ADR-002', id);
      const why = await run(root, ['why', id]);
      assert.equal(why.code, 0, `why ${id}: ${why.stderr}`);
      assert.match(why.stdout, /repo:ADR-001\b/, id);
    }
    const rule = await json(root, ['rules', 'why', 'a-rule']);
    assert.deepEqual(rule.payload.adrs.map((adr) => [adr.key, adr.title]), [['repo:ADR-001', 'r0001']]);
    // A status line alone grants no authority, so it binds here and not as an edge.
    const { records } = await loadDecisionCatalog(root, { repositoryOnly: true });
    assert.equal(records.find((record) => record.key === 'repo:ADR-003').supersededBy, 'repo:ADR-002');
  });
}

test('one number written two ways in one source is a duplicate key', async () => {
  const root = await consumer({
    'docs/adr/001-a.md': numbered('001', 'a'),
    'docs/adr/0001-b.md': numbered('0001', 'b'),
  });
  const read = await loadDecisionCatalog(root, { repositoryOnly: true });
  assert.deepEqual(read.findings.map((finding) => [finding.code, finding.key]), [['decision-duplicate-key', 'repo:ADR-001']]);
  assert.equal(read.records.length, 2);
});
