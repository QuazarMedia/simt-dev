import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { kindPriorFor } from '../src/brief/kind.mjs';
import { BM25F_FIELDS, fieldQueryTerms } from '../src/index/bm25f.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import {
  FILE_RECENCY_KEY,
  GAM_FEATURES,
  SHRINKAGE_ETA,
  applyGamRanker,
  buildFeatureVector,
  computeDeltaMax,
  evaluateGamAdoption,
  fitAndPersistLearning,
  fitMonotoneGam,
  poolStatsForCandidates,
  readRankerState,
} from '../src/index/ranker.mjs';
import { RANKER_V5_ADOPTION_KEY } from '../src/index/calibrate.mjs';
import { readRankerSupportBatch } from '../src/index/ranker-guard.mjs';
import { reindex } from '../src/index/store.mjs';
import { buildTrainingSet, readLearningState, writeLearningState } from '../src/index/training.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

function makeShuffledNoisePool(seed, count = 80) {
  let rng = seed >>> 0;
  const rand = () => {
    rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
    return rng / 0xffffffff;
  };
  const examples = [];
  for (let i = 0; i < count; i += 1) {
    const fold = i < Math.floor(count * 0.7) ? 'train' : 'holdout';
    const goldIdx = Math.floor(rand() * 8);
    const order = [`src/mod-${goldIdx}.mjs`];
    for (let c = 0; c < 8; c += 1) {
      if (c !== goldIdx) order.push(`src/mod-${c}.mjs`);
    }
    const candidates = Array.from({ length: 8 }, (_, c) => ({
      path: `src/mod-${c}.mjs`,
      label: c === goldIdx ? 1 : 0,
      inStage1: true,
      inV3Pool: true,
      baseScore: c === goldIdx ? 5 : 1 + rand() * 0.5,
      channels: {
        bm25f: { rank: Math.floor(rand() * 8) + 1, score: rand() * 5 },
        commit_walk: { rank: Math.floor(rand() * 8) + 1, score: rand() * 3 },
      },
      features: {
        kindPrior: rand() * 1.5,
        grammarConf: rand(),
        recency: rand(),
        commitCount: Math.floor(rand() * 50),
        keyConceptCoverage: rand(),
      },
    }));
    examples.push({
      sha: `noise-${seed}-${i}`,
      fold,
      positives: [`src/mod-${goldIdx}.mjs`],
      stage1Order: order,
      v3Order: order,
      candidates,
    });
  }
  return examples;
}

