import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  compileDecisionConfig,
  DEFAULT_MAX_RECORD_BYTES,
  MAX_DECISION_SOURCES,
  PACKAGE_SOURCE_ID,
} from '../src/decisions/config.mjs';
import { decisionsCutoff, decisionsDir } from '../src/decisions/dir.mjs';
import { resolveDecisionSources } from '../src/decisions/source.mjs';
import { loadManifest, manifestProblems } from '../src/manifest/schema.mjs';

async function scratch(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'simt-decision-config-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function manifest(root, decisions, extra = {}) {
  await writeFile(join(root, 'simt.json'), `${JSON.stringify({ id: 'fixture', ...extra, decisions }, null, 2)}\n`);
}

async function put(root, name, body = '') {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
}

function sourceIds(resolved) {
  return resolved.sources.map((source) => source.id);
}

test('decision config compiles shorthand into the normalized source shape', () => {
  const compiled = compileDecisionConfig({
    dir: './notes/adr/',
    sourceId: 'platform',
    profile: 'numbered',
    template: './docs/templates/adr.md',
    index: './docs/adr/index.md',
    historicalCutoff: 2.8,
    maxRecordBytes: 1024,
  });
  assert.equal(compiled.ok, true, compiled.problems.join('; '));
  assert.deepEqual(compiled.sources, [{
    id: 'platform',
    dir: 'notes/adr',
    profile: 'numbered',
    profilePath: null,
    template: 'docs/templates/adr.md',
    historicalCutoff: 2,
  }]);
  assert.equal(compiled.index, 'docs/adr/index.md');
  assert.equal(compiled.maxRecordBytes, 1024);
});

test('decision config compiles a registry and preserves explicit package-only and disabled-index choices', () => {
  const compiled = compileDecisionConfig({
    sources: [
      { id: 'repo', dir: 'docs/adr', profile: 'numbered' },
      { id: 'platform', dir: 'docs/platform-adr', template: null },
    ],
    index: null,
  });
  assert.equal(compiled.ok, true, compiled.problems.join('; '));
  assert.deepEqual(compiled.sources.map((source) => source.id), ['repo', 'platform']);
  assert.equal(compiled.sources[1].profile, 'simt');
  assert.equal(compiled.index, null);
  assert.equal(compiled.maxRecordBytes, DEFAULT_MAX_RECORD_BYTES);
  assert.deepEqual(compileDecisionConfig({ sources: [] }).sources, []);
});

test('manifest validation names malformed decision keys and cross-field conflicts', () => {
  const cases = [
    [[], /decisions must be an object/],
    [{ dir: 7 }, /decisions\.dir must be a non-empty/],
    [{ sourceId: 'simt' }, /reserved for the package baseline/],
    [{ sourceId: 'Repo' }, /lowercase slug/],
    [{ profile: '.*' }, /must be simt or numbered/],
    [{ profile: 'profiles/adr.mjs' }, /JSON profile file/],
    [{ template: '/tmp/adr.md' }, /repository-relative, not an absolute path/],
    [{ template: 'docs\\adr.md' }, /use "\/" separators/],
    [{ index: '../index.md' }, /must not contain a "\.\." segment/],
    [{ historicalCutoff: -1 }, /non-negative finite number/],
    [{ maxRecordBytes: 1023 }, /integer from 1024 to 1048576/],
    [{ maxRecordBytes: 1048577 }, /integer from 1024 to 1048576/],
    [{ sources: {} }, /decisions\.sources must be a list/],
    [{ sources: [{ dir: 'docs/adr' }] }, /decisions\.sources\[0\]\.id/],
    [{ sources: [{ id: 'repo', dir: 'docs/adr', pattern: '.*' }] }, /not a known key/],
    [{ sources: [{ id: 'repo', dir: 'docs/adr' }, { id: 'repo', dir: 'docs/other' }] }, /declared twice/],
    [{ sources: [], dir: 'docs/adr' }, /cannot be combined with decisions\.dir/],
    [{ sources: [], historicalCutoff: 0 }, /cannot be combined with decisions\.historicalCutoff/],
    [{ dire: 'docs/adr' }, /decisions\.dire is not a known key/],
  ];
  for (const [decisions, expected] of cases) {
    const problems = manifestProblems({ decisions });
    assert.ok(problems.some((problem) => expected.test(problem)), `${JSON.stringify(decisions)}: ${problems.join('; ')}`);
  }
});

