import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { LOCAL_DIR } from '../state.mjs';
import { cmp } from '../util/sort.mjs';
import { isUntangledCommit } from './commit-ir.mjs';
import { instantiateRule } from './change-grammar.mjs';
import { readSqliteBatch, readSqliteRows } from './persist.mjs';
import { createStatCache } from './stat-cache.mjs';
import { enclosingSymbolName } from './translation.mjs';

export const HYPER_CSR_FILE = join(LOCAL_DIR, 'hyper.csr');

const MAGIC = 'SIMTHCG1';
const HEADER_BYTES = 64;
const AGE_HALF_LIFE = 150;
const MIN_COMMIT_FILES = 2;
const MAX_COMMIT_FILES = 25;
const MAX_ACTIVE_SYMBOLS = 8192;
const MAX_SYM_CALLERS = 12;
const MAX_GRAMMAR_EDGES_PER_FILE = 4;
const GRAMMAR_MIN_SUPPORT = 3;
const GRAMMAR_MIN_CONF = 0.45;
const GRAMMAR_MIN_LIFT = 2.5;
const DOC_LINK_WEIGHT = 0.15;
const SYM_EDGE_WEIGHT = 0.60;
const ALPHA_DEG = 0.65;
const OUT_DEG_EXP = 0.35;
const EXCLUDED_DOC_HUB_RE = /(?:^|\/)docs\/(?:plans|reviews|research)\//i;

const GENERIC_DOC_STEMS = new Set([
  'index', 'main', 'mod', 'init', 'lib', 'app', 'util', 'utils',
  'types', 'common', 'readme', 'changelog', 'contributing', 'license',
]);

const align8 = (n) => (n + 7) & ~7;
const decoder = new TextDecoder();

function fileStem(path) {
  const slash = path.lastIndexOf('/');
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  return base.replace(/\.(?:test|spec)\.[^.]+$/i, '').replace(/\.[^.]+$/i, '').toLowerCase();
}

function isDocMarkdown(path) {
  return /\.mdx?$/i.test(path);
}

function medianPositive(arr) {
  const pos = [];
  for (let i = 0; i < arr.length; i += 1) {
    if (arr[i] > 0) pos.push(arr[i]);
  }
  if (!pos.length) return 0;
  pos.sort((a, b) => a - b);
  const mid = pos.length >>> 1;
  return pos.length % 2 === 1 ? pos[mid] : (pos[mid - 1] + pos[mid]) * 0.5;
}

/**
 * Build the heterogeneous knowledge hypergraph CSR in memory:
 *  - Commit hyperedges (`2 <= m_c <= 25`, weighted `2^(-age/150) * m_c^(-1.5)`)
 *  - Hunk-edited symbols & direct AST callers/importers (`<= 8,192` symbols)
 *  - Doc & repo-ADR governance links (`doc_anchor_refs`, `governance_edges`, doc-code stem siblings)
 *  - Unseen `{x}` change-grammar virtual edges
 */
