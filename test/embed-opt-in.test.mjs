// `local.embed.use`: one manifest key asks every ranking surface for embeddings (ADR-341).

import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';

import { deliverPrompt } from '../src/agenthooks/prompt.mjs';
import { adapter } from '../src/agenthooks/render.mjs';
import { assembleBrief } from '../src/brief/assemble.mjs';
import { briefCommand } from '../src/commands/brief.mjs';
import { confSetCommand } from '../src/commands/conf.mjs';
import { mapCommand } from '../src/commands/map.mjs';
import { setBuiltinAdapterLoader } from '../src/index/embed-builtin.mjs';
import { requestEmbeddings } from '../src/index/embed-request.mjs';
import { reindex } from '../src/index/store.mjs';
import { parseLocalConfig } from '../src/local/config.mjs';
import { TOOLS } from '../src/mcp/tools.mjs';
import { clearWarnings } from '../src/output/index.mjs';
import { briefMatchesOptIn, writeCachedBrief } from '../src/plan/brief.mjs';
import { capture, ensureGit, git, tempDir } from './fixture.mjs';

// The stub's one notion of meaning: these two phrasings share no word and embed alike.
const PROMPT = 'staff keep getting logged out before lunch';
const SUBJECT = 'expire sessions too early';
const TARGET = 'src/ttl.mjs';
const NOT_USED = /embeddings not used: /g;

let root;
let server;
let url;
let requests = [];
let stall = false;

async function commit(files, message) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', message], { cwd: root });
}

const manifest = (embed) => writeFile(join(root, 'simt.json'), JSON.stringify({ brief: {}, local: { embed } }));
const served = (extra = {}) => manifest({ url, model: 'stub', ...extra });
const optedIn = () => served({ use: true });
const builtin = () => manifest({ mode: 'builtin', model: 'stub', use: true });

const source = (path) => path.startsWith('src/');
const filePaths = (lines) => lines.map((line) => line.trim().split(' ', 1)[0]).filter(source);

/** Each surface's file order, and everything it said, for one prompt. */
async function surfaces(task = PROMPT) {
  clearWarnings();
  const map = await capture(() => mapCommand([], { root, task, json: true }));
  clearWarnings();
  const brief = await capture(() => briefCommand([task], { root, json: true }));
  let mcp;
  await capture(async () => { mcp = await TOOLS.find(({ name }) => name === 'brief').run({ root, task }); });
  const hook = await capture(() => deliverPrompt(adapter('claude'), { prompt: task, cwd: root }));
  const packet = hook.code.json.hookSpecificOutput.additionalContext;
  assert.equal(map.code, 0);
  assert.equal(brief.code, 0);
  return {
    map: JSON.parse(map.stdout).files.map(({ path }) => path).filter(source),
    brief: filePaths(JSON.parse(brief.stdout).sections.FILES),
    mcp: filePaths(mcp.sections.FILES),
    hook: filePaths(packet.split('\n')),
    packet,
    said: {
      map: JSON.parse(map.stdout).notices ?? [],
      brief: JSON.parse(brief.stdout).notices ?? [],
      mcp: mcp.note ? [mcp.note] : [],
      hook: hook.stderr.match(NOT_USED) ?? [],
    },
  };
}

// The packet keeps what fits its budget, so its files are the head of the map's order.
function assertOneOrder({ map, brief, mcp, hook }) {
  assert.ok(brief.length > 0);
  assert.deepEqual(brief, map.slice(0, brief.length));
  assert.deepEqual(mcp, brief);
  assert.deepEqual(hook, brief);
}

const ranking = ({ map, brief, mcp, hook }) => ({ map, brief, mcp, hook });
const saidOnce = ({ said }, pattern) => {
  for (const [surface, lines] of Object.entries(said)) assert.equal(lines.length, 1, `${surface}: ${lines}`);
  for (const surface of ['map', 'brief', 'mcp']) assert.match(said[surface][0], pattern, surface);
};
const saidNothing = ({ said }) => assert.deepEqual(Object.values(said).flat(), []);

let sparse;

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const inputs = [JSON.parse(body).input].flat();
      requests.push(inputs);
      if (stall) return;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: 'stub',
        data: inputs.map((text) => ({ embedding: text.includes('logged out') || text.includes(SUBJECT) ? [1, 0.01] : [0.01, 1] })),
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  url = `http://127.0.0.1:${server.address().port}/v1`;

  root = await tempDir('embed-opt-in-');
  await writeFile(join(root, '.gitignore'), '.simt/\n');
  // Committed empty, so every test sees the same one modified file.
  await writeFile(join(root, 'simt.json'), '{}');
  await ensureGit(root);
  for (let i = 0; i < 4; i += 1) {
    await commit({ [`src/area${i}.mjs`]: `export const area${i} = ${i};\n` }, `add area ${i}`);
  }
  // No word of the prompt is in any file, so only the meaning of this subject points anywhere.
  await commit({ [TARGET]: 'export const ttlSeconds = 60;\n' }, SUBJECT);
  await served();
  await reindex(root, { embed: true });
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await setBuiltinAdapterLoader(null);
  await rm(root, { recursive: true, force: true });
});

