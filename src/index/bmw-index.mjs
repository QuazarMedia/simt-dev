// Binary Block-Max WAND & Double-Windowed BMMS exact BM25F evaluator.

import { open } from 'node:fs/promises';

import {
  BM25F_FIELDS, bestFieldHits, fieldQueryTokenRoles,
} from './bm25f.mjs';
import {
  ALL_FIELDS_MASK, BLOCK_SIZE, BMW_DELTA_FILE, BMW_INDEX_FILE, FIELD_B, FIELD_W,
  KIND_ENUM, NUM_FIELDS, buildBmwDeltaFromDb, buildBmwFromDb, clearBmwDelta,
  encodeBmwBuffer, flushBmwSync, lookupTerm, openBmwReader, prepareBmwSyncFromDb, writeBmwSidecar,
} from './bmw-format.mjs';
import { readSqliteRows } from './persist.mjs';

export {
  BMW_DELTA_FILE, BMW_INDEX_FILE, buildBmwDeltaFromDb, buildBmwFromDb, clearBmwDelta,
  encodeBmwBuffer, flushBmwSync, prepareBmwSyncFromDb, writeBmwSidecar,
};

const WINDOW_SIZE = 256;
const K1 = 1.2;

function popcount16(x) {
  let v = x & 0xffff;
  let c = 0;
  while (v) {
    v &= v - 1;
    c += 1;
  }
  return c;
}

function bm25PlusIdf(N, df) {
  return Math.log(1 + (N - df + 0.5) / (df + 0.5));
}

function fieldsMaskFor(fields) {
  let mask = 0;
  for (let i = 0; i < NUM_FIELDS; i += 1) {
    if (fields.includes(BM25F_FIELDS[i])) mask |= 1 << i;
  }
  return mask;
}

function decodeBlock(cursor, blockLocalIdx, docFieldLens, avgdlArr, activeMask, roleMult) {
  const { postingsBuf, term, blockMaxDocId, blockPostingEnd } = cursor;
  const globalBlock = term.blockStart + blockLocalIdx;
  const startByte = blockLocalIdx === 0 ? 0 : blockPostingEnd[globalBlock - 1];
  const endByte = blockPostingEnd[globalBlock];

  let pos = startByte;
  let prevDoc = 0;
  let count = 0;
  const docs = cursor.blockDocs;
  const scores = cursor.blockScores;
  const idf = cursor.idf;
  const termMult = cursor.termMult;

  while (pos < endByte) {
    let delta = 0;
    let shift = 0;
    let b = postingsBuf[pos++];
    while (b >= 0x80) {
      delta |= (b & 0x7f) << shift;
      shift += 7;
      b = postingsBuf[pos++];
    }
    delta |= b << shift;
    const docId = count === 0 ? delta : (prevDoc + delta);
    prevDoc = docId;

    const fieldMask = postingsBuf[pos] | (postingsBuf[pos + 1] << 8);
    pos += 2;

    let tfNorm = 0;
    const activeMatched = fieldMask & activeMask;
    const lenBase = docId * NUM_FIELDS;
    for (let f = 0; f < NUM_FIELDS; f += 1) {
      if ((fieldMask & (1 << f)) === 0) continue;
      let tf = 0;
      let ts = 0;
      let tb = postingsBuf[pos++];
      while (tb >= 0x80) {
        tf |= (tb & 0x7f) << ts;
        ts += 7;
        tb = postingsBuf[pos++];
      }
      tf |= tb << ts;
      if (activeMatched & (1 << f)) {
        const bParam = FIELD_B[f];
        const denom = (1 - bParam) + bParam * (docFieldLens[lenBase + f] / avgdlArr[f]);
        tfNorm += FIELD_W[f] * roleMult * (tf / denom);
      }
    }

    docs[count] = docId;
    scores[count] = tfNorm > 0 ? termMult * idf * ((tfNorm * (K1 + 1)) / (tfNorm + K1)) : 0;
    count += 1;
  }
  cursor.curBlockLocal = blockLocalIdx;
  cursor.blockLen = count;
  cursor.blockPos = 0;
  cursor.curDoc = count > 0 ? docs[0] : 0xffffffff;
  cursor.curScore = count > 0 ? scores[0] : 0;
  cursor.curBlockEndDoc = blockMaxDocId[globalBlock];
}

