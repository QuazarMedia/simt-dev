import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { kindPriorFor, isMetaDocPath } from '../brief/kind.mjs';
import { tokenizeIdentifiers } from '../text/identifiers.mjs';
import { STOPWORDS } from '../text/tokens.mjs';
import { cmp } from '../util/sort.mjs';
import { fieldQueryTerms } from './bm25f.mjs';
import { isUntangledCommit } from './commit-ir.mjs';
import { buildMorphIndex, matchMorphVocabulary } from './morph.mjs';
import { LOCAL_DIR } from '../state.mjs';
import { jacobiSymmetricEigen, mgsQr, quantizeRows } from './svd.mjs';
import { createStatCache } from './stat-cache.mjs';

export const LATENT_SVD_FILE = join(LOCAL_DIR, 'latent.svd');

const MAGIC = 'SIMTSVD1';
const HEADER_BYTES = 48;
const MAX_VOCAB = 8192;
const MAX_RANK = 64;
const OVERSAMPLE = 8;
const POWER_ITERS = 8;
const LANDMARK_LIMIT = 2500;
export const SPPMI_SHIFT = 2;
const MIN_COS = 0.12;
export const MAX_FILE_BRIDGE_TERMS = 24;

export const CODE_LSA_NOISE = new Set([
  'async', 'await', 'bool', 'boolean', 'class', 'const', 'default', 'else', 'enum',
  'error', 'export', 'extends', 'false', 'func', 'function', 'impl', 'import', 'interface',
  'null', 'number', 'object', 'private', 'public', 'return', 'static', 'string', 'struct',
  'super', 'switch', 'this', 'throw', 'true', 'type', 'typeof', 'undefined', 'void', 'while',
]);
const CODE_NOISE = CODE_LSA_NOISE;

const COMMIT_NOISE = new Set([
  'add', 'added', 'adds', 'chore', 'clean', 'cleanup', 'commit', 'doc', 'docs',
  'feat', 'fix', 'fixed', 'fixes', 'implement', 'implemented', 'init', 'initial',
  'lint', 'merge', 'minor', 'misc', 'move', 'moved', 'perf', 'refactor', 'remove',
  'removed', 'rename', 'renamed', 'revert', 'style', 'test', 'tests', 'todo',
  'update', 'updated', 'updates', 'use', 'using', 'wip',
]);

const align8 = (n) => (n + 7) & ~7;
const round6 = (v) => Math.round(v * 1e6) / 1e6;

export function extractCodeLsaTokens(text, cap = 256) {
  const counts = new Map();
  let total = 0;
  for (const { token: raw } of tokenizeIdentifiers(String(text ?? ''))) {
    const token = raw.replaceAll('ς', 'σ');
    if (token.length < 2 || STOPWORDS.has(token) || CODE_NOISE.has(token) || /^\d+$/.test(token)) continue;
    counts.set(token, (counts.get(token) ?? 0) + 1);
    total += 1;
    if (total >= cap) break;
  }
  return counts;
}
const extractTokens = extractCodeLsaTokens;

function selectLandmarks(F, filePaths, churnCounts, isTestFn) {
  if (F <= LANDMARK_LIMIT) return Array.from({ length: F }, (_, i) => i);
  const ranked = Array.from({ length: F }, (_, i) => ({
    f: i,
    churn: churnCounts[i],
    nonTest: isTestFn?.(filePaths[i]) ? 0 : 1,
    path: filePaths[i],
  })).sort((a, b) => b.nonTest - a.nonTest || b.churn - a.churn || cmp(a.path, b.path));

  const picked = new Set();
  const topBudget = Math.floor(LANDMARK_LIMIT * 0.6);
  for (let i = 0; i < ranked.length && picked.size < topBudget; i += 1) {
    picked.add(ranked[i].f);
  }
  const stride = Math.max(1, Math.floor(F / (LANDMARK_LIMIT - picked.size)));
  for (let f = 0; f < F && picked.size < LANDMARK_LIMIT; f += stride) {
    picked.add(f);
  }
  for (let f = 0; f < F && picked.size < LANDMARK_LIMIT; f += 1) {
    picked.add(f);
  }
  return [...picked].sort((a, b) => a - b);
}

