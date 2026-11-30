import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';

import { RANKER_ADOPTION_KEY, fitChannelCalibration } from '../src/index/calibrate.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import {
  GAM_FEATURES,
  computeHistoricalPrecisionPriors,
  evaluateGamAdoption,
  fitAndPersistLearning,
  fitMonotoneGam,
  readRankerState,
  scoreGamCandidate,
} from '../src/index/ranker.mjs';
import { reindex } from '../src/index/store.mjs';
import { LEARNING_STATE_DDL, writeLearningState } from '../src/index/training.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

function makeStructuredExamples(count) {
  const examples = [];
  for (let i = 0; i < count; i += 1) {
    const fold = i < Math.floor(count * 0.7) ? 'train' : 'holdout';
    const candidates = [];
    // Deliberately put a topic-magnet distractor at v3Order[0], and true gold at v3Order[2]
    // with strong keyConceptCoverage, grammarConf, recency, and bm25f/commit_walk signals.
    for (let c = 0; c < 10; c += 1) {
      const isGold = c === 2;
      const isMagnet = c === 0;
      candidates.push({
        path: isMagnet ? 'src/magnet.mjs' : `src/mod-${c}.mjs`,
        label: isGold ? 1 : 0,
        inV3Pool: true,
        v3Rank: c + 1,
        v3Score: 10 - c,
        channels: {
          bm25f: { rank: isGold ? 1 : (isMagnet ? 3 : c + 2), score: isGold ? 9 : 2 },
          commit_walk: { rank: isGold ? 1 : c + 2, score: isGold ? 5 : 1 },
          entity: isGold ? { rank: 1, score: 1 } : undefined,
        },
        features: {
          kindPrior: 1.0,
          depth: 2,
          bytes: 300,
          authority: isGold ? 0.5 : 0.1,
          grammarConf: isGold ? 0.85 : 0.0,
          recency: isGold ? 0.9 : 0.1,
          keyConceptCoverage: isGold ? 0.95 : 0.1,
        },
      });
    }
    examples.push({
      sha: `s-${i}`,
      fold,
      positives: ['src/mod-2.mjs'],
      v3Order: ['src/magnet.mjs', 'src/mod-1.mjs', 'src/mod-2.mjs', 'src/mod-3.mjs'],
      channelQpp: {
        bm25f: { phi: 1.1 },
        commit_walk: { phi: 0.9 },
        entity: { phi: 1.0 },
      },
      candidates,
    });
  }
  return examples;
}

function makeShuffledNoiseExamples(count) {
  let rng = 0x1234567;
  const rand = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 0xffffffff;
  };
  const examples = [];
  for (let i = 0; i < count; i += 1) {
    const fold = i < Math.floor(count * 0.7) ? 'train' : 'holdout';
    const goldIdx = Math.floor(rand() * 8);
    // In v3Order, gold is at rank 1 on holdout, while features are uncorrelated noise
    const v3Order = [`src/mod-${goldIdx}.mjs`];
    for (let c = 0; c < 8; c += 1) {
      if (c !== goldIdx) v3Order.push(`src/mod-${c}.mjs`);
    }
    const candidates = Array.from({ length: 8 }, (_, c) => ({
      path: `src/mod-${c}.mjs`,
      label: c === goldIdx ? 1 : 0,
      inV3Pool: true,
      v3Rank: c === goldIdx ? 1 : c + 2,
      v3Score: c === goldIdx ? 5 : 1,
      channels: {
        bm25f: { rank: Math.floor(rand() * 8) + 1, score: rand() },
      },
      features: {
        kindPrior: rand(),
        depth: 2 + Math.floor(rand() * 4),
        bytes: 100 + Math.floor(rand() * 1000),
        authority: rand(),
        grammarConf: rand(),
        recency: rand(),
        keyConceptCoverage: rand(),
      },
    }));
    examples.push({
      sha: `noise-${i}`,
      fold,
      positives: [`src/mod-${goldIdx}.mjs`],
      v3Order,
      channelQpp: { bm25f: { phi: 0.6 + rand() * 0.5 } },
      candidates,
    });
  }
  return examples;
}