export function buildHyperGraph({
  filePaths = null,
  files = null,
  commitRecords = [],
  symbols = [],
  edges = [],
  docAnchorRefs = [],
  governanceLinks = [],
  changeGrammar = null,
  grammarRules = null,
  root = null,
  build = '',
} = {}) {
  const headSha = Array.isArray(commitRecords) && commitRecords.length ? (commitRecords[0]?.sha ?? '') : '';
  const uniquePaths = [...new Set(filePaths ?? files ?? [])].sort(cmp);
  const effectiveGrammar = changeGrammar ?? grammarRules ?? [];
  const F = uniquePaths.length;
  const pathToId = new Map(uniquePaths.map((p, i) => [p, i]));

  const validCommits = [];
  const cochangedPairs = new Set();
  for (let age = 0; age < (commitRecords ?? []).length; age += 1) {
    const rec = commitRecords[age];
    const unique = [...new Set(rec?.paths ?? [])].sort(cmp);
    if (!isUntangledCommit(unique, root)) continue;
    const liveIds = [];
    for (const p of unique) {
      const fid = pathToId.get(p);
      if (fid !== undefined) liveIds.push(fid);
    }
    if (liveIds.length < MIN_COMMIT_FILES || liveIds.length > MAX_COMMIT_FILES) continue;
    const w = (2 ** (-age / AGE_HALF_LIFE)) * (liveIds.length ** -1.5);
    if (!(w > 0)) continue;
    validCommits.push({
      commitIdx: validCommits.length,
      historyIndex: Number.isInteger(rec?.historyIndex) ? rec.historyIndex : age,
      sha: rec?.sha ?? '',
      weight: w,
      fileIds: liveIds,
      hunks: Array.isArray(rec?.hunks) ? rec.hunks : [],
    });
    for (let i = 0; i < liveIds.length; i += 1) {
      for (let j = i + 1; j < liveIds.length; j += 1) {
        cochangedPairs.add(`${liveIds[i]}\0${liveIds[j]}`);
      }
    }
  }
  const C = validCommits.length;

  const symsByPath = new Map();
  for (const s of symbols ?? []) {
    if (!s?.path || !s?.name || !pathToId.has(s.path)) continue;
    let list = symsByPath.get(s.path);
    if (!list) {
      list = [];
      symsByPath.set(s.path, list);
    }
    list.push({ path: s.path, name: s.name, line: Number(s.line ?? 0) });
  }
  for (const list of symsByPath.values()) {
    list.sort((a, b) => a.line - b.line || cmp(a.name, b.name));
  }

  const fileAstNbrs = Array.from({ length: F }, () => new Set());
  for (const e of edges ?? []) {
    if (e.kind !== 'import' && e.kind !== 'call') continue;
    const srcId = pathToId.get(e.src);
    const dstId = pathToId.get(e.dst);
    if (srcId === undefined || dstId === undefined || srcId === dstId) continue;
    fileAstNbrs[srcId].add(dstId);
    fileAstNbrs[dstId].add(srcId);
  }

  const symCommitLinks = new Map();
  const activeSymMap = new Map();
  const symKeyOf = (path, name, line) => `${path}\0${name}\0${line}`;

  for (let c = 0; c < C; c += 1) {
    const commit = validCommits[c];
    for (const h of commit.hunks) {
      if (!h?.path || !pathToId.has(h.path)) continue;
      const list = symsByPath.get(h.path);
      if (!list?.length) continue;
      const name = enclosingSymbolName(list, Number(h.line ?? 0));
      if (!name) continue;
      const matched = list.find((s) => s.name === name);
      if (!matched) continue;
      const key = symKeyOf(matched.path, matched.name, matched.line);
      if (!activeSymMap.has(key)) {
        activeSymMap.set(key, { ...matched, fid: pathToId.get(matched.path) });
      }
      let set = symCommitLinks.get(key);
      if (!set) {
        set = new Set();
        symCommitLinks.set(key, set);
      }
      set.add(c);
    }
  }
  if (activeSymMap.size < MAX_ACTIVE_SYMBOLS) {
    for (const [path, list] of [...symsByPath.entries()].sort(([a], [b]) => cmp(a, b))) {
      const fid = pathToId.get(path);
      if (fid === undefined || fileAstNbrs[fid].size === 0) continue;
      for (const s of list) {
        if (activeSymMap.size >= MAX_ACTIVE_SYMBOLS) break;
        const key = symKeyOf(s.path, s.name, s.line);
        if (!activeSymMap.has(key)) activeSymMap.set(key, { ...s, fid });
      }
      if (activeSymMap.size >= MAX_ACTIVE_SYMBOLS) break;
    }
  }

  const activeSyms = [...activeSymMap.entries()]
    .sort(([ka], [kb]) => cmp(ka, kb))
    .slice(0, MAX_ACTIVE_SYMBOLS)
    .map(([key, val], idx) => ({ ...val, key, idx }));
  const S = activeSyms.length;
  const symFileIds = new Uint32Array(S);
  const symNames = new Array(S);
  for (let s = 0; s < S; s += 1) {
    symFileIds[s] = activeSyms[s].fid;
    symNames[s] = activeSyms[s].name;
  }

  const cSymLists = Array.from({ length: C }, () => []);
  const symCommitLists = Array.from({ length: S }, () => []);
  let ES = 0;
  for (let sid = 0; sid < S; sid += 1) {
    const cSet = symCommitLinks.get(activeSyms[sid].key);
    if (!cSet) continue;
    for (const c of [...cSet].sort((a, b) => a - b)) {
      cSymLists[c].push(sid);
      symCommitLists[sid].push(c);
      ES += 1;
    }
  }

  const fSymLists = Array.from({ length: F }, () => []);
  for (let s = 0; s < S; s += 1) fSymLists[symFileIds[s]].push(s);

  const symNbrLists = Array.from({ length: S }, (_, s) => {
    const fid = symFileIds[s];
    return [...fileAstNbrs[fid]].sort((a, b) => a - b).slice(0, MAX_SYM_CALLERS);
  });
  const EF = symNbrLists.reduce((sum, list) => sum + list.length, 0);

  const docAdj = Array.from({ length: F }, () => new Set());
  const addDocPair = (a, b) => {
    if (a === undefined || b === undefined || a === b) return;
    docAdj[a].add(b);
    docAdj[b].add(a);
  };
  for (const ref of docAnchorRefs ?? []) {
    if (EXCLUDED_DOC_HUB_RE.test(ref?.src ?? '') || EXCLUDED_DOC_HUB_RE.test(ref?.target ?? '')) continue;
    addDocPair(pathToId.get(ref.src), pathToId.get(ref.target));
  }
  for (const link of governanceLinks ?? []) addDocPair(pathToId.get(link.src), pathToId.get(link.dst));

  const codeByStem = new Map();
  const docByStem = new Map();
  for (let f = 0; f < F; f += 1) {
    const path = uniquePaths[f];
    if (EXCLUDED_DOC_HUB_RE.test(path)) continue;
    const stem = fileStem(path);
    if (stem.length < 3 || GENERIC_DOC_STEMS.has(stem)) continue;
    const map = isDocMarkdown(path) ? docByStem : codeByStem;
    let list = map.get(stem);
    if (!list) {
      list = [];
      map.set(stem, list);
    }
    list.push(f);
  }
  for (const [stem, docIds] of docByStem) {
    const codeIds = codeByStem.get(stem);
    if (!codeIds || docIds.length > 4 || codeIds.length > 4) continue;
    for (const d of docIds) {
      for (const c of codeIds) addDocPair(d, c);
    }
  }

  const gramCand = Array.from({ length: F }, () => new Map());
  for (const rule of effectiveGrammar) {
    if (!rule?.lhs?.includes('{x}') || !rule?.rhs?.includes('{x}')) continue;
    if ((rule.support ?? 0) < GRAMMAR_MIN_SUPPORT) continue;
    if ((rule.confidence ?? 0) < GRAMMAR_MIN_CONF) continue;
    if ((rule.lift ?? 0) < GRAMMAR_MIN_LIFT) continue;
    for (let f = 0; f < F; f += 1) {
      const targetPath = instantiateRule(rule, uniquePaths[f]);
      if (!targetPath) continue;
      const tid = pathToId.get(targetPath);
      if (tid === undefined || tid === f) continue;
      const lo = f < tid ? f : tid;
      const hi = f < tid ? tid : f;
      if (cochangedPairs.has(`${lo}\0${hi}`)) continue;
      const w = 0.40 * rule.confidence;
      if (w > (gramCand[f].get(tid) ?? 0)) gramCand[f].set(tid, w);
      if (w > (gramCand[tid].get(f) ?? 0)) gramCand[tid].set(f, w);
    }
  }
  const gramAdj = Array.from({ length: F }, (_, f) =>
    [...gramCand[f].entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .slice(0, MAX_GRAMMAR_EDGES_PER_FILE),
  );

  const rawDeg = new Float64Array(F);
  let EC = 0;
  for (let c = 0; c < C; c += 1) {
    const w = validCommits[c].weight;
    const fids = validCommits[c].fileIds;
    EC += fids.length;
    for (const fid of fids) rawDeg[fid] += w;
  }
  for (let f = 0; f < F; f += 1) {
    rawDeg[f] += docAdj[f].size * DOC_LINK_WEIGHT;
    for (const [, w] of gramAdj[f]) rawDeg[f] += w;
    rawDeg[f] += fSymLists[f].length * SYM_EDGE_WEIGHT;
  }
  const med = medianPositive(rawDeg);
  const dMin = med > 0 ? med * 0.25 : 1.0;
  const fDegPowAlpha = new Float64Array(F);
  const fDegPowOut = new Float64Array(F);
  for (let f = 0; f < F; f += 1) {
    const df = Math.max(dMin, rawDeg[f]);
    fDegPowAlpha[f] = df ** -ALPHA_DEG;
    fDegPowOut[f] = df ** -OUT_DEG_EXP;
  }

  const cOffsets = new Uint32Array(C + 1);
  const cTargets = new Uint32Array(EC);
  const cWeights = new Float64Array(C);
  const cNormDenom = new Float64Array(C);
  const cHistoryIdxs = new Uint32Array(C);
  const commitShas = new Array(C);
  const shaToCommit = new Map();
  const fCommitCounts = new Uint32Array(F);
  const fCommitWeightSums = new Float64Array(F);

  let ecPos = 0;
  for (let c = 0; c < C; c += 1) {
    const commit = validCommits[c];
    cOffsets[c] = ecPos;
    cWeights[c] = commit.weight;
    cHistoryIdxs[c] = commit.historyIndex;
    commitShas[c] = commit.sha;
    if (commit.sha) shaToCommit.set(commit.sha, c);
    let denom = 0;
    for (const fid of commit.fileIds) {
      cTargets[ecPos++] = fid;
      denom += fDegPowAlpha[fid];
      fCommitCounts[fid] += 1;
      fCommitWeightSums[fid] += commit.weight;
    }
    cNormDenom[c] = denom;
  }
  cOffsets[C] = ecPos;

  const fCommitOffsets = new Uint32Array(F + 1);
  let fcPos = 0;
  for (let f = 0; f < F; f += 1) {
    fCommitOffsets[f] = fcPos;
    fcPos += fCommitCounts[f];
  }
  fCommitOffsets[F] = fcPos;
  const fCommitCursor = new Uint32Array(fCommitOffsets.subarray(0, F));
  const fCommitTargets = new Uint32Array(EC);
  const fCommitWeights = new Float64Array(EC);
  for (let c = 0; c < C; c += 1) {
    const w = cWeights[c];
    for (let e = cOffsets[c]; e < cOffsets[c + 1]; e += 1) {
      const fid = cTargets[e];
      const slot = fCommitCursor[fid]++;
      fCommitTargets[slot] = c;
      const sumW = fCommitWeightSums[fid];
      fCommitWeights[slot] = sumW > 0 ? w / sumW : 0;
    }
  }

  const cSymOffsets = new Uint32Array(C + 1);
  const cSymTargets = new Uint32Array(ES);
  let csPos = 0;
  for (let c = 0; c < C; c += 1) {
    cSymOffsets[c] = csPos;
    for (const sid of cSymLists[c]) cSymTargets[csPos++] = sid;
  }
  cSymOffsets[C] = csPos;

  const symCommitOffsets = new Uint32Array(S + 1);
  const symCommitTargets = new Uint32Array(ES);
  let scPos = 0;
  for (let s = 0; s < S; s += 1) {
    symCommitOffsets[s] = scPos;
    for (const c of symCommitLists[s]) symCommitTargets[scPos++] = c;
  }
  symCommitOffsets[S] = scPos;

  const fSymOffsets = new Uint32Array(F + 1);
  const fSymTargets = new Uint32Array(S);
  let fsPos = 0;
  for (let f = 0; f < F; f += 1) {
    fSymOffsets[f] = fsPos;
    for (const sid of fSymLists[f]) fSymTargets[fsPos++] = sid;
  }
  fSymOffsets[F] = fsPos;

  const symNbrOffsets = new Uint32Array(S + 1);
  const symNbrTargets = new Uint32Array(EF);
  let snPos = 0;
  for (let s = 0; s < S; s += 1) {
    symNbrOffsets[s] = snPos;
    for (const fid of symNbrLists[s]) symNbrTargets[snPos++] = fid;
  }
  symNbrOffsets[S] = snPos;

  const ED = docAdj.reduce((sum, set) => sum + set.size, 0);
  const docOffsets = new Uint32Array(F + 1);
  const docTargets = new Uint32Array(ED);
  const docWeights = new Float64Array(ED);
  let dPos = 0;
  for (let f = 0; f < F; f += 1) {
    docOffsets[f] = dPos;
    const nbrs = [...docAdj[f]].sort((a, b) => a - b);
    const w = nbrs.length > 0 ? 1 / nbrs.length : 0;
    for (const tid of nbrs) {
      docTargets[dPos] = tid;
      docWeights[dPos] = w;
      dPos += 1;
    }
  }
  docOffsets[F] = dPos;

  const EG = gramAdj.reduce((sum, list) => sum + list.length, 0);
  const gramOffsets = new Uint32Array(F + 1);
  const gramTargets = new Uint32Array(EG);
  const gramWeights = new Float64Array(EG);
  let gPos = 0;
  for (let f = 0; f < F; f += 1) {
    gramOffsets[f] = gPos;
    const list = gramAdj[f];
    let sum = 0;
    for (const [, w] of list) sum += w;
    for (const [tid, w] of list) {
      gramTargets[gPos] = tid;
      gramWeights[gPos] = sum > 0 ? w / sum : 0;
      gPos += 1;
    }
  }
  gramOffsets[F] = gPos;

  return {
    build,
    headSha,
    multiFileCommits: C,
    fileCount: F,
    commitCount: C,
    symbolCount: S,
    ecCount: EC,
    esCount: ES,
    efCount: EF,
    edCount: ED,
    egCount: EG,
    filePaths: uniquePaths,
    commitShas,
    symNames,
    pathToId,
    shaToCommit,
    fDegPowAlpha,
    fDegPowOut,
    cOffsets,
    cTargets,
    cWeights,
    cNormDenom,
    cHistoryIdxs,
    fCommitOffsets,
    fCommitTargets,
    fCommitWeights,
    cSymOffsets,
    cSymTargets,
    fSymOffsets,
    fSymTargets,
    symFileIds,
    symCommitOffsets,
    symCommitTargets,
    symNbrOffsets,
    symNbrTargets,
    docOffsets,
    docTargets,
    docWeights,
    gramOffsets,
    gramTargets,
    gramWeights,
  };
}

export function encodeHyperCsrBuffer(hcg) {
  const metaBuf = Buffer.from(JSON.stringify({
    build: hcg.build ?? '',
    headSha: hcg.headSha ?? '',
    multiFileCommits: hcg.multiFileCommits ?? hcg.commitCount ?? 0,
  }), 'utf8');
  const shaBuf = Buffer.from((hcg.commitShas ?? []).join('\0'), 'utf8');
  const pathBuf = Buffer.from((hcg.filePaths ?? []).join('\0'), 'utf8');
  const symNameBuf = Buffer.from((hcg.symNames ?? []).join('\0'), 'utf8');
  const { fileCount: F, commitCount: C, symbolCount: S, ecCount: EC, esCount: ES, efCount: EF, edCount: ED, egCount: EG } = hcg;

  const chunks = [
    [metaBuf, metaBuf.byteLength],
    [hcg.fDegPowAlpha, F * 8],
    [hcg.fDegPowOut, F * 8],
    [hcg.cOffsets, (C + 1) * 4],
    [hcg.cTargets, EC * 4],
    [hcg.cWeights, C * 8],
    [hcg.cNormDenom, C * 8],
    [hcg.cHistoryIdxs, C * 4],
    [hcg.fCommitOffsets, (F + 1) * 4],
    [hcg.fCommitTargets, EC * 4],
    [hcg.fCommitWeights, EC * 8],
    [hcg.cSymOffsets, (C + 1) * 4],
    [hcg.cSymTargets, ES * 4],
    [hcg.fSymOffsets, (F + 1) * 4],
    [hcg.fSymTargets, S * 4],
    [hcg.symFileIds, S * 4],
    [hcg.symCommitOffsets, (S + 1) * 4],
    [hcg.symCommitTargets, ES * 4],
    [hcg.symNbrOffsets, (S + 1) * 4],
    [hcg.symNbrTargets, EF * 4],
    [hcg.docOffsets, (F + 1) * 4],
    [hcg.docTargets, ED * 4],
    [hcg.docWeights, ED * 8],
    [hcg.gramOffsets, (F + 1) * 4],
    [hcg.gramTargets, EG * 4],
    [hcg.gramWeights, EG * 8],
    [shaBuf, shaBuf.byteLength],
    [pathBuf, pathBuf.byteLength],
    [symNameBuf, symNameBuf.byteLength],
  ];

  const total = HEADER_BYTES + chunks.reduce((sum, [, len]) => sum + align8(len), 0);
  const out = Buffer.alloc(total);
  out.write(MAGIC, 0, 'ascii');
  out.writeUInt32LE(metaBuf.byteLength, 8);
  out.writeUInt32LE(F, 12);
  out.writeUInt32LE(C, 16);
  out.writeUInt32LE(S, 20);
  out.writeUInt32LE(EC, 24);
  out.writeUInt32LE(ES, 28);
  out.writeUInt32LE(EF, 32);
  out.writeUInt32LE(ED, 36);
  out.writeUInt32LE(EG, 40);
  out.writeUInt32LE(shaBuf.byteLength, 44);
  out.writeUInt32LE(pathBuf.byteLength, 48);
  out.writeUInt32LE(symNameBuf.byteLength, 52);

  let off = HEADER_BYTES;
  for (const [src, bytes] of chunks) {
    if (bytes > 0) {
      if (Buffer.isBuffer(src)) src.copy(out, off, 0, bytes);
      else Buffer.from(src.buffer, src.byteOffset, bytes).copy(out, off);
    }
    off += align8(bytes);
  }
  return out;
}

export function decodeHyperCsrBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.byteLength < HEADER_BYTES) return null;
  if (buf.subarray(0, 8).toString('ascii') !== MAGIC) return null;

  const metaLen = buf.readUInt32LE(8);
  const F = buf.readUInt32LE(12);
  const C = buf.readUInt32LE(16);
  const S = buf.readUInt32LE(20);
  const EC = buf.readUInt32LE(24);
  const ES = buf.readUInt32LE(28);
  const EF = buf.readUInt32LE(32);
  const ED = buf.readUInt32LE(36);
  const EG = buf.readUInt32LE(40);
  const shaLen = buf.readUInt32LE(44);
  const pathLen = buf.readUInt32LE(48);
  const symNameLen = buf.readUInt32LE(52);

  const byteLens = [
    metaLen, F * 8, F * 8, (C + 1) * 4, EC * 4, C * 8, C * 8, C * 4,
    (F + 1) * 4, EC * 4, EC * 8, (C + 1) * 4, ES * 4, (F + 1) * 4, S * 4, S * 4,
    (S + 1) * 4, ES * 4, (S + 1) * 4, EF * 4, (F + 1) * 4, ED * 4, ED * 8,
    (F + 1) * 4, EG * 4, EG * 8, shaLen, pathLen, symNameLen,
  ];
  const expected = HEADER_BYTES + byteLens.reduce((sum, n) => sum + align8(n), 0);
  if (buf.byteLength < expected) return null;

  let off = HEADER_BYTES;
  const meta = JSON.parse(decoder.decode(buf.subarray(off, off + metaLen)) || '{}');
  off += align8(metaLen);

  const readU32 = (len) => {
    const v = new Uint32Array(buf.buffer, buf.byteOffset + off, len);
    off += align8(len * 4);
    return v;
  };
  const readF64 = (len) => {
    const v = new Float64Array(buf.buffer, buf.byteOffset + off, len);
    off += align8(len * 8);
    return v;
  };

  const fDegPowAlpha = readF64(F);
  const fDegPowOut = readF64(F);
  const cOffsets = readU32(C + 1);
  const cTargets = readU32(EC);
  const cWeights = readF64(C);
  const cNormDenom = readF64(C);
  const cHistoryIdxs = readU32(C);
  const fCommitOffsets = readU32(F + 1);
  const fCommitTargets = readU32(EC);
  const fCommitWeights = readF64(EC);
  const cSymOffsets = readU32(C + 1);
  const cSymTargets = readU32(ES);
  const fSymOffsets = readU32(F + 1);
  const fSymTargets = readU32(S);
  const symFileIds = readU32(S);
  const symCommitOffsets = readU32(S + 1);
  const symCommitTargets = readU32(ES);
  const symNbrOffsets = readU32(S + 1);
  const symNbrTargets = readU32(EF);
  const docOffsets = readU32(F + 1);
  const docTargets = readU32(ED);
  const docWeights = readF64(ED);
  const gramOffsets = readU32(F + 1);
  const gramTargets = readU32(EG);
  const gramWeights = readF64(EG);

  const shaStr = shaLen > 0 ? decoder.decode(buf.subarray(off, off + shaLen)) : '';
  off += align8(shaLen);
  const pathStr = pathLen > 0 ? decoder.decode(buf.subarray(off, off + pathLen)) : '';
  off += align8(pathLen);
  const symNameStr = symNameLen > 0 ? decoder.decode(buf.subarray(off, off + symNameLen)) : '';

  const commitShas = shaLen > 0 ? shaStr.split('\0') : [];
  const filePaths = pathLen > 0 ? pathStr.split('\0') : [];
  const symNames = symNameLen > 0 ? symNameStr.split('\0') : [];
  const shaToCommit = new Map();
  for (let c = 0; c < commitShas.length; c += 1) {
    if (commitShas[c]) shaToCommit.set(commitShas[c], c);
  }
  let cachedPathToId = null;
  const fileId = (path) => {
    if (cachedPathToId) return cachedPathToId.get(path);
    let lo = 0;
    let hi = filePaths.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >>> 1;
      const v = filePaths[mid];
      if (v === path) return mid;
      if (cmp(v, path) < 0) lo = mid + 1;
      else hi = mid - 1;
    }
    return undefined;
  };

  const out = {
    build: meta.build ?? '',
    headSha: meta.headSha ?? '',
    multiFileCommits: meta.multiFileCommits ?? C,
    fileCount: F,
    commitCount: C,
    symbolCount: S,
    ecCount: EC,
    esCount: ES,
    efCount: EF,
    edCount: ED,
    egCount: EG,
    filePaths,
    commitShas,
    symNames,
    fileId,
    shaToCommit,
    fDegPowAlpha,
    fDegPowOut,
    cOffsets,
    cTargets,
    cWeights,
    cNormDenom,
    cHistoryIdxs,
    fCommitOffsets,
    fCommitTargets,
    fCommitWeights,
    cSymOffsets,
    cSymTargets,
    fSymOffsets,
    fSymTargets,
    symFileIds,
    symCommitOffsets,
    symCommitTargets,
    symNbrOffsets,
    symNbrTargets,
    docOffsets,
    docTargets,
    docWeights,
    gramOffsets,
    gramTargets,
    gramWeights,
  };
  Object.defineProperty(out, 'pathToId', {
    enumerable: true, configurable: true,
    get() {
      if (!cachedPathToId) {
        cachedPathToId = new Map();
        for (let f = 0; f < filePaths.length; f += 1) cachedPathToId.set(filePaths[f], f);
      }
      return cachedPathToId;
    },
  });
  return out;
}