test('LF11 serve-time GAM features match training.mjs within 1e-6 across all 12 features including recency, weighted keyConceptCoverage, and ADR kindPrior', async () => {
  const root = await tempDir('lf11-feature-parity-');
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'notes', 'arch'), { recursive: true });
  await writeFile(
    join(root, 'src', 'auth.mjs'),
    'export function authenticateToken(token) { return token && token.length > 0; }\n',
  );
  await writeFile(
    join(root, 'src', 'helper.mjs'),
    'export function normalizeToken(raw) { return String(raw ?? "").trim(); }\n',
  );
  await writeFile(
    join(root, 'notes', 'arch', '0001-auth-token.md'),
    '# ADR-001: Auth Token\n\nStatus: Accepted\n\nUse authenticateToken for session validation.\n',
  );
  await ensureGit(root);
  for (let i = 0; i < 12; i += 1) {
    await writeFile(
      join(root, 'src', 'auth.mjs'),
      `export function authenticateToken(token) { return token && token.length > ${i + 1}; }\n`,
    );
    await git(['commit', '-am', `fix authenticateToken check ${i}`], { cwd: root });
  }
  await reindex(root, { fielded: true });

  const db = new DatabaseSync(join(root, SQLITE_FILE));
  let commitRecords = [];
  let ftsRows = [];
  let files = [];
  let symbols = [];
  let edges = [];
  let hitsMap = new Map();
  try {
    commitRecords = JSON.parse(db.prepare("select value from meta where key = 'commit_ir_records'").get().value);
    ftsRows = db.prepare(
      `select f.kind, substr(n.key, 6) as ref, ${BM25F_FIELDS.map((f) => `f.${f}`).join(', ')}
       from fts f join nodes n on n.id = f.node_id order by f.kind, ref, f.rowid`,
    ).all();
    files = db.prepare(
      "select path, bytes, json_extract(props, '$.lines') as lines, json_extract(props, '$.decision') as decision from sources where kind = 'blob' order by path",
    ).all();
    symbols = db.prepare(
      `select s.path, n.name, n.line, json_extract(n.props, '$.exported') as exported
       from nodes n join sources s on s.id = n.source_id where s.kind = 'blob' and n.kind = 'symbol'
       order by s.path, n.line, n.name`,
    ).all();
    edges = db.prepare(
      `select substr(ns.key, 6) as src, e.dst_key as dst, e.kind, e.weight
       from edges e join nodes ns on ns.id = e.src_id where coalesce(e.props, '') = ''
       order by src, e.kind, e.dst_key`,
    ).all();
    try {
      for (const r of db.prepare('select path, hub, authority from file_hits order by path').all()) {
        hitsMap.set(r.path, { hub: r.hub, authority: r.authority });
      }
    } catch { /* hits optional */ }
    fitAndPersistLearning(db, {
      root,
      commitRecords,
      ftsRows,
      files,
      symbols,
      edges,
      hitsMap,
      force: true,
    });
    const recencySummary = readLearningState(db, FILE_RECENCY_KEY);
    assert.ok(recencySummary['src/auth.mjs'], 'file_recency persisted in learning_state');
    assert.equal(recencySummary['src/auth.mjs'][1] >= 12, true);
    // Recency is read for an adopted ranker only, so serve-time features are checked under one.
    writeLearningState(db, RANKER_V5_ADOPTION_KEY, { ...readLearningState(db, RANKER_V5_ADOPTION_KEY), adopted: 1 });
  } finally {
    db.close();
  }

  const support = await readRankerSupportBatch(root, { needRanker: true, mode: 'v5' });
  const direct = await readRankerState(root, { mode: 'v5' });
  assert.ok(support.ranker?.recencyMap?.get('src/auth.mjs') > 0);
  assert.ok(support.ranker?.commitCountMap?.get('src/auth.mjs') >= 12);
  assert.equal(
    support.ranker.recencyMap.get('src/auth.mjs'),
    direct.recencyMap.get('src/auth.mjs'),
  );

  // Compare weighted keyConceptCoverage, churnNormalizedRecency, and ADR kindPrior on applyGamRanker
  const tables = Object.fromEntries(GAM_FEATURES.map((f) => [f.name, new Array(f.bins).fill(0)]));
  tables.churnNormalizedRecency[7] = 0.25;
  tables.keyConceptCoverage[6] = 0.4; // 3/(3+1)=0.75 -> bin 6 (unweighted 0.50 would hit bin 4)
  tables.kindPrior[1] = -0.3; // ADR decision suppresses kindPrior from 1.0 (bin 4) to 0.35 (bin 1)
  const mockModel = { version: 2, tables, precisionPriors: { 'src/auth.mjs': 0.75 } };
  const decisions = new Map([['notes/arch/0001-auth-token.md', { key: 'ADR-001', status: 'Accepted' }]]);
  const docTokensByPath = new Map([
    ['src/auth.mjs', new Set(['authenticatetoken', 'session'])],
    ['notes/arch/0001-auth-token.md', new Set(['authenticatetoken'])],
  ]);
  const termWeights = new Map([['authenticatetoken', 3.0], ['session', 1.0]]);
  const queryTerms = ['authenticatetoken', 'session'];

  const ranked = applyGamRanker(
    [
      { path: 'src/auth.mjs', rank: 4.0 },
      { path: 'notes/arch/0001-auth-token.md', rank: 4.0 },
    ],
    {
      rankerModel: mockModel,
      eta: 1,
      lists: [{ id: 'bm25f', items: [{ path: 'src/auth.mjs', score: 8 }, { path: 'notes/arch/0001-auth-token.md', score: 4 }] }],
      recencyMap: support.ranker.recencyMap,
      commitCountMap: support.ranker.commitCountMap,
      queryTerms,
      termWeights,
      decisions,
      intent: 'default',
      root,
      kindPriorFn: kindPriorFor,
      docTokensByPath,
    },
  );
  assert.equal(ranked.length, 2);
  const adrRow = ranked.find((r) => r.path === 'notes/arch/0001-auth-token.md');
  const covContrib = adrRow.gamContribs.find((c) => c.feature === 'keyConceptCoverage');
  const kindContrib = adrRow.gamContribs.find((c) => c.feature === 'kindPrior');
  assert.equal(covContrib.bin, 6, 'weighted keyConceptCoverage 0.75 lands in bin 6');
  assert.equal(covContrib.value, 0.4);
  assert.equal(kindContrib.bin, 1, 'ADR decisions.get(path) lowers kindPrior from bin 4 into bin 1');
  assert.equal(kindContrib.value, -0.3);

  // Verify buildTrainingSet vs serve-time buildFeatureVector parity across all 12 features
  const built = buildTrainingSet({
    root,
    commitRecords,
    ftsRows,
    files,
    symbols,
    edges,
    hitsMap,
    force: true,
    mode: 'v5',
  });
  if (built.examples.length > 0) {
    const ex = built.examples[0];
    const pStats = poolStatsForCandidates(ex.candidates);
    for (const c of ex.candidates) {
      const trainFv = buildFeatureVector(c, pStats, mockModel.precisionPriors);
      const serveFv = buildFeatureVector(
        {
          ...c,
          features: {
            ...c.features,
            recency: undefined,
            commitCount: undefined,
          },
        },
        pStats,
        mockModel.precisionPriors,
        new Map([[c.path, c.features.recency]]),
        new Map([[c.path, c.features.commitCount]]),
      );
      for (const def of GAM_FEATURES) {
        assert.ok(
          Math.abs((trainFv[def.name] ?? 0) - (serveFv[def.name] ?? 0)) <= 1e-6,
          `feature ${def.name} parity mismatch for ${c.path}`,
        );
      }
    }
  }

  // Verify live rankMapV2 executes without errors when recency + weights + decisions are wired
  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, cochange: true });
  const live = await rankMapV2(root, graph, 'authenticateToken session', {
    retrieval: 'v5',
    explain: true,
    ranker: {
      model: mockModel,
      adopted: true,
      adoption: { eta: 0.5 },
      recencyMap: support.ranker.recencyMap,
      commitCountMap: support.ranker.commitCountMap,
    },
  });
  assert.ok(live.evidence.length > 0);
  assert.ok(fieldQueryTerms('authenticateToken session').includes('authenticatetoken'));
});