function countMatchingPostings(postingsBuf, activeMask, sectionToFile, tombstonedIds, blockPostingEnd, term) {
  let df = 0;
  const nb = term.numBlocks;
  for (let bi = 0; bi < nb; bi += 1) {
    let pos = bi === 0 ? 0 : blockPostingEnd[term.blockStart + bi - 1];
    const endByte = blockPostingEnd[term.blockStart + bi];
    let prevDoc = 0;
    let first = true;
    while (pos < endByte) {
      let delta = 0;
      let shift = 0;
      let b = postingsBuf[pos++];
      while (b >= 0x80) {
        delta |= (b & 0x7f) << shift;
        shift += 7;
        b = postingsBuf[pos++];
      }
      delta |= b << shift;
      const docId = first ? delta : (prevDoc + delta);
      first = false;
      prevDoc = docId;
      const fieldMask = postingsBuf[pos] | (postingsBuf[pos + 1] << 8);
      pos += 2;
      if ((fieldMask & activeMask) && (!tombstonedIds || !tombstonedIds.has(sectionToFile[docId]))) {
        df += 1;
      }
      const nFields = popcount16(fieldMask);
      for (let i = 0; i < nFields; i += 1) {
        while (postingsBuf[pos++] >= 0x80) { /* skip tf varint */ }
      }
    }
  }
  return df;
}

function advanceCursorTo(cursor, targetDoc, docFieldLens, avgdlArr, activeMask, roleMult) {
  const { term, blockMaxDocId } = cursor;
  const nb = term.numBlocks;
  while (cursor.curDoc < targetDoc) {
    if (targetDoc <= cursor.curBlockEndDoc) {
      const len = cursor.blockLen;
      const docs = cursor.blockDocs;
      let p = cursor.blockPos + 1;
      while (p < len && docs[p] < targetDoc) p += 1;
      if (p < len) {
        cursor.blockPos = p;
        cursor.curDoc = docs[p];
        cursor.curScore = cursor.blockScores[p];
        return;
      }
    }
    let nextB = cursor.curBlockLocal + 1;
    while (nextB < nb && blockMaxDocId[term.blockStart + nextB] < targetDoc) nextB += 1;
    if (nextB >= nb) {
      cursor.curBlockLocal = nb;
      cursor.blockLen = 0;
      cursor.curDoc = 0xffffffff;
      cursor.curScore = 0;
      return;
    }
    decodeBlock(cursor, nextB, docFieldLens, avgdlArr, activeMask, roleMult);
    if (cursor.curDoc < targetDoc) {
      const len = cursor.blockLen;
      const docs = cursor.blockDocs;
      let p = 1;
      while (p < len && docs[p] < targetDoc) p += 1;
      if (p < len) {
        cursor.blockPos = p;
        cursor.curDoc = docs[p];
        cursor.curScore = cursor.blockScores[p];
        return;
      }
      cursor.curDoc = 0xffffffff;
    }
  }
}

function upperForTfNorm(tfNorm, idf, roleMult, termMult, slack = 1) {
  const scaled = roleMult * tfNorm * slack;
  return termMult * idf * ((scaled * (K1 + 1)) / (scaled + K1));
}

function blockUpperFor(cursor, docId, slack = 1) {
  const { term, blockMaxDocId, blockMaxTfNorm } = cursor;
  let b = cursor.curBlockLocal;
  const nb = term.numBlocks;
  while (b < nb && blockMaxDocId[term.blockStart + b] < docId) b += 1;
  if (b >= nb) return 0;
  return upperForTfNorm(blockMaxTfNorm[term.blockStart + b], cursor.idf, cursor.roleMult, cursor.termMult, slack);
}

