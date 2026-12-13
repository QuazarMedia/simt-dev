// A registry that is not shaped like one is a registry error, never a crash.
//
// Four inputs reached `registry.skills.length` in text mode and answered "Cannot read
// properties of undefined", exit 1, with the remedy `run: simt --help`; `--json` answered
// exit 4 for three of them and crashed on `null`. The command's exit table says a bad
// registry is exit 4, and the reader's fix is in the message, so the message has to name
// the field that is wrong.

import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { loadRegistry } from '../src/graph/load.mjs';
import { simt, tempDir } from './fixture.mjs';

const ENV = { NO_COLOR: '1', SIMT_DEV_WORKSPACE: 'off' };

async function registryFile(text) {
  const dir = await tempDir('simt-graph-shape-');
  const file = join(dir, 'registry.json');
  await writeFile(file, text);
  return file;
}

const MALFORMED = [
  ['an empty object', '{}', [/skills/, /capabilities/]],
  ['an array', '[]', [/registry/, /array/]],
  ['a lone version', '{"version":2}', [/skills/, /capabilities/]],
  ['null', 'null', [/registry/, /null/]],
  ['a string', '"registry"', [/registry/, /string/]],
  ['skills that is not an array', '{"version":1,"capabilities":[],"skills":{}}', [/skills/, /array/]],
  ['a skill that is not an object', '{"version":1,"capabilities":[],"skills":["cloudflare"]}', [/skills\[0\]/, /object/]],
  ['a capability that is null', '{"version":1,"capabilities":[null],"skills":[]}', [/capabilities\[0\]/, /object/]],
  [
    'a source that is not an object',
    '{"version":1,"capabilities":[],"skills":[{"name":"a","sources":["x/y"]}]}',
    [/skills\[0\]/, /sources\[0\]/, /object/],
  ],
  [
    'a list field that is a number',
    '{"version":1,"capabilities":[],"skills":[{"name":"a","stack":5}]}',
    [/skills\[0\]/, /stack/, /array/],
  ],
];

for (const [label, text, fields] of MALFORMED) {
  test(`graph lint: ${label} is a registry error naming the field, in text`, async () => {
    const { code, stdout, stderr } = await simt(['graph', 'lint', await registryFile(text)], { env: ENV });
    assert.equal(code, 4, `${stdout}${stderr}`);
    assert.doesNotMatch(`${stdout}${stderr}`, /Cannot read properties|TypeError/);
    for (const field of fields) assert.match(stderr, field, `the message does not name ${field}: ${stderr}`);
    assert.doesNotMatch(stderr, /REMEDY run: simt --help/, 'a registry error must not send the reader to --help');
  });

  test(`graph lint: ${label} is a registry error naming the field, in JSON`, async () => {
    const { code, stdout } = await simt(['graph', 'lint', '--json', await registryFile(text)], { env: ENV });
    assert.equal(code, 4, stdout);
    const payload = JSON.parse(stdout);
    assert.equal(payload.ok, false);
    for (const field of fields) {
      assert.ok(payload.errors.some((e) => field.test(e)), `no error names ${field}: ${payload.errors.join(' | ')}`);
    }
  });

  test(`loadRegistry: ${label} returns no registry for a caller to dereference`, async () => {
    const loaded = await loadRegistry(await registryFile(text));
    assert.equal(loaded.ok, false);
    assert.equal(loaded.registry, null);
    assert.ok(loaded.errors.length > 0);
  });
}

test('graph lint: an empty skills list is still the structural error it was', async () => {
  // The shape check asks for arrays of objects, not for a non-empty catalogue: emptiness
  // is `lintRegistry`'s finding and keeps its message.
  const { code, stdout } = await simt(
    ['graph', 'lint', '--json', await registryFile('{"version":1,"capabilities":[],"skills":[]}')],
    { env: ENV },
  );
  assert.equal(code, 4, stdout);
  const payload = JSON.parse(stdout);
  assert.ok(payload.errors.includes('skills: missing or empty'), payload.errors.join(' | '));
});