test('decision config permits extension keys but enforces the source bound', () => {
  assert.deepEqual(manifestProblems({
    decisions: {
      'x-owner': 'platform',
      sources: [{ id: 'repo', dir: 'docs/adr', 'x-note': 'local' }],
    },
  }), []);
  const sources = Array.from({ length: MAX_DECISION_SOURCES + 1 }, (_, index) => ({ id: `source-${index}`, dir: `docs/adr-${index}` }));
  assert.match(compileDecisionConfig({ sources }).problems.join('; '), /at most 8 sources/);
});

test('source resolution detects a non-default directory and keeps the implicit package source', async (t) => {
  const root = await scratch(t);
  await mkdir(join(root, 'docs', 'adr'), { recursive: true });
  const resolved = await resolveDecisionSources(root);
  assert.equal(resolved.ok, true, resolved.problems.join('; '));
  assert.deepEqual(sourceIds(resolved), [PACKAGE_SOURCE_ID, 'repo']);
  assert.equal(resolved.sources[1].dir, 'docs/adr');
  assert.equal(await decisionsDir(root), 'docs/adr');
  assert.equal(await decisionsCutoff(root), 0);
});

test('source resolution honors shorthand and its historical cutoff', async (t) => {
  const root = await scratch(t);
  await put(root, 'notes/adr/ADR-001-x.md', '# ADR-001 — X\n');
  await manifest(root, { dir: 'notes/adr', historicalCutoff: 12 });
  const resolved = await resolveDecisionSources(root);
  assert.equal(resolved.ok, true, resolved.problems.join('; '));
  assert.equal(resolved.sources[1].path, join(root, 'notes', 'adr'));
  assert.equal(await decisionsDir(root), 'notes/adr');
  assert.equal(await decisionsCutoff(root), 12);
});

test('an explicit empty registry resolves only the package baseline', async (t) => {
  const root = await scratch(t);
  await manifest(root, { sources: [] });
  const resolved = await resolveDecisionSources(root);
  assert.equal(resolved.ok, true);
  assert.deepEqual(sourceIds(resolved), [PACKAGE_SOURCE_ID]);
  assert.equal(await decisionsCutoff(root), 0);
  await assert.rejects(decisionsDir(root), /no repository decision source is configured/);
});

test('invalid repository configuration fails closed while the package baseline remains readable', async (t) => {
  const root = await scratch(t);
  await manifest(root, { sourceId: 'simt' });
  const resolved = await resolveDecisionSources(root);
  assert.equal(resolved.ok, false);
  assert.deepEqual(sourceIds(resolved), [PACKAGE_SOURCE_ID]);
  assert.match(resolved.problems.join('; '), /reserved for the package baseline/);
  await assert.rejects(decisionsDir(root), (error) => {
    assert.match(error.message, /invalid decision configuration/);
    assert.match(error.remedy, /decisions keys in simt\.json/);
    return true;
  });
});

test('absolute and parent-escape source directories are refused', async (t) => {
  for (const dir of ['/tmp/decisions', '../decisions', 'docs/../../decisions']) {
    const root = await scratch(t);
    await manifest(root, { dir });
    const resolved = await resolveDecisionSources(root);
    assert.equal(resolved.ok, false, dir);
    assert.deepEqual(sourceIds(resolved), [PACKAGE_SOURCE_ID]);
    assert.ok(resolved.problems.some((problem) => /decisions\.dir/.test(problem)));
  }
});

test('a symlink cannot redirect a decision source outside the repository', async (t) => {
  const root = await scratch(t);
  const outside = await scratch(t);
  await symlink(outside, join(root, 'escape'), 'dir');
  await manifest(root, { dir: 'escape' });
  const resolved = await resolveDecisionSources(root);
  assert.equal(resolved.ok, false);
  assert.deepEqual(sourceIds(resolved), [PACKAGE_SOURCE_ID]);
  assert.match(resolved.problems.join('; '), /resolves outside the repository/);
});

test('a configured source path must be a directory when it exists', async (t) => {
  const root = await scratch(t);
  await put(root, 'docs/adr', 'not a directory\n');
  await manifest(root, { dir: 'docs/adr' });
  const resolved = await resolveDecisionSources(root);
  assert.equal(resolved.ok, false);
  assert.match(resolved.problems.join('; '), /must name a directory/);
});

test('custom profile and template files are contained and an index may be created later', async (t) => {
  const root = await scratch(t);
  await put(root, 'docs/adr/ADR-001-x.md', '# ADR-001 — X\n');
  await put(root, 'profiles/adr.json', '{"version":1}\n');
  await put(root, 'templates/adr.md', '# {{id}} — {{title}}\n');
  await manifest(root, {
    dir: 'docs/adr',
    profile: 'profiles/adr.json',
    template: 'templates/adr.md',
    index: 'docs/adr/index.md',
  });
  const resolved = await resolveDecisionSources(root);
  assert.equal(resolved.ok, true, resolved.problems.join('; '));
  assert.equal(resolved.sources[1].profilePath, join(root, 'profiles', 'adr.json'));
  assert.equal(resolved.sources[1].templatePath, join(root, 'templates', 'adr.md'));
  assert.equal(resolved.indexPath, join(root, 'docs', 'adr', 'index.md'));
});

