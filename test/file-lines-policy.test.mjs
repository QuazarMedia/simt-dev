import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { initCommand } from '../src/commands/init.mjs';
import { FILE_LINES_DEFAULTS, fileLinesProblem, readFileLinesPolicy, unusedExcludes } from '../src/limits/file-lines.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';
import { buildManifest } from '../src/projection/manifest.mjs';
import { tempDir } from './fixture.mjs';

const policyOf = (block) => readFileLinesPolicy({ limits: { fileLines: block } });

test('one module holds the numbers, and a manifest that names none gets them', () => {
  assert.deepEqual({ ...FILE_LINES_DEFAULTS }, { warn: 800, error: 1000 });
  for (const manifest of [null, {}, { limits: {} }, { limits: { fileLines: {} } }]) {
    const policy = readFileLinesPolicy(manifest);
    assert.equal(policy.warn, 800);
    assert.equal(policy.error, 1000);
  }
});

test('a tier is crossed by exceeding it, in the check and in the hook alike', () => {
  const policy = policyOf({ warn: 400, error: 600 });
  assert.equal(policy.verdict(400), null);
  assert.equal(policy.verdict(401), 'warn');
  assert.equal(policy.verdict(600), 'warn');
  assert.equal(policy.verdict(601), 'error');
});

test('a block may name one tier or none, and the other is the default', () => {
  assert.equal(fileLinesProblem({ exclude: ['gen'] }), null);
  assert.equal(fileLinesProblem({ warn: 400 }), null);
  assert.equal(fileLinesProblem({ excludeTextFiles: true }), null);
  assert.equal(policyOf({ warn: 400 }).error, 1000);
  assert.equal(policyOf({ exclude: ['gen'] }).warn, 800);
});

test('the pair that results must be ordered, whichever tier was named', () => {
  assert.equal(fileLinesProblem({ warn: 400, error: 100 }), 'limits.fileLines must be {warn, error} with error >= warn');
  assert.match(fileLinesProblem({ warn: 1200 }), /warn is 1200, above the default ceiling of 1000; name limits\.fileLines\.error/);
  assert.match(fileLinesProblem({ error: 600 }), /error is 600, below the default review trigger of 800; name limits\.fileLines\.warn/);
  assert.equal(fileLinesProblem({ warn: 600, error: 600 }), null);
});

test('a misspelt nested key is named, not ignored', () => {
  assert.match(fileLinesProblem({ excludeTextFile: true }), /limits\.fileLines\.excludeTextFile is not a key/);
  assert.match(fileLinesProblem({ excludeTextFile: true }), /warn, error, excludeTextFiles, exclude/);
});

test('every value is the type its key reads', () => {
  assert.match(fileLinesProblem(5), /must be an object/);
  assert.match(fileLinesProblem({ warn: '400' }), /limits\.fileLines\.warn must be a positive integer/);
  assert.match(fileLinesProblem({ error: 0 }), /limits\.fileLines\.error must be a positive integer/);
  assert.match(fileLinesProblem({ exclude: 'gen' }), /limits\.fileLines\.exclude must be a list of paths/);
  assert.match(fileLinesProblem({ exclude: ['gen', ''] }), /limits\.fileLines\.exclude must be a list of paths/);
  assert.match(fileLinesProblem({ excludeTextFiles: 'yes' }), /limits\.fileLines\.excludeTextFiles must be true or false/);
});

test('an unreadable block falls back to the defaults and never inverts the pair', () => {
  assert.equal(readFileLinesPolicy({ limits: { fileLines: 'big' } }).error, 1000);
  const inverted = policyOf({ warn: 900, error: 500 });
  assert.ok(inverted.warn <= inverted.error);
  assert.deepEqual(policyOf({ exclude: 'gen' }).exclude, []);
});

test('an exemption is a path prefix, a text extension or a generated file', () => {
  const policy = policyOf({ exclude: ['gen', './vendor/', 'one.json'], excludeTextFiles: true });
  for (const path of ['gen', 'gen/a.js', 'vendor/x/y.js', 'one.json', 'packages/x/node_modules/dep/i.js']) {
    assert.equal(policy.exempt(path), true, path);
  }
  for (const path of ['generated/a.js', 'vendor.js', 'one.json.bak', 'src/a.js', 'docs/example.py']) {
    assert.equal(policy.exempt(path), false, path);
  }
  assert.equal(policy.exempt('README.md'), true);
  assert.equal(policy.exempt('docs/guide.rst'), true);
  assert.equal(policy.exempt('src/a.js', { generated: true }), true);
  assert.equal(policy.exempt('src/a.js', { generated: false }), false);
  assert.equal(policyOf({}).exempt('README.md'), false);
});

test('an exclude entry that matches no path is named', () => {
  const policy = policyOf({ exclude: ['gen', './src/', 'gen/**', '/lib', 'missing.json'] });
  const paths = ['gen/a.js', 'src/b.js', 'lib/c.js', 'package.json'];
  assert.deepEqual(unusedExcludes(policy, paths), ['gen/**', '/lib', 'missing.json']);
  assert.deepEqual(unusedExcludes(policyOf({}), paths), []);
});

test('init writes the module\'s defaults, not a second copy of them', () => {
  const { limits } = buildManifest({ root: '/x/y', stack: ['node'] });
  assert.deepEqual(limits.fileLines, { ...FILE_LINES_DEFAULTS });
});

test('init keeps a partial block, and its plan names the numbers that will apply', async () => {
  const root = await tempDir('simt-file-lines-');
  await writeFile(join(root, 'monkey.jungle'), '');
  await writeFile(join(root, MANIFEST_FILE), `${JSON.stringify({ id: 'partial', limits: { fileLines: { exclude: ['gen'] } } }, null, 2)}\n`);
  const out = [];
  const real = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk) => { out.push(String(chunk)); return true; };
  let code;
  try {
    code = await initCommand([], { root, yes: false });
  } finally {
    process.stdout.write = real;
  }
  const text = out.join('');
  assert.equal(code, 0, text);
  assert.match(text, /fileLines=800\/1000/);
  assert.doesNotMatch(text, /undefined/);
});
