// Tests for the builtin embed path: config parsing, the module contract, the
// unavailable-adapter contract, and the index routing.
//
// "Adapter absent" is simulated through setBuiltinAdapterLoader rather than by
// renaming node_modules: the test must not change the machine it runs on.

import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { parseLocalConfig } from '../src/local/config.mjs';
import {
  embedBuiltin,
  embedBuiltinBatch,
  probeBuiltinEmbed,
  resetBuiltinEmbedder,
  setBuiltinAdapterLoader,
} from '../src/index/embed-builtin.mjs';
import { reindex, SQLITE_FILE } from '../src/index/store.mjs';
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

describe('embedBuiltin: unavailable adapter', () => {
  it('returns null, not zero vectors, when the adapter cannot load', async () => {
    setBuiltinAdapterLoader(async () => {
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
      setBuiltinAdapterLoader(null);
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

describe('index: builtin availability', () => {
  it('writes no vectors when the adapter is missing, then embeds once it is back', async () => {
    const root = await stageRepo({ local: { embed: { model: MODEL } } });

    setBuiltinAdapterLoader(async () => {
      throw new Error('adapter missing');
    });
    try {
      const unavailable = await reindex(root, { embed: true });
      assert.equal(unavailable.embedState, 'unavailable');
      assert.equal(unavailable.embeddings, 0);
      assert.match(unavailable.embedError, /adapter missing/);
    } finally {
      setBuiltinAdapterLoader(null);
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
    setBuiltinAdapterLoader(async () => {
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
      setBuiltinAdapterLoader(null);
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
