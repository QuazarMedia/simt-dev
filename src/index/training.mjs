import { inferRetrievalIntent, isMetaDocPath, kindPriorFor } from '../brief/kind.mjs';
import { STOPWORDS } from '../text/tokens.mjs';
import { isTestPath } from '../testing/paths.mjs';
import { cmp } from '../util/sort.mjs';
import {
  BM25F_B, V3_BM25F_FIELDS, V3_BM25F_WEIGHTS, fieldQueryTokenRoles, fieldQueryTerms,
} from './bm25f.mjs';
import { isUntangledCommit } from './commit-ir.mjs';
import { computeQppMetrics, fuseQppChannels } from './qpp.mjs';
import { computeQueryTermWeights } from './query-terms.mjs';

export const LEARNING_STATE_DDL = `create table if not exists learning_state(
  key text primary key,
  value text not null
)`;

export const MAX_TRAINING_COMMITS = 300;
export const TRAIN_FRACTION = 0.7;
export const REFIT_MIN_COMMITS = 25;
export const TRAINING_POOL_LIMIT = 50;

const round6 = (v) => Math.round(v * 1e6) / 1e6;
const byScore = (a, b) => b.score - a.score || cmp(a.path, b.path);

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
  ).run(key, JSON.stringify(value));
}

/**
 * Pure rolling-origin fold assignment from commit order.
 * Input `commits` is newest-first (`index = 0` newest, `N - 1` oldest).
 * Oldest `70%` receive `'train'`; newest `30%` receive `'holdout'`.
 */
export function assignRollingOriginFolds(commits, { trainFraction = TRAIN_FRACTION } = {}) {
  const n = commits.length;
  const trainCount = n <= 1 ? n : Math.max(1, Math.min(n - 1, Math.floor(n * trainFraction)));
  return commits.map((commit, index) => {
    const chronoIdx = n - 1 - index;
    return {
      ...commit,
      index,
      chronoIdx,
      fold: chronoIdx < trainCount ? 'train' : 'holdout',
    };
  });
}