export function prepareCodeLsaBase(files = []) {
  const sortedFiles = [...files]
    .filter((f) => f && f.path)
    .sort((a, b) => cmp(a.path, b.path));
  const F = sortedFiles.length;
  const filePaths = sortedFiles.map((f) => f.path);
  const pathToId = new Map(filePaths.map((p, i) => [p, i]));
  const codeTermMaps = new Array(F);
  const symbolPathTerms = new Set();

  for (let f = 0; f < F; f += 1) {
    const row = sortedFiles[f];
    for (const tok of extractTokens(`${row.path_tokens ?? row.path ?? ''} ${row.symbol_names ?? ''}`, 64).keys()) {
      symbolPathTerms.add(tok);
    }
    const combined = [
      row.path_tokens ?? row.path ?? '',
      row.symbol_names ?? '',
      row.qual_names ?? '',
      row.headings ?? '',
      row.body ?? '',
      row.string_literals ?? '',
    ].join(' ');
    codeTermMaps[f] = extractTokens(combined, 300);
  }
  const baseFileDf = new Map();
  for (let f = 0; f < F; f += 1) {
    for (const tok of codeTermMaps[f].keys()) {
      baseFileDf.set(tok, (baseFileDf.get(tok) ?? 0) + 1);
    }
  }
  return { F, filePaths, pathToId, codeTermMaps, symbolPathTerms, baseFileDf };
}

/**
 * Build deterministic rank-k SPPMI-SVD (`CodeLSA`) from file text rows and
 * untangled commit records. Zero RNG, order-invariant, and Int8-quantized.
 */
