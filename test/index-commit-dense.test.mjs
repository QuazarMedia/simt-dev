// The commit_dense channel: files ranked by the past commits a prompt resembles.

import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';

import { mapCommand } from '../src/commands/map.mjs';
import { scoreCommitDense } from '../src/index/commit-dense.mjs';
import { rankServedMap } from '../src/index/served-map.mjs';
import { reindex, SQLITE_FILE } from '../src/index/store.mjs';
import { registerEmbeddingMatrix } from '../src/index/vector-values.mjs';
import { capture, ensureGit, git, tempDir } from './fixture.mjs';

// The stub's one notion of meaning: these two phrasings share no word and embed alike.
const PROMPT = 'staff keep getting logged out before lunch';
const SUBJECT = 'expire sessions too early';
// `commit_fts` holds the tokenized form, which adds stems.
const STORED_SUBJECT = 'expire sessions session too early';
const TARGET = 'src/ttl.mjs';
const MODES = ['v3', 'v4', 'v5'];

let root;
let server;
let queries = 0;
let endpoint;

async function commit(files, message) {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(root, dirname(path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', message], { cwd: root });
}

const rank = (retrieval, options = {}) => rankServedMap(root, PROMPT, { retrieval, explain: true, ...options });
const order = async (retrieval, options) => (await rank(retrieval, options)).ranked.map(({ path }) => path);
const channelsOf = (served, path) => served.result.evidence.find((row) => row.path === path)?.channels ?? {};

function sql(statement) {
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    db.exec(statement);
  } finally {
    db.close();
  }
}

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const inputs = [JSON.parse(body).input].flat();
      queries += inputs.filter((text) => text.includes(PROMPT)).length;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        model: 'stub',
        data: inputs.map((text) => ({ embedding: text.includes(PROMPT) || text.includes(SUBJECT) ? [1, 0.01] : [0.01, 1] })),
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  endpoint = `http://127.0.0.1:${server.address().port}/v1`;

  root = await tempDir('index-commit-dense-');
  await writeFile(join(root, '.gitignore'), '.simt/\n');
  await writeFile(join(root, 'simt.json'), JSON.stringify({ local: { embed: { url: endpoint, model: 'stub' } } }));
  await ensureGit(root);
  // Ten files hold the prompt's words, so the keyword channels fill the head without the target.
  for (let i = 0; i < 10; i += 1) {
    await commit({ [`src/area${i}.mjs`]: `// staff lunch getting logged ${i}\nexport const area${i} = ${i};\n` }, `add area ${i}`);
  }
  await commit({
    [TARGET]: 'export const ttlSeconds = 60;\n',
    'test/ttl.test.mjs': "import { ttlSeconds } from '../src/ttl.mjs';\n",
  }, SUBJECT);
  for (let i = 0; i < 6; i += 1) await commit({ [`src/later${i}.mjs`]: `export const later${i} = ${i};\n` }, `add later ${i}`);
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
});

test('a commit that matches in meaning brings its files up, and only when embeddings are requested', async () => {
  await reindex(root);
  const plain = {};
  for (const mode of MODES) plain[mode] = await order(mode);

  await reindex(root, { embed: true });
  queries = 0;
  for (const mode of MODES) {
    assert.deepEqual(await order(mode), plain[mode], `${mode} without embeddings`);
  }
  assert.equal(queries, 0);
  assert.ok(!plain.v3.slice(0, 10).includes(TARGET));

  for (const mode of MODES) {
    queries = 0;
    const served = await rank(mode, { embed: true });
    assert.equal(queries, 1, `${mode} embeds the task once`);
    assert.ok(served.ranked.slice(0, 10).some(({ path }) => path === TARGET), mode);
    const channel = channelsOf(served, TARGET).commit_dense;
    assert.equal(channel.commits[0].subject, STORED_SUBJECT, mode);
    assert.match(channel.commits[0].sha, /^[a-f0-9]{40}/);
    assert.ok(served.result.evidence.every(({ path, channels }) => !(path.startsWith('test/') && channels.commit_dense)), mode);
  }
  assert.equal(channelsOf(await rank('v5', { embed: true }), TARGET).commit_dense.family, 'F_hist');

  const text = await capture(() => mapCommand([], { root, task: PROMPT, embed: true, explain: true }));
  assert.match(text.stdout, new RegExp(`src/ttl\\.mjs.*commit_dense #\\d+ .*\\[[a-f0-9]{8} ${STORED_SUBJECT}\\]`));
});

test('commit vectors rank without file vectors, and file vectors without commit vectors', async () => {
  await reindex(root, { embed: true });
  sql('delete from vectors');
  queries = 0;
  const commitsOnly = await rank('v3', { embed: true });
  assert.equal(commitsOnly.loaded.embeddings.length, 0);
  assert.equal(queries, 1);
  assert.ok(channelsOf(commitsOnly, TARGET).commit_dense);
  const text = await capture(() => mapCommand([], { root, task: PROMPT, embed: true, explain: true }));
  assert.match(text.stdout, /commit_dense #/);

  await reindex(root, { embed: true, force: true });
  sql('delete from commit_vectors');
  queries = 0;
  const filesOnly = await rank('v3', { embed: true });
  assert.equal(queries, 1);
  assert.ok(filesOnly.result.evidence.some(({ channels }) => channels.embedding));
  assert.ok(filesOnly.result.evidence.every(({ channels }) => !channels.commit_dense));
});

test('a file scores 0.7 of its best commit and 0.3 of its second, weighed by z, age and size', () => {
  const commits = [
    { sha: 'a', age: 0, fileCount: 1, files: ['src/one.mjs'], vec: [1, 0] },
    { sha: 'b', age: 150, fileCount: 3, files: ['src/one.mjs', 'src/two.mjs', 'test/one.test.mjs'], vec: [1, 1] },
    { sha: 'c', age: 0, fileCount: 1, files: ['src/far.mjs'], vec: [0, 1] },
    { sha: 'd', age: 0, fileCount: 1, files: ['src/far.mjs'], vec: [0, 1] },
  ];
  const cosines = [1, Math.SQRT1_2, 0, 0];
  const mean = cosines.reduce((sum, value) => sum + value) / 4;
  const sigma = Math.sqrt(cosines.reduce((sum, value) => sum + (value - mean) ** 2, 0) / 4);
  const [a, b] = cosines.map((value) => Math.max(0, (value - mean) / sigma) ** 4);
  const second = b * 0.5 / Math.log2(4);

  // Laid out as `readCommitVectors` returns them: one matrix keyed by sha.
  registerEmbeddingMatrix(commits, {
    dims: 2,
    data: Float32Array.from(commits.flatMap(({ vec }) => vec)),
    norms: Float64Array.from(commits, ({ vec }) => Math.hypot(...vec)),
    paths: commits.map(({ sha }) => sha),
    field: 'sha',
  });
  const hits = scoreCommitDense(commits, [1, 0], { allowPath: (path) => !path.startsWith('test/') });
  assert.deepEqual(hits.map(({ path }) => path), ['src/one.mjs', 'src/two.mjs']);
  assert.ok(Math.abs(hits[0].score - (0.7 * a + 0.3 * second)) < 1e-5);
  assert.ok(Math.abs(hits[1].score - 0.7 * second) < 1e-5);
  assert.deepEqual(hits[0].commits.map(({ sha }) => sha), ['a', 'b']);
});
