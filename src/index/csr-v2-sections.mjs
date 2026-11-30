// graph.csr v2 binary section builders and readers (Plan 0008 X15).
//
// Section A: Open-addressed FNV-1a entity hash directories:
//   - symNameHash: lowercased symbol name -> symbol IDs (O(1) entity & identVocab lookup)
//   - stemHash:    path segments & stems -> file IDs (O(1) file-graph candidate lookup)
//   - suffixHash:  path suffixes -> file IDs (O(1) entity path/suffix lookup)
// Section B: Precomputed reverse adjacency & per-file symbol-edge index:
//   - inOffsets / inSources (incoming import + call edges)
//   - symEdgeByFileOffsets / symEdgeByFileIds (symbol edges touching each file)
// Section C: Precomputed top-16 sparse TF-IDF conceptual neighbors:
//   - conceptNbrOffsets / conceptNbrIds / conceptNbrWeights

import { cmp } from '../util/sort.mjs';
import { foldIdentifierText } from '../text/identifiers.mjs';
import { SIGNATURE_TERMS, smoothedIdf, sparseTfIdfCosine } from './lexical.mjs';
import { segments, stemOf } from './map.mjs';

const EMPTY_SLOT = 0xffffffff;
const decoder = new TextDecoder();
const align8 = (n) => (n + 7) & ~7;

function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