export function buildCodeLsa({
  files = [],
  commitRecords = [],
  root = null,
  build = '',
  precomputedBase = null,
} = {}) {
  const base = precomputedBase ?? prepareCodeLsaBase(files);
  const { F, filePaths, pathToId, codeTermMaps, symbolPathTerms, baseFileDf } = base;
  const commitTermMaps = Array.from({ length: F }, () => new Map());
  const churnCounts = new Uint32Array(F);

  const commitDf = new Map();
  for (const rec of commitRecords ?? []) {
    const paths = [...new Set(rec?.paths ?? [])].filter((p) => pathToId.has(p));
    if (!paths.length || !isUntangledCommit(paths, root)) continue;
    const subjTokens = extractTokens(`${rec.subject ?? ''} ${rec.body ?? ''}`, 96);
    const seenInCommit = new Set();
    for (const [tok] of subjTokens) {
      if (!seenInCommit.has(tok)) {
        seenInCommit.add(tok);
        commitDf.set(tok, (commitDf.get(tok) ?? 0) + 1);
      }
    }
    for (const p of paths) {
      const fid = pathToId.get(p);
      churnCounts[fid] += 1;
      const map = commitTermMaps[fid];
      for (const [tok, cnt] of subjTokens) {
        map.set(tok, (map.get(tok) ?? 0) + cnt);
      }
    }
    for (const h of rec.hunks ?? []) {
      const fid = pathToId.get(h?.path);
      if (fid === undefined) continue;
      const map = commitTermMaps[fid];
      for (const tok of h.tokens ?? []) {
        if (tok.length < 2 || STOPWORDS.has(tok) || CODE_NOISE.has(tok)) continue;
        map.set(tok, (map.get(tok) ?? 0) + 1);
      }
    }
  }

  const fileDf = new Map(baseFileDf);
  const commitPriority = new Set();
  for (let f = 0; f < F; f += 1) {
    const commM = commitTermMaps[f];
    if (commM.size === 0) continue;
    const codeM = codeTermMaps[f];
    for (const tok of commM.keys()) {
      commitPriority.add(tok);
      if (!codeM.has(tok)) fileDf.set(tok, (fileDf.get(tok) ?? 0) + 1);
    }
  }

  const maxDf = Math.max(32, Math.floor(0.35 * F));
  const primary = [];
  const singletonFallback = [];
  for (const [term, df] of fileDf) {
    const cDf = commitDf.get(term) ?? 0;
    const idf = Math.log((F + 1) / (df + 0.5));
    if ((df >= 2 && df <= maxDf) || (cDf >= 2 && df <= Math.max(32, Math.floor(0.5 * F)))) {
      primary.push({ term, df, idf, score: df * idf * idf + cDf * 2 });
    } else if (df === 1 && (commitPriority.has(term) || symbolPathTerms.has(term))) {
      singletonFallback.push({ term, df, idf, score: idf + cDf + (symbolPathTerms.has(term) ? 0.5 : 0) });
    }
  }
  primary.sort((a, b) => b.score - a.score || cmp(a.term, b.term));
  singletonFallback.sort((a, b) => b.score - a.score || cmp(a.term, b.term));

  const selected = primary.slice(0, MAX_VOCAB);
  if (selected.length < MAX_VOCAB) {
    for (const entry of singletonFallback) {
      if (selected.length >= MAX_VOCAB) break;
      selected.push(entry);
    }
  }
  selected.sort((a, b) => cmp(a.term, b.term));

  const V = selected.length;
  const terms = selected.map((s) => s.term);
  const termIdfs = new Float32Array(V);
  const termToId = new Map();
  for (let t = 0; t < V; t += 1) {
    termToId.set(terms[t], t);
    termIdfs[t] = selected[t].idf;
  }

  if (F === 0 || V === 0) {
    return emptyCodeLsa({ build, filePaths, terms, termIdfs });
  }

  const colTermLists = new Array(F);
  const rowSums = new Float64Array(V);
  const colSums = new Float64Array(F);
  let totalWeight = 0;

  for (let f = 0; f < F; f += 1) {
    const codeM = codeTermMaps[f];
    const commM = commitTermMaps[f];
    const entries = [];
    for (const [tok, cCnt] of codeM) {
      const tid = termToId.get(tok);
      if (tid === undefined) continue;
      const cmCnt = commM.get(tok) ?? 0;
      const w = 1.0 * Math.log1p(cCnt) + 1.5 * Math.log1p(cmCnt);
      if (w > 0) entries.push([tid, w]);
    }
    for (const [tok, cmCnt] of commM) {
      if (codeM.has(tok)) continue;
      const tid = termToId.get(tok);
      if (tid === undefined) continue;
      const w = 1.5 * Math.log1p(cmCnt);
      if (w > 0) entries.push([tid, w]);
    }
    entries.sort((a, b) => a[0] - b[0]);
    colTermLists[f] = entries;
    let cSum = 0;
    for (const [tid, w] of entries) {
      rowSums[tid] += w;
      cSum += w;
    }
    colSums[f] = cSum;
    totalWeight += cSum;
  }

  const logShift = Math.log(SPPMI_SHIFT);
  const sppmiCols = new Array(F);
  const fileTopTermLists = new Array(F);

  for (let f = 0; f < F; f += 1) {
    const cSum = colSums[f];
    if (!(cSum > 0) || !(totalWeight > 0)) {
      sppmiCols[f] = [];
      fileTopTermLists[f] = [];
      continue;
    }
    const entries = [];
    let normSq = 0;
    for (const [tid, w] of colTermLists[f]) {
      const pmi = Math.log((w * totalWeight) / (rowSums[tid] * cSum)) - logShift;
      if (pmi > 0) {
        entries.push([tid, pmi]);
        normSq += pmi * pmi;
      }
    }
    if (!entries.length) {
      // Fallback to TF-IDF when a small corpus has uniform marginals so SPPMI=0
      for (const [tid, w] of colTermLists[f]) {
        const val = w * termIdfs[tid];
        if (val > 0) {
          entries.push([tid, val]);
          normSq += val * val;
        }
      }
    }
    const invNorm = normSq > 1e-12 ? 1 / Math.sqrt(normSq) : 0;
    for (const pair of entries) pair[1] *= invNorm;
    sppmiCols[f] = entries;
    fileTopTermLists[f] = [...colTermLists[f]]
      .sort((a, b) => (b[1] * termIdfs[b[0]]) - (a[1] * termIdfs[a[0]]) || a[0] - b[0])
      .slice(0, MAX_FILE_BRIDGE_TERMS)
      .map(([tid]) => tid);
  }

  const landmarkIds = selectLandmarks(F, filePaths, churnCounts);
  const L = landmarkIds.length;
  const minDim = Math.min(V, L);
  const kTarget = minDim <= 16
    ? Math.max(1, minDim)
    : Math.min(MAX_RANK, Math.max(2, Math.floor(V / 2)), Math.max(2, Math.floor(L / 2)));
  const qDim = Math.min(minDim, kTarget + OVERSAMPLE);

  if (qDim <= 0) {
    return emptyCodeLsa({ build, filePaths, terms, termIdfs });
  }

  // Build landmark sparse columns & CSR
  let Q = mgsQr(
    Array.from({ length: qDim }, (_, j) => {
      const col = new Float64Array(V);
      for (let t = 0; t < V; t += 1) {
        col[t] = Math.sin((t + 1) * (j + 1) * 0.6180339887 + (t % 7));
      }
      return col;
    }),
    V,
  );

  const Z = Array.from({ length: qDim }, () => new Float64Array(L));
  const Y = Array.from({ length: qDim }, () => new Float64Array(V));
  const landLens = new Int32Array(L);
  let totalLandNnz = 0;
  for (let li = 0; li < L; li += 1) {
    const cLen = sppmiCols[landmarkIds[li]].length;
    landLens[li] = cLen;
    totalLandNnz += cLen;
  }
  const landOffsets = new Int32Array(L + 1);
  const landIds = new Int32Array(totalLandNnz);
  const landVals = new Float64Array(totalLandNnz);
  let cursor = 0;
  for (let li = 0; li < L; li += 1) {
    landOffsets[li] = cursor;
    const col = sppmiCols[landmarkIds[li]];
    for (let e = 0; e < col.length; e += 1) {
      landIds[cursor] = col[e][0];
      landVals[cursor] = col[e][1];
      cursor += 1;
    }
  }
  landOffsets[L] = cursor;

  for (let iter = 0; iter < POWER_ITERS; iter += 1) {
    for (let j = 0; j < qDim; j += 1) Y[j].fill(0);
    for (let li = 0; li < L; li += 1) {
      const start = landOffsets[li];
      const end = landOffsets[li + 1];
      if (start === end) continue;
      for (let j = 0; j < qDim; j += 1) {
        const qj = Q[j];
        let dot = 0;
        for (let e = start; e < end; e += 1) dot += landVals[e] * qj[landIds[e]];
        Z[j][li] = dot;
        if (dot !== 0) {
          const yj = Y[j];
          for (let e = start; e < end; e += 1) yj[landIds[e]] += landVals[e] * dot;
        }
      }
    }
    Q = mgsQr(Y, V);
  }

  // Final Z = M_land^T Q for symmetric B = Z^T Z
  for (let li = 0; li < L; li += 1) {
    const start = landOffsets[li];
    const end = landOffsets[li + 1];
    if (start === end) continue;
    for (let j = 0; j < qDim; j += 1) {
      const qj = Q[j];
      let dot = 0;
      for (let e = start; e < end; e += 1) dot += landVals[e] * qj[landIds[e]];
      Z[j][li] = dot;
    }
  }

  const B = new Float64Array(qDim * qDim);
  for (let i = 0; i < qDim; i += 1) {
    for (let j = i; j < qDim; j += 1) {
      let sum = 0;
      const zi = Z[i];
      const zj = Z[j];
      for (let li = 0; li < L; li += 1) sum += zi[li] * zj[li];
      B[i * qDim + j] = sum;
      B[j * qDim + i] = sum;
    }
  }

  const { pairs, vectors: W } = jacobiSymmetricEigen(B, qDim);
  const kept = pairs.filter((p) => p.val > 1e-10).slice(0, kTarget);
  const k = kept.length;
  if (k === 0) {
    return emptyCodeLsa({ build, filePaths, terms, termIdfs });
  }

  const sigmas = new Float32Array(k);
  const invSqrtSigmas = new Float64Array(k);
  const U = Array.from({ length: V }, () => new Float64Array(k));

  for (let j = 0; j < k; j += 1) {
    const srcCol = kept[j].idx;
    const sigma = Math.sqrt(kept[j].val);
    sigmas[j] = sigma;
    invSqrtSigmas[j] = 1 / Math.sqrt(sigma);

    let maxAbs = -1;
    let maxVal = 0;
    for (let t = 0; t < V; t += 1) {
      let val = 0;
      for (let r = 0; r < qDim; r += 1) val += Q[r][t] * W[r * qDim + srcCol];
      U[t][j] = val;
      const a = Math.abs(val);
      if (a > maxAbs + 1e-12) {
        maxAbs = a;
        maxVal = val;
      }
    }
    if (maxVal < 0) {
      for (let t = 0; t < V; t += 1) U[t][j] = -U[t][j];
    }
  }

  // Project all F files via V_all = M^T U_k Sigma_k^{-0.5} (Caron p = 0.5) & L2-normalize rows
  const Vmat = Array.from({ length: F }, () => new Float64Array(k));
  for (let f = 0; f < F; f += 1) {
    const col = sppmiCols[f];
    const vf = Vmat[f];
    let normSq = 0;
    for (let e = 0; e < col.length; e += 1) {
      const [tid, w] = col[e];
      const ut = U[tid];
      for (let j = 0; j < k; j += 1) vf[j] += w * ut[j];
    }
    for (let j = 0; j < k; j += 1) {
      vf[j] *= invSqrtSigmas[j];
      normSq += vf[j] * vf[j];
    }
    if (normSq > 1e-12) {
      const inv = 1 / Math.sqrt(normSq);
      for (let j = 0; j < k; j += 1) vf[j] *= inv;
    }
  }

  const { scales: uScales, quant: uQuant } = quantizeRows(U, k);
  const { scales: vScales, quant: vQuant } = quantizeRows(Vmat, k);

  const efTotal = fileTopTermLists.reduce((sum, list) => sum + list.length, 0);
  const fTermOffsets = new Uint32Array(F + 1);
  const fTermIds = new Uint32Array(efTotal);
  let pos = 0;
  for (let f = 0; f < F; f += 1) {
    fTermOffsets[f] = pos;
    for (const tid of fileTopTermLists[f]) fTermIds[pos++] = tid;
  }
  fTermOffsets[F] = pos;

  return {
    build,
    totalWeight,
    rowSums: Float32Array.from(rowSums),
    vocabCount: V,
    fileCount: F,
    rank: k,
    ftCount: efTotal,
    terms,
    filePaths,
    termToId,
    pathToId,
    sigmas,
    termIdfs,
    uScales,
    uQuant,
    vScales,
    vQuant,
    fTermOffsets,
    fTermIds,
  };
}

