// Typed-array CSR graph snapshot codec and reader (ADR-272).
//
// Binary layout (little-endian, 8-byte aligned sections):
//   [0..8)   "SIMTCSR2" (also reads legacy "SIMTCSR1")
//   [8..12)  uint32 version = 2 (legacy = 1)
//   [12..16) uint32 metaByteLen
//   [16..20) uint32 fileCount (N)
//   [20..24) uint32 symbolCount (S)
//   [24..28) uint32 edgeCount (E)
//   [28..32) uint32 symEdgeCount (SE)
//   [32..)   JSON meta (padded to 8 bytes), followed by aligned typed arrays,
//            UTF-8 string pools, and (v2) Section A/B/C accelerator tables.

import { randomUUID } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { LOCAL_DIR } from '../state.mjs';
import {
  buildConceptNeighborsFromDb,
  buildEntityHashTables,
  buildReverseAndSymEdgeIndex,
  hashTableByteLen,
  patchConceptNeighborsFromDb,
  readHashTable,
  writeHashTable,
} from './csr-v2-sections.mjs';
import { createCsrView } from './csr-view.mjs';

export const CSR_FILE = join(LOCAL_DIR, 'graph.csr');
const MAGIC_V1 = 'SIMTCSR1';
const MAGIC = 'SIMTCSR2';
const FORMAT_VERSION_V1 = 1;
const FORMAT_VERSION = 2;
const HEADER_BYTES = 32;
const NULL_U32 = 0xffffffff;
const decoder = new TextDecoder();

const align8 = (n) => (n + 7) & ~7;

function makeStringPool() {
  const index = new Map();
  const list = [];
  return {
    intern(value) {
      const str = value ?? '';
      let id = index.get(str);
      if (id === undefined) {
        id = list.length;
        list.push(str);
        index.set(str, id);
      }
      return id;
    },
    list,
  };
}

export function encodeJoinedStrings(strings) {
  if (!strings.length) return Buffer.alloc(0);
  return Buffer.from(strings.join('\0'), 'utf8');
}

function splitNodeKey(key) {
  if (typeof key !== 'string') return { kind: 'extra', key: '' };
  if (key.startsWith('file:')) return { kind: 'file', path: key.slice(5) };
  if (key.startsWith('sym:')) {
    const rest = key.slice(4);
    const hash = rest.indexOf('#');
    const at = rest.lastIndexOf('@');
    if (hash > 0 && at > hash) {
      return {
        kind: 'sym',
        path: rest.slice(0, hash),
        name: rest.slice(hash + 1, at),
        line: Number(rest.slice(at + 1)),
      };
    }
  }
  return { kind: 'extra', key };
}

