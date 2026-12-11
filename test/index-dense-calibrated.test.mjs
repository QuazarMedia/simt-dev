import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { denseQueryReceipt } from '../scripts/qualify-dense.mjs';
import { RANK_BIN_EDGES, fitChannelCalibration, fuseCalibratedChannels } from '../src/index/calibrate.mjs';
import { embedBuiltin, embedBuiltinBatch, resetBuiltinEmbedder } from '../src/index/embed-builtin.mjs';
import { describeEncoder, EMBED_BATCH_SIZE, embeddingIdentity, embeddingInput } from '../src/index/encoder.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { fusePhaseChannels } from '../src/index/phase-fusion.mjs';
import { readEmbeddings, reindex } from '../src/index/store.mjs';
import { cosineSimilarity } from '../src/index/vectors.mjs';
import { readLocalConfig } from '../src/local/config.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

function makeDenseTrainingExamples(count = 120) {
  const examples = [];
  for (let i = 0; i < count; i += 1) {
    const fold = i < 84 ? 'train' : 'holdout';
    const candidates = [
      {
        path: `src/a-${i}.mjs`,
        label: 1,
        channels: {
          bm25f: { rank: (i % 5) + 1 },
          embedding: { rank: (i % 3) + 1 },
        },
      },
      {
        path: `src/b-${i}.mjs`,
        label: 0,
        channels: {
          bm25f: { rank: 2 },
          embedding: { rank: 18 },
        },
      },
      {
        path: `src/c-${i}.mjs`,
        label: 0,
        channels: {
          bm25f: { rank: null },
          embedding: { rank: 30 },
        },
      },
    ];
    examples.push({
      id: `dense-${i}`,
      fold,
      positives: [`src/a-${i}.mjs`],
      channelQpp: {
        bm25f: { phi: 0.5 },
        embedding: { phi: 0.7 },
      },
      candidates,
    });
  }
  return examples;
}

