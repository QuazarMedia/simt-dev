// Tests for the builtin embed path: config parsing, the module contract, the
// unavailable-adapter contract, and the index routing.
//
// "Adapter absent" is simulated through setBuiltinAdapterLoader rather than by
// renaming node_modules: the test must not change the machine it runs on.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { parseLocalConfig } from '../src/local/config.mjs';
import { describeModel } from '../packages/embed/src/identity.mjs';
import {
  embedBuiltin,
  embedBuiltinBatch,
  probeBuiltinEmbed,
  resetBuiltinEmbedder,
  setBuiltinAdapterLoader,
} from '../src/index/embed-builtin.mjs';
import { readEmbeddings, reindex, SQLITE_FILE } from '../src/index/store.mjs';
import { embedTaskQuery, rankByCosine } from '../src/index/vectors.mjs';
import { describeEncoder, embeddingIdentity } from '../src/index/encoder.mjs';
import { indexCommand } from '../src/commands/repoindex.mjs';
import { capture, git, tempDir } from './fixture.mjs';

const MODEL = 'simt-embed-v1-int8';

async function stageRepo(manifest) {
  const root = await tempDir('simt-embed-builtin-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'alpha.mjs'), 'export function alpha() { return 1; }\n');
  await writeFile(join(root, 'simt.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await git(['init', '-q', root]);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'initial']);
  return root;
}

describe('config: builtin mode parsing', () => {
  it('parses a builtin embed endpoint with a model name', () => {
    const manifest = {
      local: {
        embed: { mode: 'builtin', model: 'simt-embed-v1-int8' },
      },
    };
    const cfg = parseLocalConfig(manifest);
    assert.equal(cfg.configured, true);
    assert.equal(cfg.embed.mode, 'builtin');
    assert.equal(cfg.embed.model, 'simt-embed-v1-int8');
    assert.equal(cfg.embed.blocked, false);
    assert.equal(cfg.findings.length, 0);
  });

  it('rejects a builtin embed endpoint without a model name', () => {
    const manifest = {
      local: {
        embed: { mode: 'builtin' },
      },
    };
    const cfg = parseLocalConfig(manifest);
    assert.equal(cfg.embed, null);
    assert.ok(cfg.findings.some((f) => f.includes('model')));
  });

  it('rejects an unknown mode value', () => {
    const manifest = {
      local: {
        embed: { mode: 'inference', model: 'simt-embed-v1-int8' },
      },
    };
    const cfg = parseLocalConfig(manifest);
    assert.equal(cfg.embed, null);
    assert.ok(cfg.findings.some((f) => f.includes('mode')));
  });

  it('defaults to http mode when url is present and mode is absent', () => {
    const manifest = {
      local: {
        embed: { url: 'http://127.0.0.1:11434/v1', model: 'nomic-embed-text' },
      },
    };
    const cfg = parseLocalConfig(manifest);
    assert.equal(cfg.embed.mode, 'http');
    assert.equal(cfg.embed.url, 'http://127.0.0.1:11434/v1');
  });

  it('defaults to builtin mode when mode and url are both absent', () => {
    const manifest = {
      local: {
        embed: { model: 'simt-embed-v1-int8' },
      },
    };
    const cfg = parseLocalConfig(manifest);
    assert.equal(cfg.embed.mode, 'builtin');
    assert.equal(cfg.embed.model, 'simt-embed-v1-int8');
  });

  it('builtin mode does not require a url field', () => {
    const manifest = {
      local: {
        embed: { mode: 'builtin', model: 'simt-embed-v1-int8' },
      },
    };
    const cfg = parseLocalConfig(manifest);
    assert.equal(cfg.embed.url, '');
    assert.equal(cfg.findings.length, 0);
  });
});

describe('embedBuiltin: contract', () => {
  it('returns null for empty text', async () => {
    const result = await embedBuiltin(MODEL, '');
    assert.equal(result, null);
  });

  it('returns null for whitespace-only text', async () => {
    const result = await embedBuiltin(MODEL, '   ');
    assert.equal(result, null);
  });

  it('returns null for null/undefined text', async () => {
    assert.equal(await embedBuiltin(MODEL, null), null);
    assert.equal(await embedBuiltin(MODEL, undefined), null);
  });
});

describe('embedBuiltinBatch: contract', () => {
  it('returns zero vectors for empty inputs and real vectors for the rest', async () => {
    const results = await embedBuiltinBatch(MODEL, ['', 'a', '', 'beta']);
    assert.equal(results.length, 4);
    for (const vec of results) {
      assert.ok(vec instanceof Float32Array);
      assert.equal(vec.length, 384);
    }
    assert.ok(results[0].every((v) => v === 0));
    assert.ok(results[2].every((v) => v === 0));
    assert.ok(results[1].some((v) => v !== 0));
    assert.ok(results[3].some((v) => v !== 0));
  });
});

describe('embedBuiltinBatch: input independence', () => {
  // The INT8 model quantises each tensor with one scale, so padding or batch neighbours
  // used to move a vector (cosine 0.99 between conditions). Vectors must be bit-identical.
  const target = 'export function resolveWorkspace(root) { return join(root, "packages"); }';
  const others = [
    'fix the auth bug in the login handler',
    'a',
    'x '.repeat(300),
    'database migration for the sessions table that adds an expiry column and an index',
  ];
  const bits = (vector) => Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength).toString('hex');

  it('encodes the same text to identical bytes alone and in batches of any size or position', async () => {
    const [alone] = await embedBuiltinBatch(MODEL, [target]);
    const single = await embedBuiltin(MODEL, target);
    const many = Array.from({ length: 40 }, (_, i) => `${others[i % others.length]} ${i}`);
    const batches = [
      [target, ...others],
      [...others, target],
      [others[2], target, others[1]],
      [...many.slice(0, 20), target, ...many.slice(20)],
    ];
    assert.equal(bits(single), bits(alone), 'embed and embedBatch disagree for the same text');
    for (const batch of batches) {
      const results = await embedBuiltinBatch(MODEL, batch);
      assert.equal(bits(results[batch.indexOf(target)]), bits(alone), `batch of ${batch.length} changed the vector`);
    }
  });
});

describe('describeModel: encoder identity', () => {
  const dir = new URL('../packages/embed/models/simt-embed-v1-int8/', import.meta.url).pathname;

  it('binds the input policy and the onnxruntime version', async () => {
    const real = await describeModel(dir);
    assert.equal(real.inputPolicy, 'single-exact-v1');
    assert.match(real.runtime.onnxruntime, /^\d+\.\d+\.\d+/);
    const bumped = await describeModel(dir, { runtimeVersion: '99.0.0' });
    assert.equal(bumped.runtime.onnxruntime, '99.0.0');
    assert.notDeepEqual(bumped, real);
    assert.deepEqual(await describeModel(dir, { runtimeVersion: real.runtime.onnxruntime }), real);
  });

  it('changes the encoder key and vector identity when the runtime version changes', async () => {
    const policyFor = (runtimeVersion) => describeModel(dir, { runtimeVersion });
    const endpoint = { mode: 'builtin', model: MODEL };
    const keyFor = async (runtimeVersion) => {
      await setBuiltinAdapterLoader(async () => ({
        MODELS: { [MODEL]: { dir } },
        MODEL_NAME: MODEL,
        MODEL_DIR: dir,
        describeModel: (modelDir) => describeModel(modelDir, { runtimeVersion }),
        createEmbedder: async () => ({ embed: async () => new Float32Array(384), release: async () => {} }),
      }));
      const encoder = await describeEncoder(endpoint, {});
      return { key: encoder.key, identity: embeddingIdentity(encoder, 384) };
    };
    try {
      const a = await keyFor('1.21.0');
      const b = await keyFor('1.22.0');
      assert.deepEqual(await keyFor('1.21.0'), a);
      assert.notEqual(a.key, b.key);
      assert.notEqual(a.identity, b.identity);
      assert.notDeepEqual(await policyFor('1.21.0'), await policyFor('1.22.0'));
    } finally {
      await setBuiltinAdapterLoader(null);
    }
  });
});

describe('embedBuiltin: unavailable adapter', () => {
  it('returns null, not zero vectors, when the adapter cannot load', async () => {
    await setBuiltinAdapterLoader(async () => {
      throw new Error('adapter missing');
    });
    try {
      assert.equal(await embedBuiltin(MODEL, 'fix the auth bug'), null);
      assert.equal(await embedBuiltinBatch(MODEL, ['fix the auth bug']), null);
      const probe = await probeBuiltinEmbed(MODEL);
      assert.equal(probe.ok, false);
      assert.equal(probe.dimensions, null);
      assert.match(probe.error, /adapter missing/);
    } finally {
      await setBuiltinAdapterLoader(null);
    }
  });

  it('refuses a model name this build does not bundle', async () => {
    assert.equal(await embedBuiltin('nomic-embed-code', 'fix the bug'), null);
    assert.equal(await embedBuiltinBatch('nomic-embed-code', ['fix the bug']), null);
    const refused = await probeBuiltinEmbed('nomic-embed-code');
    assert.equal(refused.ok, false);
    assert.match(refused.error, /unknown builtin model/);
    assert.match(refused.error, /simt-embed-v1-int8/);
    // A refused name must not poison the bundled one.
    const bundled = await probeBuiltinEmbed(MODEL);
    assert.equal(bundled.ok, true);
  });

  it('reports ready after the adapter is restored', async () => {
    const probe = await probeBuiltinEmbed(MODEL);
    assert.equal(probe.ok, true);
    assert.equal(probe.dimensions, 384);
  });
});

describe('embedBuiltin: model registry', () => {
  // Two registered names, two model directories: the name decides which directory is
  // described and loaded, so vectors from one model can never be stamped as the other's.
  async function stageModelDir(dir, hiddenSize) {
    await mkdir(join(dir, 'onnx'), { recursive: true });
    await writeFile(join(dir, 'config.json'), `{"hidden_size":${hiddenSize}}`);
    await writeFile(join(dir, 'tokenizer.json'), '{"truncation":{"max_length":128}}');
    await writeFile(join(dir, 'tokenizer_config.json'), '{}');
    await writeFile(join(dir, 'onnx/model_int8.onnx'), `weights-${hiddenSize}`);
  }

  it('resolves each registered name to its own directory', async () => {
    const dirA = await tempDir('embed-registry-a-');
    const dirB = await tempDir('embed-registry-b-');
    await stageModelDir(dirA, 2);
    await stageModelDir(dirB, 3);
    await setBuiltinAdapterLoader(async () => ({
      MODELS: { 'model-a': { dir: dirA }, 'model-b': { dir: dirB } },
      describeModel,
      createTokenizer: () => ({ maxLength: 128 }),
      createEmbedder: async (dir) => {
        const vector = () => (dir === dirA ? new Float32Array([1, 0]) : new Float32Array([0, 1, 0]));
        return { embed: vector, embedBatch: async (inputs) => inputs.map(vector), release: async () => {} };
      },
    }));
    try {
      const probeA = await probeBuiltinEmbed('model-a');
      assert.equal(probeA.ok, true);
      assert.equal(probeA.dimensions, 2);
      assert.deepEqual(await embedBuiltin('model-a', 'alpha'), new Float32Array([1, 0]));
      const probeB = await probeBuiltinEmbed('model-b');
      assert.equal(probeB.ok, true);
      assert.equal(probeB.dimensions, 3);
      assert.deepEqual(await embedBuiltin('model-b', 'alpha'), new Float32Array([0, 1, 0]));
      // The single-slot session cache must not serve one model's vectors to the other.
      assert.deepEqual(await embedBuiltin('model-a', 'beta'), new Float32Array([1, 0]));
    } finally {
      await setBuiltinAdapterLoader(null);
    }
  });

  it('refuses a name the registry does not carry, listing every bundled name', async () => {
    const dirA = await tempDir('embed-registry-refuse-a-');
    await stageModelDir(dirA, 2);
    await setBuiltinAdapterLoader(async () => ({
      MODELS: { 'model-a': { dir: dirA }, 'model-b': { dir: await tempDir('embed-registry-refuse-b-') } },
      describeModel,
      createTokenizer: () => ({ maxLength: 128 }),
      createEmbedder: async () => ({ embed: async () => new Float32Array([1, 0]), release: async () => {} }),
    }));
    try {
      const refused = await probeBuiltinEmbed('model-c');
      assert.equal(refused.ok, false);
      assert.equal(refused.cause, 'unknown-model');
      assert.match(refused.error, /unknown builtin model "model-c"/);
      assert.match(refused.error, /"model-a"/);
      assert.match(refused.error, /"model-b"/);
      // A refused name must not poison a registered one.
      const carried = await probeBuiltinEmbed('model-a');
      assert.equal(carried.ok, true);
    } finally {
      await setBuiltinAdapterLoader(null);
    }
  });

  it('an adapter without a registry keeps the single-model comparison', async () => {
    const dir = await tempDir('embed-registry-legacy-');
    await stageModelDir(dir, 2);
    await setBuiltinAdapterLoader(async () => ({
      MODEL_NAME: 'legacy-model', MODEL_DIR: dir,
      describeModel,
      createTokenizer: () => ({ maxLength: 128 }),
      createEmbedder: async () => ({ embed: async () => new Float32Array([1, 0]), release: async () => {} }),
    }));
    try {
      const ok = await probeBuiltinEmbed('legacy-model');
      assert.equal(ok.ok, true);
      const refused = await probeBuiltinEmbed('some-other-model');
      assert.equal(refused.ok, false);
      assert.match(refused.error, /unknown builtin model "some-other-model"; this build bundles "legacy-model"/);
    } finally {
      await setBuiltinAdapterLoader(null);
    }
  });
});

describe('index: builtin availability', () => {
  it('rebuilds under the same name when tokenizer or model bytes change', async () => {
    const root = await stageRepo({ local: { embed: { model: MODEL } } });
    const dir = await tempDir('embed-model-identity-');
    await mkdir(join(dir, 'onnx'));
    await writeFile(join(dir, 'config.json'), '{"hidden_size":2}');
    await writeFile(join(dir, 'tokenizer.json'), '{"truncation":{"max_length":128}}');
    await writeFile(join(dir, 'tokenizer_config.json'), '{}');
    await writeFile(join(dir, 'onnx/model_int8.onnx'), 'one');
    let sessions = 0;
    let releases = 0;
    await setBuiltinAdapterLoader(async () => ({
      MODEL_NAME: MODEL, MODEL_DIR: dir, describeModel,
      createTokenizer: () => ({ maxLength: 128 }),
      createEmbedder: async () => {
        sessions += 1;
        const vector = () => new Float32Array([1, 0]);
        return {
          embed: vector,
          embedBatch: async (inputs) => inputs.map(vector),
          release: async () => { releases += 1; },
        };
      },
    }));
    try {
      const build = () => reindex(root, { embed: true });
      assert.equal((await build()).embedState, 'embedded');
      const first = (await readEmbeddings(root))[0].encoder;
      assert.equal((await build()).embedState, 'cached');
      assert.equal(sessions, 1);
      await writeFile(join(dir, 'tokenizer_config.json'), '{"clean_up_tokenization_spaces":false}');
      const stale = await readEmbeddings(root);
      assert.deepEqual(rankByCosine(stale, await embedTaskQuery(root, 'alpha', { embed: true })), []);
      assert.equal((await build()).embedState, 'embedded');
      assert.notEqual((await readEmbeddings(root))[0].encoder, first);
      const second = (await readEmbeddings(root))[0].encoder;
      await writeFile(join(dir, 'onnx/model_int8.onnx'), 'two');
      assert.equal((await build()).embedState, 'embedded');
      assert.notEqual((await readEmbeddings(root))[0].encoder, second);
      assert.equal(sessions, 3);
      assert.equal(releases, 2);

      const builtinRows = await readEmbeddings(root);
      await writeFile(join(root, 'simt.json'), JSON.stringify({
        local: { embed: { url: 'http://127.0.0.1:11434/v1', model: MODEL } },
      }));
      const http = await reindex(root, { embed: true, fetchImpl: (_, { body }) => Response.json({
        model: MODEL, data: JSON.parse(body).input.map(() => ({ embedding: [0, 1] })),
      }) });
      assert.equal(http.embedState, 'embedded');
      assert.notEqual((await readEmbeddings(root))[0].encoder, builtinRows[0].encoder);
    } finally {
      await setBuiltinAdapterLoader(null);
    }
  });

  it('keeps the prior generation on a failed HTTP rebuild and replaces it on retry', async () => {
    const endpoint = { url: 'http://127.0.0.1:11434/v1', model: MODEL };
    const manifest = (revision) => ({ local: { embed: { ...endpoint, revision } } });
    const root = await stageRepo(manifest('one'));
    for (let index = 0; index < 34; index += 1) {
      await writeFile(join(root, 'src', `chunk-${index}.mjs`), 'export const chunk = 42;\n');
    }
    await git(['-C', root, 'add', '-A']);
    const response = ({ body }) => Response.json({
      model: MODEL, data: JSON.parse(body).input.map(() => ({ embedding: [1, 0] })),
    });
    const build = (fetchImpl) => reindex(root, { embed: true, fetchImpl });
    assert.equal((await build((_, opts) => response(opts))).embedState, 'embedded');
    const prior = await readEmbeddings(root);
    assert.equal(prior.length, 36);

    await writeFile(join(root, 'simt.json'), JSON.stringify(manifest('two')));
    let requests = 0;
    const failed = await build((_, opts) => {
      requests += 1;
      return requests === 1 ? response(opts) : new Response('interrupted', { status: 503 });
    });
    assert.equal(failed.embedState, 'failed');
    assert.equal(requests, 2);
    assert.deepEqual(await readEmbeddings(root), prior);
    assert.equal((await build((_, opts) => response(opts))).embedState, 'embedded');
    const rebuilt = await readEmbeddings(root);
    assert.equal(rebuilt.length, prior.length);
    assert.notEqual(rebuilt[0].encoder, prior[0].encoder);
    assert.ok(rebuilt.every((row) => row.encoder === rebuilt[0].encoder));

    const db = new DatabaseSync(join(root, SQLITE_FILE));
    try {
      db.exec("update vectors set encoder = null where node_id = (select min(node_id) from vectors)");
    } finally {
      db.close();
    }
    assert.deepEqual(await readEmbeddings(root), []);
    assert.equal((await build((_, opts) => response(opts))).embedState, 'embedded');
    assert.equal((await readEmbeddings(root)).length, prior.length);
  });

  it('writes no vectors when the adapter is missing, then embeds once it is back', async () => {
    const root = await stageRepo({ local: { embed: { model: MODEL } } });

    await setBuiltinAdapterLoader(async () => {
      throw new Error('adapter missing');
    });
    try {
      const unavailable = await reindex(root, { embed: true });
      assert.equal(unavailable.embedState, 'unavailable');
      assert.equal(unavailable.embeddings, 0);
      assert.match(unavailable.embedError, /adapter missing/);
    } finally {
      await setBuiltinAdapterLoader(null);
    }

    // The failed run stored nothing, so the next run has to embed rather than trust a
    // cache entry it never wrote.
    const embedded = await reindex(root, { embed: true });
    assert.equal(embedded.embedState, 'embedded');
    assert.ok(embedded.embeddings > 0, `expected stored vectors, got ${embedded.embeddings}`);

    const cached = await reindex(root, { embed: true });
    assert.equal(cached.embedState, 'cached');
  });

  it('fails the index command with the reason and a remedy, in text and JSON', async () => {
    const root = await stageRepo({ local: { embed: { model: MODEL } } });
    await setBuiltinAdapterLoader(async () => {
      throw new Error('adapter missing');
    });
    try {
      const text = await capture(() => indexCommand([], { root, embed: true }));
      const printed = `${text.stdout}${text.stderr}`;
      assert.equal(text.code, 1);
      assert.match(printed, /did not load \(adapter missing\)/);
      assert.match(printed, /install @simt-dev\/embed/);
      assert.match(printed, /local\.embed\.url/);

      const json = await capture(() => indexCommand([], { root, embed: true, json: true }));
      const payload = JSON.parse(json.stdout);
      assert.equal(json.code, 1);
      assert.equal(payload.ok, false);
      assert.equal(payload.embedState, 'unavailable');
      assert.match(payload.embedError, /adapter missing/);
      assert.match(payload.remedy, /install @simt-dev\/embed/);
    } finally {
      await setBuiltinAdapterLoader(null);
    }
  });

  it('points a model-name typo at the model, not at the adapter', async () => {
    const root = await stageRepo({ local: { embed: { model: 'nomic-embed-code' } } });
    const result = await capture(() => indexCommand([], { root, embed: true }));
    const printed = `${result.stdout}${result.stderr}`;
    assert.equal(result.code, 1);
    assert.match(printed, /unknown builtin model "nomic-embed-code"/);
    assert.match(printed, /simt-embed-v1-int8/);
    assert.match(printed, /local\.embed\.model/);
    assert.doesNotMatch(printed, /install @simt-dev\/embed/);
  });

  it('records the endpoint error on a failed HTTP arm', async () => {
    const root = await stageRepo({ local: { embed: { url: 'http://127.0.0.1:9/v1', model: 'nomic-embed' } } });
    const failed = await reindex(root, {
      embed: true,
      fetchImpl: async () => {
        throw new Error('socket closed early');
      },
    });
    assert.equal(failed.embedState, 'failed');
    assert.match(failed.embedError, /socket closed early/);
  });

  it('treats a stored zero vector as missing instead of cached', async () => {
    const root = await stageRepo({ local: { embed: { model: MODEL } } });
    const first = await reindex(root, { embed: true });
    assert.equal(first.embedState, 'embedded');

    // A placeholder row, as the old unavailable path wrote it: right model, right
    // dimension, no signal. Asking the next build to trust it is how the dense
    // channel stayed dead.
    const db = new DatabaseSync(join(root, SQLITE_FILE));
    db.exec('update vectors set vec = zeroblob(dims * 4)');
    db.close();

    const rebuilt = await reindex(root, { embed: true });
    assert.equal(rebuilt.embedState, 'embedded', 'a zero vector must not satisfy the cache');
  });
});

describe('resetBuiltinEmbedder', () => {
  it('resets the cached state without throwing', async () => {
    await resetBuiltinEmbedder();
    // Calling again is idempotent.
    await resetBuiltinEmbedder();
  });

  it('reloads after a reset, and concurrent first calls share the load', async () => {
    await resetBuiltinEmbedder();
    const first = await probeBuiltinEmbed(MODEL);
    assert.equal(first.ok, true);

    await resetBuiltinEmbedder();
    const [left, right] = await Promise.all([probeBuiltinEmbed(MODEL), probeBuiltinEmbed(MODEL)]);
    assert.equal(left.ok, true);
    assert.equal(right.ok, true);
  });
});

after(() => resetBuiltinEmbedder());