export function buildCsrBufferFromDb(db, { priorConcepts = null, priorPathTables = null, priorHits = null } = {}) {
  const metaRows = db.prepare(
    "select key, value from meta where key in ('tree','build','fts_fields','git_index_stat','binding_version','binding_coverage','binding_unresolved','binding_star_exports','generated_regions_json')",
  ).all();
  const metaMap = new Map(metaRows.map((r) => [r.key, r.value]));

  const fileRows = db.prepare(
    `select s.path, s.revision as blob, s.lang, s.bytes,
       json_extract(s.props, '$.pkg') as pkg,
       json_extract(s.props, '$.decision') as decision
     from sources s where s.kind = 'blob' order by s.path`,
  ).all();
  const N = fileRows.length;
  const pathToId = new Map();
  const langs = makeStringPool();
  const pkgs = makeStringPool();
  const paths = new Array(N);
  const blobs = new Array(N);
  const fileBytes = new Uint32Array(N);
  const fileLang = new Uint32Array(N);
  const filePkg = new Uint32Array(N);
  const decisions = [];

  for (let i = 0; i < N; i += 1) {
    const row = fileRows[i];
    paths[i] = row.path;
    blobs[i] = row.blob ?? '';
    pathToId.set(row.path, i);
    fileBytes[i] = Number(row.bytes ?? 0) >>> 0;
    fileLang[i] = langs.intern(row.lang ?? '');
    filePkg[i] = pkgs.intern(row.pkg ?? '');
    if (row.decision) decisions.push([i, row.decision]);
  }

  let hitsHub;
  let hitsAuth;
  let hitsBarrel;
  let hasHits;
  if (priorHits && priorHits.N === N) {
    hitsHub = priorHits.hitsHub;
    hitsAuth = priorHits.hitsAuth;
    hitsBarrel = priorHits.hitsBarrel;
    hasHits = priorHits.hasHits;
  } else {
    hitsHub = new Float64Array(N);
    hitsAuth = new Float64Array(N);
    hitsBarrel = new Uint8Array(N);
    const hitsRows = db.prepare(
      `select substr(key, 6) as path,
         json_extract(props, '$.authority') as authority,
         json_extract(props, '$.hub') as hub,
         json_extract(props, '$.barrel') as barrel
       from nodes where kind = 'file' and props is not null`,
    ).all();
    for (const row of hitsRows) {
      const id = pathToId.get(row.path);
      if (id === undefined) continue;
      hitsAuth[id] = Number(row.authority ?? 0);
      hitsHub[id] = Number(row.hub ?? 0);
      hitsBarrel[id] = row.barrel ? 1 : 0;
    }
    hasHits = hitsRows.length > 0;
  }

  const symRows = db.prepare(
    `select s.path as path, n.name as name, json_extract(n.props, '$.kind') as kind,
       n.line as line, json_extract(n.props, '$.sig') as sig,
       json_extract(n.props, '$.exported') as exported
     from nodes n join sources s on s.id = n.source_id and s.kind = 'blob'
     where n.kind = 'symbol' order by s.path, n.line, n.name, n.kind`,
  ).all();
  const S = symRows.length;
  const symKinds = makeStringPool();
  const symOffsets = new Uint32Array(N + 1);
  const symLines = new Uint32Array(S);
  const symMeta = new Uint16Array(S);
  const symNames = new Array(S);
  const symSigs = new Array(S);
  let curFile = 0;
  for (let i = 0; i < S; i += 1) {
    const row = symRows[i];
    const fid = pathToId.get(row.path) ?? 0;
    while (curFile < fid) {
      curFile += 1;
      symOffsets[curFile] = i;
    }
    symLines[i] = Number(row.line ?? 0) >>> 0;
    const kindId = symKinds.intern(row.kind ?? 'symbol');
    symMeta[i] = (row.exported ? 0x8000 : 0) | (kindId & 0x7fff);
    symNames[i] = row.name ?? '';
    symSigs[i] = row.sig ?? '';
  }
  while (curFile < N) {
    curFile += 1;
    symOffsets[curFile] = S;
  }

  const edgeRows = db.prepare(
    `select substr(ns.key, 6) as src, e.dst_key as dst, e.kind as kind, e.weight as weight
     from edges e join nodes ns on ns.id = e.src_id
     where coalesce(e.props, '') = '' order by src, dst, kind`,
  ).all();
  const E = edgeRows.length;
  const edgeKinds = makeStringPool();
  const extraTargets = makeStringPool();
  const edgeOffsets = new Uint32Array(N + 1);
  const edgeTargets = new Uint32Array(E);
  const edgeWeights = new Float64Array(E);
  const edgeKindIds = new Uint8Array(E);
  curFile = 0;
  for (let i = 0; i < E; i += 1) {
    const row = edgeRows[i];
    const srcId = pathToId.get(row.src) ?? 0;
    while (curFile < srcId) {
      curFile += 1;
      edgeOffsets[curFile] = i;
    }
    const dstId = pathToId.get(row.dst);
    edgeTargets[i] = dstId !== undefined ? dstId : (N + extraTargets.intern(row.dst));
    edgeWeights[i] = Number(row.weight ?? 1);
    edgeKindIds[i] = edgeKinds.intern(row.kind ?? 'import');
  }
  while (curFile < N) {
    curFile += 1;
    edgeOffsets[curFile] = E;
  }

  const symEdgeRows = db.prepare(
    `select src.key as src, e.kind, e.dst_key as dst, e.props, s.path
     from edges e join nodes src on src.id = e.src_id join sources s on s.id = e.owner_source_id
     where e.props is not null and e.props != '' and e.kind != 'contains'
     order by src, e.kind, dst`,
  ).all();
  const SE = symEdgeRows.length;
  const symLookup = new Map();
  if (SE > 0) {
    for (let fid = 0; fid < N; fid += 1) {
      const p = paths[fid];
      for (let sid = symOffsets[fid]; sid < symOffsets[fid + 1]; sid += 1) {
        symLookup.set(`${p}\0${symNames[sid]}\0${symLines[sid]}`, sid);
      }
    }
  }
  const symEdgeKinds = makeStringPool();
  const extraNodes = makeStringPool();
  const symEdgeSrcType = new Uint8Array(SE);
  const symEdgeSrcVal = new Uint32Array(SE);
  const symEdgeDstType = new Uint8Array(SE);
  const symEdgeDstVal = new Uint32Array(SE);
  const symEdgeSrcFile = new Uint32Array(SE);
  const symEdgeDstFile = new Uint32Array(SE);
  const symEdgeKindIds = new Uint8Array(SE);
  const symEdgeOwnerFile = new Uint32Array(SE);
  const symEdgeProps = [];

  const encodeNodeRef = (key) => {
    const parsed = splitNodeKey(key);
    if (parsed.kind === 'file') {
      const fid = pathToId.get(parsed.path);
      if (fid !== undefined) return { type: 0, val: fid, fileId: fid };
    } else if (parsed.kind === 'sym') {
      const sid = symLookup.get(`${parsed.path}\0${parsed.name}\0${parsed.line}`);
      const fid = pathToId.get(parsed.path);
      if (sid !== undefined) return { type: 1, val: sid, fileId: fid ?? NULL_U32 };
      return { type: 2, val: extraNodes.intern(key), fileId: fid ?? NULL_U32 };
    }
    return { type: 2, val: extraNodes.intern(key), fileId: NULL_U32 };
  };

  for (let i = 0; i < SE; i += 1) {
    const row = symEdgeRows[i];
    const s = encodeNodeRef(row.src);
    const d = encodeNodeRef(row.dst);
    symEdgeSrcType[i] = s.type;
    symEdgeSrcVal[i] = s.val;
    symEdgeSrcFile[i] = s.fileId;
    symEdgeDstType[i] = d.type;
    symEdgeDstVal[i] = d.val;
    symEdgeDstFile[i] = d.fileId;
    symEdgeKindIds[i] = symEdgeKinds.intern(row.kind);
    symEdgeOwnerFile[i] = pathToId.get(row.path) ?? NULL_U32;
    if (row.props && row.props !== '{"lines":[],"viaBarrels":[]}') {
      symEdgeProps.push([i, row.props]);
    }
  }

  const coRows = db.prepare(
    `select src_path as src, dst_path as dst, confidence, lift, support, decayed_weight as decayedWeight
     from cochange order by src_path, confidence desc, lift desc, support desc, dst_path`,
  ).all();
  const validCo = coRows.filter((r) => pathToId.has(r.src) && pathToId.has(r.dst));
  const CC = validCo.length;
  const coSrc = new Uint32Array(CC);
  const coDst = new Uint32Array(CC);
  const coConf = new Float64Array(CC);
  const coLift = new Float64Array(CC);
  const coSupp = new Uint32Array(CC);
  const coDecayed = new Float64Array(CC);
  for (let i = 0; i < CC; i += 1) {
    const r = validCo[i];
    coSrc[i] = pathToId.get(r.src);
    coDst[i] = pathToId.get(r.dst);
    coConf[i] = Number(r.confidence ?? 0);
    coLift[i] = Number(r.lift ?? 0);
    coSupp[i] = Number(r.support ?? 0) >>> 0;
    coDecayed[i] = Number(r.decayedWeight ?? 0);
  }

  const reusePathTables = priorPathTables && priorPathTables.N === N;
  const pathsBuf = reusePathTables ? priorPathTables.pathsBuf : encodeJoinedStrings(paths);
  const blobsBuf = encodeJoinedStrings(blobs);
  const symNamesBuf = encodeJoinedStrings(symNames);
  const symSigsBuf = encodeJoinedStrings(symSigs);

  const builtTables = buildEntityHashTables(paths, symNames, symOffsets, { skipPathTables: Boolean(reusePathTables) });
  const symNameHash = builtTables.symNameHash;
  const stemHash = reusePathTables ? priorPathTables.stemHash : builtTables.stemHash;
  const suffixHash = reusePathTables ? priorPathTables.suffixHash : builtTables.suffixHash;
  const {
    inOffsets, inSources, symEdgeByFileOffsets, symEdgeByFileIds,
  } = buildReverseAndSymEdgeIndex(
    N, E, SE, edgeOffsets, edgeTargets, edgeKindIds, edgeKinds.list,
    symEdgeSrcFile, symEdgeDstFile,
  );
  const patchedConcepts = priorConcepts
    ? patchConceptNeighborsFromDb(db, N, pathToId, priorConcepts)
    : null;
  const {
    hasConceptualNeighbors, conceptNbrOffsets, conceptNbrIds, conceptNbrWeights,
  } = patchedConcepts ?? buildConceptNeighborsFromDb(db, N, pathToId);

  const hashSpec = (ht) => ({
    K: ht.K,
    cap: ht.cap,
    postCount: ht.postCount ?? ht.postIds.length,
    strBytes: ht.strBytes ?? ht.keysBuf.byteLength,
  });
  const meta = {
    build: metaMap.get('build') ?? '',
    tree: metaMap.get('tree') ?? '',
    gitIndexStat: metaMap.get('git_index_stat') ?? null,
    ftsFields: metaMap.get('fts_fields') ?? '0',
    bindingVersion: metaMap.has('binding_version') ? Number(metaMap.get('binding_version')) : null,
    bindingCoverage: metaMap.has('binding_coverage') ? JSON.parse(metaMap.get('binding_coverage')) : null,
    bindingUnresolved: metaMap.has('binding_unresolved') ? JSON.parse(metaMap.get('binding_unresolved')) : [],
    bindingStarExports: metaMap.has('binding_star_exports') ? JSON.parse(metaMap.get('binding_star_exports')) : [],
    generatedRegions: metaMap.has('generated_regions_json') ? JSON.parse(metaMap.get('generated_regions_json')) : null,
    langs: langs.list,
    pkgs: pkgs.list,
    symKinds: symKinds.list,
    edgeKinds: edgeKinds.list,
    symEdgeKinds: symEdgeKinds.list,
    extraTargets: extraTargets.list,
    extraNodes: extraNodes.list,
    decisions,
    symEdgeProps,
    cochangeCount: CC,
    hasHits,
    strLens: {
      paths: pathsBuf.byteLength,
      blobs: blobsBuf.byteLength,
      symNames: symNamesBuf.byteLength,
      symSigs: symSigsBuf.byteLength,
    },
    v2: {
      symNameHash: hashSpec(symNameHash),
      stemHash: hashSpec(stemHash),
      suffixHash: hashSpec(suffixHash),
      inEdgeCount: inSources.length,
      symEdgeFileRefCount: symEdgeByFileIds.length,
      hasConceptualNeighbors,
      conceptNbrCount: conceptNbrIds.length,
    },
  };

  const arrays = [
    fileBytes, fileLang, filePkg,
    hitsHub, hitsAuth, hitsBarrel,
    edgeOffsets, edgeTargets, edgeWeights, edgeKindIds,
    symOffsets, symLines, symMeta,
    symEdgeSrcType, symEdgeSrcVal, symEdgeDstType, symEdgeDstVal,
    symEdgeSrcFile, symEdgeDstFile, symEdgeKindIds, symEdgeOwnerFile,
    coSrc, coDst, coConf, coLift, coSupp, coDecayed,
  ];
  const v2Arrays = [
    inOffsets, inSources, symEdgeByFileOffsets, symEdgeByFileIds,
    conceptNbrOffsets, conceptNbrIds, conceptNbrWeights,
  ];
  return encodeCsrBufferFromParts({
    meta, N, S, E, SE,
    arrays,
    strBufs: [pathsBuf, blobsBuf, symNamesBuf, symSigsBuf],
    hashTables: [symNameHash, stemHash, suffixHash],
    v2Arrays,
  });
}

