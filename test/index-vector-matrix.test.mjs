import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { readEmbeddings, reindex, SQLITE_FILE } from '../src/index/store.mjs';
import { cosineSimilarity, rankByCosine } from '../src/index/vectors.mjs';
import { embeddingMatrix } from '../src/index/vector-values.mjs';
import { cmp } from '../src/util/sort.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

// The implementation this slice replaced: score every row, sort every row.
function rankAll(rows, query) {
  const scored = [];
  for (const row of rows) {
    const sim = cosineSimilarity(row.vec, query);
    if (sim > 0) scored.push({ path: row.path, score: sim });
  }
  return scored.sort((a, b) => (a.score !== b.score ? (a.score < b.score ? 1 : -1) : cmp(a.path, b.path)));
}

function randomRows(count, dims, seed) {
  let state = seed;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32 - 0.5;
  };
  const pool = Array.from({ length: 12 }, () => Float32Array.from({ length: dims }, next));
  // Rows drawn from a small pool repeat exactly, so scores tie and the path decides.
  return Array.from({ length: count }, (_, i) => ({
    path: `src/${String((i * 7919) % count).padStart(5, '0')}.mjs`,
    dims,
    vec: i % 3 === 0 ? pool[i % pool.length] : Float32Array.from({ length: dims }, next),
  }));
}

describe('contiguous vector scoring', () => {
  it('returns the same ranking as scoring and sorting every row, ties included', () => {
    const rows = randomRows(500, 16, 7);
    const query = { vec: rows[3].vec };
    const full = rankAll(rows, query.vec);
    assert.deepEqual(rankByCosine(rows, query), full);
    assert.deepEqual(rankByCosine(rows, query, { limit: 80 }), full.slice(0, 80));
    assert.ok(full.slice(0, 80).some((row, i, all) => i > 0 && row.score === all[i - 1].score), 'fixture has tied scores');

    const accept = (path) => path.endsWith('1.mjs') || path.endsWith('7.mjs');
    assert.deepEqual(rankByCosine(rows, query, { limit: 25, accept }),
      full.filter(({ path }) => accept(path)).slice(0, 25));
  });

  it('reports the standard deviation of every scanned cosine', () => {
    const rows = randomRows(300, 8, 11);
    const query = { vec: rows[1].vec };
    const cosines = rows.map((row) => cosineSimilarity(row.vec, query.vec));
    const mean = cosines.reduce((a, b) => a + b, 0) / cosines.length;
    const sigma = Math.sqrt(cosines.reduce((a, b) => a + (b - mean) ** 2, 0) / cosines.length);
    const { stats } = rankByCosine(rows, query, { limit: 5 });
    assert.equal(stats.scanned, rows.length);
    assert.ok(Math.abs(stats.mean - mean) < 1e-12);
    assert.ok(Math.abs(stats.sigma - sigma) < 1e-12);
  });
});

describe('vector read cache', () => {
  const embedServer = async () => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const input = [].concat(JSON.parse(body).input);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: 'test-embed', data: input.map((_, index) => ({ index, embedding: [0.2, 0.9, 0.1 + index] })) }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, url: `http://127.0.0.1:${server.address().port}/v1` };
  };

  it('serves a second query from the same decoded rows and matrix until the index changes', async () => {
    const root = await tempDir('vector-cache-');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/a.mjs'), 'export const a = 1;\n');
    await writeFile(join(root, 'src/b.mjs'), 'export const b = 2;\n');
    await ensureGit(root);
    const { server, url } = await embedServer();
    try {
      await writeFile(join(root, 'simt.json'), JSON.stringify({ local: { embed: { url, model: 'test-embed' } } }));
      await git(['add', 'simt.json'], { cwd: root });
      await reindex(root, { embed: true });

      const first = await readEmbeddings(root);
      assert.ok(first.length >= 2);
      const query = { vec: first[0].vec, encoder: first[0].encoder };
      const matrix = embeddingMatrix(first, first[0].vec.length);
      assert.deepEqual(rankByCosine(first, query), rankAll(first, query.vec));

      const second = await readEmbeddings(root);
      assert.equal(second, first, 'the second read reuses the decoded rows');
      assert.equal(embeddingMatrix(second, second[0].vec.length), matrix, 'and the matrix built from them');

      await writeFile(join(root, 'src/a.mjs'), 'export const a = 11;\nexport const more = 2;\n');
      await git(['add', 'src/a.mjs'], { cwd: root });
      await reindex(root, { embed: true });
      assert.notEqual(await readEmbeddings(root), first, 'a changed index is read again');
    } finally {
      server.close();
    }
  });

  it('reads a write that is still in the WAL file again', async () => {
    const root = await tempDir('vector-cache-wal-');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/a.mjs'), 'export const a = 1;\n');
    await writeFile(join(root, 'src/b.mjs'), 'export const b = 2;\n');
    await ensureGit(root);
    const { server, url } = await embedServer();
    try {
      await writeFile(join(root, 'simt.json'), JSON.stringify({ local: { embed: { url, model: 'test-embed' } } }));
      await git(['add', 'simt.json'], { cwd: root });
      await reindex(root, { embed: true });
      const first = await readEmbeddings(root);
      assert.ok(first.length >= 2);

      // An open writer keeps the commit in `-wal`: the main file is not checkpointed.
      const db = new DatabaseSync(join(root, SQLITE_FILE));
      try {
        db.exec('delete from vectors where rowid = (select min(rowid) from vectors)');
        const after = await readEmbeddings(root);
        assert.equal(after.length, first.length - 1, 'the WAL-resident delete is visible');
      } finally {
        db.close();
      }
    } finally {
      server.close();
    }
  });
});