function emptyCodeLsa({ build = '', filePaths = [], terms = [], termIdfs = new Float32Array(0) } = {}) {
  const F = filePaths.length;
  const V = terms.length;
  return {
    build,
    totalWeight: 0,
    rowSums: new Float32Array(V),
    vocabCount: V,
    fileCount: F,
    rank: 0,
    ftCount: 0,
    terms,
    filePaths,
    termToId: new Map(terms.map((t, i) => [t, i])),
    pathToId: new Map(filePaths.map((p, i) => [p, i])),
    sigmas: new Float32Array(0),
    termIdfs,
    uScales: new Float32Array(V),
    uQuant: new Int8Array(0),
    vScales: new Float32Array(F),
    vQuant: new Int8Array(0),
    fTermOffsets: new Uint32Array(F + 1),
    fTermIds: new Uint32Array(0),
  };
}

export function encodeCodeLsaBuffer(lsa) {
  const rowSumsB64 = lsa.rowSums?.length
    ? Buffer.from(lsa.rowSums.buffer, lsa.rowSums.byteOffset, lsa.rowSums.byteLength).toString('base64')
    : '';
  const metaBuf = Buffer.from(JSON.stringify({
    build: lsa.build ?? '',
    totalWeight: lsa.totalWeight ?? 0,
    ...(rowSumsB64 ? { rowSumsB64 } : {}),
  }), 'utf8');
  const termsBuf = Buffer.from((lsa.terms ?? []).join('\0'), 'utf8');
  const pathsBuf = Buffer.from((lsa.filePaths ?? []).join('\0'), 'utf8');
  const { vocabCount: V, fileCount: F, rank: k, ftCount: FT } = lsa;

  const chunks = [
    [metaBuf, metaBuf.byteLength],
    [lsa.sigmas, k * 4],
    [lsa.termIdfs, V * 4],
    [lsa.uScales, V * 4],
    [lsa.uQuant, V * k],
    [lsa.vScales, F * 4],
    [lsa.vQuant, F * k],
    [lsa.fTermOffsets, (F + 1) * 4],
    [lsa.fTermIds, FT * 4],
    [termsBuf, termsBuf.byteLength],
    [pathsBuf, pathsBuf.byteLength],
  ];

  const total = HEADER_BYTES + chunks.reduce((sum, [, len]) => sum + align8(len), 0);
  const out = Buffer.alloc(total);
  out.write(MAGIC, 0, 'ascii');
  out.writeUInt32LE(metaBuf.byteLength, 8);
  out.writeUInt32LE(V, 12);
  out.writeUInt32LE(F, 16);
  out.writeUInt32LE(k, 20);
  out.writeUInt32LE(FT, 24);
  out.writeUInt32LE(termsBuf.byteLength, 28);
  out.writeUInt32LE(pathsBuf.byteLength, 32);

  let off = HEADER_BYTES;
  for (const [src, len] of chunks) {
    if (len > 0) {
      const view = Buffer.isBuffer(src)
        ? src
        : Buffer.from(src.buffer, src.byteOffset, len);
      view.copy(out, off);
    }
    off += align8(len);
  }
  return out;
}

