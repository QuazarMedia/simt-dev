// The first result found without vectors keeps the lead over the commit_dense channel (dev:ADR-318).

import assert from 'node:assert/strict';
import http from 'node:http';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';

import { guardCommitDenseTop1 } from '../src/index/channels.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { COMMIT_KEYWORDS_LEVER, KEEP_LEAD_LEVER } from '../src/index/retrieval-mode.mjs';
import { rankServedMap } from '../src/index/served-map.mjs';
import { reindex } from '../src/index/store.mjs';
import { tierFirst } from '../src/util/sort.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

const PROMPT = 'session timeout';
const SUBJECT = 'expire the token cache';
const paths = (rows) => rows.map(({ path }) => path);
const byScore = tierFirst(() => false);

let root;
let server;

before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const near = (text) => text.includes(PROMPT) || text.includes(SUBJECT) || text.includes('ttl.mjs');
      const data = [JSON.parse(body).input].flat().map((text) => ({ embedding: near(text) ? [1, 0.01] : [0.01, 1] }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'stub', data }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  root = await tempDir('index-commit-dense-guard-');
  await writeFile(join(root, '.gitignore'), '.simt/\n');
  await writeFile(join(root, 'simt.json'), JSON.stringify({
    local: { embed: { url: `http://127.0.0.1:${server.address().port}/v1`, model: 'stub' } },
  }));
  await ensureGit(root);
  const commit = async (path, content, message) => {
    await writeFile(join(root, path), content);
    await git(['add', '-A'], { cwd: root });
    await git(['commit', '-qm', message], { cwd: root });
  };
  // The keyword lead is narrow: both files hold the prompt's words, one of them more often.
  await commit('lead.mjs', '// session timeout session timeout\nexport const lead = 1;\n', 'add lead');
  await commit('ttl.mjs', '// session timeout\nexport const ttl = 60;\n', SUBJECT);
  for (let i = 0; i < 8; i += 1) await commit(`other${i}.mjs`, `export const other${i} = ${i};\n`, `add other ${i}`);
  await reindex(root, { embed: true });
});

after(async () => {
  server.closeAllConnections();
  server.close();
  await rm(root, { recursive: true, force: true });
});

test('the kept lead stays first when a consumer sorts by score', () => {
  const ranked = [{ path: 'a', rank: 3 }, { path: 'b', rank: 2 }, { path: 'c', rank: 1 }];
  const guarded = guardCommitDenseTop1(ranked, [{ path: 'c', rank: 9 }]);
  assert.deepEqual(paths(guarded), ['c', 'a', 'b']);
  assert.deepEqual(paths([...guarded].sort(byScore)), ['c', 'a', 'b']);
  assert.equal(guardCommitDenseTop1(ranked, [{ path: 'a', rank: 9 }]), ranked);
  assert.equal(guardCommitDenseTop1(ranked, [{ path: 'missing', rank: 9 }]), ranked);
  assert.equal(guardCommitDenseTop1(ranked, []), ranked);
});

test('vectors reorder the results below the lead and never replace it', async () => {
  for (const retrieval of ['v3', 'v4', 'v5']) {
    const plain = await rankServedMap(root, PROMPT, { retrieval });
    const served = await rankServedMap(root, PROMPT, { retrieval, embed: true, explain: true });
    assert.equal(plain.ranked[0].path, 'lead.mjs', retrieval);
    assert.equal(served.ranked[0].path, 'lead.mjs', retrieval);
    const channels = served.result.evidence.find(({ path }) => path === 'ttl.mjs')?.channels;
    assert.ok(channels?.commit_dense, retrieval);
    if (retrieval !== 'v3') continue;
    // The guard acted: by fused score alone the file the vectors found would lead.
    assert.ok(served.ranked[0].rank - served.ranked[1].rank < 1e-6, 'the lead was kept, not won');
  }
});

test('the no-model control keeps the lead only when it is asked to', async () => {
  const load = { fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true };
  const task = 'expire timeout';
  const control = async (levers) => paths((await rankMapV2(root, await loadLiveGraph(root, load), task, { retrieval: 'v3', levers })).ranked);
  const [lead] = await control([]);
  assert.equal((await control([COMMIT_KEYWORDS_LEVER, KEEP_LEAD_LEVER]))[0], lead);
  assert.notEqual((await control([COMMIT_KEYWORDS_LEVER]))[0], lead);
});