export async function writeHyperCsr(root, buf) {
  const target = join(root, HYPER_CSR_FILE);
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, buf);
  await rename(tmp, target);
}

const CSR_CACHE = createStatCache();

/** The decoded graph is shared across callers and queries: treat it as read-only. */
export function readHyperCsr(root) {
  return CSR_CACHE.read(join(root, HYPER_CSR_FILE), decodeHyperCsrBuffer);
}

export function buildHyperGraphFromDb(db, {
  commitRecords = null,
  root = null,
  build = '',
} = {}) {
  const filePaths = db.prepare("select path from sources where kind = 'blob' order by path").all().map((r) => r.path);
  const symbols = db.prepare(
    `select s.path as path, n.name as name, n.line as line
     from nodes n join sources s on s.id = n.source_id and s.kind = 'blob'
     where n.kind = 'symbol' order by s.path, n.line, n.name`,
  ).all();
  const edges = db.prepare(
    `select substr(ns.key, 6) as src, e.dst_key as dst, e.kind as kind
     from edges e join nodes ns on ns.id = e.src_id
     where coalesce(e.props, '') = '' and e.kind in ('import', 'call')`,
  ).all();
  let docAnchorRefs = [];
  try {
    docAnchorRefs = db.prepare(
      'select s.path as src, d.target as target from doc_anchor_refs d join sources s on s.id = d.source_id',
    ).all();
  } catch {
    docAnchorRefs = [];
  }
  let governanceLinks = [];
  try {
    governanceLinks = db.prepare(
      `select dr.path as src, e.dst as dst
       from governance_edges e
       join governance_nodes n on n.key = e.src
       join decision_records dr on ('decision:' || dr.key) = e.src
       where e.kind = 'governs_path' and n.authority = 'repository'`,
    ).all();
  } catch {
    governanceLinks = [];
  }
  let changeGrammar = [];
  try {
    changeGrammar = db.prepare('select lhs, rhs, support, confidence, lift from change_grammar').all();
  } catch {
    changeGrammar = [];
  }
  let records = commitRecords;
  if (!Array.isArray(records)) {
    const raw = db.prepare("select value from meta where key = 'commit_ir_records'").get()?.value;
    if (raw) {
      try { records = JSON.parse(raw); } catch { records = null; }
    }
    if (!Array.isArray(records)) {
      try {
        records = db.prepare('select sha, age, files_json as filesJson from commit_graph order by commit_idx')
          .all().map((r) => ({ sha: r.sha, paths: JSON.parse(r.filesJson ?? '[]') }));
      } catch {
        records = [];
      }
    }
  }
  return buildHyperGraph({
    filePaths,
    commitRecords: records,
    symbols,
    edges,
    docAnchorRefs,
    governanceLinks,
    changeGrammar,
    root,
    build,
  });
}