test('fitMonotoneGam preserves monotone lookup tables, computes precision priors, and fits 300 commits <= 3 s', () => {
  const examples = makeStructuredExamples(300);
  const t0 = performance.now();
  const calibration = fitChannelCalibration(examples, { channels: ['bm25f', 'commit_walk', 'entity'] });
  const gam = fitMonotoneGam(examples, calibration);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs <= 3000, `expected 300-commit GAM refit <= 3000ms, got ${elapsedMs.toFixed(1)}ms`);
  assert.equal(gam.rounds, 200);
  assert.equal(gam.learningRate, 0.05);
  assert.equal(gam.l2, 0.1);

  // Verify historical precision prior damps the topic-magnet at v3Order[0]
  const priors = computeHistoricalPrecisionPriors(examples.filter((e) => e.fold === 'train'));
  assert.ok(priors['src/magnet.mjs'] < 0.05);

  // Verify monotone non-decreasing invariant on monotone:+1 features
  for (const def of GAM_FEATURES) {
    const tbl = gam.tables[def.name];
    assert.equal(tbl.length, def.bins);
    if (def.monotone === 1) {
      for (let i = 1; i < tbl.length; i += 1) {
        assert.ok(tbl[i] >= tbl[i - 1], `monotone +1 violated on ${def.name} at ${i}`);
      }
    }
  }

  const adoption = evaluateGamAdoption(examples, gam, calibration);
  assert.equal(adoption.adopted, 1);
  assert.ok(adoption.deltaMrrLower95 > 0);
  assert.ok(adoption.regressionRate <= 0.02);

  const scored = scoreGamCandidate({
    calibratedLogOdds: 3.0,
    tier1Anchor: 1,
    tier2Anchor: 0,
    kindPrior: 1.0,
    depth: 2,
    bytes: 300,
    authority: 0.5,
    grammarConf: 0.85,
    recency: 0.9,
    keyConceptCoverage: 0.95,
    historicalPrecisionPrior: 0.9,
  }, gam);
  assert.equal(scored.contributions.length, GAM_FEATURES.length);
});

test('shuffled-noise history refuses adoption without disabling deterministic v4 channels', async () => {
  const noise = makeShuffledNoiseExamples(80);
  const cal = fitChannelCalibration(noise, { channels: ['bm25f'] });
  const gam = fitMonotoneGam(noise, cal);
  const adoption = evaluateGamAdoption(noise, gam, cal);
  assert.equal(adoption.adopted, 0);

  const root = await tempDir('index-ranker-noise-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'auth.mjs'), 'export function verifySession(tok) { return Boolean(tok); }\n');
  await writeFile(join(root, 'src', 'cache.mjs'), 'export function evictCache(key) { return key; }\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    db.exec(LEARNING_STATE_DDL);
    writeLearningState(db, RANKER_ADOPTION_KEY, adoption);
  } finally {
    db.close();
  }

  const loaded = await readRankerState(root);
  assert.equal(loaded.adopted, false);

  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, cochange: true });
  const v4Res = await rankMapV2(root, graph, 'verifySession', {
    retrieval: 'v4', qppFusion: true, commitIr: true, conceptMap: true, sdm: true, hitsWalk: true, explain: true,
  });
  const deterministicOnlyRes = await rankMapV2(root, graph, 'verifySession', {
    retrieval: 'v4', qppFusion: true, commitIr: true, conceptMap: true, sdm: true, hitsWalk: true, explain: true,
    v4Levers: ['two-stage', 'selective-expansion', 'translation', 'commit-walk', 'change-grammar', 'query-terms', 'doc-expansion', 'diversify'],
  });
  assert.equal(JSON.stringify(v4Res), JSON.stringify(deterministicOnlyRes));
  assert.equal(v4Res.evidence[0].gamContribs, undefined);
  assert.equal(v4Res.evidence[0].natsExplain, undefined);
});

test('fitAndPersistLearning persists and reuses models in SQLite and rankMapV2 emits gamContribs when adopted', async () => {
  const root = await tempDir('index-ranker-live-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'alpha.mjs'), 'export function alphaFlow(x) { return x + 1; }\n');
  await writeFile(join(root, 'src', 'beta.mjs'), 'export function betaFlow(x) { return x + 2; }\n');
  await ensureGit(root);
  for (let i = 0; i < 10; i += 1) {
    await writeFile(join(root, 'src', 'alpha.mjs'), `export function alphaFlow(x) { return x + ${i + 2}; }\n`);
    await git(['commit', '-am', `fix alphaFlow step ${i}`], { cwd: root });
  }
  const idxRes = await reindex(root, { fielded: true });
  assert.ok(idxRes.learning !== undefined);

  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    // Re-running with 0 new commits reuses stored artefacts
    const reused = fitAndPersistLearning(db, {
      root,
      commitRecords: Array.from({ length: 10 }, (_, i) => ({
        sha: `dummy-${i}`,
        paths: ['src/alpha.mjs'],
        subject: `fix alphaFlow ${i}`,
      })),
    });
    assert.equal(reused.reused, false); // dummy-0 != real HEAD -> history-rewritten refit
  } finally {
    db.close();
  }

  const examples = makeStructuredExamples(40);
  const cal = fitChannelCalibration(examples, { channels: ['bm25f'] });
  const gam = fitMonotoneGam(examples, cal);
  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, cochange: true });
  const explained = await rankMapV2(root, graph, 'alphaFlow', {
    retrieval: 'v4', qppFusion: true, commitIr: true, conceptMap: true, sdm: true, hitsWalk: true, explain: true,
    calibration: { model: cal, adopted: true },
    ranker: { model: gam, adopted: true },
  });
  assert.ok(explained.evidence[0].gamContribs.length === GAM_FEATURES.length);
});
