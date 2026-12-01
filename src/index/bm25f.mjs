import { tokenizeIdentifiers } from '../text/identifiers.mjs';
import { STOPWORDS } from '../text/tokens.mjs';
import { cmp } from '../util/sort.mjs';

export const LEGACY_BM25F_FIELDS = Object.freeze([
  'path_tokens', 'symbol_names', 'qual_names', 'signatures', 'headings', 'body',
]);
export const LEGACY_BM25F_WEIGHTS = Object.freeze([3, 10, 6, 3.5, 2.5, 1]);
export const V3_BM25F_FIELDS = Object.freeze([
  'path_tokens', 'symbol_names', 'qual_names', 'signatures', 'headings', 'body', 'invocations', 'string_literals',
]);
export const V3_BM25F_WEIGHTS = Object.freeze([3, 10, 6, 3.5, 2.5, 1, 1.8, 2.2]);
export const BM25F_FIELDS = Object.freeze([
  ...V3_BM25F_FIELDS, 'history_terms', 'anchor_terms',
]);
export const BM25F_WEIGHTS = Object.freeze([...V3_BM25F_WEIGHTS, 0.25, 0.25]);
export const BM25F_B = Object.freeze({
  path_tokens: 0.35,
  symbol_names: 0.35,
  qual_names: 0.40,
  signatures: 0.50,
  headings: 0.50,
  body: 0.75,
  invocations: 0.45,
  string_literals: 0.40,
  history_terms: 0.75,
  anchor_terms: 0.75,
});

export function fieldTokens(text) {
  return tokenizeIdentifiers(text).map(({ token }) => token.replaceAll('ς', 'σ')).join(' ');
}

export function fieldQueryTokenRoles(task) {
  const roles = new Map();
  for (const { token: raw, role } of tokenizeIdentifiers(task)) {
    const token = raw.replaceAll('ς', 'σ');
    if (!token || STOPWORDS.has(token)) continue;
    const prev = roles.get(token);
    if (!prev || role === 'exact') roles.set(token, role);
  }
  return [...roles.entries()].map(([token, role]) => ({ token, role })).slice(0, 48);
}

export function fieldQueryTerms(task) {
  return fieldQueryTokenRoles(task).map(({ token }) => token);
}

export const PHRASE_WINDOW = 8;

export function queryPairs(task) {
  const words = fieldTokens(task).split(' ').filter((word) => word && !STOPWORDS.has(word)).slice(0, 48);
  const pairs = new Map();
  for (let index = 1; index < words.length && pairs.size < 8; index += 1) {
    const pair = [words[index - 1], words[index]];
    pairs.set(pair.join(' '), pair);
  }
  return [...pairs.values()];
}

function tokenOffsets(raw, word) {
  const out = [];
  const wLen = word.length;
  const rLen = raw.length;
  let pos = raw.indexOf(word, 0);
  while (pos !== -1) {
    const end = pos + wLen;
    if ((pos === 0 || raw.charCodeAt(pos - 1) === 32) && (end === rLen || raw.charCodeAt(end) === 32)) {
      out.push(pos);
    }
    pos = raw.indexOf(word, pos + 1);
  }
  return out;
}

function spacesWithin(raw, lo, hi, limit) {
  let spaces = 0;
  for (let i = lo; i < hi; i += 1) {
    if (raw.charCodeAt(i) === 32) {
      spaces += 1;
      if (spaces > limit) return false;
    }
  }
  return spaces <= limit;
}

