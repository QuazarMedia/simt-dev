import { isMetaDocPath, kindPriorFor } from '../brief/kind.mjs';
import { isTestPath } from '../testing/paths.mjs';
import { cmp } from '../util/sort.mjs';
import { fieldQueryTerms } from './bm25f.mjs';
import { isUntangledCommit } from './commit-ir.mjs';
import { computeQppMetrics } from './qpp.mjs';
import {
  buildStaticTrainingContext, createCausalServeEvaluator,
} from './training-channels.mjs';

export { buildStaticTrainingContext };

export const LEARNING_STATE_DDL = `create table if not exists learning_state(
  key text primary key,
  value text not null
)`;

export const MAX_TRAINING_COMMITS = 300;
export const TRAIN_FRACTION = 0.7;
export const REFIT_MIN_COMMITS = 25;
export const LEARNING_VERSION = 7;
export const TRAINING_POOL_LIMIT = 120;
export const OOF_FOLD_COUNT = 5;

const round6 = (v) => Math.round(v * 1e6) / 1e6;

export function canonicalJson(value) {
  if (value === null || value === undefined || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value ?? null);
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? JSON.stringify(value) : 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined || typeof v === 'function' || typeof v === 'symbol' ? 'null' : canonicalJson(v))).join(',')}]`;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort(cmp);
    const parts = [];
    for (const k of keys) {
      const v = value[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      parts.push(`${JSON.stringify(k)}:${canonicalJson(v)}`);
    }
    return `{${parts.join(',')}}`;
  }
  return 'null';
}

export function readLearningState(db, key) {
  try {
    const row = db.prepare('select value from learning_state where key = ?').get(key);
    return row ? JSON.parse(row.value) : null;
  } catch {
    return null;
  }
}

export function writeLearningState(db, key, value) {
  db.exec(LEARNING_STATE_DDL);
  db.prepare(
    'insert into learning_state(key, value) values (?, ?) on conflict(key) do update set value = excluded.value',
  ).run(key, canonicalJson(value));
}

/**
 * Pure rolling-origin fold assignment from commit order.
 * Input `commits` is newest-first (`index = 0` newest, `N - 1` oldest).
 * Oldest `70%` receive `'train'` with 5 contiguous `oofFold` blocks `0..4`;
 * newest `30%` receive `'holdout'` (`oofFold: null`).
 */
export function assignRollingOriginFolds(commits, {
  trainFraction = TRAIN_FRACTION,
  oofFolds = OOF_FOLD_COUNT,
} = {}) {
  const n = commits.length;
  const trainCount = n <= 1 ? n : Math.max(1, Math.min(n - 1, Math.floor(n * trainFraction)));
  return commits.map((commit, index) => {
    const chronoIdx = n - 1 - index;
    const isTrain = chronoIdx < trainCount;
    const oofFold = isTrain
      ? Math.min(oofFolds - 1, Math.floor((chronoIdx * oofFolds) / Math.max(1, trainCount)))
      : null;
    return {
      ...commit,
      index,
      chronoIdx,
      fold: isTrain ? 'train' : 'holdout',
      oofFold,
    };
  });
}

/** Decide whether to refit models or reuse stored artefacts (`>= 25` new commits). */
export function shouldRefitModels(lastState, commits, {
  minNewCommits = REFIT_MIN_COMMITS,
  force = false,
  expectedVersion = null,
} = {}) {
  const list = Array.isArray(commits) ? commits : [];
  if (force) return { refit: true, reason: 'forced', newCommits: list.length };
  if (!lastState?.head) return { refit: true, reason: 'cold', newCommits: list.length };
  if (expectedVersion !== null && lastState.version !== expectedVersion) {
    return { refit: true, reason: 'learning-version-changed', newCommits: list.length };
  }
  const idx = list.findIndex((c) => c?.sha && c.sha === lastState.head);
  if (idx < 0) return { refit: true, reason: 'history-rewritten', newCommits: list.length };
  if (idx >= minNewCommits) return { refit: true, reason: 'threshold-reached', newCommits: idx };
  return { refit: false, reason: 'reused', newCommits: idx };
}

/** Select the newest `N <= 300` untangled commits with >= 1 eligible non-test file. */
export function selectTrainingCommits(commitRecords, {
  root = null,
  eligible = null,
  limit = MAX_TRAINING_COMMITS,
} = {}) {
  const selected = [];
  for (let i = 0; i < (commitRecords?.length ?? 0) && selected.length < limit; i += 1) {
    const rec = commitRecords[i];
    if (!rec || !isUntangledCommit(rec.paths ?? [], root)) continue;
    const subject = String(rec.subject ?? '').trim();
    if (!subject) continue;
    const added = rec.addedPaths ? new Set(rec.addedPaths) : null;
    const positives = [...new Set(rec.paths ?? [])]
      .filter((p) => (!eligible || eligible.has(p)) && !isTestPath(p, root) && (!added || !added.has(p)))
      .sort(cmp);
    if (!positives.length) continue;
    selected.push({
      sha: rec.sha ?? `idx-${i}`,
      historyIndex: i,
      subject,
      body: String(rec.body ?? '').trim(),
      positives,
      addedPaths: added ? [...added].sort(cmp) : [],
    });
  }
  return selected;
}

const TRAILER_LINE_RE = /^\s*(?:co-authored-by|signed-off-by|reviewed-by|acked-by|tested-by|reported-by|refs|closes|fixes|change-id|cherry-picked-from|generated-by|assisted-by)\s*:/i;

function stripGitTrailers(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((line) => !TRAILER_LINE_RE.test(line))
    .join('\n')
    .trim();
}

export function queryViewsForCommit(commit) {
  const views = [{ view: 'subject', query: commit.subject }];
  const cleanedBody = stripGitTrailers(commit.body);
  if (cleanedBody && cleanedBody !== commit.subject && fieldQueryTerms(cleanedBody).length >= 3) {
    views.push({ view: 'body', query: cleanedBody });
  }
  return views;
}

function buildExampleFromEval(commit, view, query, ev, staticCtx, root, poolLimit) {
  const positiveSet = new Set(commit.positives);
  const stage1Top = ev.stage1Sorted.slice(0, poolLimit);
  const stage1Order = stage1Top.map(({ path }) => path);
  const stage1RankMap = new Map(stage1Top.map(({ path, rank }, idx) => [path, { pos: idx + 1, score: rank }]));

  const poolPaths = new Set(stage1Order);
  for (const p of commit.positives) poolPaths.add(p);

  // Calibrated fusion keys ranks by list id and keeps each path's best rank, so the
  // tier-2 entity list restarts at 1 rather than continuing after tier 1.
  const channelMaps = {};
  const channelQpp = {};
  for (const { id, items } of ev.lists) {
    const m = channelMaps[id] ?? new Map();
    channelMaps[id] = m;
    for (let idx = 0; idx < items.length; idx += 1) {
      const prev = m.get(items[idx].path);
      if (prev === undefined || idx + 1 < prev.rank) m.set(items[idx].path, { rank: idx + 1, score: items[idx].score });
    }
    const qpp = computeQppMetrics(items, 1);
    if (!channelQpp[id] || qpp.phi > channelQpp[id].phi) channelQpp[id] = qpp;
  }

  const candidates = [...poolPaths].sort(cmp).map((path) => {
    const s1Info = stage1RankMap.get(path);
    const channels = {};
    for (const [id, m] of Object.entries(channelMaps)) {
      const hit = m.get(path);
      if (hit) channels[id] = hit;
    }
    const docToks = staticCtx.docTokensByPath.get(path);
    const histToks = ev.historyTokens?.get(path);
    let keyConceptCov = 0;
    if ((docToks || histToks) && ev.qTerms.length) {
      let wSum = 0;
      let hitW = 0;
      for (const t of ev.qTerms) {
        const w = ev.qTermInfo.weights.get(t) ?? 1;
        wSum += w;
        if (docToks?.has(t) || histToks?.has(t)) hitW += w;
      }
      keyConceptCov = wSum > 0 ? round6(hitW / wSum) : 0;
    }
    const meta = staticCtx.fileMeta.get(path) ?? { depth: path.split('/').length, bytes: 0, lines: 0 };
    const hitsInfo = staticCtx.hitsMap.get(path);
    const phaseInfo = ev.phaseContribs.get(path);
    const relAge = ev.fileLatestAge.get(path);
    const recency = relAge !== undefined ? round6(2 ** (-relAge / 150)) : 0;
    const anchorHits = ev.entities.anchors.get(path);
    const symbolDirectHit = anchorHits?.some((h) => h.kind === 'symbol' || h.kind === 'qualified-symbol') ? 1 : 0;
    const tierVal = ev.tierMap.get(path) ?? null;

    return {
      path,
      label: positiveSet.has(path) ? 1 : 0,
      inStage1: s1Info !== undefined,
      stage1Rank: s1Info?.pos ?? null,
      baseScore: s1Info?.score ?? 0,
      familyConsensusCount: phaseInfo?.familyConsensusCount ?? 0,
      tier: tierVal,
      inV3Pool: s1Info !== undefined,
      v3Rank: s1Info?.pos ?? null,
      v3Score: s1Info?.score ?? 0,
      channels,
      features: {
        kindPrior: kindPriorFor(path, ev.intent, isTestPath(path, root), staticCtx.decisions.get(path)),
        isMeta: (staticCtx.decisions.has(path) || isMetaDocPath(path)) ? 1 : 0,
        depth: meta.depth,
        bytes: meta.bytes,
        authority: hitsInfo?.authority ?? 0,
        grammarConf: ev.grammarConf.get(path) ?? 0,
        historyScore: ev.historyScores.get(path) ?? 0,
        recency,
        commitCount: ev.fileCommitCounts.get(path) ?? 0,
        keyConceptCoverage: keyConceptCov,
        symbolDirectHit,
        tier1Anchor: ev.tier1Paths.has(path) ? 1 : 0,
        tier2Anchor: (!ev.tier1Paths.has(path) && tierVal === 2) ? 1 : 0,
      },
    };
  });

  return {
    sha: commit.sha,
    chronoIdx: commit.chronoIdx,
    fold: commit.fold,
    oofFold: commit.oofFold,
    view,
    query,
    positives: commit.positives,
    v3Order: stage1Order,
    stage1Order,
    channelQpp,
    // The lists serving fuses, so family weights are judged on the order that is served.
    ...(ev.mode === 'v5' ? { lists: ev.lists } : { v4Lists: ev.lists, v4PoolsHistory: ev.poolsHistory }),
    candidates,
  };
}

/** Every query `buildTrainingSet` will rank, so an encoder can be run over them before it starts. */
export function trainingQueries(commitRecords, { root = null, files = [], ftsRows = [], maxCommits = MAX_TRAINING_COMMITS } = {}) {
  const eligible = new Set();
  for (const f of files) if (f?.path) eligible.add(f.path);
  for (const r of ftsRows) if (r?.ref ?? r?.path) eligible.add(r.ref ?? r.path);
  const queries = new Set();
  for (const commit of selectTrainingCommits(commitRecords, { root, eligible, limit: maxCommits })) {
    for (const { query } of queryViewsForCommit(commit)) queries.add(query);
  }
  return [...queries];
}

/**
 * Build leakage-safe, serve-parity training and holdout examples from commit history.
 * Supports `mode: 'v4' | 'v5' | 'both'` over the same causal static context and checkpoints.
 */
export function buildTrainingSet({
  root = null,
  commitRecords = [],
  ftsRows = [],
  files = [],
  symbols = [],
  edges = [],
  symbolEdges = null,
  hitsMap = null,
  eligible = null,
  maxCommits = MAX_TRAINING_COMMITS,
  minNewCommits = REFIT_MIN_COMMITS,
  lastState = null,
  force = false,
  poolLimit = TRAINING_POOL_LIMIT,
  mode = 'v5',
  conceptInputs = null,
  embedding = null,
} = {}) {
  const refitCheck = shouldRefitModels(lastState, commitRecords, { minNewCommits, force });
  if (!refitCheck.refit) {
    return {
      reused: true,
      reason: refitCheck.reason,
      state: lastState,
      examples: [],
      ...(mode === 'both' ? { examplesV4: [], examplesV5: [] } : {}),
    };
  }

  const staticCtx = buildStaticTrainingContext({
    root,
    ftsRows,
    files: files.length ? files : [...(eligible ?? [])].map((path) => ({ path })),
    symbols,
    edges,
    symbolEdges,
    hitsMap,
  });

  const baseEligible = eligible ?? staticCtx.paths;
  const selected = selectTrainingCommits(commitRecords, {
    root,
    eligible: baseEligible,
    limit: maxCommits,
  });
  const folded = assignRollingOriginFolds(selected);

  // Track files created in commit i or newer commits 0..i so each commit only sees parent-existing paths.
  const futureAddedByHistoryIdx = new Map();
  const accumAdded = new Set();
  for (let i = 0; i < (commitRecords?.length ?? 0); i += 1) {
    for (const p of commitRecords[i]?.addedPaths ?? []) accumAdded.add(p);
    futureAddedByHistoryIdx.set(i, new Set(accumAdded));
  }

  const evaluateServeParity = createCausalServeEvaluator(
    staticCtx,
    commitRecords,
    baseEligible,
    futureAddedByHistoryIdx,
    { mode, conceptInputs, embedding: embedding?.state.trained ? embedding : null },
  );

  const examples = [];
  const examplesV4 = mode === 'both' ? [] : null;
  const examplesV5 = mode === 'both' ? [] : null;
  for (const commit of folded) {
    for (const { view, query } of queryViewsForCommit(commit)) {
      const ev = evaluateServeParity(commit, query);
      if (mode === 'both') {
        examplesV4.push(buildExampleFromEval(commit, view, query, ev.v4, staticCtx, root, poolLimit));
        const ex5 = buildExampleFromEval(commit, view, query, ev.v5, staticCtx, root, poolLimit);
        examplesV5.push(ex5);
        examples.push(ex5);
      } else {
        examples.push(buildExampleFromEval(commit, view, query, ev, staticCtx, root, poolLimit));
      }
    }
  }

  const head = commitRecords[0]?.sha ?? '';
  const state = {
    version: LEARNING_VERSION,
    head,
    totalCommits: commitRecords.length,
    selectedCommits: folded.length,
    trainCount: folded.filter((c) => c.fold === 'train').length,
    holdoutCount: folded.filter((c) => c.fold === 'holdout').length,
    exampleCount: examples.length,
    trainingViews: examples.filter((example) => example.fold === 'train').length,
    holdoutViews: examples.filter((example) => example.fold === 'holdout').length,
    embedding: embedding?.state ?? { trained: false, reason: 'not-offered' },
  };
  return {
    reused: false,
    reason: refitCheck.reason,
    state,
    examples,
    ...(mode === 'both' ? { examplesV4, examplesV5 } : {}),
  };
}