describe('index/dense-calibrated (R19)', () => {
  it('fits calibrated PAV curves for the embedding channel and fuses cosine hits in log-odds', () => {
    const examples = makeDenseTrainingExamples(120);
    const calibration = fitChannelCalibration(examples);
    assert.ok(calibration.channels.includes('embedding'));
    assert.ok(calibration.curves.embedding);

    const fused = fuseCalibratedChannels(
      [
        { id: 'bm25f', weight: 2.35, items: [{ path: 'src/decoy.mjs', score: 2 }, { path: 'src/target.mjs', score: 1 }] },
        {
          id: 'embedding',
          weight: 1.5,
          items: [
            { path: 'src/target.mjs', score: 0.94 },
            { path: 'src/other1.mjs', score: 0.5 },
            { path: 'src/other2.mjs', score: 0.4 },
            { path: 'src/other3.mjs', score: 0.3 },
            { path: 'src/decoy.mjs', score: 0.12 },
          ],
        },
      ],
      calibration,
      { adopted: true },
    );

    assert.equal(fused.adopted, true);
    assert.equal(fused.ranked[0].path, 'src/target.mjs');
    const targetContrib = fused.contributions.get('src/target.mjs');
    assert.ok(targetContrib.channels.embedding);
    assert.ok(targetContrib.channels.embedding.nats > 0);
  });

  it('leaves default v4 output unchanged without embed adapter and activates dense calibrated channel when named', async () => {
    const root = await tempDir('dense-calib-');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/alpha.mjs'), 'export function processOrderAlpha(x) { return x + 1; }\n');
    await writeFile(join(root, 'src/beta.mjs'), 'export function verifyReceiptBeta(y) { return y * 2; }\n');
    await writeFile(join(root, 'src/gamma.mjs'), 'export function reconcileLedgerGamma(z) { return z; }\n');
    await ensureGit(root);
    await reindex(root, { fielded: true });

    const graphNoEmbed = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
    assert.equal(graphNoEmbed.embeddings.length, 0);

    const calibration = fitChannelCalibration(makeDenseTrainingExamples(120));
    const calWrap = { adopted: true, model: calibration };
    const rankerOff = { adopted: false, model: null };

    // Default without adapter: identical whether embeddings exist or not
    const defaultA = await rankMapV2(root, graphNoEmbed, 'abstract symptom with zero lexical overlap', {
      retrieval: 'v4',
      explain: true,
      calibration: calWrap,
      ranker: rankerOff,
    });

    // Attach synthetic stored embeddings directly to graph (without embed: true flag, still untouched!)
    const graphWithVectors = {
      ...graphNoEmbed,
      embeddings: [
        { path: 'src/alpha.mjs', vec: new Float32Array([1, 0, 0]) },
        { path: 'src/beta.mjs', vec: new Float32Array([0, 1, 0]) },
        { path: 'src/gamma.mjs', vec: new Float32Array([0, 0, 1]) },
      ],
    };
    const defaultWithStoredVectors = await rankMapV2(root, graphWithVectors, 'abstract symptom with zero lexical overlap', {
      retrieval: 'v4',
      explain: true,
      calibration: calWrap,
      ranker: rankerOff,
      embed: false,
    });
    assert.deepEqual(defaultWithStoredVectors.ranked, defaultA.ranked);

    // Now start a local loopback embedding server and configure local.embed in .simt/local.json
    let requests = 0;
    let status = 200;
    const server = http.createServer((req, res) => {
      requests += 1;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ embedding: [0, 0.99, 0.05] }] }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    try {
      await writeFile(
        join(root, 'simt.json'),
        JSON.stringify({ local: { embed: { url: `http://127.0.0.1:${port}/v1`, model: 'test-embed' } } }),
      );

      const { embed: endpoint } = await readLocalConfig(root);
      const encoder = await describeEncoder(endpoint);
      for (const row of graphWithVectors.embeddings) {
        row.dims = row.vec.length;
        row.encoder = embeddingIdentity(encoder, row.dims);
      }

      // Even with local.embed configured in simt.json, embed: false makes ZERO HTTP calls
      await rankMapV2(root, graphWithVectors, 'abstract symptom with zero lexical overlap', {
        retrieval: 'v4',
        calibration: calWrap,
        ranker: rankerOff,
        embed: false,
      });
      assert.equal(requests, 0);

      // With embed: true, dense cosine hits feed calibrated log-odds fusion and lift src/beta.mjs
      const denseRes = await rankMapV2(root, graphWithVectors, 'abstract symptom with zero lexical overlap', {
        retrieval: 'v4',
        explain: true,
        calibration: calWrap,
        ranker: rankerOff,
        embed: true,
      });
      assert.equal(requests, 1);
      assert.equal(denseRes.ranked[0].path, 'src/beta.mjs');
      const ev = denseRes.evidence.find((e) => e.path === 'src/beta.mjs');
      assert.ok(ev?.channels?.embedding);
      assert.ok(ev.channels.embedding.nats > 0);

      // v5 offline zero-socket invariant and adapter-present parity
      await rankMapV2(root, graphWithVectors, 'abstract symptom with zero lexical overlap', {
        retrieval: 'v5',
        embed: false,
      });
      assert.equal(requests, 1);

      const v5Dense = await rankMapV2(root, graphWithVectors, 'abstract symptom with zero lexical overlap', {
        retrieval: 'v5',
        explain: true,
        embed: true,
      });
      assert.equal(requests, 2);
      assert.equal(v5Dense.ranked[0].path, 'src/beta.mjs');
      assert.ok(v5Dense.evidence.find((e) => e.path === 'src/beta.mjs')?.channels?.embedding);

      status = 503;
      const observed = [];
      await rankMapV2(root, graphWithVectors, 'abstract symptom with zero lexical overlap', {
        retrieval: 'v5',
        embed: true,
        onDense: (query) => observed.push(query),
      });
      assert.deepEqual(observed, [{ attempted: true, dimensions: null, hits: 0, gated: false, candidates: 0, contributions: [] }]);
      assert.throws(() => denseQueryReceipt({ dimensions: 3 }, observed), /no compatible vector/);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('aligns fallbackDenseCurve monotonically across all 11 rank bins and preserves cosine margins in phase-fusion', () => {
    const noEmbedExamples = makeDenseTrainingExamples(120).map((ex) => ({
      ...ex,
      candidates: ex.candidates.map((c) => ({ ...c, channels: { bm25f: c.channels.bm25f } })),
    }));
    const calWithoutEmbedding = fitChannelCalibration(noEmbedExamples, { channels: ['bm25f'] });
    assert.equal(calWithoutEmbedding.channels.includes('embedding'), false);

    const items = Array.from({ length: 120 }, (_, i) => ({
      path: `src/e-${i}.mjs`,
      score: Math.max(0.01, 0.99 - i * 0.008),
    }));
    const fused = fuseCalibratedChannels(
      [{ id: 'embedding', weight: 1.5, items }],
      calWithoutEmbedding,
      { adopted: true },
    );
    const binIndices = [0, 1, 2, 4, 7, 11, 19, 34, 79, 119];
    assert.equal(RANK_BIN_EDGES.length + 1, 11);
    const probs = binIndices.map((idx) => fused.contributions.get(`src/e-${idx}.mjs`).channels.embedding.p);
    for (let i = 1; i < probs.length; i += 1) {
      assert.ok(probs[i] <= probs[i - 1], `expected monotone fallbackDenseCurve at idx ${binIndices[i]}: ${probs[i]} <= ${probs[i - 1]}`);
    }

    // Cosine margin preservation under phase-fusion
    const phase = fusePhaseChannels([
      {
        id: 'embedding',
        weight: 1.5,
        items: [
          { path: 'src/strong.mjs', score: 0.98 },
          { path: 'src/weak.mjs', score: 0.25 },
          { path: 'src/tail.mjs', score: 0.10 },
        ],
      },
    ]);
    assert.equal(phase.ranked[0].path, 'src/strong.mjs');
    assert.ok(phase.ranked[0].rank > phase.ranked[1].rank * 1.2);
  });

  it('retains baseline Rep 1 encoder identity and keeps ordinary reindex free of vector writes', async () => {
    const encoder = await describeEncoder({ mode: 'builtin', model: 'simt-embed-v1-int8' });
    assert.ok(encoder);
    assert.equal(encoder.inputPolicy.document, 'path+first-legacy-fts-section-v1');
    assert.equal(encoder.inputPolicy.documentBatchSize, EMBED_BATCH_SIZE);
    assert.equal(EMBED_BATCH_SIZE, 32);
    assert.equal(embeddingInput('src/a.mjs', 'alpha beta'), 'src/a.mjs\nalpha beta');
    assert.equal(embeddingInput('src/a.mjs', 'x'.repeat(5000)).length, encoder.inputPolicy.maxCodeUnits);

    const root = await tempDir('dense-optin-s07-');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/alpha.mjs'), 'export function processOrderAlpha(x) { return x + 1; }\n');
    await writeFile(join(root, 'simt.json'), JSON.stringify({ local: { embed: { mode: 'builtin', model: 'simt-embed-v1-int8' } } }));
    await ensureGit(root);

    // Ordinary reindex without embed: true must write zero vectors
    const sparse = await reindex(root, { fielded: true });
    assert.equal(sparse.embedState, 'off');
    assert.equal((await readEmbeddings(root)).length, 0);

    // Explicit embed: true writes validated vectors bound to encoder identity
    const dense = await reindex(root, { fielded: true, embed: true });
    assert.equal(dense.embedState, 'embedded');
    const rows = await readEmbeddings(root);
    assert.equal(rows.length, sparse.files);
    assert.equal(rows[0].encoderKey, encoder.key);
  });

  it('exhibits deterministic same-batch INT8 embeddings and bounded cross-batch drift (ADR-292)', async () => {
    try {
      const target = 'src/index/store.mjs\nbuildembeddings reindex sqlite vectors';
      const singletonA = await embedBuiltin('simt-embed-v1-int8', target);
      const singletonB = await embedBuiltin('simt-embed-v1-int8', target);
      assert.ok(singletonA instanceof Float32Array);
      assert.equal(singletonA.length, 384);
      assert.ok(Math.abs(cosineSimilarity(singletonA, singletonB) - 1) < 1e-6);

      const longNeighbor = `src/long.mjs\n${'token '.repeat(120)}`;
      const batchA = await embedBuiltinBatch('simt-embed-v1-int8', [target, longNeighbor]);
      const batchB = await embedBuiltinBatch('simt-embed-v1-int8', [target, longNeighbor]);
      assert.ok(Math.abs(cosineSimilarity(batchA[0], batchB[0]) - 1) < 1e-6);

      const crossBatchCos = cosineSimilarity(singletonA, batchA[0]);
      assert.ok(crossBatchCos >= 0.95 && crossBatchCos <= 1.000001, `unexpected INT8 batch cosine ${crossBatchCos}`);
    } finally {
      await resetBuiltinEmbedder();
    }
  });
});

describe('re-embedding changed files on a reindex that did not ask to embed', () => {
  const embedServer = async () => {
    const calls = { n: 0, inputs: [] };
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        const input = [].concat(JSON.parse(body).input);
        calls.n += 1;
        calls.inputs.push(...input);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: 'test-embed', data: input.map((_, index) => ({ index, embedding: [0.2, 0.9, 0.1] })) }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    return { server, calls, url: `http://127.0.0.1:${server.address().port}/v1` };
  };
  const stage = async (root, name, body) => {
    await writeFile(join(root, name), body);
    await git(['add', name], { cwd: root });
  };

  it('gives a rewritten file a vector of the current generation and reports full coverage', async () => {
    const root = await tempDir('dense-refresh-');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src/a.mjs'), 'export const a = 1;\n');
    await writeFile(join(root, 'src/b.mjs'), 'export const b = 2;\n');
    await ensureGit(root);
    const { server, calls, url } = await embedServer();
    try {
      await writeFile(join(root, 'simt.json'), JSON.stringify({ local: { embed: { url, model: 'test-embed' } } }));
      await git(['add', 'simt.json'], { cwd: root });
      const built = await reindex(root, { embed: true });
      assert.equal(built.embedState, 'embedded');
      const generation = (await readEmbeddings(root))[0].encoder;

      calls.inputs.length = 0;
      await stage(root, 'src/a.mjs', 'export const a = 11;\n');
      const next = await reindex(root);
      assert.equal(next.updated, 1);
      assert.equal(next.embedState, 'embedded');
      assert.deepEqual(calls.inputs.map((text) => text.split('\n')[0]), ['src/a.mjs']);
      const vectors = await readEmbeddings(root);
      assert.ok(vectors.some((row) => row.path === 'src/a.mjs'));
      assert.ok(vectors.every((row) => row.encoder === generation));
      assert.equal(next.embedCoverage.ratio, 1);
      assert.equal(next.embedCoverage.vectors, next.embedCoverage.files);
    } finally {
      server.close();
    }
  });

  it('records a failing endpoint and still completes the reindex', async () => {
    const root = await tempDir('dense-refresh-fail-');
    await writeFile(join(root, 'a.mjs'), 'export const a = 1;\n');
    await ensureGit(root);
    const { server, url } = await embedServer();
    await writeFile(join(root, 'simt.json'), JSON.stringify({ local: { embed: { url, model: 'test-embed' } } }));
    await git(['add', 'simt.json'], { cwd: root });
    await reindex(root, { embed: true });
    await new Promise((resolve) => server.close(resolve));
    await stage(root, 'a.mjs', 'export const a = 2;\n');
    const next = await reindex(root);
    assert.equal(next.updated, 1);
    assert.equal(next.embedState, 'failed');
    assert.ok(next.embedError);
    assert.ok(next.embedCoverage.ratio < 1);
  });

  it('adds no embedding and no coverage to an index that holds no vectors', async () => {
    const root = await tempDir('dense-refresh-none-');
    await writeFile(join(root, 'a.mjs'), 'export const a = 1;\n');
    await ensureGit(root);
    const { server, calls, url } = await embedServer();
    try {
      await writeFile(join(root, 'simt.json'), JSON.stringify({ local: { embed: { url, model: 'test-embed' } } }));
      await git(['add', 'simt.json'], { cwd: root });
      await reindex(root);
      await stage(root, 'a.mjs', 'export const a = 2;\n');
      const next = await reindex(root);
      assert.equal(next.embedState, 'off');
      assert.equal(next.embeddings, 0);
      assert.equal(next.embedCoverage, null);
      assert.equal(calls.n, 0);
    } finally {
      server.close();
    }
  });
});