function createFileTopKTracker(k) {
  const bestByFile = new Map();
  let minScore = 0;
  let dirtyMin = false;
  return {
    entries: () => [...bestByFile.values()],
    threshold() {
      if (bestByFile.size < k) return 0;
      if (dirtyMin) {
        let low = Infinity;
        for (const v of bestByFile.values()) if (v.score < low) low = v.score;
        minScore = low === Infinity ? 0 : low;
        dirtyMin = false;
      }
      return minScore;
    },
    record(fileId, docId, score) {
      if (!(score > 0)) return;
      const prev = bestByFile.get(fileId);
      if (prev) {
        if (score > prev.score) {
          const wasMin = prev.score <= minScore;
          prev.score = score;
          prev.docId = docId;
          if (wasMin) dirtyMin = true;
        }
        return;
      }
      if (bestByFile.size < k) {
        bestByFile.set(fileId, { fileId, docId, score });
        if (bestByFile.size === k) dirtyMin = true;
        return;
      }
      const curMin = this.threshold();
      if (score >= curMin) {
        bestByFile.set(fileId, { fileId, docId, score });
        if (score > curMin) dirtyMin = true;
        if (bestByFile.size > k * 2) {
          const kept = [...bestByFile.values()].sort((a, b) => b.score - a.score || a.fileId - b.fileId).slice(0, k);
          bestByFile.clear();
          for (const item of kept) bestByFile.set(item.fileId, item);
          minScore = kept[kept.length - 1]?.score ?? 0;
          dirtyMin = false;
        }
      }
    },
  };
}

function runBlockMaxWand(cursors, reader, avgdlArr, activeMask, tombstonedIds, tracker, slack, totalTerms) {
  const { sectionToFile, docFieldLens } = reader;
  const active = cursors.filter((c) => c.curDoc < 0xffffffff);
  const termScores = new Float64Array(totalTerms);
  while (active.length > 0) {
    active.sort((a, b) => a.curDoc - b.curDoc);
    const theta = tracker.threshold();
    const cutoff = theta > 0 ? theta - 1e-12 : 0;

    let upper = 0;
    let pivotIdx = -1;
    for (let i = 0; i < active.length; i += 1) {
      upper += active[i].termUpper;
      if (upper >= cutoff) {
        pivotIdx = i;
        break;
      }
    }
    if (pivotIdx < 0) break;

    const pivotDoc = active[pivotIdx].curDoc;
    if (pivotDoc >= 0xffffffff) break;

    if (active[0].curDoc === pivotDoc) {
      let blockSum = 0;
      let endIdx = pivotIdx;
      while (endIdx + 1 < active.length && active[endIdx + 1].curDoc === pivotDoc) endIdx += 1;
      for (let i = 0; i <= endIdx; i += 1) {
        blockSum += blockUpperFor(active[i], pivotDoc, slack);
      }
      for (let i = endIdx + 1; i < active.length; i += 1) {
        blockSum += blockUpperFor(active[i], pivotDoc, slack);
        if (blockSum >= cutoff) break;
      }

      if (blockSum >= cutoff) {
        const fileId = sectionToFile[pivotDoc];
        const skip = tombstonedIds?.has(fileId);
        if (!skip) termScores.fill(0);
        for (let i = 0; i < active.length; i += 1) {
          const c = active[i];
          if (c.curDoc < pivotDoc) advanceCursorTo(c, pivotDoc, docFieldLens, avgdlArr, activeMask, c.roleMult);
          if (c.curDoc === pivotDoc) {
            if (!skip) termScores[c.termIdx] += c.curScore;
            advanceCursorTo(c, pivotDoc + 1, docFieldLens, avgdlArr, activeMask, c.roleMult);
          }
        }
        if (!skip) {
          let score = 0;
          for (let t = 0; t < totalTerms; t += 1) score += termScores[t];
          if (score > 0) tracker.record(fileId, pivotDoc, score);
        }
      } else {
        let nextTarget = pivotDoc + 1;
        let minBlockEnd = 0xffffffff;
        for (let i = 0; i <= endIdx; i += 1) {
          if (active[i].curBlockEndDoc < minBlockEnd) minBlockEnd = active[i].curBlockEndDoc;
        }
        if (minBlockEnd >= nextTarget) nextTarget = minBlockEnd + 1;
        let pick = 0;
        for (let i = 1; i <= pivotIdx; i += 1) {
          if (active[i].termUpper > active[pick].termUpper) pick = i;
        }
        advanceCursorTo(active[pick], nextTarget, docFieldLens, avgdlArr, activeMask, active[pick].roleMult);
      }
    } else {
      let pick = 0;
      for (let i = 1; i < pivotIdx && active[i].curDoc < pivotDoc; i += 1) {
        if (active[i].termUpper > active[pick].termUpper) pick = i;
      }
      advanceCursorTo(active[pick], pivotDoc, docFieldLens, avgdlArr, activeMask, active[pick].roleMult);
    }

    for (let i = active.length - 1; i >= 0; i -= 1) {
      if (active[i].curDoc >= 0xffffffff) active.splice(i, 1);
    }
  }
}