export async function loadHyperCsr(root, { expectedBuild = null } = {}) {
  const disk = await readHyperCsr(root);
  if (disk && (!expectedBuild || !disk.build || disk.build === expectedBuild)) {
    return disk;
  }
  const { results, error } = await readSqliteBatch(root, [
    ["select path from sources where kind = 'blob' order by path"],
    [`select s.path as path, n.name as name, n.line as line
      from nodes n join sources s on s.id = n.source_id and s.kind = 'blob'
      where n.kind = 'symbol' order by s.path, n.line, n.name`],
    [`select substr(ns.key, 6) as src, e.dst_key as dst, e.kind as kind
      from edges e join nodes ns on ns.id = e.src_id
      where coalesce(e.props, '') = '' and e.kind in ('import', 'call')`],
    ['select lhs, rhs, support, confidence, lift from change_grammar'],
    ["select value from meta where key = 'commit_ir_records'"],
    ['select sha, age, files_json as filesJson from commit_graph order by commit_idx'],
  ], { legacySql: null });
  if (error || !results?.[0]?.length) return null;
  const filePaths = results[0].map((r) => r.path);
  const symbols = results[1] ?? [];
  const edges = results[2] ?? [];
  const changeGrammar = results[3] ?? [];
  let commitRecords = null;
  if (results[4]?.[0]?.value) {
    try { commitRecords = JSON.parse(results[4][0].value); } catch { commitRecords = null; }
  }
  if (!Array.isArray(commitRecords)) {
    commitRecords = (results[5] ?? []).map((r) => ({ sha: r.sha, paths: JSON.parse(r.filesJson ?? '[]') }));
  }
  const [docRes, govRes] = await Promise.all([
    readSqliteRows(root, 'select s.path as src, d.target as target from doc_anchor_refs d join sources s on s.id = d.source_id', [], { legacySql: null }),
    readSqliteRows(root, `select dr.path as src, e.dst as dst from governance_edges e join governance_nodes n on n.key = e.src join decision_records dr on ('decision:' || dr.key) = e.src where e.kind = 'governs_path' and n.authority = 'repository'`, [], { legacySql: null }),
  ]);
  return buildHyperGraph({
    filePaths,
    commitRecords,
    symbols,
    edges,
    docAnchorRefs: docRes.error ? [] : docRes.rows,
    governanceLinks: govRes.error ? [] : govRes.rows,
    changeGrammar,
    root,
    build: expectedBuild ?? '',
  });
}