export function fieldProximity(rows, pairs, { fields = BM25F_FIELDS, cache = null } = {}) {
  const hits = new Map();
  if (!pairs.length) return hits;
  const maxDist = PHRASE_WINDOW + 1;
  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r];
    const path = row.ref ?? row.path;
    let found = hits.get(path);
    let rowCache = cache ? cache.get(row) : null;
    for (let f = 0; f < fields.length; f += 1) {
      const field = fields[f];
      const raw = row[field];
      if (!raw || (found && found.size === pairs.length)) continue;
      let offsetsCache = rowCache ? rowCache.get(field) : null;
      for (let index = 0; index < pairs.length; index += 1) {
        if (found?.has(index)) continue;
        const [left, right] = pairs[index];
        if (!left || !right) continue;
        if (!offsetsCache) {
          if (cache) {
            if (!rowCache) { rowCache = new Map(); cache.set(row, rowCache); }
            offsetsCache = new Map();
            rowCache.set(field, offsetsCache);
          } else {
            if (!raw.includes(left) || (right !== left && !raw.includes(right))) continue;
            offsetsCache = new Map();
          }
        }
        let posL = offsetsCache.get(left);
        if (posL === undefined) {
          posL = raw.includes(left) ? tokenOffsets(raw, left) : [];
          offsetsCache.set(left, posL);
        }
        if (!posL.length) continue;
        let matched = false;
        if (left === right) {
          for (let k = 1; k < posL.length; k += 1) {
            if (spacesWithin(raw, posL[k - 1], posL[k], maxDist)) { matched = true; break; }
          }
        } else {
          let posR = offsetsCache.get(right);
          if (posR === undefined) {
            posR = raw.includes(right) ? tokenOffsets(raw, right) : [];
            offsetsCache.set(right, posR);
          }
          if (posR.length) {
            let i = 0;
            let j = 0;
            while (i < posL.length && j < posR.length) {
              const a = posL[i];
              const b = posR[j];
              const lo = a < b ? a : b;
              const hi = a < b ? b : a;
              if (spacesWithin(raw, lo, hi, maxDist)) { matched = true; break; }
              if (a < b) i += 1;
              else j += 1;
            }
          }
        }
        if (matched) {
          if (!found) found = new Set();
          found.add(index);
        }
      }
    }
    if (found && found.size) hits.set(path, found);
  }
  return hits;
}

export function ftsQuote(term) {
  return `"${String(term).replaceAll('"', '""')}"`;
}

/** Keep a file's best scoring section. Equal scores use path and then section order. */
export function bestFieldHits(rows, limit = 200) {
  const best = new Map();
  for (const row of rows) {
    const prior = best.get(row.path);
    if (!prior || row.score > prior.score) best.set(row.path, row);
  }
  return [...best.values()].sort((a, b) => b.score - a.score || cmp(a.path, b.path)).slice(0, limit);
}

function bm25PlusIdf(documents, count) {
  return Math.log(1 + (documents - count + 0.5) / (count + 0.5));
}

/**
 * Exact per-term upper-bound scores for MaxScore pruning (Broder et al. / Turtle & Flood).
 * When `cf` from `term_stats` is available, bounds `tfNorm` via `cf[i] / minDenom(field)`;
 * otherwise bounds `tfNorm -> +infinity` by `idf * (k1 + 1)`.
 */
export function maxScoreTermBounds(terms, {
  columns = BM25F_FIELDS, weights = BM25F_WEIGHTS, fields = columns,
  bParams = BM25F_B, roles = null, stats = null, idf = bm25PlusIdf, k1 = 1.2,
  termWeights = null,
} = {}) {
  const active = columns.map((name) => fields.includes(name));
  const fieldB = columns.map((name) => bParams[name] ?? 0.75);
  const docCount = stats?.N ?? 0;
  const avgdl = columns.map((name) => stats?.avgdl?.[name] ?? 1);
  return terms.map((_, index) => {
    const termMult = termWeights ? (termWeights[index] ?? 1) : 1;
    if (!(termMult > 0)) return 0;
    const df = stats?.df?.[index] ?? 0;
    const rarity = idf(docCount, df);
    if (rarity <= 0) return 0;
    const cf = stats?.cf?.[index];
    if (cf === undefined) return termMult * rarity * (k1 + 1);
    if (cf <= 0) return 0;
    const roleMult = roles?.[index] === 'exact' ? 1.4 : 1.0;
    let maxTfNorm = 0;
    for (let field = 0; field < columns.length; field += 1) {
      if (!active[field]) continue;
      const b = fieldB[field];
      const minDenom = Math.max(1e-9, (1 - b) + b / (avgdl[field] || 1));
      maxTfNorm += weights[field] * roleMult * (cf / minDenom);
    }
    return termMult * rarity * ((maxTfNorm * (k1 + 1)) / (maxTfNorm + k1));
  });
}