function runDoubleWindowedBmms(cursors, reader, avgdlArr, activeMask, tombstonedIds, tracker, slack, totalTerms) {
  const { sectionToFile, docFieldLens } = reader;
  const sorted = [...cursors].sort((a, b) => a.termUpper - b.termUpper);
  const T = sorted.length;
  const nonEssPrefix = new Float64Array(T);
  let acc = 0;
  for (let i = 0; i < T; i += 1) {
    acc += sorted[i].termUpper;
    nonEssPrefix[i] = acc;
  }

  const winScores = new Float64Array(WINDOW_SIZE);
  const winTermScores = new Float64Array(WINDOW_SIZE * totalTerms);
  const winSeen = new Uint8Array(WINDOW_SIZE);
  const activeOffsets = new Uint16Array(WINDOW_SIZE);
  let split = -1;

  for (;;) {
    const theta = tracker.threshold();
    const cutoff = theta > 0 ? theta - 1e-12 : 0;
    while (split + 1 < T - 1 && nonEssPrefix[split + 1] < cutoff) split += 1;

    let winStart = 0xffffffff;
    for (let i = split + 1; i < T; i += 1) {
      if (sorted[i].curDoc < winStart) winStart = sorted[i].curDoc;
    }
    if (winStart >= 0xffffffff) break;

    const winEnd = winStart + WINDOW_SIZE;
    winScores.fill(0);
    winTermScores.fill(0);
    winSeen.fill(0);
    let activeCount = 0;
    let maxWinScore = 0;

    for (let i = split + 1; i < T; i += 1) {
      const c = sorted[i];
      if (c.curDoc < winStart) advanceCursorTo(c, winStart, docFieldLens, avgdlArr, activeMask, c.roleMult);
      while (c.curDoc < winEnd) {
        const off = c.curDoc - winStart;
        if (!winSeen[off]) {
          winSeen[off] = 1;
          activeOffsets[activeCount++] = off;
        }
        winTermScores[off * totalTerms + c.termIdx] += c.curScore;
        const nextScore = winScores[off] + c.curScore;
        winScores[off] = nextScore;
        if (nextScore > maxWinScore) maxWinScore = nextScore;
        advanceCursorTo(c, c.curDoc + 1, docFieldLens, avgdlArr, activeMask, c.roleMult);
      }
    }

    for (let j = split; j >= 0; j -= 1) {
      if (maxWinScore + nonEssPrefix[j] < cutoff) break;
      const c = sorted[j];
      if (c.curDoc >= 0xffffffff) continue;
      if (c.curDoc < winStart) advanceCursorTo(c, winStart, docFieldLens, avgdlArr, activeMask, c.roleMult);
      if (c.curDoc >= winEnd) continue;

      const remAfterJ = j > 0 ? nonEssPrefix[j - 1] : 0;
      const termMaxBlock = blockUpperFor(c, c.curDoc, slack);
      if (maxWinScore + termMaxBlock + remAfterJ < cutoff) continue;

      while (c.curDoc < winEnd) {
        const off = c.curDoc - winStart;
        if (winSeen[off]) {
          winTermScores[off * totalTerms + c.termIdx] += c.curScore;
          const s = winScores[off] + c.curScore;
          winScores[off] = s;
          if (s > maxWinScore) maxWinScore = s;
        }
        advanceCursorTo(c, c.curDoc + 1, docFieldLens, avgdlArr, activeMask, c.roleMult);
      }
    }

    for (let i = 0; i < activeCount; i += 1) {
      const off = activeOffsets[i];
      if (winScores[off] <= 0 || winScores[off] + 1e-12 < cutoff) continue;
      const docId = winStart + off;
      const fileId = sectionToFile[docId];
      if (tombstonedIds?.has(fileId)) continue;
      let exactScore = 0;
      const base = off * totalTerms;
      for (let t = 0; t < totalTerms; t += 1) exactScore += winTermScores[base + t];
      if (exactScore > 0 && exactScore >= cutoff) tracker.record(fileId, docId, exactScore);
    }
  }
}

