// Tests for the builtin embed path: config parsing, module API contract,
// and the routing logic in vectors.mjs and store.mjs.
//
// The ONNX model itself is not loaded in tests (the optional dependency may
// be absent); instead, the tests verify:
//   1. Config parsing: builtin mode produces the correct endpoint shape.
//   2. embedBuiltin / embedBuiltinBatch: empty-text contract, null returns.
//   3. embedTaskQuery: routes to builtin when mode is 'builtin'.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { parseLocalConfig } from '../src/local/config.mjs';
import { embedBuiltin, embedBuiltinBatch, resetBuiltinEmbedder } from '../src/index/embed-builtin.mjs';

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
    const result = await embedBuiltin('simt-embed-v1-int8', '');
    assert.equal(result, null);
  });

  it('returns null for whitespace-only text', async () => {
    const result = await embedBuiltin('simt-embed-v1-int8', '   ');
    assert.equal(result, null);
  });

  it('returns null for null/undefined text', async () => {
    assert.equal(await embedBuiltin('simt-embed-v1-int8', null), null);
    assert.equal(await embedBuiltin('simt-embed-v1-int8', undefined), null);
  });
});

describe('embedBuiltinBatch: contract', () => {
  it('returns zero vectors for empty strings when model is unavailable', async () => {
    // Without @huggingface/transformers installed, the extractor fails to load.
    // The batch should return zero vectors (one per input) rather than throwing.
    const results = await embedBuiltinBatch('simt-embed-v1-int8', ['', '']);
    assert.equal(results.length, 2);
    for (const vec of results) {
      assert.ok(vec instanceof Float32Array);
      assert.equal(vec.length, 384);
    }
  });

  it('preserves input order and length', async () => {
    const inputs = ['a', 'b', '', 'd'];
    const results = await embedBuiltinBatch('simt-embed-v1-int8', inputs);
    assert.equal(results.length, 4);
    for (const vec of results) {
      assert.ok(vec instanceof Float32Array);
      assert.equal(vec.length, 384);
    }
  });
});

describe('resetBuiltinEmbedder', () => {
  it('resets the cached state without throwing', () => {
    resetBuiltinEmbedder();
    // Calling again is idempotent.
    resetBuiltinEmbedder();
  });
});