function createTopKTracker(k) {
  const bestByPath = new Map();
  let minScore = 0;
  let dirtyMin = false;
  return {
    thresholdFor(path) {
      const existing = bestByPath.get(path) ?? -1;
      if (bestByPath.size < k) return existing;
      if (dirtyMin) {
        let low = Infinity;
        for (const v of bestByPath.values()) if (v < low) low = v;
        minScore = low === Infinity ? 0 : low;
        dirtyMin = false;
      }
      return existing > minScore ? existing : minScore;
    },
    record(path, score) {
      if (score <= 0) return;
      const prev = bestByPath.get(path);
      if (prev !== undefined) {
        if (score > prev) {
          bestByPath.set(path, score);
          if (prev <= minScore) dirtyMin = true;
        }
        return;
      }
      if (bestByPath.size < k) {
        bestByPath.set(path, score);
        if (bestByPath.size === k) dirtyMin = true;
        return;
      }
      if (dirtyMin) {
        let low = Infinity;
        for (const v of bestByPath.values()) if (v < low) low = v;
        minScore = low === Infinity ? 0 : low;
        dirtyMin = false;
      }
      if (score >= minScore) {
        bestByPath.set(path, score);
        if (score > minScore) dirtyMin = true;
        if (bestByPath.size > k * 2) {
          const kept = [...bestByPath.entries()].sort((a, b) => b[1] - a[1]).slice(0, k);
          bestByPath.clear();
          for (const [p, s] of kept) bestByPath.set(p, s);
          minScore = kept[kept.length - 1]?.[1] ?? 0;
        }
      }
    },
  };
}