test('without the key no surface sends a request or says anything', async () => {
  await served();
  requests = [];
  sparse = await surfaces();
  assert.equal(requests.length, 0);
  assertOneOrder(sparse);
  saidNothing(sparse);
  assert.equal((await requestEmbeddings(root, PROMPT)).embed, false);
  await served({ use: false });
  assert.deepEqual(ranking(await surfaces()), ranking(sparse));
  assert.equal(requests.length, 0);
});

test('with the key every surface uses the channel and agrees on the file order', async () => {
  await optedIn();
  requests = [];
  const dense = await surfaces();
  assertOneOrder(dense);
  saidNothing(dense);
  assert.notDeepEqual(dense.map, sparse.map);
  assert.ok(dense.map.indexOf(TARGET) < sparse.map.indexOf(TARGET), `${dense.map} / ${sparse.map}`);
  // One query for each of the four runs: map, brief, MCP and the hook.
  assert.equal(requests.length, 4);
});

test('a multi-task brief embeds each task once', async () => {
  await optedIn();
  requests = [];
  const result = await assembleBrief({ root, task: `Fix the ${PROMPT} complaint and also document the area constants` });
  const tasks = result.composite.subtasks.length;
  assert.ok(tasks > 1);
  assert.equal(result.embeddingNote, undefined);
  assert.equal(requests.length, tasks);
  assert.equal(new Set(requests.flat()).size, tasks);
});

test('without the adapter an opted-in run answers with the sparse ranking and says why once', async () => {
  await builtin();
  await setBuiltinAdapterLoader(() => Promise.reject(new Error('not installed')));
  requests = [];
  const answered = await surfaces();
  await setBuiltinAdapterLoader(null);
  assert.deepEqual(ranking(answered), ranking(sparse));
  assert.equal(answered.packet, sparse.packet);
  assert.equal(requests.length, 0);
  saidOnce(answered, /adapter is not installed; install @simt-dev\/embed/);
});

test('the opt-in alone never contacts a remote endpoint', async (t) => {
  await manifest({ url: 'http://192.0.2.1/v1', model: 'stub', use: true });
  const fetched = t.mock.method(globalThis, 'fetch');
  const answered = await surfaces();
  assert.equal(fetched.mock.callCount(), 0);
  assert.deepEqual(ranking(answered), ranking(sparse));
  saidOnce(answered, /not a loopback address/);
});

test('a slow endpoint costs the hook its embedding limit, not its own', async () => {
  await optedIn();
  stall = true;
  const started = Date.now();
  const hook = await capture(() => deliverPrompt(adapter('claude'), { prompt: PROMPT, cwd: root }));
  stall = false;
  server.closeAllConnections();
  assert.ok(Date.now() - started < 8000);
  assert.match(hook.stderr, /embeddings not used: the encoder was not ready within 3000 ms/);
  assert.ok(hook.code.json.hookSpecificOutput.additionalContext === sparse.packet);
});

test('a cached brief is served only under the opt-in it was assembled with', async () => {
  const path = join(root, '.simt', 'cached-brief.md');
  await served();
  await writeCachedBrief(root, path, 'sparse');
  assert.equal(await briefMatchesOptIn(root, path), true);
  await optedIn();
  assert.equal(await briefMatchesOptIn(root, path), false);
  await writeCachedBrief(root, path, 'dense');
  assert.equal(await briefMatchesOptIn(root, path), true);
  await served();
  assert.equal(await briefMatchesOptIn(root, path), false);
});

test('conf set writes the key as a boolean and nothing else is accepted', async () => {
  await served();
  const refused = await capture(() => confSetCommand(['local.embed.use', 'yes'], { root, yes: true }));
  assert.notEqual(refused.code, 0);
  const written = await capture(() => confSetCommand(['local.embed.use', 'true'], { root, yes: true }));
  assert.equal(written.code, 0);
  const { local } = JSON.parse(await readFile(join(root, 'simt.json'), 'utf8'));
  assert.deepEqual(local.embed, { url, model: 'stub', use: true });
  const invalid = parseLocalConfig({ local: { embed: { url, model: 'stub', use: 'true' } } });
  assert.deepEqual(invalid.findings, ['`local.embed.use` must be true or false']);
  assert.equal(invalid.embedUse, false);
});
