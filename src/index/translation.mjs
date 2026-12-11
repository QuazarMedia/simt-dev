import { kindPriorFor } from '../brief/kind.mjs';
import { tokenizeIdentifiers } from '../text/identifiers.mjs';
import { STOPWORDS } from '../text/tokens.mjs';
import { cmp } from '../util/sort.mjs';
import { fieldQueryTerms } from './bm25f.mjs';
import { isUntangledCommit, truncateUtf8 } from './commit-ir.mjs';
import { openResolvedRead, readSqliteRows } from './sqlite-read.mjs';

export const TRANSLATION_HUNK_BYTES = 8192;
export const TRANSLATION_EM_ITERATIONS = 12;
export const TRANSLATION_MIN_P = 0.01;
export const TRANSLATION_TOP_K = 16;
export const TRANSLATION_SELF_P = 0.20;
export const TRANSLATION_MU = 400;

export const TRANSLATION_MODEL_DDL = `create table if not exists translation_model(
  prose_term text not null,
  code_term text not null,
  p real not null,
  support integer not null,
  primary key(prose_term, code_term)
) without rowid`;

const NULL_WORD = '\0';
const PROSE_CAP = 64;
const CODE_CAP = 128;

const CODE_NOISE = new Set([
  'async', 'await', 'bool', 'boolean', 'class', 'const', 'default', 'else', 'enum',
  'error', 'export', 'extends', 'false', 'func', 'function', 'impl', 'import', 'interface',
  'null', 'number', 'object', 'private', 'public', 'return', 'static', 'string', 'struct',
  'super', 'switch', 'this', 'throw', 'true', 'type', 'typeof', 'undefined', 'void', 'while',
]);

const round6 = (value) => Math.round(value * 1e6) / 1e6;