/** Per-field Robertson-Zaragoza BM25F with exact/part identifier role boost and optional exact MaxScore pruning. */
export function scoreFieldRows(rows, terms, {
  columns = BM25F_FIELDS, weights = BM25F_WEIGHTS, fields = columns,
  bParams = BM25F_B, roles = null, stats = null, idf = bm25PlusIdf,
  topK = 0, pruneStats = null, termWeights = null,
} = {}) {
  const T = terms.length;
  if (!T || !rows.length) return new Array(rows.length).fill(0);
  const positions = new Map(terms.map((word, index) => [word, index]));
  const active = columns.map((name) => fields.includes(name));
  const fieldB = columns.map((name) => bParams[name] ?? 0.75);
  const hasStats = Boolean(
    stats && stats.N !== undefined && stats.avgdl && Array.isArray(stats.df) && stats.df.length >= T,
  );

  let docs = null;
  let docCount;
  let avgdl;
  let rarity;
  let effectiveStats = stats;

  if (hasStats) {
    docCount = stats.N;
    avgdl = columns.map((name) => stats.avgdl[name] ?? 1);
    rarity = Array.from({ length: T }, (_, index) => idf(docCount, stats.df[index]));
  } else {
    const documentFrequency = new Uint32Array(T);
    const cf = new Float64Array(T);
    const totalLengths = new Float64Array(columns.length);
    docs = rows.map((row) => {
      const fieldLengths = new Float64Array(columns.length);
      const fieldTfs = Array.from({ length: columns.length }, () => null);
      const matched = new Uint8Array(T);
      for (let field = 0; field < columns.length; field += 1) {
        if (!active[field]) continue;
        const raw = row[columns[field]];
        if (!raw) continue;
        let length = 0;
        let tfVec = null;
        for (const word of raw.split(' ')) {
          if (word === '') continue;
          length += 1;
          const index = positions.get(word);
          if (index !== undefined) {
            if (!tfVec) tfVec = new Float64Array(T);
            tfVec[index] += 1;
            cf[index] += 1;
            matched[index] = 1;
          }
        }
        fieldLengths[field] = length;
        fieldTfs[field] = tfVec;
        totalLengths[field] += length;
      }
      for (let index = 0; index < T; index += 1) {
        if (matched[index]) documentFrequency[index] += 1;
      }
      return { fieldLengths, fieldTfs };
    });
    docCount = stats?.N ?? rows.length;
    avgdl = columns.map((name, field) => stats?.avgdl?.[name] ?? (totalLengths[field] / rows.length || 1));
    const mergedDf = Array.from({ length: T }, (_, index) => stats?.df?.[index] ?? documentFrequency[index]);
    rarity = Array.from({ length: T }, (_, index) => idf(docCount, mergedDf[index]));
    effectiveStats = {
      N: docCount,
      avgdl: Object.fromEntries(columns.map((name, field) => [name, avgdl[field]])),
      df: mergedDf,
      cf: stats?.cf ?? cf,
    };
  }

  const k1 = 1.2;
  const termMults = termWeights
    ? terms.map((term, i) => (termWeights instanceof Map
      ? (termWeights.pruned?.has(term) ? 0 : (termWeights.get(term) ?? 1))
      : (termWeights[i] ?? 1)))
    : null;
  const upperBounds = maxScoreTermBounds(terms, {
    columns, weights, fields, bParams, roles, stats: effectiveStats, idf, k1, termWeights: termMults,
  });
  const order = Array.from({ length: T }, (_, i) => i).sort((a, b) => upperBounds[b] - upperBounds[a]);
  const suffixUpper = new Float64Array(T);
  for (let p = T - 2; p >= 0; p -= 1) {
    suffixUpper[p] = suffixUpper[p + 1] + upperBounds[order[p + 1]];
  }
  const totalUpper = T > 0 ? upperBounds[order[0]] + suffixUpper[0] : 0;

  const tracker = topK > 0 ? createTopKTracker(topK) : null;
  let prunedRows = 0;
  let earlyTermExits = 0;

  const scores = new Array(rows.length);
  const roleMults = Array.from({ length: T }, (_, i) => (roles?.[i] === 'exact' ? 1.4 : 1.0));
  const activeFields = [];
  for (let field = 0; field < columns.length; field += 1) {
    if (active[field]) activeFields.push(field);
  }

  for (let r = 0; r < rows.length; r += 1) {
    const row = rows[r];
    const rowPath = row.ref ?? row.path ?? '';
    const rowThreshold = tracker ? tracker.thresholdFor(rowPath) : -1;
    if (tracker && rowThreshold > 0 && totalUpper < rowThreshold) {
      scores[r] = 0;
      prunedRows += 1;
      continue;
    }

    let fieldLengths;
    let fieldTfs;
    if (docs) {
      ({ fieldLengths, fieldTfs } = docs[r]);
    } else {
      fieldLengths = new Float64Array(columns.length);
      fieldTfs = Array.from({ length: columns.length }, () => null);
      for (const field of activeFields) {
        const raw = row[columns[field]];
        if (!raw) continue;
        let length = 0;
        let tfVec = null;
        for (const word of raw.split(' ')) {
          if (word === '') continue;
          length += 1;
          const index = positions.get(word);
          if (index !== undefined) {
            if (!tfVec) tfVec = new Float64Array(T);
            tfVec[index] += 1;
          }
        }
        fieldLengths[field] = length;
        fieldTfs[field] = tfVec;
      }
    }

    let score = 0;
    let pruned = false;
    const termScores = T > 1 ? new Float64Array(T) : null;
    for (let p = 0; p < T; p += 1) {
      const index = order[p];
      const roleMult = roleMults[index];
      let tfNorm = 0;
      for (const field of activeFields) {
        const tfVec = fieldTfs[field];
        if (!tfVec) continue;
        const tf = tfVec[index];
        if (tf <= 0) continue;
        const b = fieldB[field];
        const denom = (1 - b) + b * (fieldLengths[field] / (avgdl[field] || 1));
        tfNorm += weights[field] * roleMult * (tf / denom);
      }
      if (tfNorm > 0) {
        const mult = termMults ? termMults[index] : 1;
        const ts = mult * rarity[index] * ((tfNorm * (k1 + 1)) / (tfNorm + k1));
        score += ts;
        if (termScores) termScores[index] = ts;
      }
      if (tracker && rowThreshold > 0 && score + suffixUpper[p] < rowThreshold) {
        earlyTermExits += 1;
        pruned = true;
        break;
      }
    }
    let finalScore = 0;
    if (!pruned) {
      if (termScores) {
        for (let i = 0; i < T; i += 1) finalScore += termScores[i];
      } else {
        finalScore = score;
      }
    }
    scores[r] = finalScore;
    if (tracker && finalScore > 0) tracker.record(rowPath, finalScore);
  }

  if (pruneStats) {
    pruneStats.totalRows = rows.length;
    pruneStats.prunedRows = prunedRows;
    pruneStats.earlyTermExits = earlyTermExits;
    pruneStats.upperBounds = upperBounds;
  }
  return scores;
}