test('missing custom profiles and templates are configuration errors', async (t) => {
  for (const key of ['profile', 'template']) {
    const root = await scratch(t);
    await manifest(root, { [key]: key === 'profile' ? 'profiles/missing.json' : 'templates/missing.md' });
    const resolved = await resolveDecisionSources(root);
    assert.equal(resolved.ok, false, key);
    assert.deepEqual(sourceIds(resolved), [PACKAGE_SOURCE_ID]);
    assert.match(resolved.problems.join('; '), new RegExp(`${key} could not be read`));
  }
});

test('profile, template and index symlinks cannot escape the repository', async (t) => {
  const cases = [
    ['profile', 'profiles/adr.json', '{"version":1}\n'],
    ['template', 'templates/adr.md', '# ADR\n'],
    ['index', 'docs/adr/index.md', '# Index\n'],
  ];
  for (const [key, relative, body] of cases) {
    const root = await scratch(t);
    const outside = await scratch(t);
    await put(outside, 'target', body);
    await mkdir(dirname(join(root, relative)), { recursive: true });
    await symlink(join(outside, 'target'), join(root, relative));
    await manifest(root, { [key]: relative });
    const resolved = await resolveDecisionSources(root);
    assert.equal(resolved.ok, false, key);
    assert.match(resolved.problems.join('; '), new RegExp(`${key} must stay inside`));
  }
});

test('two source ids cannot claim one canonical directory through an internal symlink', async (t) => {
  const root = await scratch(t);
  await mkdir(join(root, 'docs', 'real'), { recursive: true });
  await symlink(join(root, 'docs', 'real'), join(root, 'docs', 'alias'), 'dir');
  await manifest(root, {
    sources: [
      { id: 'repo', dir: 'docs/real' },
      { id: 'platform', dir: 'docs/alias' },
    ],
  });
  const resolved = await resolveDecisionSources(root);
  assert.equal(resolved.ok, false);
  assert.match(resolved.problems.join('; '), /already claimed by `repo`/);
});

test('malformed and future-version manifests fail closed for repository authority', async (t) => {
  const malformed = await scratch(t);
  await writeFile(join(malformed, 'simt.json'), '{ nope');
  const broken = await resolveDecisionSources(malformed);
  assert.equal(broken.ok, false);
  assert.deepEqual(sourceIds(broken), [PACKAGE_SOURCE_ID]);
  assert.match(broken.problems.join('; '), /^unparseable:/);

  const future = await scratch(t);
  await manifest(future, { dir: 'docs/adr' }, { version: 2 });
  const unsupported = await resolveDecisionSources(future);
  assert.equal(unsupported.ok, false);
  assert.deepEqual(sourceIds(unsupported), [PACKAGE_SOURCE_ID]);
  assert.match(unsupported.problems.join('; '), /unsupported manifest version 2/);
});

test('the package checkout is not also loaded as a duplicate repository source', async () => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  const resolved = await resolveDecisionSources(root);
  assert.equal(resolved.ok, true, resolved.problems.join('; '));

  // The baseline ships once. A source this checkout declares may add its own records, but
  // it may not name the package's directory: the same record would then arrive under two
  // keys, and a ruling would have two authorities.
  const baseline = resolved.sources.filter((source) => source.kind === 'package');
  assert.equal(baseline.length, 1);
  assert.equal(baseline[0].id, PACKAGE_SOURCE_ID);
  for (const source of resolved.sources.filter((item) => item.kind === 'repository')) {
    assert.notEqual(await realpath(source.path), await realpath(baseline[0].path), `${source.id} declares the package baseline a second time`);
  }
  assert.equal(new Set(sourceIds(resolved)).size, resolved.sources.length, 'a source id is claimed twice');

  // This repository reads its own dev decisions as a declared repository source, so the
  // legacy single-source readers answer from it rather than from the shipped baseline.
  const declared = (await loadManifest(root)).manifest.decisions.sources;
  assert.deepEqual(resolved.sources.filter((source) => source.kind === 'repository').map((source) => source.dir), declared.map((source) => source.dir));
  assert.equal(await decisionsDir(root), declared[0].dir);
  assert.equal(await decisionsCutoff(root), declared[0].historicalCutoff);
});