test('LF11 SHRINKAGE_ETA includes 0.125 tier and selects 0.125 when 0.25+ breaches severe drop budget', () => {
  assert.deepEqual(SHRINKAGE_ETA, [0.0, 0.125, 0.25, 0.5, 0.75, 1.0]);
  const tables = Object.fromEntries(GAM_FEATURES.map((f) => [f.name, new Array(f.bins).fill(0)]));
  tables.codeLsaScore[7] = 0.9;
  const model = { version: 2, tables, precisionPriors: {} };

  const holdout = [];
  for (let i = 0; i < 100; i += 1) {
    const isDropCase = i >= 97;
    const goldScore = isDropCase ? 9.10 : 9.0;
    const distScore = isDropCase ? 9.0 : 9.04;
    holdout.push({
      sha: `eta125-${i}`,
      fold: 'holdout',
      positives: ['src/gold.mjs'],
      stage1Order: isDropCase
        ? ['src/gold.mjs', 'src/dist.mjs', 'src/pad.mjs']
        : ['src/dist.mjs', 'src/gold.mjs', 'src/pad.mjs'],
      v3Order: isDropCase
        ? ['src/gold.mjs', 'src/dist.mjs', 'src/pad.mjs']
        : ['src/dist.mjs', 'src/gold.mjs', 'src/pad.mjs'],
      candidates: [
        {
          path: 'src/gold.mjs',
          label: 1,
          inStage1: true,
          baseScore: goldScore,
          channels: { code_lsa: { rank: isDropCase ? 5 : 1, score: isDropCase ? 0 : 0.99 } },
          features: {},
        },
        {
          path: 'src/dist.mjs',
          label: 0,
          inStage1: true,
          baseScore: distScore,
          channels: { code_lsa: { rank: isDropCase ? 1 : 5, score: isDropCase ? 0.99 : 0 } },
          features: {},
        },
        { path: 'src/pad.mjs', label: 0, inStage1: true, baseScore: 7.0, channels: {}, features: {} },
      ],
    });
  }

  const adoption = evaluateGamAdoption(holdout, model);
  assert.equal(adoption.adopted, 1);
  assert.equal(adoption.eta, 0.125);
  assert.ok(adoption.severeDropRate <= 0.015);
});

