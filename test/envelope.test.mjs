// The envelope's one exit no command sweep reaches: a document replaced by its MAX_BYTES
// error. That every document names its command path and agrees with its exit code is held
// over every JSON command at once, in `jsoncontract.test.mjs`.

import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const repo = fileURLToPath(new URL('..', import.meta.url));
const bin = fileURLToPath(new URL('../bin/simt.mjs', import.meta.url));

const run = async (args) => {
  const result = await promisify(execFile)(process.execPath, [bin, ...args], { cwd: repo }).catch((error) => error);
  return { doc: JSON.parse(result.stdout), code: result.code ?? 0 };
};

test('a document that could not fit its ceiling exits non-zero (A14)', async () => {
  // The handler returns EXIT.OK because writing the document is what it did; the document
  // says the answer was replaced by a MAX_BYTES envelope. A process that exits 0 here
  // tells a script the command succeeded while its own output says it did not.
  const { doc, code } = await run(['why', 'src/name.mjs', '--json', '--max-bytes', '120']);
  assert.equal(doc.ok, false);
  assert.equal(doc.error.code, 'MAX_BYTES');
  assert.notEqual(code, 0, 'the process said success for a document that says failure');
  assert.equal(doc.exitCode, code);
  assert.equal(doc.command, 'why', 'the MAX_BYTES envelope dropped the command path it replaced');
});
