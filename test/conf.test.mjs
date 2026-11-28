import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { ensureGit, simt, tempDir } from './fixture.mjs';
import { SPEC } from '../src/commands/spec.mjs';
import { DEFAULT_MAX_RECORD_BYTES, PACKAGE_SOURCE_ID } from '../src/decisions/config.mjs';

const ENV = { SIMT_DEV_WORKSPACE: 'off' };
const MANIFEST = 'simt.json';
const LEGACY = 'simt-dev.json';

async function put(root, path, body) {
  const target = join(root, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, body);
}

async function repo(t, manifest) {
  const root = await tempDir('simt-conf-');
  await put(root, 'README.md', '# fixture\n');
  if (manifest !== undefined) await put(root, MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  await ensureGit(root);
  return root;
}

function json(result) {
  assert.equal(result.stderr, '', result.stderr);
  return JSON.parse(result.stdout);
}

async function absent(path) {
  await assert.rejects(stat(path), { code: 'ENOENT' });
}

test('conf show reports defaults, detection, declared origins and resolved source facts', async (t) => {
  const root = await repo(t);
  let result = await simt(['conf', 'show', 'decisions.dir', '--root', root, '--json'], { env: ENV });
  let payload = json(result);
  assert.equal(payload.value, 'docs/decisions');
  assert.equal(payload.origin, 'default');
  assert.deepEqual(payload.resolved.sources.map((source) => source.id), [PACKAGE_SOURCE_ID, 'repo']);
  assert.equal(payload.resolved.maxRecordBytes, DEFAULT_MAX_RECORD_BYTES);

  await mkdir(join(root, 'docs', 'adr'), { recursive: true });
  result = await simt(['conf', 'show', 'decisions.dir', '--root', root, '--json'], { env: ENV });
  payload = json(result);
  assert.equal(payload.value, 'docs/adr');
  assert.equal(payload.origin, 'detected');

  const decisions = {
    dir: 'notes/adr',
    sourceId: 'platform',
    profile: 'numbered',
    template: null,
    index: null,
    historicalCutoff: 12,
    maxRecordBytes: 1024,
  };
  await put(root, MANIFEST, `${JSON.stringify({ decisions }, null, 2)}\n`);
  result = await simt(['conf', 'show', 'decisions', '--root', root, '--json'], { env: ENV });
  payload = json(result);
  assert.equal(payload.origin, 'manifest');
  assert.deepEqual(payload.value, decisions);
  assert.equal(payload.resolved.sources[1].id, 'platform');
  assert.equal(payload.resolved.index, null);

  result = await simt(['conf', 'show', 'decisions.template', '--root', root, '--json'], { env: ENV });
  assert.deepEqual({ value: json(result).value, origin: json(result).origin }, { value: null, origin: 'manifest' });
  result = await simt(['conf', 'lint', '--root', root, '--json'], { env: ENV });
  assert.equal(json(result).ok, true);
});

test('conf show distinguishes an explicit registry from shorthand and supports package-only mode', async (t) => {
  const root = await repo(t, {
    decisions: {
      sources: [{ id: 'platform', dir: 'docs/platform-adr', profile: 'numbered' }],
      index: null,
    },
  });
  let result = await simt(['conf', 'show', 'decisions.sources', '--root', root, '--json'], { env: ENV });
  let payload = json(result);
  assert.equal(payload.origin, 'manifest');
  assert.deepEqual(payload.value, [{ id: 'platform', dir: 'docs/platform-adr', profile: 'numbered' }]);
  assert.deepEqual(payload.resolved.sources.map((source) => source.id), [PACKAGE_SOURCE_ID, 'platform']);

  result = await simt(['conf', 'show', 'decisions.dir', '--root', root, '--json'], { env: ENV });
  assert.deepEqual({ value: json(result).value, origin: json(result).origin }, { value: null, origin: 'registry' });

  await put(root, MANIFEST, `${JSON.stringify({ decisions: { sources: [] } }, null, 2)}\n`);
  result = await simt(['conf', 'show', 'decisions', '--root', root, '--json'], { env: ENV });
  payload = json(result);
  assert.deepEqual(payload.resolved.sources.map((source) => source.id), [PACKAGE_SOURCE_ID]);
});

test('conf set previews, applies idempotently, journals the manifest and undo restores it', async (t) => {
  const root = await repo(t);
  const preview = await simt(['conf', 'set', 'decisions.dir', 'docs/adr', '--root', root, '--diff'], { env: ENV });
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /would write one setting/);
  assert.match(preview.stdout, /diff --git a\/simt\.json b\/simt\.json/);
  await absent(join(root, MANIFEST));
  await absent(join(root, '.gitignore'));
  await absent(join(root, '.simt'));

  const rehearsal = await simt(['conf', 'set', 'decisions.dir', 'docs/adr', '--root', root, '--yes', '--dry-run', '--json'], { env: ENV });
  assert.equal(json(rehearsal).dryRun, true);
  await absent(join(root, MANIFEST));
  await absent(join(root, '.gitignore'));
  await absent(join(root, '.simt'));

  const applied = await simt(['conf', 'set', 'decisions.dir', 'docs/adr', '--root', root, '--yes', '--diff', '--json'], { env: ENV });
  const payload = json(applied);
  assert.equal(payload.changed, true);
  assert.equal(payload.written, true);
  assert.equal(payload.dryRun, false);
  assert.ok(payload.set !== null);
  assert.match(payload.diff, /diff --git a\/simt\.json/);
  assert.deepEqual(JSON.parse(await readFile(join(root, MANIFEST), 'utf8')), { decisions: { dir: 'docs/adr' } });
  assert.match(await readFile(join(root, '.gitignore'), 'utf8'), /\.simt\/local\//);

  const before = await readFile(join(root, MANIFEST), 'utf8');
  const again = await simt(['conf', 'set', 'decisions.dir', 'docs/adr', '--root', root, '--yes', '--json'], { env: ENV });
  const unchanged = json(again);
  assert.equal(unchanged.action, 'unchanged');
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.written, false);
  assert.equal(unchanged.set, null);
  assert.equal(await readFile(join(root, MANIFEST), 'utf8'), before);

  const undone = await simt(['undo', '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(undone.code, 0, undone.stderr);
  assert.ok(json(undone).restored.includes(MANIFEST));
  assert.ok(json(undone).restored.includes('.gitignore'));
  await absent(join(root, MANIFEST));
  await absent(join(root, '.gitignore'));
});

test('conf unset removes only the requested field and is idempotent', async (t) => {
  const root = await repo(t, {
    id: 'fixture',
    decisions: { dir: 'docs/adr', template: 'templates/adr.md', index: null },
  });
  await put(root, 'templates/adr.md', '# ADR\n');
  const before = JSON.parse(await readFile(join(root, MANIFEST), 'utf8'));
  const preview = await simt(['conf', 'unset', 'decisions.template', '--root', root, '--diff'], { env: ENV });
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /-\s+"template"/u);
  assert.deepEqual(JSON.parse(await readFile(join(root, MANIFEST), 'utf8')), before);

  const applied = await simt(['conf', 'unset', 'decisions.template', '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(json(applied).changed, true);
  assert.deepEqual(JSON.parse(await readFile(join(root, MANIFEST), 'utf8')), {
    id: 'fixture',
    decisions: { dir: 'docs/adr', index: null },
  });

  const again = await simt(['conf', 'unset', 'decisions.template', '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(json(again).changed, false);
  const shown = await simt(['conf', 'show', 'decisions.template', '--root', root, '--json'], { env: ENV });
  assert.deepEqual({ value: json(shown).value, origin: json(shown).origin }, { value: null, origin: 'default' });

  const whole = await simt(['conf', 'unset', 'decisions', '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(json(whole).changed, true);
  assert.deepEqual(JSON.parse(await readFile(join(root, MANIFEST), 'utf8')), { id: 'fixture' });
});

test('conf set parses structured registries and refuses shorthand conflicts without writing', async (t) => {
  const root = await repo(t);
  const sources = [{ id: 'platform', dir: 'docs/platform-adr', profile: 'numbered' }];
  const applied = await simt(['conf', 'set', 'decisions.sources', JSON.stringify(sources), '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(json(applied).changed, true);
  assert.deepEqual(JSON.parse(await readFile(join(root, MANIFEST), 'utf8')), { decisions: { sources } });

  const before = await readFile(join(root, MANIFEST), 'utf8');
  const conflict = await simt(['conf', 'set', 'decisions.dir', 'docs/adr', '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(conflict.code, 3);
  assert.match(JSON.parse(conflict.stdout).error, /cannot be combined/);
  assert.equal(await readFile(join(root, MANIFEST), 'utf8'), before);

  const removed = await simt(['conf', 'unset', 'decisions.sources', '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(json(removed).changed, true);
  assert.deepEqual(JSON.parse(await readFile(join(root, MANIFEST), 'utf8')), { decisions: {} });

  const packageOnly = await simt(['conf', 'set', 'decisions.sources', '[]', '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(json(packageOnly).changed, true);
  const shown = await simt(['conf', 'show', 'decisions', '--root', root, '--json'], { env: ENV });
  assert.deepEqual(json(shown).resolved.sources.map((source) => source.id), [PACKAGE_SOURCE_ID]);
});

test('conf set accepts contained custom profile and template files and nullable settings', async (t) => {
  const root = await repo(t);
  await put(root, 'profiles/adr.json', '{"version":1}\n');
  await put(root, 'templates/adr.md', '# ADR\n');
  const decisions = {
    dir: 'docs/adr',
    profile: 'profiles/adr.json',
    template: 'templates/adr.md',
    index: null,
    maxRecordBytes: 4096,
  };
  const applied = await simt(['conf', 'set', 'decisions', JSON.stringify(decisions), '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(json(applied).changed, true);
  assert.deepEqual(JSON.parse(await readFile(join(root, MANIFEST), 'utf8')), { decisions });
  const lint = await simt(['conf', 'lint', '--root', root, '--json'], { env: ENV });
  assert.equal(json(lint).ok, true);

  const nullable = await simt(['conf', 'set', 'decisions.template', 'null', '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(json(nullable).changed, true);
  assert.equal(JSON.parse(await readFile(join(root, MANIFEST), 'utf8')).decisions.template, null);
});

test('conf rejects unknown keys, malformed values and invalid proposed sources before any write', async (t) => {
  const cases = [
    { args: ['decisions.nope', 'x'], code: 2, match: /unknown configuration key/ },
    { args: ['decisions.sources', '['], code: 2, match: /must be JSON/ },
    { args: ['decisions', '[]'], code: 3, match: /decisions must be an object/ },
    { args: ['decisions.sourceId', 'simt'], code: 3, match: /reserved for the package baseline/ },
    { args: ['decisions.dir', '../outside'], code: 3, match: /must not contain a "\.\." segment/ },
    { args: ['decisions.profile', 'profiles/missing.json'], code: 3, match: /profile could not be read/ },
    { args: ['decisions.template', 'templates/missing.md'], code: 3, match: /template could not be read/ },
    { args: ['decisions.maxRecordBytes', '1023'], code: 3, match: /integer from 1024 to 1048576/ },
  ];
  for (const entry of cases) {
    const root = await repo(t);
    const result = await simt(['conf', 'set', ...entry.args, '--root', root, '--yes', '--json'], { env: ENV });
    assert.equal(result.code, entry.code, `${entry.args.join(' ')}: ${result.stdout} ${result.stderr}`);
    assert.match(JSON.parse(result.stdout).error, entry.match);
    await absent(join(root, MANIFEST));
    await absent(join(root, '.gitignore'));
    await absent(join(root, '.simt'));
  }
});

test('conf refuses malformed and unsupported manifests without replacing their bytes', async (t) => {
  for (const body of ['{', '{"version":99,"decisions":{"dir":"docs/adr"}}\n']) {
    const root = await repo(t);
    await put(root, MANIFEST, body);
    const result = await simt(['conf', 'set', 'decisions.dir', 'notes/adr', '--root', root, '--yes', '--json'], { env: ENV });
    assert.equal(result.code, 3);
    assert.equal(await readFile(join(root, MANIFEST), 'utf8'), body);
    await absent(join(root, '.gitignore'));
    await absent(join(root, '.simt'));
  }
});

test('conf lint and show return structured configuration problems', async (t) => {
  const root = await repo(t, { decisions: { sourceId: 'simt' } });
  for (const command of [['conf', 'lint'], ['conf', 'show', 'decisions.dir']]) {
    const result = await simt([...command, '--root', root, '--json'], { env: ENV });
    assert.equal(result.code, 3);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.ok, false);
    assert.ok(payload.problems.some((problem) => /reserved for the package baseline/.test(problem)));
  }
});

test('conf migrates a legacy manifest through the journal and undo restores both names', async (t) => {
  const root = await tempDir('simt-conf-legacy-');
  await put(root, 'README.md', '# fixture\n');
  const original = '{"id":"fixture","decisions":{"dir":"docs/adr"}}\n';
  await put(root, LEGACY, original);
  await ensureGit(root);

  const preview = await simt(['conf', 'set', 'decisions.dir', 'notes/adr', '--root', root, '--diff'], { env: ENV });
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /diff --git a\/simt-dev\.json b\/simt-dev\.json/);
  assert.match(preview.stdout, /diff --git a\/simt\.json b\/simt\.json/);
  assert.equal(await readFile(join(root, LEGACY), 'utf8'), original);
  await absent(join(root, MANIFEST));

  const applied = await simt(['conf', 'set', 'decisions.dir', 'notes/adr', '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(json(applied).retired, LEGACY);
  await absent(join(root, LEGACY));
  assert.equal(JSON.parse(await readFile(join(root, MANIFEST), 'utf8')).decisions.dir, 'notes/adr');

  const undone = await simt(['undo', '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(undone.code, 0, undone.stderr);
  await absent(join(root, MANIFEST));
  assert.equal(await readFile(join(root, LEGACY), 'utf8'), original);
});

test('conf is discoverable, defaults to show and exposes no MCP writer', async (t) => {
  const root = await repo(t);
  const bare = await simt(['conf', '--root', root, '--json'], { env: ENV });
  assert.equal(json(bare).command, 'conf show');
  assert.equal(json(bare).key, 'decisions');

  const all = await simt(['help', '--all'], { env: ENV });
  assert.equal(all.code, 0, all.stderr);
  for (const path of ['conf show', 'conf set', 'conf unset', 'conf lint']) assert.ok(all.stdout.includes(`simt ${path}`));
  const completions = await simt(['completions', 'zsh'], { env: ENV });
  assert.equal(completions.code, 0, completions.stderr);
  assert.match(completions.stdout, /conf/);
  assert.ok(SPEC.filter((row) => row.path.startsWith('conf ')).every((row) => row.mcp === undefined));
  assert.deepEqual(SPEC.filter((row) => row.path.startsWith('conf ') && row.writes !== undefined).map((row) => row.path), ['conf set', 'conf unset']);
});

test('conf validates command arity before touching the repository', async (t) => {
  const root = await repo(t);
  const cases = [
    ['conf', 'show', 'decisions', 'extra'],
    ['conf', 'set', 'decisions.dir'],
    ['conf', 'unset'],
    ['conf', 'lint', 'extra'],
  ];
  for (const args of cases) {
    const result = await simt([...args, '--root', root, '--json'], { env: ENV });
    assert.equal(result.code, 2, `${args.join(' ')}: ${result.stdout}`);
  }
  assert.deepEqual((await readdir(root)).sort(), ['.git', 'README.md'].sort());
});