export function decodeCodeLsaBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.byteLength < HEADER_BYTES) return null;
  if (buf.subarray(0, 8).toString('ascii') !== MAGIC) return null;
  const metaLen = buf.readUInt32LE(8);
  const V = buf.readUInt32LE(12);
  const F = buf.readUInt32LE(16);
  const k = buf.readUInt32LE(20);
  const FT = buf.readUInt32LE(24);
  const termsLen = buf.readUInt32LE(28);
  const pathsLen = buf.readUInt32LE(32);

  let off = HEADER_BYTES;
  const decoder = new TextDecoder();
  const meta = metaLen > 0 ? JSON.parse(decoder.decode(buf.subarray(off, off + metaLen))) : {};
  off += align8(metaLen);

  const readF32 = (len) => {
    const v = new Float32Array(buf.buffer, buf.byteOffset + off, len);
    off += align8(len * 4);
    return v;
  };
  const readI8 = (len) => {
    const v = new Int8Array(buf.buffer, buf.byteOffset + off, len);
    off += align8(len);
    return v;
  };
  const readU32 = (len) => {
    const v = new Uint32Array(buf.buffer, buf.byteOffset + off, len);
    off += align8(len * 4);
    return v;
  };

  const sigmas = readF32(k);
  const termIdfs = readF32(V);
  const uScales = readF32(V);
  const uQuant = readI8(V * k);
  const vScales = readF32(F);
  const vQuant = readI8(F * k);
  const fTermOffsets = readU32(F + 1);
  const fTermIds = readU32(FT);

  const termsStr = termsLen > 0 ? decoder.decode(buf.subarray(off, off + termsLen)) : '';
  off += align8(termsLen);
  const pathsBuf = pathsLen > 0 ? buf.subarray(off, off + pathsLen) : null;

  const terms = termsLen > 0 ? termsStr.split('\0') : [];

  let rowSums = null;
  if (typeof meta.rowSumsB64 === 'string' && meta.rowSumsB64) {
    const raw = Buffer.from(meta.rowSumsB64, 'base64');
    if (raw.byteLength === V * 4) {
      rowSums = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength));
    }
  }

  let cachedFilePaths = null;
  let cachedTermToId = null;
  let cachedPathToId = null;
  const extractPaths = (fids) => {
    if (cachedFilePaths) return new Map(fids.map((f) => [f, cachedFilePaths[f]]));
    const wanted = [...new Set(fids)].sort((a, b) => a - b);
    const out = new Map();
    if (!pathsBuf || !wanted.length) return out;
    let wi = 0;
    let cur = 0;
    let pos = 0;
    const len = pathsBuf.length;
    while (wi < wanted.length && pos <= len) {
      const next = pathsBuf.indexOf(0, pos);
      const end = next < 0 ? len : next;
      if (cur === wanted[wi]) {
        out.set(cur, pathsBuf.toString('utf8', pos, end));
        wi += 1;
      }
      if (next < 0) break;
      pos = next + 1;
      cur += 1;
    }
    return out;
  };
  const decoded = {
    build: meta.build ?? '',
    totalWeight: Number(meta.totalWeight ?? 0),
    rowSums,
    vocabCount: V,
    fileCount: F,
    rank: k,
    ftCount: FT,
    terms,
    extractPaths,
    sigmas,
    termIdfs,
    uScales,
    uQuant,
    vScales,
    vQuant,
    fTermOffsets,
    fTermIds,
  };
  Object.defineProperties(decoded, {
    filePaths: {
      enumerable: true, configurable: true,
      get() {
        if (!cachedFilePaths) {
          cachedFilePaths = pathsBuf ? decoder.decode(pathsBuf).split('\0') : [];
        }
        return cachedFilePaths;
      },
    },
    termToId: {
      enumerable: true, configurable: true,
      get() {
        if (!cachedTermToId) {
          cachedTermToId = new Map();
          for (let i = 0; i < terms.length; i += 1) cachedTermToId.set(terms[i], i);
        }
        return cachedTermToId;
      },
    },
    pathToId: {
      enumerable: true, configurable: true,
      get() {
        if (!cachedPathToId) {
          const fps = decoded.filePaths;
          cachedPathToId = new Map();
          for (let i = 0; i < fps.length; i += 1) cachedPathToId.set(fps[i], i);
        }
        return cachedPathToId;
      },
    },
  });
  return decoded;
}