test('LF11 computeDeltaMax scales inversely with top1Margin across v5 non-negative and v4 signed scores', () => {
  const tieDelta = computeDeltaMax([5.0, 4.95, 4.0, 3.0]);
  const runawayDelta = computeDeltaMax([5.0, 1.0, 0.5, 0.0]);
  assert.ok(tieDelta > 0);
  assert.ok(runawayDelta > 0);
  // Both share stdTop10 >= 0.25, and runaway has top1Margin near 1 -> smaller scale factor (0.275 vs ~0.54)
  const sameStdTie = computeDeltaMax([5.0, 4.99, 2.0, 1.0]);
  const sameStdRunaway = computeDeltaMax([5.0, 1.5, 1.4, 1.3]);
  assert.ok(sameStdTie > sameStdRunaway);

  const signedTie = computeDeltaMax([-0.1, -0.15, -2.0, -3.0]);
  const signedRunaway = computeDeltaMax([2.0, -1.0, -1.5, -2.0]);
  assert.ok(signedTie > 0);
  assert.ok(signedRunaway > 0);
  assert.ok(signedTie > signedRunaway);
});

test('LF11 0/20 noise adoption across 20 deterministic shuffled seeds on both v4 and v5 pools', () => {
  let v4Adopted = 0;
  let v5Adopted = 0;
  for (let s = 1; s <= 20; s += 1) {
    const v4Examples = makeShuffledNoisePool(1000 + s, 60);
    const v4Model = fitMonotoneGam(v4Examples);
    const v4Res = evaluateGamAdoption(v4Examples, v4Model);
    if (v4Res.adopted === 1) v4Adopted += 1;

    const v5Examples = makeShuffledNoisePool(2000 + s, 60).map((ex) => ({
      ...ex,
      candidates: ex.candidates.map((c) => ({ ...c, familyConsensusCount: 2 })),
    }));
    const v5Model = fitMonotoneGam(v5Examples);
    const v5Res = evaluateGamAdoption(v5Examples, v5Model);
    if (v5Res.adopted === 1) v5Adopted += 1;
  }
  assert.equal(v4Adopted, 0, `expected 0/20 v4 noise adoptions, got ${v4Adopted}`);
  assert.equal(v5Adopted, 0, `expected 0/20 v5 noise adoptions, got ${v5Adopted}`);
});

test('Q04: evaluateGamAdoption rejects harmful GAM residual even when baseScore alone outperforms stage1Order', () => {
  const tables = Object.fromEntries(GAM_FEATURES.map((f) => [f.name, new Array(f.bins).fill(0)]));
  tables.codeLsaScore[7] = 0.8;
  const model = { version: 2, tables, precisionPriors: {} };
  const holdout = [];
  for (let i = 0; i < 90; i += 1) {
    holdout.push({
      sha: `harm-${i}`,
      fold: 'holdout',
      positives: ['src/gold.mjs'],
      stage1Order: ['src/dist.mjs', 'src/gold.mjs'],
      v3Order: ['src/dist.mjs', 'src/gold.mjs'],
      candidates: [
        { path: 'src/gold.mjs', label: 1, inStage1: true, inV3Pool: true, baseScore: 9.0, channels: { code_lsa: { rank: 5, score: 0 } }, features: {} },
        { path: 'src/dist.mjs', label: 0, inStage1: true, inV3Pool: true, baseScore: 8.9, channels: { code_lsa: { rank: 1, score: 0.99 } }, features: { tier1Anchor: 1 } },
      ],
    });
  }
  const res = evaluateGamAdoption(holdout, model);
  assert.equal(res.adopted, 0);
  assert.equal(res.eta, 0);
});
