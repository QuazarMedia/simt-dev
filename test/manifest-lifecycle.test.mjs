import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ensureGit, simt, tempDir } from './fixture.mjs';
import { LIFECYCLE_EVENTS } from '../src/hooks/lifecycle-events.mjs';
import { KEYS, manifestProblems } from '../src/manifest/schema.mjs';
import { lifecycleHookProblems } from '../src/manifest/lifecycle.mjs';

const ENV = { SIMT_DEV_WORKSPACE: 'off' };

const declare = (key, names, commands = {}) => ({ gates: { [key]: names, commands } });

test('every lifecycle event has a gates key in the table, owned by the repository', () => {
  for (const row of LIFECYCLE_EVENTS) {
    const entry = KEYS.find((candidate) => candidate.key === `gates.${row.key}`);
    assert.ok(entry, `gates.${row.key} is missing from the key table`);
    assert.equal(entry.owner, 'repo');
  }
});

test('a valid lifecycle declaration has no problem', () => {
  const manifest = declare('postSliceStart', ['install'], { install: 'npm ci' });
  assert.deepEqual(manifestProblems(manifest), []);
  assert.deepEqual(lifecycleHookProblems(manifest), []);
});

test('a command may use a placeholder its event provides', () => {
  assert.deepEqual(manifestProblems(declare('preSliceStart', ['tag'], { tag: 'node x.mjs {slice.id}' })), []);
});

test('a misspelled gate name is named with its key and the fix', () => {
  const problems = manifestProblems(declare('postSliceStart', ['instal'], { install: 'npm ci' }));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /gates\.postSliceStart names "instal"/);
  assert.match(problems[0], /gates\.commands\.instal/);
});

test('a placeholder the event does not define names both the placeholder and the event', () => {
  const problems = manifestProblems(declare('preSliceStart', ['stamp'], { stamp: 'node x.mjs {plan.path}' }));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /\{plan\.path\}/);
  assert.match(problems[0], /pre-slice-start/);
});

test('a placeholder command with a shell operator is refused', () => {
  const problems = manifestProblems(declare('preSliceStart', ['both'], { both: 'node x.mjs {slice.id} && echo hi' }));
  assert.equal(problems.length, 1);
  assert.match(problems[0], /gates\.preSliceStart names "both"/);
  assert.match(problems[0], /shell operator/);
});

test('a command without placeholders may use a shell operator', () => {
  assert.deepEqual(manifestProblems(declare('preSliceStart', ['both'], { both: 'echo a && echo b' })), []);
});

test('gates that need staged files cannot run on a lifecycle event', () => {
  const central = manifestProblems(declare('prePlanNew', ['format']));
  assert.equal(central.length, 1);
  assert.match(central[0], /gates\.prePlanNew names "format".*staged files/);

  const builtin = lifecycleHookProblems(declare('prePlanNew', ['secrets']));
  assert.equal(builtin.length, 1);

  const flagged = manifestProblems(declare('prePlanNew', ['fmt'], { fmt: { cmd: 'prettier --write', staged: true } }));
  assert.equal(flagged.length, 1);
  assert.match(flagged[0], /staged files/);

  const files = manifestProblems(declare('prePlanNew', ['fmt'], { fmt: 'prettier --check {files}' }));
  assert.equal(files.length, 1);
  assert.match(files[0], /staged files/);
});

test('a lifecycle key that is not a list of names is refused', () => {
  assert.deepEqual(manifestProblems({ gates: { postSliceFinish: 'lint' } }), ['gates.postSliceFinish must be a list of gate names']);
  assert.deepEqual(manifestProblems({ gates: { postSliceFinish: [''] } }), ['gates.postSliceFinish must be a list of gate names']);
  assert.deepEqual(lifecycleHookProblems({ gates: { postSliceFinish: 'lint' } }), []);
});

test('conf set writes a lifecycle key through the table and undo restores the manifest', async () => {
  const root = await tempDir('simt-lifecycle-conf-');
  await writeFile(join(root, 'README.md'), '# fixture\n');
  await ensureGit(root);
  const path = join(root, 'simt.json');

  const set = await simt(['conf', 'set', 'gates.preSliceStart', '["lint"]', '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(set.code, 0, set.stderr);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { gates: { preSliceStart: ['lint'] } });

  const shown = await simt(['conf', 'show', 'gates.preSliceStart', '--root', root, '--json'], { env: ENV });
  assert.deepEqual(JSON.parse(shown.stdout).value, ['lint']);

  const undone = await simt(['undo', '--root', root, '--yes', '--json'], { env: ENV });
  assert.equal(undone.code, 0, undone.stderr);
  await assert.rejects(readFile(path, 'utf8'), { code: 'ENOENT' });

  const bad = await simt(['conf', 'set', 'gates.preSliceStart', '"lint"', '--root', root, '--yes', '--json'], { env: ENV });
  assert.notEqual(bad.code, 0);

  await writeFile(path, JSON.stringify({ gates: { preSliceStart: ['nope'] } }));
  const lint = await simt(['conf', 'lint', '--root', root, '--json'], { env: ENV });
  assert.notEqual(lint.code, 0);
  assert.match(JSON.parse(lint.stdout).problems.join('\n'), /gates\.preSliceStart names "nope"/);
});