export async function writeCodeLsa(root, buf) {
  const target = join(root, LATENT_SVD_FILE);
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, buf);
  await rename(tmp, target);
}

const LSA_CACHE = createStatCache();

/** The decoded model is shared across callers and queries: treat it as read-only. */
export function readCodeLsa(root) {
  return LSA_CACHE.read(join(root, LATENT_SVD_FILE), decodeCodeLsaBuffer);
}

export function buildCodeLsaFromDb(db, { commitRecords = null, root = null, build = '' } = {}) {
  // Scan FTS5 once rather than joining on unindexed `fts.node_id` per source row.
  const fileRows = db.prepare(
    `select s.path as path, n.id as nodeId
     from sources s
     left join nodes n on n.source_id = s.id and n.kind = 'file'
     where s.kind = 'blob'
     order by s.path`,
  ).all();
  const ftsByNode = new Map();
  for (const row of db.prepare(
    'select node_id as nodeId, path_tokens, symbol_names, qual_names, headings, body, string_literals from fts order by rowid',
  ).all()) {
    if (!ftsByNode.has(row.nodeId)) ftsByNode.set(row.nodeId, row);
  }
  const files = fileRows.map(({ path, nodeId }) => {
    const f = nodeId != null ? ftsByNode.get(nodeId) : null;
    return f ? { path, ...f } : { path };
  });

  let records = commitRecords;
  if (!Array.isArray(records)) {
    const raw = db.prepare("select value from meta where key = 'commit_ir_records'").get()?.value;
    if (raw) {
      try { records = JSON.parse(raw); } catch { records = []; }
    }
  }
  return buildCodeLsa({ files, commitRecords: records ?? [], root, build });
}