export function encodeCsrBufferFromParts({ meta, N, S, E, SE, arrays, strBufs, hashTables, v2Arrays }) {
  const metaBuf = Buffer.from(JSON.stringify(meta), 'utf8');
  let total = HEADER_BYTES + align8(metaBuf.byteLength);
  for (const arr of arrays) total += align8(arr.byteLength);
  for (const sb of strBufs) total += align8(sb.byteLength);
  for (const ht of hashTables) total += hashTableByteLen(ht);
  for (const arr of v2Arrays) total += align8(arr.byteLength);

  const out = Buffer.alloc(total);
  out.fill(0, 0, HEADER_BYTES);
  out.write(MAGIC, 0, 'ascii');
  out.writeUInt32LE(FORMAT_VERSION, 8);
  out.writeUInt32LE(metaBuf.byteLength, 12);
  out.writeUInt32LE(N, 16);
  out.writeUInt32LE(S, 20);
  out.writeUInt32LE(E, 24);
  out.writeUInt32LE(SE, 28);

  let offset = HEADER_BYTES;
  metaBuf.copy(out, offset);
  offset += align8(metaBuf.byteLength);

  for (const arr of arrays) {
    const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    out.set(view, offset);
    offset += align8(arr.byteLength);
  }
  for (const strBuf of strBufs) {
    strBuf.copy(out, offset);
    offset += align8(strBuf.byteLength);
  }
  for (const ht of hashTables) offset = writeHashTable(out, offset, ht);
  for (const arr of v2Arrays) {
    const view = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    out.set(view, offset);
    offset += align8(arr.byteLength);
  }
  return out;
}