/** Score fielded rows with per-field BM25F and exact/part token roles. */
export function scoreFtsBm25F(rows, task, {
  limit = FIELD_RESULT_LIMIT, fields = BM25F_FIELDS, stats = null, pruneStats = null, termWeights = null,
} = {}) {
  const tokenRoles = fieldQueryTokenRoles(task);
  if (!tokenRoles.length || !rows.length) return [];
  const terms = tokenRoles.map(({ token }) => token);
  const roles = tokenRoles.map(({ role }) => role);
  const scores = scoreFieldRows(rows, terms, { fields, roles, stats, topK: limit, pruneStats, termWeights });
  const hits = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (scores[index] > 0) {
      const row = rows[index];
      hits.push({ kind: row.kind ?? 'code', path: row.ref ?? row.path, score: scores[index] });
    }
  }
  return bestFieldHits(hits, limit);
}

export const FIELD_RESULT_LIMIT = 200;

/** Fetch candidate fielded rows from SQLite for per-field BM25F rescoring. */
export function fieldCandidateStatement(terms, fields = BM25F_FIELDS, limit = 400, {
  columns = BM25F_FIELDS, weights = BM25F_WEIGHTS,
} = {}) {
  const phrases = terms.map(ftsQuote).join(' OR ');
  const activeFields = fields.filter((name) => columns.includes(name));
  const match = activeFields.length === columns.length ? phrases : `{${activeFields.join(' ')}} : (${phrases})`;
  const selectedCols = activeFields.length ? activeFields : columns;
  const effectiveWeights = columns.map((name, i) => (activeFields.includes(name) ? weights[i] : 0));
  return [
    `select f.kind, substr(n.key, 6) as ref,
       ${selectedCols.map((field) => `f.${field}`).join(', ')}
     from fts f join nodes n on n.id = f.node_id
     where fts match ? and (select value from meta where key = 'fts_fields') = '1'
     order by -bm25(fts, ${effectiveWeights.join(', ')}) desc, ref asc, f.rowid asc
     limit ?`,
    [match, limit],
  ];
}

/** Collapse sections in SQL before applying the path result cap. */
export function fieldSearchStatement(terms, fields = BM25F_FIELDS, {
  columns = BM25F_FIELDS, weights = BM25F_WEIGHTS,
} = {}) {
  const phrases = terms.map(ftsQuote).join(' OR ');
  const activeFields = fields.filter((name) => columns.includes(name));
  const match = activeFields.length === columns.length ? phrases : `{${activeFields.join(' ')}} : (${phrases})`;
  const effectiveWeights = columns.map((name, i) => (activeFields.includes(name) ? weights[i] : 0));
  return [
    `with hits as materialized (
       select f.kind, substr(n.key, 6) as path, f.rowid as section,
         -bm25(fts, ${effectiveWeights.join(', ')}) as score
       from fts f join nodes n on n.id = f.node_id
       where fts match ? and (select value from meta where key = 'fts_fields') = '1'
     ), ranked as (
       select kind, path, score, row_number() over (partition by path order by score desc, section) as position
       from hits
     )
     select kind, path, score from ranked where position = 1
     order by score desc, path asc limit ?`,
    [match, FIELD_RESULT_LIMIT],
  ];
}
