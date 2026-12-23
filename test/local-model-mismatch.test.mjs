// A server that answers under another model name is reported by both commands that ask it
// for vectors, and never refused.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { EMBED_BATCH_SIZE } from '../src/index/encoder.mjs';
import { git } from './fixture.mjs';

const BIN = fileURLToPath(new URL('../bin/simt.mjs', import.meta.url));
const exec = promisify(execFile);
const CONFIGURED = 'configured-embed';

const runCli = (args) => exec(process.execPath, [BIN, ...args], {
  env: { ...process.env, NO_COLOR: '1', SIMT_DEV_WORKSPACE: 'off' },
});

/** A repository larger than one batch, pointed at a server answering as `answers`. */
async function repoAnswering(t, answers) {
  let embeddingRequests = 0;
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body = { data: [{ id: CONFIGURED }] };
    if (req.url === '/v1/embeddings') {
      embeddingRequests += 1;
      const data = [JSON.parse(raw).input].flat().map((_, index) => ({ index, embedding: [1, 0, 0, 1] }));
      body = { data, model: answers };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise((done) => server.close(done)));

  const root = await mkdtemp(join(tmpdir(), 'simt-model-mismatch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const url = `http://127.0.0.1:${server.address().port}/v1`;
  await writeFile(join(root, 'simt.json'), JSON.stringify({ id: 'stub-repo', local: { embed: { url, model: CONFIGURED } } }));
  for (let i = 0; i <= EMBED_BATCH_SIZE; i += 1) {
    await writeFile(join(root, `file-${i}.mjs`), `export const value${i} = ${i};\n`);
  }
  await git(['init', '-q'], { cwd: root });
  await git(['add', '.'], { cwd: root });
  await git(['commit', '-qm', 'files'], { cwd: root });
  return { root, requests: () => embeddingRequests };
}

const COMMANDS = [['local', 'doctor'], ['index', '--embed']];
const occurrences = (text, part) => text.split(part).length - 1;

test('another model name is warned about once per run, in text and JSON', async (t) => {
  for (const command of COMMANDS) {
    for (const json of [false, true]) {
      const { root, requests } = await repoAnswering(t, 'substituted-embed');
      // A resolved run is exit status 0: the warning refuses nothing.
      const { stdout, stderr } = await runCli([...command, '--root', root, ...(json ? ['--json'] : [])]);
      const said = json ? JSON.parse(stdout).notices.join('\n') : stderr;
      const label = `${command.join(' ')}${json ? ' --json' : ''}`;
      assert.equal(occurrences(said, '"substituted-embed"'), 1, `${label}: ${said}`);
      assert.equal(occurrences(said, `"${CONFIGURED}"`), 1, `${label}: ${said}`);
      if (command[0] === 'index') assert.ok(requests() > 1, 'the build must span more than one batch');
    }
  }
});

test('the configured name, or no name, produces no warning', async (t) => {
  for (const answers of [CONFIGURED, undefined]) {
    for (const command of COMMANDS) {
      const { root, requests } = await repoAnswering(t, answers);
      const { stdout, stderr } = await runCli([...command, '--root', root, '--json']);
      assert.ok(requests() > 0, 'the server must have been asked for vectors');
      assert.equal(JSON.parse(stdout).notices, undefined, `${command.join(' ')} answering ${answers}`);
      assert.doesNotMatch(stderr, /answered with model/);
    }
  }
});
