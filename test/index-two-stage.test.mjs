import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { STAGE1_CAPS, buildV4ChannelRegistry, createChannelRegistry } from '../src/index/channels.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { isModernRetrieval, isV3OrHigher, retrievalMode } from '../src/index/retrieval-mode.mjs';
import { reindex } from '../src/index/store.mjs';
import { git, simt, tempDir } from './fixture.mjs';

async function stageFiles(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
}

test('retrievalMode accepts v4 while keeping v3 as the default', () => {
  assert.equal(retrievalMode(undefined), 'v3');
  assert.equal(retrievalMode('v4'), 'v4');
  assert.equal(isModernRetrieval('v4'), true);
  assert.equal(isV3OrHigher('v4'), true);
  assert.equal(retrievalMode('v99'), null);
});

test('channel registry validates descriptors and computes deterministic stage-1 pools', async () => {
  assert.throws(() => createChannelRegistry([{ id: 'bad' }]), /produce/);
  const registry = buildV4ChannelRegistry([
    {
      id: 'extra_probe',
      weight: 2.0,
      produce: () => [{ path: 'src/extra.mjs', score: 0.9 }],
    },
  ]);
  const evaluated = await registry.evaluate({
    tier1: [{ path: 'src/a.mjs', tier: 1 }],
    tier2: [],
    effectiveLexical: [{ path: 'src/b.mjs', score: 1 }],
    hasScope: false,
    stems: [],
    fileGraph: { resolver: [], pagerank: [] },
    directional: false,
    directionalHits: [],
    commitHits: [],
    couplingHits: [],
    embeddingHits: [],
  });
  assert.equal(evaluated.lists.some((entry) => entry.id === 'extra_probe'), true);
  assert.deepEqual([...evaluated.stage1Pool].sort(), ['src/a.mjs', 'src/b.mjs', 'src/extra.mjs']);
  assert.equal(STAGE1_CAPS.bm25f, 200);
  assert.equal(STAGE1_CAPS.commit_ir, 80);
});

test('v4 two-stage candidate generation lifts deep BM25F/commit_ir candidates into top 30 without moving v3', async () => {
  const dir = await tempDir('two-stage-');
  const files = {
    'package.json': '{"name":"two-stage-fixture","type":"module"}\n',
    '.gitignore': '.simt/\n',
  };
  // 32 worker files match "quota telemetry" in code (worker_00 extra-dense for QPP variance;
  // worker_01..31 slightly shorter than deep_target so deep_target sits at BM25F rank 33).
  // 32 ledger files have newer commits mentioning "quota telemetry settlement" (ledger_00
  // extra-dense for commit_ir QPP variance) so deep_target sits at commit_ir rank 33.
  files['src/noise/worker_00.mjs'] =
    'export function quotaTelemetryWorker00() { const quota = 1; const telemetry = 1; return quota + telemetry + quota; }\n';
  const workerPad = Array.from({ length: 10 }, (_, j) => `const w${j} = ${j};`).join(' ');
  for (let i = 1; i < 36; i += 1) {
    const pad = String(i).padStart(2, '0');
    files[`src/noise/worker_${pad}.mjs`] =
      `export function worker${pad}() { const quota = 1; const telemetry = 1; ${workerPad} return quota + telemetry + w0; }\n`;
  }
  for (let i = 0; i < 40; i += 1) {
    const pad = String(i).padStart(2, '0');
    files[`src/ledger/entry_${pad}.mjs`] = `export function ledgerEntry${pad}() { return ${i}; }\n`;
  }
  const deepBody = (v) =>
    `export function handler() { const quota = ${v}; const telemetry = 1; `
    + Array.from({ length: 11 }, (_, i) => `const item${i} = ${i};`).join(' ')
    + ' return quota + telemetry + item0; }\n';
  files['src/zz_billing/deep_target.mjs'] = deepBody(1);

  await stageFiles(dir, files);
  await git(['init', '-q'], { cwd: dir });
  await git(['add', '.'], { cwd: dir });
  await git(['commit', '-qm', 'initial tree'], { cwd: dir });

  // Oldest commits touch weak ledger entries, then deep_target (commit_ir rank 32+), then 36 newer commits.
  for (let i = 36; i < 40; i += 1) {
    const pad = String(i).padStart(2, '0');
    const rel = `src/ledger/entry_${pad}.mjs`;
    await stageFiles(dir, { [rel]: `export function ledgerEntry${pad}() { return ${i + 1}; }\n` });
    await git(['add', rel], { cwd: dir });
    await git(['commit', '-qm', `settlement note ${pad}`], { cwd: dir });
  }
  await stageFiles(dir, {
    'src/zz_billing/deep_target.mjs': deepBody(2),
  });
  await git(['add', 'src/zz_billing/deep_target.mjs'], { cwd: dir });
  await git(['commit', '-qm', 'quota telemetry settlement fix'], { cwd: dir });
  for (let i = 0; i < 36; i += 1) {
    const pad = String(i).padStart(2, '0');
    const rel = `src/ledger/entry_${pad}.mjs`;
    await stageFiles(dir, {
      [rel]: `export function ledgerEntry${pad}() { return ${i + 1}; }\n`,
    });
    await git(['add', rel], { cwd: dir });
    const msg = i === 0
      ? 'quota telemetry settlement quota telemetry settlement audit 00'
      : `quota telemetry settlement audit ${pad}`;
    await git(['commit', '-qm', msg], { cwd: dir });
  }

  await reindex(dir, { fielded: true });
  const graph = await loadLiveGraph(dir, {
    fielded: true,
    nativeLexical: true,
    binding: true,
    cochange: true,
    commitIr: true,
  });

  const task = 'quota telemetry settlement';
  const v3Result = await rankMapV2(dir, graph, task, {
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
  });
  const v4Result = await rankMapV2(dir, graph, task, {
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    retrieval: 'v4',
  });

  const v3Top30 = v3Result.ranked.slice(0, 30).map((row) => row.path);
  const v4Top30 = v4Result.ranked.slice(0, 30).map((row) => row.path);
  assert.equal(v3Top30.includes('src/zz_billing/deep_target.mjs'), false);
  assert.equal(v4Top30.includes('src/zz_billing/deep_target.mjs'), true);
  assert.equal(v4Result.stage1Count > 30, true);

  const boosted = await rankMapV2(dir, graph, task, {
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    retrieval: 'v4',
    channels: [
      {
        id: 'probe',
        weight: 8.0,
        produce: () => [{ path: 'src/ledger/entry_10.mjs', score: 1 }],
      },
    ],
  });
  assert.equal(boosted.ranked[0].path, 'src/ledger/entry_10.mjs');

  const cliOut = await simt(['map', '--task', task, '--retrieval', 'v4', '--json'], { cwd: dir });
  assert.equal(cliOut.code, 0);
  const parsed = JSON.parse(cliOut.stdout);
  assert.equal(parsed.ok, true);
});