/**
 * Query-time folding against quantized SPPMI-SVD (`CodeLSA`) plus morphological
 * 4-gram bridges for OOV query tokens and `--explain` bridge concepts.
 */
function sortedTermIndex(terms, target) {
  let lo = 0;
  let hi = terms.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const v = terms[mid];
    if (v === target) return mid;
    if (cmp(v, target) < 0) lo = mid + 1;
    else hi = mid - 1;
  }
  return undefined;
}

export function queryCodeLsa(lsa, task, {
  queryWeights = null,
  allowPath = null,
  limit = 80,
  minScore = MIN_COS,
  intent = 'default',
  kindPriorFn = null,
  isMeta = null,
  isTestFn = null,
  decisions = null,
} = {}) {
  if (!lsa || !(lsa.rank > 0) || !(lsa.fileCount > 0)) return [];
  const rawTerms = fieldQueryTerms(task);
  if (!rawTerms.length) return [];

  const metaCheck = isMeta ?? isMetaDocPath;
  const priorFor = kindPriorFn ?? kindPriorFor;
  const priorForPath = (p) => {
    const base = priorFor(p, intent, isTestFn ? isTestFn(p) : false, decisions?.get?.(p) ?? null);
    return intent !== 'docs' && metaCheck(p) ? base * 0.5 : base;
  };

  const {
    fileCount: F, rank: k,
    terms, termIdfs,
    uScales, uQuant, vScales, vQuant,
    fTermOffsets, fTermIds,
  } = lsa;

  const lookupTid = (term) => (lsa._cachedTermMap ? lsa._cachedTermMap.get(term) : sortedTermIndex(terms, term));
  const queryTermIds = new Map();
  const oovTerms = [];
  for (const term of rawTerms) {
    const tid = lookupTid(term);
    if (tid !== undefined) {
      const w = (queryWeights?.get(term) ?? 1.0) * termIdfs[tid];
      if (w > 0) queryTermIds.set(tid, w);
    } else {
      oovTerms.push(term);
    }
  }

  let morphUsed = [];
  if (oovTerms.length) {
    lsa._oovCalls = (lsa._oovCalls ?? 0) + 1;
    const morphIndex = lsa._oovCalls >= 2 ? (lsa._morphIndex ??= buildMorphIndex(terms)) : null;
    morphUsed = matchMorphVocabulary(oovTerms, terms, { minSim: 0.45, topPerTerm: 3, maxTotal: 9, morphIndex });
    for (const m of morphUsed) {
      const tid = lookupTid(m.term);
      if (tid !== undefined && !queryTermIds.has(tid)) {
        queryTermIds.set(tid, 0.75 * m.score * termIdfs[tid]);
      }
    }
  }
  if (!queryTermIds.size) return [];

  const zq = new Float64Array(k);
  for (const [tid, w] of queryTermIds) {
    const scale = uScales[tid];
    if (!(scale > 0)) continue;
    const base = tid * k;
    const ws = w * scale;
    for (let j = 0; j < k; j += 1) zq[j] += ws * uQuant[base + j];
  }
  let qNorm = 0;
  for (let j = 0; j < k; j += 1) qNorm += zq[j] * zq[j];
  if (!(qNorm > 1e-12)) return [];
  const qInv = 1 / Math.sqrt(qNorm);
  let qMax = 0;
  for (let j = 0; j < k; j += 1) {
    const a = Math.abs(zq[j] * qInv);
    if (a > qMax) qMax = a;
  }
  const qScale = qMax > 1e-12 ? qMax / 127 : 0;
  if (!(qScale > 0)) return [];
  const zqI8 = new Int8Array(k);
  const zq32 = new Float32Array(k);
  const qInvScale = 1 / qScale;
  for (let j = 0; j < k; j += 1) {
    const val = zq[j] * qInv;
    zq32[j] = val;
    zqI8[j] = Math.max(-127, Math.min(127, Math.round(val * qInvScale)));
  }

  const useOversample = Boolean(lsa.extractPaths && (!allowPath || F > 2048));
  const cap = useOversample && allowPath ? Math.min(F, Math.max(limit * 4, 256)) : limit;
  const eagerPaths = useOversample ? null : lsa.filePaths;
  const topFids = new Int32Array(cap);
  const topScores = new Float64Array(cap);
  let topLen = 0;
  let minIdx = 0;
  let minKept = minScore;
  for (let f = 0; f < F; f += 1) {
    const scale = vScales[f];
    if (!(scale > 0)) continue;
    const base = f * k;
    let dot = 0;
    let j = 0;
    for (; j + 7 < k; j += 8) {
      dot += zqI8[j] * vQuant[base + j]
        + zqI8[j + 1] * vQuant[base + j + 1]
        + zqI8[j + 2] * vQuant[base + j + 2]
        + zqI8[j + 3] * vQuant[base + j + 3]
        + zqI8[j + 4] * vQuant[base + j + 4]
        + zqI8[j + 5] * vQuant[base + j + 5]
        + zqI8[j + 6] * vQuant[base + j + 6]
        + zqI8[j + 7] * vQuant[base + j + 7];
    }
    for (; j < k; j += 1) dot += zqI8[j] * vQuant[base + j];
    const cos = dot * scale * qScale;
    if (cos <= minScore) continue;
    if (eagerPaths && allowPath && !allowPath(eagerPaths[f])) continue;
    const weighted = eagerPaths ? cos * priorForPath(eagerPaths[f]) : cos;
    if (!(weighted > 0) || weighted <= minKept) continue;
    if (topLen < cap) {
      topFids[topLen] = f;
      topScores[topLen] = weighted;
      if (topLen === 0 || weighted < topScores[minIdx]) minIdx = topLen;
      topLen += 1;
      if (topLen === cap) minKept = topScores[minIdx];
    } else {
      topFids[minIdx] = f;
      topScores[minIdx] = weighted;
      let nextMin = 0;
      for (let i = 1; i < cap; i += 1) {
        if (topScores[i] < topScores[nextMin]) nextMin = i;
      }
      minIdx = nextMin;
      minKept = topScores[minIdx];
    }
  }
  const pathMap = eagerPaths ? null : lsa.extractPaths(topFids.subarray(0, topLen));
  let top = [];
  for (let i = 0; i < topLen; i += 1) {
    const f = topFids[i];
    const p = eagerPaths ? eagerPaths[f] : pathMap.get(f);
    if (!p || (allowPath && !eagerPaths && !allowPath(p))) continue;
    const score = eagerPaths ? topScores[i] : topScores[i] * priorForPath(p);
    if (score > 0) top.push({ fid: f, path: p, score: round6(score) });
  }
  if (!eagerPaths && allowPath && top.length < limit && topLen === cap) {
    // Rare: allowPath excluded more than cap - limit of the top shortlist; rescan exact.
    const fullPaths = lsa.filePaths;
    top = [];
    for (let f = 0; f < F; f += 1) {
      const scale = vScales[f];
      if (!(scale > 0) || !allowPath(fullPaths[f])) continue;
      const base = f * k;
      let dot = 0;
      for (let j = 0; j < k; j += 1) dot += zqI8[j] * vQuant[base + j];
      const cos = dot * scale * qScale;
      if (cos > minScore) {
        const score = cos * priorForPath(fullPaths[f]);
        if (score > 0) top.push({ fid: f, path: fullPaths[f], score: round6(score) });
      }
    }
  }
  top.sort((a, b) => b.score - a.score || cmp(a.path, b.path));
  if (top.length > limit) top.length = limit;

  const queryTermSet = new Set(rawTerms);
  for (let i = 0; i < Math.min(10, top.length); i += 1) {
    const h = top[i];
    const f = h.fid;
    const start = fTermOffsets[f];
    const end = fTermOffsets[f + 1];
    const bridges = [];
    for (let e = start; e < end; e += 1) {
      const tid = fTermIds[e];
      const term = terms[tid];
      if (!term || queryTermSet.has(term) || STOPWORDS.has(term) || CODE_NOISE.has(term) || COMMIT_NOISE.has(term)) continue;
      const uScale = uScales[tid];
      if (!(uScale > 0)) continue;
      const base = tid * k;
      let dot = 0;
      for (let j = 0; j < k; j += 1) dot += zq32[j] * uQuant[base + j];
      const contrib = dot * uScale * termIdfs[tid];
      if (contrib > 0) bridges.push({ term, score: round6(contrib) });
    }
    bridges.sort((a, b) => b.score - a.score || cmp(a.term, b.term));
    h.bridgeTerms = bridges.slice(0, 3);
    delete h.fid;
  }
  for (let i = 10; i < top.length; i += 1) delete top[i].fid;

  return top;
}

export async function searchCodeLsa(root, task, {
  expectedBuild = null,
  queryWeights = null,
  allowPath = null,
  limit = 80,
  intent = 'default',
  kindPriorFn = null,
  isMeta = null,
  isTestFn = null,
  decisions = null,
} = {}) {
  const loaded = await readCodeLsa(root);
  if (!loaded || (expectedBuild && loaded.build && loaded.build !== expectedBuild)) return [];
  return queryCodeLsa(loaded, task, {
    queryWeights,
    allowPath,
    limit,
    intent,
    kindPriorFn,
    isMeta,
    isTestFn,
    decisions,
  });
}