function normalizeIdentifierTokens(text, { cap = CODE_CAP, includeNoise = false } = {}) {
  const out = [];
  const seen = new Set();
  for (const { token: raw } of tokenizeIdentifiers(text)) {
    const token = raw.replaceAll('ς', 'σ');
    if (token.length < 2 || STOPWORDS.has(token) || /^\d+$/.test(token)) continue;
    if (!includeNoise && CODE_NOISE.has(token)) continue;
    if (seen.has(token)) continue;
    seen.add(token);
    out.push(token);
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * Parse a single commit's `--unified=0` diff (bounded to 8 KiB) into compact
 * per-hunk records `{ path, line, tokens }` containing only changed (`+`/`-`)
 * identifier tokens and the 1-indexed anchor line number.
 */
export function parseUnifiedHunks(diffText, { byteCap = TRANSLATION_HUNK_BYTES } = {}) {
  const bounded = truncateUtf8(diffText ?? '', byteCap);
  if (!bounded) return [];
  const hunks = [];
  let currentPath = '';
  let currentLine = 0;
  let buf = [];

  function flushHunk() {
    if (!currentPath || buf.length === 0) {
      buf = [];
      return;
    }
    const tokens = normalizeIdentifierTokens(buf.join(' '), { cap: CODE_CAP });
    if (tokens.length > 0) {
      hunks.push({ path: currentPath, line: currentLine, text: tokens.join(' ') });
    }
    buf = [];
  }

  for (const line of bounded.split('\n')) {
    if (line.startsWith('diff --git ')) {
      flushHunk();
      currentPath = '';
      currentLine = 0;
      const match = /^diff --git a\/.+ b\/(.+)$/.exec(line);
      if (match) currentPath = match[1];
    } else if (line.startsWith('+++ ')) {
      const target = line.slice(4).trim();
      if (target !== '/dev/null') {
        currentPath = target.startsWith('b/') ? target.slice(2) : target;
      }
    } else if (line.startsWith('--- ')) {
      const source = line.slice(4).trim();
      if (!currentPath && source !== '/dev/null') {
        currentPath = source.startsWith('a/') ? source.slice(2) : source;
      }
    } else if (line.startsWith('@@ ')) {
      flushHunk();
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line);
      if (match) {
        const oldStart = Number(match[1]) || 0;
        const newStart = Number(match[2]) || 0;
        const newCount = match[3] === undefined ? 1 : Number(match[3]);
        currentLine = newCount > 0 ? newStart : oldStart;
        if (match[4]) buf.push(match[4]);
      }
    } else if ((line.startsWith('+') && !line.startsWith('+++'))
      || (line.startsWith('-') && !line.startsWith('---'))) {
      buf.push(line.slice(1));
    }
  }
  flushHunk();
  return hunks;
}

/** Find the enclosing symbol name for `line` from a sorted symbol list for one file. */
export function enclosingSymbolName(symbolsForFile, line) {
  if (!Array.isArray(symbolsForFile) || symbolsForFile.length === 0 || !(line > 0)) return null;
  let lo = 0;
  let hi = symbolsForFile.length - 1;
  let best = null;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const sym = symbolsForFile[mid];
    if ((sym.line ?? 0) <= line) {
      best = sym.name ?? null;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

export function buildTranslationObservations(commitRecords, { root = null, symbolsByPath = null } = {}) {
  const observations = [];
  for (const record of commitRecords ?? []) {
    const paths = [...new Set(record?.paths ?? [])];
    if (!isUntangledCommit(paths, root)) continue;
    const hunks = Array.isArray(record?.hunks) ? record.hunks : [];
    if (hunks.length === 0) continue;
    const proseTerms = normalizeIdentifierTokens(`${record.subject ?? ''}\n${record.body ?? ''}`, {
      cap: PROSE_CAP,
      includeNoise: false,
    }).sort(cmp);
    if (proseTerms.length === 0) continue;
    const codeSet = new Set();
    for (const hunk of hunks) {
      if (!hunk?.path) continue;
      for (const tok of normalizeIdentifierTokens(hunk.text ?? '', { cap: CODE_CAP })) {
        codeSet.add(tok);
      }
      const symName = enclosingSymbolName(symbolsByPath?.get(hunk.path), hunk.line ?? 0);
      if (symName) {
        for (const tok of normalizeIdentifierTokens(symName, { cap: 16 })) {
          codeSet.add(tok);
        }
      }
    }
    if (codeSet.size === 0) continue;
    observations.push({
      proseTerms,
      codeTerms: [...codeSet].sort(cmp).slice(0, CODE_CAP),
    });
  }
  return observations;
}

/**
 * Fit IBM Model 1 with a NULL word over `(proseTerms, codeTerms)` observations.
 * Deterministic sorted iteration order, 12 EM iterations, 1e-6 quantisation,
 * keeping `t(c|w) >= 0.01` and top-16 targets per prose term.
 */
export function fitTranslationModel(observations, {
  iterations = TRANSLATION_EM_ITERATIONS,
  minP = TRANSLATION_MIN_P,
  topK = TRANSLATION_TOP_K,
  minSupport = null,
} = {}) {
  if (!Array.isArray(observations) || observations.length === 0) return [];

  const proseSet = new Set([NULL_WORD]);
  const codeSet = new Set();
  const cleanObs = [];
  for (const obs of observations) {
    const prose = [...new Set((obs?.proseTerms ?? []).filter(Boolean))].sort(cmp);
    const code = [...new Set((obs?.codeTerms ?? []).filter(Boolean))].sort(cmp);
    if (!prose.length || !code.length) continue;
    for (const w of prose) proseSet.add(w);
    for (const c of code) codeSet.add(c);
    cleanObs.push({ prose, code });
  }
  if (cleanObs.length === 0 || codeSet.size === 0) return [];

  const proseVocab = [NULL_WORD, ...[...proseSet].filter((w) => w !== NULL_WORD).sort(cmp)];
  const codeVocab = [...codeSet].sort(cmp);
  const proseId = new Map(proseVocab.map((w, i) => [w, i]));
  const codeId = new Map(codeVocab.map((c, i) => [c, i]));
  const P = proseVocab.length;
  const C = codeVocab.length;

  // Build deterministic co-occurrence edges and packed observation slices.
  const obsProse = [];
  const obsCode = [];
  const edgeMapByProse = Array.from({ length: P }, () => new Map());
  for (const { prose, code } of cleanObs) {
    const pIds = new Uint32Array(prose.length + 1);
    pIds[0] = 0; // NULL_WORD
    for (let i = 0; i < prose.length; i += 1) pIds[i + 1] = proseId.get(prose[i]);
    const cIds = new Uint32Array(code.length);
    for (let j = 0; j < code.length; j += 1) cIds[j] = codeId.get(code[j]);
    obsProse.push(pIds);
    obsCode.push(cIds);
    for (let i = 0; i < pIds.length; i += 1) {
      const m = edgeMapByProse[pIds[i]];
      for (let j = 0; j < cIds.length; j += 1) {
        const c = cIds[j];
        m.set(c, (m.get(c) ?? 0) + 1);
      }
    }
  }

  // Flatten `(w, c)` pairs in sorted `(w, c)` order with CSR offsets per `w`.
  const proseOffsets = new Uint32Array(P + 1);
  let totalEdges = 0;
  for (let w = 0; w < P; w += 1) {
    proseOffsets[w] = totalEdges;
    totalEdges += edgeMapByProse[w].size;
  }
  proseOffsets[P] = totalEdges;

  const edgeCode = new Uint32Array(totalEdges);
  const edgeSupport = new Uint32Array(totalEdges);
  const edgeProb = new Float64Array(totalEdges);
  const edgeCount = new Float64Array(totalEdges);
  const proseTotal = new Float64Array(P);

  // Lookup `edgeIndex(w, c)` via sorted `edgeCode[proseOffsets[w] .. proseOffsets[w+1])`.
  const initProb = 1 / C;
  for (let w = 0; w < P; w += 1) {
    const sortedCodes = [...edgeMapByProse[w].keys()].sort((a, b) => a - b);
    let pos = proseOffsets[w];
    for (const c of sortedCodes) {
      edgeCode[pos] = c;
      edgeSupport[pos] = edgeMapByProse[w].get(c);
      edgeProb[pos] = initProb;
      pos += 1;
    }
  }

  // Pre-resolve observation `(w, c)` -> edge index for tight, allocation-free EM iterations.
  const obsEdgeIdx = new Array(cleanObs.length);
  for (let k = 0; k < cleanObs.length; k += 1) {
    const pIds = obsProse[k];
    const cIds = obsCode[k];
    const table = new Uint32Array(pIds.length * cIds.length);
    for (let i = 0; i < pIds.length; i += 1) {
      const w = pIds[i];
      const loInit = proseOffsets[w];
      const hiInit = proseOffsets[w + 1] - 1;
      for (let j = 0; j < cIds.length; j += 1) {
        const target = cIds[j];
        let lo = loInit;
        let hi = hiInit;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const v = edgeCode[mid];
          if (v === target) {
            table[i * cIds.length + j] = mid;
            break;
          }
          if (v < target) lo = mid + 1;
          else hi = mid - 1;
        }
      }
    }
    obsEdgeIdx[k] = table;
  }

  for (let iter = 0; iter < iterations; iter += 1) {
    edgeCount.fill(0);
    proseTotal.fill(0);
    for (let k = 0; k < cleanObs.length; k += 1) {
      const pCount = obsProse[k].length;
      const cCount = obsCode[k].length;
      const pIds = obsProse[k];
      const table = obsEdgeIdx[k];
      for (let j = 0; j < cCount; j += 1) {
        let z = 0;
        for (let i = 0; i < pCount; i += 1) {
          z += edgeProb[table[i * cCount + j]];
        }
        if (!(z > 0)) continue;
        const invZ = 1 / z;
        for (let i = 0; i < pCount; i += 1) {
          const idx = table[i * cCount + j];
          const delta = edgeProb[idx] * invZ;
          edgeCount[idx] += delta;
          proseTotal[pIds[i]] += delta;
        }
      }
    }
    for (let w = 0; w < P; w += 1) {
      const denom = proseTotal[w];
      const start = proseOffsets[w];
      const end = proseOffsets[w + 1];
      if (!(denom > 0)) {
        for (let e = start; e < end; e += 1) edgeProb[e] = 0;
        continue;
      }
      const inv = 1 / denom;
      for (let e = start; e < end; e += 1) {
        edgeProb[e] = edgeCount[e] * inv;
      }
    }
  }

  const effectiveMinSupport = minSupport ?? (cleanObs.length >= 30 ? 2 : 1);
  const rows = [];
  for (let w = 1; w < P; w += 1) { // skip NULL_WORD at index 0
    const proseTerm = proseVocab[w];
    const start = proseOffsets[w];
    const end = proseOffsets[w + 1];
    const candidates = [];
    for (let e = start; e < end; e += 1) {
      const support = edgeSupport[e];
      if (support < effectiveMinSupport) continue;
      const p = round6(edgeProb[e] * (support / (support + 2)));
      if (p < minP) continue;
      candidates.push({
        proseTerm,
        codeTerm: codeVocab[edgeCode[e]],
        p,
        support,
      });
    }
    candidates.sort((a, b) => b.p - a.p || cmp(a.codeTerm, b.codeTerm));
    for (const item of candidates.slice(0, topK)) rows.push(item);
  }
  return rows;
}

export function writeTranslationModel(db, commitRecords, { root = null } = {}) {
  db.exec(TRANSLATION_MODEL_DDL);
  db.exec('delete from translation_model');
  const symbolsByPath = new Map();
  const neededPaths = new Set();
  for (const rec of commitRecords ?? []) {
    const paths = rec?.paths ?? [];
    if (!isUntangledCommit(paths, root)) continue;
    for (const p of paths) neededPaths.add(p);
  }
  if (neededPaths.size > 0) {
    const rows = neededPaths.size <= 512
      ? db.prepare(`select s.path, n.name, n.line
          from sources s cross join nodes n on n.source_id = s.id
          where s.kind = 'blob' and s.path in (select value from json_each(?)) and n.kind = 'symbol'
          order by s.path, n.line, n.name`).all(JSON.stringify([...neededPaths]))
      : db.prepare(`select s.path, n.name, n.line
          from nodes n join sources s on s.id = n.source_id
          where s.kind = 'blob' and n.kind = 'symbol'
          order by s.path, n.line, n.name`).all();
    for (const row of rows) {
      let list = symbolsByPath.get(row.path);
      if (!list) {
        list = [];
        symbolsByPath.set(row.path, list);
      }
      list.push({ name: row.name, line: row.line ?? 0 });
    }
  }
  const observations = buildTranslationObservations(commitRecords, { root, symbolsByPath });
  const rows = fitTranslationModel(observations);
  const insert = db.prepare(
    'insert into translation_model(prose_term, code_term, p, support) values (?, ?, ?, ?)',
  );
  for (const row of rows) {
    insert.run(row.proseTerm, row.codeTerm, row.p, row.support);
  }
  db.prepare('insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value')
    .run('translation_model', '1');
  return rows;
}

export function translationQueryTerms(task) {
  return fieldQueryTerms(task);
}

/**
 * Score candidate documents with the Karimzadehgan & Zhai translation language
 * model (`mu = 400`, fixed self-translation `t(w|w) = 0.5`).
 */
export function scoreTranslationModel(docs, task, modelRows, {
  collectionStats = null,
  mu = TRANSLATION_MU,
  selfP = TRANSLATION_SELF_P,
  limit = 80,
  byProseMap = null,
  includePairs = true,
  termWeights = null,
  intent = 'default',
  kindPriorFn = null,
  isTestFn = null,
  decisions = null,
  requireNonIdentity = true,
} = {}) {
  const queryTerms = translationQueryTerms(task);
  if (!queryTerms.length || !Array.isArray(docs) || !docs.length) return [];

  let byProse = byProseMap;
  if (!byProse) {
    const qSet = new Set(queryTerms);
    byProse = new Map();
    for (const row of modelRows ?? []) {
      if (!row?.proseTerm || !row?.codeTerm || !(row.p > 0) || row.codeTerm === row.proseTerm) continue;
      if (!qSet.has(row.proseTerm)) continue;
      let list = byProse.get(row.proseTerm);
      if (!list) {
        list = [];
        byProse.set(row.proseTerm, list);
      }
      list.push({ codeTerm: row.codeTerm, p: (1 - selfP) * row.p, rawP: row.p });
    }
  }

  let totalTokens = collectionStats?.totalTokens ?? 0;
  let vocabSize = collectionStats?.vocabSize ?? 0;
  const cfMap = collectionStats?.cf ?? new Map();
  if (!(totalTokens > 0)) {
    const seenTerms = new Set();
    for (const doc of docs) {
      totalTokens += doc.dl ?? 0;
      const entries = doc.tf instanceof Map ? doc.tf.keys() : Object.keys(doc.tf ?? {});
      for (const term of entries) seenTerms.add(term);
    }
    vocabSize = Math.max(1, seenTerms.size);
  }
  totalTokens = Math.max(1, totalTokens);
  vocabSize = Math.max(1, vocabSize);

  const qLen = queryTerms.length;
  const qMuBg = new Float64Array(qLen);
  const qProseLists = new Array(qLen);
  const qWeights = new Float64Array(qLen);
  for (let i = 0; i < qLen; i += 1) {
    const w = queryTerms[i];
    let cf = cfMap.get(w);
    if (cf === undefined) {
      cf = 0;
      for (const doc of docs) {
        const f = doc.tf instanceof Map ? (doc.tf.get(w) ?? 0) : (doc.tf?.[w] ?? 0);
        cf += f;
      }
    }
    qMuBg[i] = mu * Math.max(1e-9, (cf + 0.5) / (totalTokens + 0.5 * vocabSize));
    qProseLists[i] = byProse.get(w) ?? null;
    const rawW = termWeights ? (termWeights.get(w) ?? 1.0) : 1.0;
    qWeights[i] = Number.isFinite(rawW) && rawW > 0 ? rawW : 0;
  }

  let maxDl = collectionStats?.maxDl ?? 1;
  if (!(collectionStats?.maxDl > 0)) {
    for (const doc of docs) {
      if ((doc.dl ?? 0) > maxDl) maxDl = doc.dl;
    }
  }
  const baseLengthTerm = Math.log(mu / (maxDl + mu));
  const priorFor = kindPriorFn ?? kindPriorFor;

  const hits = [];
  for (let d = 0; d < docs.length; d += 1) {
    const doc = docs[d];
    const dl = Math.max(1, doc.dl ?? 0);
    const tf = doc.tf;
    const isMap = tf instanceof Map;
    let anyMatch = false;
    let hasTranslatedMatch = false;
    let sumGain = 0;
    const pairContributions = includePairs ? [] : null;
    for (let i = 0; i < qLen; i += 1) {
      const qWeight = qWeights[i];
      if (!(qWeight > 0)) continue;
      const w = queryTerms[i];
      const muBg = qMuBg[i];
      let expectedTf = 0;
      const selfTf = isMap ? (tf.get(w) ?? 0) : (tf?.[w] ?? 0);
      if (selfTf > 0) {
        anyMatch = true;
        const termPart = selfP * selfTf;
        expectedTf += termPart;
        if (pairContributions) {
          pairContributions.push({
            from: w,
            to: w,
            t: selfP,
            contrib: qWeight * Math.log(1 + termPart / muBg),
          });
        }
      }
      const proseList = qProseLists[i];
      if (proseList) {
        for (let k = 0; k < proseList.length; k += 1) {
          const entry = proseList[k];
          const cTf = isMap ? (tf.get(entry.codeTerm) ?? 0) : (tf?.[entry.codeTerm] ?? 0);
          if (!(cTf > 0)) continue;
          anyMatch = true;
          hasTranslatedMatch = true;
          const termPart = entry.p * cTf;
          expectedTf += termPart;
          if (pairContributions) {
            pairContributions.push({
              from: w,
              to: entry.codeTerm,
              t: round6(entry.rawP),
              contrib: qWeight * Math.log(1 + termPart / muBg),
            });
          }
        }
      }
      if (expectedTf > 0) {
        sumGain += qWeight * Math.log(1 + expectedTf / muBg);
      }
    }
    if (!anyMatch || (requireNonIdentity && !hasTranslatedMatch)) continue;
    const rawScore = sumGain + qLen * (Math.log(mu / (dl + mu)) - baseLengthTerm);
    if (!(rawScore > 0)) continue;
    const prior = priorFor(
      doc.path,
      intent,
      isTestFn ? isTestFn(doc.path) : false,
      decisions?.get?.(doc.path) ?? null,
    );
    const score = round6(rawScore * prior);
    if (!(score > 0)) continue;
    if (pairContributions) {
      pairContributions.sort((a, b) => b.contrib - a.contrib || cmp(a.from, b.from) || cmp(a.to, b.to));
      hits.push({
        path: doc.path,
        score,
        pairs: pairContributions.slice(0, 3).map(({ from, to, t }) => ({ from, to, t })),
      });
    } else {
      hits.push({ path: doc.path, score, pairs: [] });
    }
  }
  return hits.sort((a, b) => b.score - a.score || cmp(a.path, b.path)).slice(0, limit);
}

const TRANS_FIELD_WEIGHTS = [
  ['path_tokens', 3],
  ['symbol_names', 3],
  ['qual_names', 2],
  ['signatures', 2],
  ['headings', 2],
  ['body', 1],
  ['invocations', 1],
  ['string_literals', 1],
];

function ftsRowsToDocs(rows, allowPath = null) {
  const byPath = new Map();
  for (const row of rows ?? []) {
    const path = row.ref ?? row.path;
    if (!path || (allowPath && !allowPath(path))) continue;
    let entry = byPath.get(path);
    if (!entry) {
      entry = { path, tf: new Map(), dl: 0 };
      byPath.set(path, entry);
    }
    for (const [field, w] of TRANS_FIELD_WEIGHTS) {
      const text = row[field];
      if (!text) continue;
      for (const tok of String(text).split(' ')) {
        if (!tok) continue;
        entry.tf.set(tok, (entry.tf.get(tok) ?? 0) + w);
        entry.dl += w;
      }
    }
  }
  return [...byPath.values()];
}

export async function readTranslationModel(root, proseTerms = null) {
  if (Array.isArray(proseTerms) && proseTerms.length === 0) return [];
  const sql = Array.isArray(proseTerms)
    ? `select prose_term as proseTerm, code_term as codeTerm, p, support
       from translation_model where prose_term in (select value from json_each(?))
       order by prose_term, p desc, code_term`
    : `select prose_term as proseTerm, code_term as codeTerm, p, support
       from translation_model order by prose_term, p desc, code_term`;
  const params = Array.isArray(proseTerms) ? [JSON.stringify(proseTerms)] : [];
  const { rows, error } = await readSqliteRows(root, sql, params, { legacySql: null });
  if (error) return [];
  return rows;
}

export async function searchTranslationChannel(root, task, {
  bm25fCandidates = [],
  allowPath = null,
  limit = 80,
  rows = null,
  modelRows = null,
  termWeights = null,
  intent = 'default',
  kindPriorFn = null,
  isTestFn = null,
  decisions = null,
  requireNonIdentity = true,
} = {}) {
  const queryTerms = translationQueryTerms(task);
  if (!queryTerms.length) return [];

  if (rows !== null) {
    const model = modelRows ?? await readTranslationModel(root, queryTerms);
    if (!model.length) return [];
    const docs = ftsRowsToDocs(rows, allowPath);
    return scoreTranslationModel(docs, task, model, {
      limit,
      termWeights,
      intent,
      kindPriorFn,
      isTestFn,
      decisions,
      requireNonIdentity,
    });
  }

  if (Array.isArray(modelRows) && !modelRows.length) return [];

  const { db, error: openErr } = await openResolvedRead(root);
  if (openErr || !db) return [];

  let fetchedModel = modelRows;
  let cfMap;
  let statsRow = null;
  let termRows = [];
  try {
    if (!fetchedModel) {
      fetchedModel = db.prepare(
        `select prose_term as proseTerm, code_term as codeTerm, p, support
         from translation_model where prose_term in (select value from json_each(?))
         order by prose_term, p desc, code_term`,
      ).all(JSON.stringify(queryTerms));
    }
    if (!fetchedModel.length) return [];

    const cfRows = db.prepare(
      'select term, cf from term_stats where term in (select value from json_each(?))',
    ).all(JSON.stringify(queryTerms));
    cfMap = new Map(cfRows.map((r) => [r.term, r.cf]));
    const cachedTotals = db.prepare("select value from meta where key = 'term_stats_totals'").get()?.value;
    if (typeof cachedTotals === 'string' && cachedTotals) {
      try { statsRow = JSON.parse(cachedTotals); } catch { statsRow = null; }
    }
    if (!statsRow) {
      statsRow = db.prepare('select coalesce(sum(cf), 0) as total, count(*) as vocab from term_stats').get()
        ?? { total: 0, vocab: 0 };
    }

    const targetTerms = new Set();
    for (const row of fetchedModel) {
      if (row.codeTerm && row.codeTerm !== row.proseTerm) targetTerms.add(row.codeTerm);
    }
    const allTerms = [...new Set([...queryTerms, ...targetTerms])].sort(cmp);
    const bm25Paths = [...new Set(
      (bm25fCandidates ?? []).slice(0, 200).map((item) => (typeof item === 'string' ? item : item?.path)).filter(Boolean),
    )];
    const targetList = [...targetTerms].sort(cmp);

    const candRows = db.prepare(
      `with bm25_paths as (
         select s.id as source_id, s.path
         from sources s
         where s.kind = 'blob' and s.path in (select value from json_each(?))
       ),
       target_hits as (
         with grouped as (
           select ft.source_id, sum(ft.tf) as hit_tf
           from file_terms ft indexed by idx_file_terms_term
           where ft.term in (select value from json_each(?))
           group by ft.source_id
         )
         select g.source_id, s.path, g.hit_tf
         from grouped g
         join sources s on s.id = g.source_id
         where s.kind = 'blob'
         order by g.hit_tf desc, s.path asc
         limit 200
       )
       select source_id, path from bm25_paths
       union
       select source_id, path from target_hits`,
    ).all(JSON.stringify(bm25Paths), JSON.stringify(targetList));
    if (!candRows.length) return [];

    const idToPath = new Map();
    const candIds = [];
    for (const c of candRows) {
      if (allowPath && !allowPath(c.path)) continue;
      idToPath.set(c.source_id, c.path);
      candIds.push(c.source_id);
    }
    if (!candIds.length) return [];

    const candIdsJson = JSON.stringify(candIds);
    // A cache from before the lexical layout stamp has no stored length; summing is the same
    // number, only slower, so reading one stays correct until the next reindex.
    const storesDocLen = db.prepare('pragma table_info(lexical_files)').all().some((c) => c.name === 'doc_len');
    const dlRows = db.prepare(
      storesDocLen
        ? `select source_id, doc_len as dl
           from lexical_files
           where source_id in (select value from json_each(?)) and doc_len > 0`
        : `select source_id, sum(tf) as dl
           from file_terms
           where source_id in (select value from json_each(?))
           group by source_id`,
    ).all(candIdsJson);
    const dlById = new Map(dlRows.map((r) => [r.source_id, r.dl]));

    const rawTermRows = db.prepare(
      `select source_id, term, tf
       from file_terms
       where source_id in (select value from json_each(?))
         and term in (select value from json_each(?))`,
    ).all(candIdsJson, JSON.stringify(allTerms));
    termRows = rawTermRows.map((r) => ({
      path: idToPath.get(r.source_id),
      dl: dlById.get(r.source_id) ?? 0,
      term: r.term,
      tf: r.tf,
    })).filter((r) => r.path && r.dl > 0);
    termRows.sort((a, b) => cmp(a.path, b.path) || cmp(a.term, b.term));
  } catch {
    return [];
  } finally {
    db.close();
  }
  if (!termRows.length) return [];

  const byPath = new Map();
  for (const row of termRows) {
    if (allowPath && !allowPath(row.path)) continue;
    let doc = byPath.get(row.path);
    if (!doc) {
      doc = { path: row.path, dl: row.dl, tf: new Map() };
      byPath.set(row.path, doc);
    }
    doc.tf.set(row.term, row.tf);
  }
  const docs = [...byPath.values()];
  return scoreTranslationModel(docs, task, fetchedModel, {
    collectionStats: { totalTokens: statsRow.total, vocabSize: statsRow.vocab, cf: cfMap },
    limit,
    termWeights,
    intent,
    kindPriorFn,
    isTestFn,
    decisions,
    requireNonIdentity,
  });
}