export function decodeCsrSectionsBuffer(raw) {
  if (!Buffer.isBuffer(raw) || raw.byteLength < HEADER_BYTES) return null;
  const magic = raw.toString('ascii', 0, 8);
  const version = raw.readUInt32LE(8);
  const isV2 = magic === MAGIC && version === FORMAT_VERSION;
  const isV1 = magic === MAGIC_V1 && version === FORMAT_VERSION_V1;
  if (!isV2 && !isV1) return null;

  const buf = (raw.byteOffset & 7) === 0 ? raw : Buffer.from(Uint8Array.from(raw).buffer);
  const metaLen = buf.readUInt32LE(12);
  const N = buf.readUInt32LE(16);
  const S = buf.readUInt32LE(20);
  const E = buf.readUInt32LE(24);
  const SE = buf.readUInt32LE(28);
  let offset = HEADER_BYTES;
  if (offset + metaLen > buf.byteLength) return null;
  const meta = JSON.parse(buf.toString('utf8', offset, offset + metaLen));
  offset += align8(metaLen);

  const take = (TypedArray, count) => {
    const bytes = count * TypedArray.BYTES_PER_ELEMENT;
    const arr = new TypedArray(buf.buffer, buf.byteOffset + offset, count);
    offset += align8(bytes);
    return arr;
  };
  const CC = meta.cochangeCount ?? 0;
  const fileBytes = take(Uint32Array, N);
  const fileLang = take(Uint32Array, N);
  const filePkg = take(Uint32Array, N);
  const hitsHub = take(Float64Array, N);
  const hitsAuth = take(Float64Array, N);
  const hitsBarrel = take(Uint8Array, N);
  const edgeOffsets = take(Uint32Array, N + 1);
  const edgeTargets = take(Uint32Array, E);
  const edgeWeights = take(Float64Array, E);
  const edgeKindIds = take(Uint8Array, E);
  const symOffsets = take(Uint32Array, N + 1);
  const symLines = take(Uint32Array, S);
  const symMeta = take(Uint16Array, S);
  const symEdgeSrcType = take(Uint8Array, SE);
  const symEdgeSrcVal = take(Uint32Array, SE);
  const symEdgeDstType = take(Uint8Array, SE);
  const symEdgeDstVal = take(Uint32Array, SE);
  const symEdgeSrcFile = take(Uint32Array, SE);
  const symEdgeDstFile = take(Uint32Array, SE);
  const symEdgeKindIds = take(Uint8Array, SE);
  const symEdgeOwnerFile = take(Uint32Array, SE);
  const coSrc = take(Uint32Array, CC);
  const coDst = take(Uint32Array, CC);
  const coConf = take(Float64Array, CC);
  const coLift = take(Float64Array, CC);
  const coSupp = take(Uint32Array, CC);
  const coDecayed = take(Float64Array, CC);

  const takeStrBuf = (byteLen) => {
    const sub = buf.subarray(offset, offset + byteLen);
    offset += align8(byteLen);
    return sub;
  };
  const pathsBuf = takeStrBuf(meta.strLens.paths);
  const blobsBuf = takeStrBuf(meta.strLens.blobs);
  const symNamesBuf = takeStrBuf(meta.strLens.symNames);
  const symSigsBuf = takeStrBuf(meta.strLens.symSigs);
  const paths = N ? decoder.decode(pathsBuf).split('\0') : [];
  const blobs = N ? decoder.decode(blobsBuf).split('\0') : [];
  const symNames = S ? decoder.decode(symNamesBuf).split('\0') : [];
  const symSigs = S ? decoder.decode(symSigsBuf).split('\0') : [];

  let v2 = null;
  if (isV2 && meta.v2) {
    let r = readHashTable(buf, offset, meta.v2.symNameHash);
    const symNameHash = r.table;
    r = readHashTable(buf, r.nextOffset, meta.v2.stemHash);
    const stemHash = r.table;
    r = readHashTable(buf, r.nextOffset, meta.v2.suffixHash);
    const suffixHash = r.table;
    offset = r.nextOffset;
    const inOffsets = take(Uint32Array, N + 1);
    const inSources = take(Uint32Array, meta.v2.inEdgeCount ?? 0);
    const symEdgeByFileOffsets = take(Uint32Array, N + 1);
    const symEdgeByFileIds = take(Uint32Array, meta.v2.symEdgeFileRefCount ?? 0);
    const conceptNbrOffsets = take(Uint32Array, N + 1);
    const conceptNbrIds = take(Uint32Array, meta.v2.conceptNbrCount ?? 0);
    const conceptNbrWeights = take(Float64Array, meta.v2.conceptNbrCount ?? 0);
    v2 = {
      symNameHash,
      stemHash,
      suffixHash,
      inOffsets,
      inSources,
      symEdgeByFileOffsets,
      symEdgeByFileIds,
      hasConceptualNeighbors: Boolean(meta.v2.hasConceptualNeighbors),
      conceptNbrOffsets,
      conceptNbrIds,
      conceptNbrWeights,
    };
  }

  return {
    isV2, meta, N, S, E, SE, CC,
    fileBytes, fileLang, filePkg,
    hitsHub, hitsAuth, hitsBarrel,
    edgeOffsets, edgeTargets, edgeWeights, edgeKindIds,
    symOffsets, symLines, symMeta,
    symEdgeSrcType, symEdgeSrcVal, symEdgeDstType, symEdgeDstVal,
    symEdgeSrcFile, symEdgeDstFile, symEdgeKindIds, symEdgeOwnerFile,
    coSrc, coDst, coConf, coLift, coSupp, coDecayed,
    paths, blobs, symNames, symSigs,
    strBufs: [pathsBuf, blobsBuf, symNamesBuf, symSigsBuf],
    v2,
  };
}