/** Decide whether to refit models or reuse stored artefacts (`>= 25` new commits). */
export function shouldRefitModels(lastState, commits, {
  minNewCommits = REFIT_MIN_COMMITS,
  force = false,
} = {}) {
  const list = Array.isArray(commits) ? commits : [];
  if (force) return { refit: true, reason: 'forced', newCommits: list.length };
  if (!lastState?.head) return { refit: true, reason: 'cold', newCommits: list.length };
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

function queryViewsForCommit(commit) {
  const views = [{ view: 'subject', query: commit.subject }];
  if (commit.body && commit.body !== commit.subject && fieldQueryTerms(commit.body).length >= 2) {
    views.push({ view: 'body', query: commit.body });
  }
  return views;
}

/** Pre-indexed static V3 BM25F + entity + stem + file metadata for fast 300-commit scoring. */
export function buildStaticTrainingContext({
  root = null,
  ftsRows = [],
  files = [],
  symbols = [],
  edges = [],
  hitsMap = null,
} = {}) {
  const paths = new Set();
  const fileMeta = new Map();
  for (const f of files ?? []) {
    if (!f?.path) continue;
    paths.add(f.path);
    fileMeta.set(f.path, {
      depth: f.path.split('/').length,
      bytes: Number(f.bytes ?? 0),
      lines: Number(f.lines ?? 0),
    });
  }

  const fieldIndex = new Map();
  const fieldTotals = Object.fromEntries(V3_BM25F_FIELDS.map((f) => [f, 0]));
  const docTokensByPath = new Map();
  let docCount = 0;

  for (const row of ftsRows ?? []) {
    const path = row.ref ?? row.path;
    if (!path) continue;
    paths.add(path);
    docCount += 1;
    let tokSet = docTokensByPath.get(path);
    if (!tokSet) {
      tokSet = new Set();
      docTokensByPath.set(path, tokSet);
    }
    const rowFieldLens = new Float64Array(V3_BM25F_FIELDS.length);
    for (let fi = 0; fi < V3_BM25F_FIELDS.length; fi += 1) {
      const field = V3_BM25F_FIELDS[fi];
      const text = row[field];
      if (!text) continue;
      const words = text.split(' ').filter(Boolean);
      rowFieldLens[fi] = words.length;
      fieldTotals[field] += words.length;
      const counts = new Map();
      for (const w of words) {
        counts.set(w, (counts.get(w) ?? 0) + 1);
        tokSet.add(w);
      }
      for (const [term, tf] of counts) {
        let byField = fieldIndex.get(term);
        if (!byField) {
          byField = Array.from({ length: V3_BM25F_FIELDS.length }, () => []);
          fieldIndex.set(term, byField);
        }
        byField[fi].push({ path, tf, len: words.length });
      }
    }
  }

  const N = Math.max(1, docCount);
  const avgdl = V3_BM25F_FIELDS.map((f) => (fieldTotals[f] / N) || 1);
  const bVals = V3_BM25F_FIELDS.map((f) => BM25F_B[f] ?? 0.75);
  const termDf = new Map();
  for (const [term, byField] of fieldIndex) {
    const uniqueDocs = new Set();
    for (const postings of byField) {
      for (const p of postings) uniqueDocs.add(p.path);
    }
    termDf.set(term, uniqueDocs.size);
  }

  const symbolsByName = new Map();
  for (const sym of symbols ?? []) {
    if (!sym?.name || !sym?.path) continue;
    const key = sym.name.toLowerCase();
    let list = symbolsByName.get(key);
    if (!list) {
      list = [];
      symbolsByName.set(key, list);
    }
    list.push(sym.path);
  }

  const suffixPaths = new Map();
  const stemPaths = new Map();
  for (const p of paths) {
    const parts = p.toLowerCase().split('/');
    for (let i = 0; i < parts.length; i += 1) {
      const suf = parts.slice(i).join('/');
      if (!suffixPaths.has(suf)) suffixPaths.set(suf, []);
      suffixPaths.get(suf).push(p);
    }
    const base = parts[parts.length - 1].replace(/\.[^.]+$/, '');
    if (base.length >= 2) {
      if (!stemPaths.has(base)) stemPaths.set(base, []);
      stemPaths.get(base).push(p);
    }
  }

  const importNeighbors = new Map();
  for (const e of edges ?? []) {
    if (e.kind !== 'import' || !e.src || !e.dst) continue;
    if (!importNeighbors.has(e.src)) importNeighbors.set(e.src, []);
    if (!importNeighbors.has(e.dst)) importNeighbors.set(e.dst, []);
    importNeighbors.get(e.src).push(e.dst);
    importNeighbors.get(e.dst).push(e.src);
  }

  function scoreStatic(query, allowedSet) {
    const roles = fieldQueryTokenRoles(query);
    if (!roles.length) {
      return { bm25f: [], entity: [], stem: [], resolver: [], directional: [] };
    }
    const bm25Scores = new Map();
    const k1 = 1.2;
    for (const { token, role } of roles) {
      const byField = fieldIndex.get(token);
      if (!byField) continue;
      const df = termDf.get(token) ?? 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      if (!(idf > 0)) continue;
      const roleMult = role === 'exact' ? 1.4 : 1.0;
      const pathTfNorm = new Map();
      for (let fi = 0; fi < V3_BM25F_FIELDS.length; fi += 1) {
        const w = V3_BM25F_WEIGHTS[fi];
        const b = bVals[fi];
        const avg = avgdl[fi];
        for (const post of byField[fi]) {
          if (!allowedSet.has(post.path)) continue;
          const denom = (1 - b) + b * (post.len / avg);
          const contrib = w * roleMult * (post.tf / denom);
          pathTfNorm.set(post.path, (pathTfNorm.get(post.path) ?? 0) + contrib);
        }
      }
      for (const [path, tfNorm] of pathTfNorm) {
        const s = idf * ((tfNorm * (k1 + 1)) / (tfNorm + k1));
        bm25Scores.set(path, (bm25Scores.get(path) ?? 0) + s);
      }
    }

    const intent = inferRetrievalIntent(query, { includeTests: false });
    const bm25f = [...bm25Scores.entries()]
      .map(([path, score]) => {
        const prior = kindPriorFor(path, intent, isTestPath(path, root));
        return { path, score: round6(score * prior) };
      })
      .sort(byScore)
      .slice(0, 200);

    const entityScores = new Map();
    const stemScores = new Map();
    for (const { token } of roles) {
      if (STOPWORDS.has(token) || token.length < 2) continue;
      for (const p of symbolsByName.get(token) ?? []) {
        if (allowedSet.has(p)) entityScores.set(p, (entityScores.get(p) ?? 0) + 1);
      }
      for (const p of suffixPaths.get(token) ?? []) {
        if (allowedSet.has(p)) entityScores.set(p, (entityScores.get(p) ?? 0) + 2);
      }
      for (const p of stemPaths.get(token) ?? []) {
        if (allowedSet.has(p)) stemScores.set(p, (stemScores.get(p) ?? 0) + 1);
      }
    }
    const entity = [...entityScores.entries()].map(([path, score]) => ({ path, score })).sort(byScore).slice(0, 80);
    const stem = [...stemScores.entries()].map(([path, score]) => ({ path, score })).sort(byScore).slice(0, 80);

    const resolverScores = new Map();
    const dirScores = new Map();
    for (const seed of [...entity.slice(0, 4), ...bm25f.slice(0, 4)]) {
      for (const nbr of importNeighbors.get(seed.path) ?? []) {
        if (!allowedSet.has(nbr)) continue;
        dirScores.set(nbr, (dirScores.get(nbr) ?? 0) + seed.score * 0.5);
        resolverScores.set(nbr, (resolverScores.get(nbr) ?? 0) + 1);
      }
    }
    const resolver = [...resolverScores.entries()].map(([path, score]) => ({ path, score })).sort(byScore).slice(0, 80);
    const directional = [...dirScores.entries()].map(([path, score]) => ({ path, score: round6(score) })).sort(byScore).slice(0, 80);

    return { bm25f, entity, stem, resolver, directional };
  }

  return {
    paths,
    fileMeta,
    termDf,
    docCount: N,
    docTokensByPath,
    identVocab: new Set(symbolsByName.keys()),
    hitsMap: hitsMap ?? new Map(),
    scoreStatic,
  };
}

/**
 * Compute leakage-free history channel scores for `query` using ONLY `olderCommits`.
 * Removing or mutating any commit not in `olderCommits` cannot alter any output here.
 */
export function scoreHistoryPrefix(query, olderCommits, {
  root = null,
  allowedSet = null,
  docTokensByPath = null,
  termDf = null,
  docCount = 1,
} = {}) {
  const qTerms = fieldQueryTerms(query);
  const qSet = new Set(qTerms);
  if (!qTerms.length || !olderCommits?.length) {
    return {
      commit_ir: [],
      commit_walk: [],
      translation: [],
      coupling: [],
      history_terms: new Map(),
      grammarConf: new Map(),
    };
  }

  const commitHits = [];
  const commitPaths = [];
  const cochangeCounts = new Map();
  const fileHistTokens = new Map();
  const transPairs = new Map();
  const proseTotals = new Map();
  const fileFreq = new Map();
  const pairSupport = new Map();

  for (let idx = 0; idx < olderCommits.length; idx += 1) {
    const rec = olderCommits[idx];
    const unique = [...new Set(rec.paths ?? [])].sort(cmp);
    if (!isUntangledCommit(unique, root)) continue;
    const live = allowedSet ? unique.filter((p) => allowedSet.has(p)) : unique;
    if (!live.length) continue;

    // 1. history_terms (last 20 commits per file)
    const subjToks = fieldQueryTerms(rec.subject ?? '');
    for (const p of live) {
      let hist = fileHistTokens.get(p);
      if (!hist) {
        hist = { commits: 0, tokens: new Set() };
        fileHistTokens.set(p, hist);
      }
      if (hist.commits < 20) {
        hist.commits += 1;
        for (const t of subjToks) hist.tokens.add(t);
      }
      fileFreq.set(p, (fileFreq.get(p) ?? 0) + 1);
    }

    // 2. cochange & template support
    for (let a = 0; a < live.length; a += 1) {
      for (let b = a + 1; b < live.length; b += 1) {
        const k1 = `${live[a]}\0${live[b]}`;
        const k2 = `${live[b]}\0${live[a]}`;
        cochangeCounts.set(k1, (cochangeCounts.get(k1) ?? 0) + 1);
        cochangeCounts.set(k2, (cochangeCounts.get(k2) ?? 0) + 1);
        pairSupport.set(k1, (pairSupport.get(k1) ?? 0) + 1);
        pairSupport.set(k2, (pairSupport.get(k2) ?? 0) + 1);
      }
    }

    // 3. commit_ir + commit_walk preparation
    const msgToks = fieldQueryTerms(`${rec.subject ?? ''} ${rec.body ?? ''}`);
    let overlap = 0;
    const seenMsg = new Set(msgToks);
    for (const t of qSet) {
      if (seenMsg.has(t)) overlap += 1;
    }
    if (overlap > 0) {
      const decay = 2 ** (-idx / 100);
      const score = overlap * decay / Math.log2(2 + live.length);
      commitHits.push({ idx, score, paths: live });
    }
    commitPaths.push(live);

    // 4. hunk translation pair counts
    if (Array.isArray(rec.hunks) && rec.hunks.length) {
      const prose = subjToks.filter((t) => qSet.has(t));
      if (prose.length) {
        for (const h of rec.hunks) {
          const codeToks = fieldQueryTerms(`${h.symbol ?? ''} ${h.text ?? ''}`);
          for (const w of new Set(prose)) {
            proseTotals.set(w, (proseTotals.get(w) ?? 0) + 1);
            let map = transPairs.get(w);
            if (!map) {
              map = new Map();
              transPairs.set(w, map);
            }
            for (const c of new Set(codeToks)) {
              map.set(c, (map.get(c) ?? 0) + 1);
            }
          }
        }
      }
    }
  }

  // Commit IR scores per path
  const cirByPath = new Map();
  for (const hit of commitHits) {
    for (const p of hit.paths) {
      cirByPath.set(p, (cirByPath.get(p) ?? 0) + hit.score);
    }
  }
  const commit_ir = [...cirByPath.entries()]
    .map(([path, score]) => ({ path, score: round6(score) }))
    .sort(byScore)
    .slice(0, 80);

  // Bipartite commit walk (2 hops from top-20 commit seeds with restart r = 0.3)
  const seeds = [...commitHits].sort((a, b) => b.score - a.score).slice(0, 20);
  const walkByPath = new Map();
  if (seeds.length) {
    const seedSum = seeds.reduce((s, x) => s + x.score, 0) || 1;
    const fileMass = new Map();
    for (const s of seeds) {
      const w = (s.score / seedSum) / s.paths.length;
      for (const p of s.paths) fileMass.set(p, (fileMass.get(p) ?? 0) + w);
    }
    for (const [p, m] of fileMass) walkByPath.set(p, round6(m * 0.3));
    for (const live of commitPaths) {
      let cMass = 0;
      for (const p of live) cMass += fileMass.get(p) ?? 0;
      if (cMass > 0) {
        const share = (0.7 * cMass) / live.length;
        for (const p of live) walkByPath.set(p, round6((walkByPath.get(p) ?? 0) + share));
      }
    }
  }
  const commit_walk = [...walkByPath.entries()]
    .map(([path, score]) => ({ path, score: round6(score) }))
    .sort(byScore)
    .slice(0, 80);

  // Translation LM scores over files with matching code tokens or self-matches
  const transScores = new Map();
  if (docTokensByPath && transPairs.size) {
    for (const [path, codeSet] of docTokensByPath) {
      if (allowedSet && !allowedSet.has(path)) continue;
      let logP = 0;
      let hits = 0;
      for (const w of qSet) {
        const totalW = proseTotals.get(w) ?? 0;
        const tMap = transPairs.get(w);
        let sumT = codeSet.has(w) ? 0.5 : 0;
        if (tMap && totalW > 0) {
          for (const [c, cnt] of tMap) {
            if (codeSet.has(c)) sumT += cnt / totalW;
          }
        }
        if (sumT > 0) {
          hits += 1;
          logP += Math.log(1 + sumT);
        }
      }
      if (hits > 0) transScores.set(path, round6(logP));
    }
  }
  const translation = [...transScores.entries()]
    .map(([path, score]) => ({ path, score }))
    .sort(byScore)
    .slice(0, 80);

  // Coupling from top commit_ir seeds
  const couplingScores = new Map();
  for (const seed of commit_ir.slice(0, 5)) {
    const prefix = `${seed.path}\0`;
    for (const [key, cnt] of cochangeCounts) {
      if (!key.startsWith(prefix)) continue;
      const dst = key.slice(prefix.length);
      couplingScores.set(dst, (couplingScores.get(dst) ?? 0) + cnt / (fileFreq.get(seed.path) || 1));
    }
  }
  const coupling = [...couplingScores.entries()]
    .map(([path, score]) => ({ path, score: round6(score) }))
    .sort(byScore)
    .slice(0, 80);

  // History-terms overlap score
  const history_terms = new Map();
  for (const [p, hist] of fileHistTokens) {
    let score = 0;
    for (const t of qSet) {
      if (!hist.tokens.has(t)) continue;
      const df = termDf?.get(t) ?? 0;
      const idf = Math.log(1 + (docCount - df + 0.5) / (df + 0.5));
      if (idf > 0) score += idf;
    }
    if (score > 0) history_terms.set(p, round6(score));
  }

  // Change-grammar confidence from top-3 seeds (support >= 3, confidence >= 0.4)
  const grammarConf = new Map();
  for (const seed of commit_ir.slice(0, 3)) {
    const fSrc = fileFreq.get(seed.path) ?? 0;
    if (fSrc < 3) continue;
    const prefix = `${seed.path}\0`;
    for (const [key, sup] of pairSupport) {
      if (!key.startsWith(prefix) || sup < 3) continue;
      const conf = sup / fSrc;
      if (conf >= 0.4) {
        const dst = key.slice(prefix.length);
        grammarConf.set(dst, Math.max(grammarConf.get(dst) ?? 0, round6(conf)));
      }
    }
  }

  return { commit_ir, commit_walk, translation, coupling, history_terms, grammarConf };
}

/**
 * Build leakage-safe training and holdout examples from commit history.
 */
export function buildTrainingSet({
  root = null,
  commitRecords = [],
  ftsRows = [],
  files = [],
  symbols = [],
  edges = [],
  hitsMap = null,
  eligible = null,
  maxCommits = MAX_TRAINING_COMMITS,
  minNewCommits = REFIT_MIN_COMMITS,
  lastState = null,
  force = false,
  poolLimit = TRAINING_POOL_LIMIT,
} = {}) {
  const refitCheck = shouldRefitModels(lastState, commitRecords, { minNewCommits, force });
  if (!refitCheck.refit) {
    return {
      reused: true,
      reason: refitCheck.reason,
      state: lastState,
      examples: [],
    };
  }

  const staticCtx = buildStaticTrainingContext({
    root,
    ftsRows,
    files: files.length ? files : [...(eligible ?? [])].map((path) => ({ path })),
    symbols,
    edges,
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

  const examples = [];
  for (const commit of folded) {
    const olderCommits = commitRecords.slice(commit.historyIndex + 1);
    const futureAdded = futureAddedByHistoryIdx.get(commit.historyIndex);
    const allowedSet = futureAdded?.size
      ? new Set([...baseEligible].filter((p) => !futureAdded.has(p)))
      : baseEligible;
    const positiveSet = new Set(commit.positives);

    for (const { view, query } of queryViewsForCommit(commit)) {
      const staticHits = staticCtx.scoreStatic(query, allowedSet);
      const historyHits = scoreHistoryPrefix(query, olderCommits, {
        root,
        allowedSet,
        docTokensByPath: staticCtx.docTokensByPath,
        termDf: staticCtx.termDf,
        docCount: staticCtx.docCount,
      });

      const v3Lists = [
        { id: 'entity', weight: 3, items: staticHits.entity },
        { id: 'bm25f', weight: 2.35, items: staticHits.bm25f },
        { id: 'stem', weight: 0.70, items: staticHits.stem },
        { id: 'resolver', weight: 0.65, items: staticHits.resolver },
        { id: 'directional', weight: 0.9, maxPhi: 1.0, items: staticHits.directional },
        { id: 'commit_ir', weight: 0.70, items: historyHits.commit_ir },
        { id: 'coupling', weight: 0.15, maxPhi: 1.0, items: historyHits.coupling },
      ].filter((c) => c.items.length > 0);

      const v3Fused = fuseQppChannels(v3Lists);
      const v3Top = v3Fused.ranked.slice(0, poolLimit);
      const v3Order = v3Top.map(({ path }) => path);
      const v3RankMap = new Map(v3Top.map(({ path, rank }, idx) => [path, { pos: idx + 1, score: rank }]));

      const poolPaths = new Set(v3Order);
      for (const p of commit.positives) poolPaths.add(p);

      const allChannels = {
        entity: staticHits.entity,
        bm25f: staticHits.bm25f,
        stem: staticHits.stem,
        resolver: staticHits.resolver,
        directional: staticHits.directional,
        commit_ir: historyHits.commit_ir,
        commit_walk: historyHits.commit_walk,
        translation: historyHits.translation,
        coupling: historyHits.coupling,
      };
      const channelMaps = {};
      const channelQpp = {};
      for (const [id, items] of Object.entries(allChannels)) {
        const m = new Map();
        for (let idx = 0; idx < items.length; idx += 1) {
          m.set(items[idx].path, { rank: idx + 1, score: items[idx].score });
        }
        channelMaps[id] = m;
        channelQpp[id] = computeQppMetrics(items, 1);
      }

      const qTerms = fieldQueryTerms(query);
      const qTermInfo = computeQueryTermWeights(query, {
        stats: { N: staticCtx.docCount, df: qTerms.map((t) => staticCtx.termDf.get(t) ?? 0) },
        identVocab: staticCtx.identVocab,
      });
      const intent = inferRetrievalIntent(query, { includeTests: false });

      const candidates = [...poolPaths].sort(cmp).map((path) => {
        const v3Info = v3RankMap.get(path);
        const channels = {};
        for (const [id, m] of Object.entries(channelMaps)) {
          const hit = m.get(path);
          if (hit) channels[id] = hit;
        }
        const docToks = staticCtx.docTokensByPath.get(path);
        let keyConceptCov = 0;
        if (docToks && qTerms.length) {
          let wSum = 0;
          let hitW = 0;
          for (const t of qTerms) {
            const w = qTermInfo.weights.get(t) ?? 1;
            wSum += w;
            if (docToks.has(t)) hitW += w;
          }
          keyConceptCov = wSum > 0 ? round6(hitW / wSum) : 0;
        }
        const meta = staticCtx.fileMeta.get(path) ?? { depth: path.split('/').length, bytes: 0, lines: 0 };
        const hitsInfo = staticCtx.hitsMap.get(path);
        return {
          path,
          label: positiveSet.has(path) ? 1 : 0,
          inV3Pool: v3Info !== undefined,
          v3Rank: v3Info?.pos ?? null,
          v3Score: v3Info?.score ?? 0,
          channels,
          features: {
            kindPrior: kindPriorFor(path, intent, isTestPath(path, root)),
            isMeta: isMetaDocPath(path) ? 1 : 0,
            depth: meta.depth,
            bytes: meta.bytes,
            authority: hitsInfo?.authority ?? 0,
            grammarConf: historyHits.grammarConf.get(path) ?? 0,
            historyScore: historyHits.history_terms.get(path) ?? 0,
            keyConceptCoverage: keyConceptCov,
          },
        };
      });

      examples.push({
        sha: commit.sha,
        chronoIdx: commit.chronoIdx,
        fold: commit.fold,
        view,
        query,
        positives: commit.positives,
        v3Order,
        channelQpp,
        candidates,
      });
    }
  }

  const head = commitRecords[0]?.sha ?? '';
  const state = {
    head,
    totalCommits: commitRecords.length,
    selectedCommits: folded.length,
    trainCount: folded.filter((c) => c.fold === 'train').length,
    holdoutCount: folded.filter((c) => c.fold === 'holdout').length,
    exampleCount: examples.length,
  };
  return {
    reused: false,
    reason: refitCheck.reason,
    state,
    examples,
  };
}