/**
 * Execute exact BM25F over `lexical.bmw` (+ optional `lexical.delta`).
 * Returns `null` when sidecar is missing or stale relative to `expectedBuild` / `expectedTree`.
 */
export async function searchBmwBm25F(root, task, {
  fields = BM25F_FIELDS,
  stats = null,
  limit = 200,
  termWeights = null,
  expectedBuild = null,
  expectedTree = null,
  hydrateRows = true,
} = {}) {
  if (!root || !task) return null;
  const tokenRoles = fieldQueryTokenRoles(task);
  if (!tokenRoles.length) return { hits: [], rows: [], stats: null, fields, error: null, fromBmw: true };

  const reader = await openBmwReader(root);
  if (!reader) return null;

  let reqBuild = expectedBuild;
  let reqTree = expectedTree;
  if (!reqBuild || !reqTree) {
    const metaCheck = await readSqliteRows(
      root,
      "select key, value from meta where key in ('build', 'tree', 'fts_fields')",
      [],
      { legacySql: null },
    );
    if (metaCheck.error) return null;
    const mm = new Map((metaCheck.rows ?? []).map((r) => [r.key, r.value]));
    if (mm.get('fts_fields') !== '1') return null;
    reqBuild = mm.get('build') ?? '';
    reqTree = mm.get('tree') ?? '';
  }

  const activeDelta = reader.delta && reader.delta.headBuild === reqBuild && reader.delta.tree === reqTree
    ? reader.delta
    : null;
  const baseMatches = !reader.delta && reader.meta.build === reqBuild && reader.meta.tree === reqTree;
  if (!baseMatches && !activeDelta) return null;

  const activeMask = fieldsMaskFor(fields);
  if (activeMask === 0) return { hits: [], rows: [], stats: null, fields, error: null, fromBmw: true };

  const N = activeDelta ? activeDelta.N : reader.numSections;
  const avgdl = activeDelta ? activeDelta.avgdl : reader.meta.avgdl;
  const avgdlArr = Float64Array.from(BM25F_FIELDS.map((name) => avgdl?.[name] || 1));

  let slack = 1;
  if (activeDelta) {
    for (let f = 0; f < NUM_FIELDS; f += 1) {
      const baseA = reader.meta.avgdl?.[BM25F_FIELDS[f]] || 1;
      const newA = avgdlArr[f] || 1;
      if (baseA / newA > slack) slack = baseA / newA;
    }
    slack *= 1.0001;
  }

  const terms = tokenRoles.map(({ token }) => token);
  const roles = tokenRoles.map(({ role }) => role);
  const termEntries = terms.map((t) => lookupTerm(reader, t));

  const matchedIndices = [];
  for (let i = 0; i < terms.length; i += 1) {
    if (termEntries[i]) matchedIndices.push(i);
  }
  const postingsBufs = new Array(terms.length).fill(null);
  if (matchedIndices.length > 0) {
    const fh = await open(reader.file, 'r');
    try {
      await Promise.all(matchedIndices.map(async (i) => {
        const entry = termEntries[i];
        const buf = Buffer.allocUnsafe(entry.postingsBytes);
        await fh.read(buf, 0, entry.postingsBytes, reader.postingsOffset + entry.postingsOffset);
        postingsBufs[i] = buf;
      }));
    } finally {
      await fh.close();
    }
  }

  let tombstonedIds = null;
  if (activeDelta?.tombstonedPaths?.length) {
    const tombSet = new Set(activeDelta.tombstonedPaths);
    tombstonedIds = new Set();
    for (let fid = 0; fid < reader.numFiles; fid += 1) {
      if (tombSet.has(reader.pathList[fid])) tombstonedIds.add(fid);
    }
  }

  const activeFieldNames = BM25F_FIELDS.filter((_, fi) => (activeMask & (1 << fi)) !== 0);
  const deltaTermDf = new Map();
  if (activeDelta?.deltaSections?.length) {
    const termSet = new Set(terms);
    for (const sec of activeDelta.deltaSections) {
      const seen = new Set();
      for (const fname of activeFieldNames) {
        const raw = sec[fname];
        if (!raw) continue;
        for (const w of String(raw).split(' ')) {
          if (termSet.has(w) && !seen.has(w)) {
            seen.add(w);
            deltaTermDf.set(w, (deltaTermDf.get(w) ?? 0) + 1);
          }
        }
      }
    }
  }

  const dfArr = new Array(terms.length).fill(0);
  const cfArr = new Array(terms.length).fill(0);
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i];
    const entry = termEntries[i];
    const pBuf = postingsBufs[i];
    let df = 0;
    let cf = 0;
    if (entry && pBuf) {
      df = (activeMask === ALL_FIELDS_MASK && !tombstonedIds)
        ? entry.df
        : countMatchingPostings(pBuf, activeMask, reader.sectionToFile, tombstonedIds, reader.blockPostingEnd, entry);
      cf = entry.cf;
    }
    if (activeDelta) {
      df += deltaTermDf.get(term) ?? 0;
      if (activeDelta.termCf?.[term] !== undefined) cf = activeDelta.termCf[term];
    }
    if (stats?.df?.[i] !== undefined) df = stats.df[i];
    if (stats?.cf?.[i] !== undefined) cf = stats.cf[i];
    dfArr[i] = df;
    cfArr[i] = cf;
  }

  const fullStats = { N, avgdl, df: dfArr, cf: cfArr };
  const kindList = Array.isArray(reader.meta?.kinds) ? reader.meta.kinds : KIND_ENUM;

  async function scoreWithWeights(activeWeights, activeLimit) {
    const cursors = [];
    for (let i = 0; i < terms.length; i += 1) {
      const term = terms[i];
      const entry = termEntries[i];
      const pBuf = postingsBufs[i];
      const mult = activeWeights
        ? (activeWeights instanceof Map
          ? (activeWeights.pruned?.has(term) ? 0 : (activeWeights.get(term) ?? 1))
          : (activeWeights[i] ?? 1))
        : 1;
      if (!entry || !pBuf || !(mult > 0)) continue;
      const idf = bm25PlusIdf(N, dfArr[i]);
      if (!(idf > 0)) continue;
      const roleMult = roles[i] === 'exact' ? 1.4 : 1.0;
      const termUpper = upperForTfNorm(entry.maxTfNorm, idf, roleMult, mult, slack);
      if (!(termUpper > 0)) continue;

      const cursor = {
        termIdx: i,
        term: entry,
        postingsBuf: pBuf,
        blockMaxDocId: reader.blockMaxDocId,
        blockMaxTfNorm: reader.blockMaxTfNorm,
        blockPostingEnd: reader.blockPostingEnd,
        idf,
        roleMult,
        termMult: mult,
        termUpper,
        curBlockLocal: 0,
        blockLen: 0,
        blockPos: 0,
        curDoc: 0xffffffff,
        curScore: 0,
        curBlockEndDoc: 0,
        blockDocs: new Uint32Array(BLOCK_SIZE),
        blockScores: new Float64Array(BLOCK_SIZE),
      };
      decodeBlock(cursor, 0, reader.docFieldLens, avgdlArr, activeMask, roleMult);
      if (cursor.curDoc < 0xffffffff) cursors.push(cursor);
    }

    const tracker = createFileTopKTracker(activeLimit);
    if (cursors.length > 0) {
      if (cursors.length <= 4) {
        runBlockMaxWand(cursors, reader, avgdlArr, activeMask, tombstonedIds, tracker, slack, terms.length);
      } else {
        runDoubleWindowedBmms(cursors, reader, avgdlArr, activeMask, tombstonedIds, tracker, slack, terms.length);
      }
    }

    const rawHits = tracker.entries().map(({ fileId, docId, score }) => ({
      kind: kindList[reader.sectionKind[docId]] ?? 'code',
      path: reader.pathList[fileId],
      score,
      rowid: reader.sectionRowId[docId],
    }));

    if (activeDelta?.deltaSections?.length) {
      const { scoreFieldRows } = await import('./bm25f.mjs');
      const deltaScores = scoreFieldRows(activeDelta.deltaSections, terms, {
        fields,
        roles,
        stats: fullStats,
        termWeights: activeWeights,
      });
      for (let i = 0; i < activeDelta.deltaSections.length; i += 1) {
        if (deltaScores[i] > 0) {
          const sec = activeDelta.deltaSections[i];
          rawHits.push({
            kind: sec.kind ?? 'code',
            path: sec.ref,
            score: deltaScores[i],
            rowid: sec.rowid,
            _row: sec,
          });
        }
      }
    }
    return bestFieldHits(rawHits, activeLimit);
  }

  const hits = await scoreWithWeights(termWeights, limit);
  let rows = [];
  if (hydrateRows && hits.length > 0) {
    const deltaRowByRowid = new Map();
    const rowidsToFetch = [];
    for (const h of hits.slice(0, 96)) {
      if (h._row) deltaRowByRowid.set(h.rowid, h._row);
      else if (h.rowid) rowidsToFetch.push(h.rowid);
    }
    const fetchedByRowid = new Map();
    if (rowidsToFetch.length > 0) {
      const { rows: sqlRows } = await readSqliteRows(
        root,
        `select f.rowid as rowid, f.kind, substr(n.key, 6) as ref, ${fields.map((f) => `f.${f}`).join(', ')}
         from fts f join nodes n on n.id = f.node_id
         where f.rowid in (select value from json_each(?))`,
        [JSON.stringify(rowidsToFetch)],
        { legacySql: null },
      );
      for (const r of sqlRows ?? []) fetchedByRowid.set(r.rowid, r);
    }
    rows = hits.slice(0, 96)
      .map((h) => deltaRowByRowid.get(h.rowid) ?? fetchedByRowid.get(h.rowid))
      .filter(Boolean);
  }

  return {
    hits: hits.map(({ kind, path, score }) => ({ kind, path, score })),
    rows,
    stats: fullStats,
    fields,
    error: null,
    fromBmw: true,
    rescore: async (nextWeights, nextLimit = limit) => ({
      hits: (await scoreWithWeights(nextWeights, nextLimit)).map(({ kind, path, score }) => ({ kind, path, score })),
    }),
  };
}