export function fnv1aBytes(buf) {
  let h = 0x811c9dc5;
  for (let i = 0; i < buf.length; i += 1) {
    h ^= buf[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function fnv1aString(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0x80) return fnv1aBytes(Buffer.from(str, 'utf8'));
    h ^= code;
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function encodeHashTable(keyMap) {
  const keys = [...keyMap.keys()].sort(cmp);
  const K = keys.length;
  if (K === 0) {
    return {
      K: 0,
      cap: 0,
      postCount: 0,
      strBytes: 0,
      table: new Uint32Array(0),
      keyOffsets: new Uint32Array(1),
      postOffsets: new Uint32Array(1),
      postIds: new Uint32Array(0),
      keysBuf: Buffer.alloc(0),
    };
  }

  const cap = nextPow2(Math.max(8, Math.ceil(K / 0.60)));
  const mask = cap - 1;
  const table = new Uint32Array(cap).fill(EMPTY_SLOT);
  const keyOffsets = new Uint32Array(K + 1);
  const postOffsets = new Uint32Array(K + 1);

  const keyBufs = new Array(K);
  let strBytes = 0;
  let postCount = 0;
  for (let kid = 0; kid < K; kid += 1) {
    const kb = Buffer.from(keys[kid], 'utf8');
    keyBufs[kid] = kb;
    keyOffsets[kid] = strBytes;
    strBytes += kb.length;

    const rawList = keyMap.get(keys[kid]);
    rawList.sort((a, b) => a - b);
    let uniq = 0;
    let prev = -1;
    for (let i = 0; i < rawList.length; i += 1) {
      if (rawList[i] !== prev) {
        rawList[uniq++] = rawList[i];
        prev = rawList[i];
      }
    }
    rawList.length = uniq;
    postOffsets[kid] = postCount;
    postCount += uniq;
  }
  keyOffsets[K] = strBytes;
  postOffsets[K] = postCount;

  const keysBuf = Buffer.allocUnsafe(strBytes);
  const postIds = new Uint32Array(postCount);
  let pPos = 0;
  for (let kid = 0; kid < K; kid += 1) {
    keyBufs[kid].copy(keysBuf, keyOffsets[kid]);
    const list = keyMap.get(keys[kid]);
    for (let i = 0; i < list.length; i += 1) postIds[pPos++] = list[i];

    let slot = fnv1aBytes(keyBufs[kid]) & mask;
    while (table[slot] !== EMPTY_SLOT) slot = (slot + 1) & mask;
    table[slot] = kid;
  }

  return { K, cap, postCount, strBytes, table, keyOffsets, postOffsets, postIds, keysBuf };
}

export function hashTableByteLen(ht) {
  return align8(ht.table.byteLength)
    + align8(ht.keyOffsets.byteLength)
    + align8(ht.postOffsets.byteLength)
    + align8(ht.postIds.byteLength)
    + align8(ht.keysBuf.byteLength);
}

export function writeHashTable(out, offset, ht) {
  let off = offset;
  for (const arr of [ht.table, ht.keyOffsets, ht.postOffsets, ht.postIds]) {
    out.set(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength), off);
    off += align8(arr.byteLength);
  }
  ht.keysBuf.copy(out, off);
  off += align8(ht.keysBuf.byteLength);
  return off;
}

export function readHashTable(buf, offset, spec) {
  let off = offset;
  const take = (TypedArray, count) => {
    const arr = new TypedArray(buf.buffer, buf.byteOffset + off, count);
    off += align8(count * TypedArray.BYTES_PER_ELEMENT);
    return arr;
  };
  const { K, cap, postCount, strBytes } = spec;
  const table = take(Uint32Array, cap);
  const keyOffsets = take(Uint32Array, K + 1);
  const postOffsets = take(Uint32Array, K + 1);
  const postIds = take(Uint32Array, postCount);
  const keysBuf = buf.subarray(off, off + strBytes);
  off += align8(strBytes);
  return {
    table: { K, cap, table, keyOffsets, postOffsets, postIds, keysBuf },
    nextOffset: off,
  };
}

export function lookupHashTable(ht, keyStr) {
  if (!ht || ht.K === 0 || !keyStr) return null;
  const mask = ht.cap - 1;
  let slot = fnv1aString(keyStr) & mask;
  const { table, keyOffsets, keysBuf, postOffsets, postIds } = ht;
  const keyBuf = Buffer.from(keyStr, 'utf8');
  for (;;) {
    const kid = table[slot];
    if (kid === EMPTY_SLOT) return null;
    const s = keyOffsets[kid];
    const e = keyOffsets[kid + 1];
    if (e - s === keyBuf.length && keysBuf.subarray(s, e).equals(keyBuf)) {
      return postIds.subarray(postOffsets[kid], postOffsets[kid + 1]);
    }
    slot = (slot + 1) & mask;
  }
}

export function decodeHashKeys(ht) {
  void decoder;
  return ht?.K ?? 0;
}

function addPost(map, key, val) {
  if (!key) return;
  let arr = map.get(key);
  if (!arr) {
    arr = [];
    map.set(key, arr);
  }
  arr.push(val);
}

/** Build Section A hash directories from paths and symbols. */
export function buildEntityHashTables(paths, symNames, symOffsets) {
  const N = paths.length;
  const symMap = new Map();
  const stemMap = new Map();
  const suffixMap = new Map();
  const asciiOnly = /^[\x00-\x7f]+$/;

  for (let fid = 0; fid < N; fid += 1) {
    const path = paths[fid];
    const lower = path.toLowerCase();
    const foldedPath = asciiOnly.test(path) ? lower : foldIdentifierText(path).toLowerCase();
    const stem = stemOf(foldedPath);
    if (stem.length >= 2) addPost(stemMap, stem, fid);
    for (const seg of segments(foldedPath)) {
      if (seg.length >= 2) addPost(stemMap, seg, fid);
    }
    for (const seg of foldedPath.split(/[^a-z0-9]+/)) {
      if (seg.length >= 2) addPost(stemMap, seg, fid);
    }

    const parts = foldedPath.split('/');
    for (let i = 0; i < parts.length; i += 1) {
      addPost(suffixMap, parts.slice(i).join('/'), fid);
    }

    const sStart = symOffsets[fid];
    const sEnd = symOffsets[fid + 1];
    for (let sid = sStart; sid < sEnd; sid += 1) {
      const name = symNames[sid];
      if (!name) continue;
      const key = (asciiOnly.test(name) ? name.toLowerCase() : foldIdentifierText(name).toLowerCase()).replaceAll('::', '.');
      addPost(symMap, key, sid);
    }
  }

  return {
    symNameHash: encodeHashTable(symMap),
    stemHash: encodeHashTable(stemMap),
    suffixHash: encodeHashTable(suffixMap),
  };
}

/** Build Section B reverse incoming edges and per-file symbol-edge index. */
export function buildReverseAndSymEdgeIndex(
  N, E, SE, edgeOffsets, edgeTargets, edgeKindIds, edgeKinds,
  symEdgeSrcFile, symEdgeDstFile,
) {
  const importKindId = edgeKinds.indexOf('import');
  const callKindId = edgeKinds.indexOf('call');
  const inCounts = new Uint32Array(N);
  for (let i = 0; i < E; i += 1) {
    const k = edgeKindIds[i];
    if (k !== importKindId && k !== callKindId) continue;
    const dst = edgeTargets[i];
    if (dst < N) inCounts[dst] += 1;
  }
  const inOffsets = new Uint32Array(N + 1);
  for (let i = 0; i < N; i += 1) inOffsets[i + 1] = inOffsets[i] + inCounts[i];
  const inSources = new Uint32Array(inOffsets[N]);
  const writeIn = new Uint32Array(inOffsets);
  for (let src = 0; src < N; src += 1) {
    for (let idx = edgeOffsets[src]; idx < edgeOffsets[src + 1]; idx += 1) {
      const k = edgeKindIds[idx];
      if (k !== importKindId && k !== callKindId) continue;
      const dst = edgeTargets[idx];
      if (dst < N) inSources[writeIn[dst]++] = src;
    }
  }

  const seCounts = new Uint32Array(N);
  for (let i = 0; i < SE; i += 1) {
    const sf = symEdgeSrcFile[i];
    const df = symEdgeDstFile[i];
    if (sf < N) seCounts[sf] += 1;
    if (df < N && df !== sf) seCounts[df] += 1;
  }
  const symEdgeByFileOffsets = new Uint32Array(N + 1);
  for (let i = 0; i < N; i += 1) symEdgeByFileOffsets[i + 1] = symEdgeByFileOffsets[i] + seCounts[i];
  const symEdgeByFileIds = new Uint32Array(symEdgeByFileOffsets[N]);
  const writeSe = new Uint32Array(symEdgeByFileOffsets);
  for (let i = 0; i < SE; i += 1) {
    const sf = symEdgeSrcFile[i];
    const df = symEdgeDstFile[i];
    if (sf < N) symEdgeByFileIds[writeSe[sf]++] = i;
    if (df < N && df !== sf) symEdgeByFileIds[writeSe[df]++] = i;
  }

  return { inOffsets, inSources, symEdgeByFileOffsets, symEdgeByFileIds };
}

/**
 * Build Section C: precomputed top-16 sparse TF-IDF conceptual neighbors per file.
 * Matches `nativeConceptualPartners` cosine exactly over `SIGNATURE_TERMS = 24`.
 */
export function buildConceptNeighborsFromDb(db, N, pathToId, topK = N <= 512 ? 48 : 16) {
  const empty = {
    hasConceptualNeighbors: false,
    conceptNbrOffsets: new Uint32Array(N + 1),
    conceptNbrIds: new Uint32Array(0),
    conceptNbrWeights: new Float64Array(0),
  };
  let documents = 0;
  try {
    documents = Number(db.prepare('select count(*) as n from lexical_files').get()?.n ?? 0);
  } catch {
    return empty;
  }
  if (!(documents > 0) || N === 0) return empty;

  const dfMap = new Map();
  for (const r of db.prepare('select term, df from term_stats').all()) {
    dfMap.set(r.term, r.df);
  }

  const perFile = Array.from({ length: N }, () => []);
  for (const r of db.prepare(
    `select s.path as path, ft.term as term, ft.tf as tf
     from file_terms ft join sources s on s.id = ft.source_id
     where s.kind = 'blob'`,
  ).all()) {
    const fid = pathToId.get(r.path);
    if (fid === undefined) continue;
    const df = dfMap.get(r.term) ?? 0;
    const w = Math.log1p(r.tf) * smoothedIdf(documents, df);
    if (w > 0) perFile[fid].push({ term: r.term, weight: w, df });
  }

  const maxRareDf = Math.max(64, Math.floor(documents * 0.15));
  const sigs = new Array(N);
  const inverted = new Map();

  for (let fid = 0; fid < N; fid += 1) {
    const list = perFile[fid];
    if (!list.length) { sigs[fid] = []; continue; }
    list.sort((a, b) => b.weight - a.weight || cmp(a.term, b.term));
    if (list.length > SIGNATURE_TERMS) list.length = SIGNATURE_TERMS;

    for (let i = 0; i < list.length; i += 1) {
      if (list[i].df <= maxRareDf) {
        let post = inverted.get(list[i].term);
        if (!post) {
          post = [];
          inverted.set(list[i].term, post);
        }
        post.push(fid);
      }
    }
    sigs[fid] = list;
  }

  const seenStamp = new Uint32Array(N);
  let stamp = 0;
  const touched = [];
  const nbrIdsByFile = new Array(N);
  const nbrWeightsByFile = new Array(N);
  let totalNbrs = 0;

  for (let fid = 0; fid < N; fid += 1) {
    const sig = sigs[fid];
    if (!sig.length) {
      nbrIdsByFile[fid] = [];
      nbrWeightsByFile[fid] = [];
      continue;
    }
    stamp += 1;
    touched.length = 0;
    for (let i = 0; i < sig.length; i += 1) {
      if (sig[i].df > maxRareDf) continue;
      const post = inverted.get(sig[i].term);
      if (!post) continue;
      for (let j = 0; j < post.length; j += 1) {
        const other = post[j];
        if (other === fid || seenStamp[other] === stamp) continue;
        seenStamp[other] = stamp;
        touched.push(other);
      }
    }
    if (!touched.length) {
      nbrIdsByFile[fid] = [];
      nbrWeightsByFile[fid] = [];
      continue;
    }
    const cands = [];
    for (let i = 0; i < touched.length; i += 1) {
      const other = touched[i];
      const score = sparseTfIdfCosine(sig, sigs[other]);
      if (score > 0) cands.push({ fid: other, score });
    }
    cands.sort((a, b) => (b.score !== a.score ? b.score - a.score : a.fid - b.fid));
    const take = Math.min(topK, cands.length);
    const ids = new Uint32Array(take);
    const wts = new Float64Array(take);
    for (let i = 0; i < take; i += 1) {
      ids[i] = cands[i].fid;
      wts[i] = cands[i].score;
    }
    nbrIdsByFile[fid] = ids;
    nbrWeightsByFile[fid] = wts;
    totalNbrs += take;
  }

  const conceptNbrOffsets = new Uint32Array(N + 1);
  const conceptNbrIds = new Uint32Array(totalNbrs);
  const conceptNbrWeights = new Float64Array(totalNbrs);
  let pos = 0;
  for (let fid = 0; fid < N; fid += 1) {
    conceptNbrOffsets[fid] = pos;
    const ids = nbrIdsByFile[fid];
    const wts = nbrWeightsByFile[fid];
    for (let i = 0; i < ids.length; i += 1) {
      conceptNbrIds[pos] = ids[i];
      conceptNbrWeights[pos] = wts[i];
      pos += 1;
    }
  }
  conceptNbrOffsets[N] = pos;

  return {
    hasConceptualNeighbors: true,
    conceptNbrOffsets,
    conceptNbrIds,
    conceptNbrWeights,
  };
}