export async function writeCsrBuffer(root, buffer) {
  const target = join(root, CSR_FILE);
  // Unique per write, not per process: concurrent builders in one process share
  // process.pid, so a pid-suffixed tmp name collides and the second rename hits
  // ENOENT on the file the first write already moved into place.
  const tmp = `${target}.tmp.${process.pid}.${randomUUID()}`;
  await writeFile(tmp, buffer);
  await rename(tmp, target);
}

export async function readCsrSnapshot(root) {
  let raw;
  try {
    raw = await readFile(join(root, CSR_FILE));
  } catch {
    return null;
  }
  const decoded = decodeCsrSectionsBuffer(raw);
  if (!decoded) return null;
  const { meta } = decoded;
  const csrView = createCsrView(decoded);

  return {
    meta,
    csrView,
    materializeGraph({ includeHits = true } = {}) {
      const graph = {
        embeddings: [],
        stale: false,
        ranges: new Map(),
        nativeLexical: meta.ftsFields === '1',
        csrView,
        bindingCoverage: meta.bindingCoverage,
      };
      Object.defineProperties(graph, {
        files: { enumerable: true, configurable: true, get: () => csrView.filesArray() },
        symbols: { enumerable: true, configurable: true, get: () => csrView.symbolsArray() },
        edges: { enumerable: true, configurable: true, get: () => csrView.edgesArray() },
        cochange: { enumerable: true, configurable: true, get: () => csrView.cochangeArray() },
        symbolGraph: {
          enumerable: true,
          configurable: true,
          get: () => ({
            edges: csrView.symbolEdgesArray(),
            bindingCoverage: meta.bindingCoverage,
            version: meta.bindingVersion,
            unresolved: meta.bindingUnresolved,
            starExports: meta.bindingStarExports,
            error: null,
          }),
        },
        ...(includeHits && meta.hasHits ? {
          hits: { enumerable: true, configurable: true, get: () => csrView.hitsMap() },
        } : {}),
      });
      return graph;
    },
  };
}
