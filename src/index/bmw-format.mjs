// Binary format SIMTBMW1 & incremental SIMTBWD1 builder/reader for pread BM25F.
//
// Format SIMTBMW1 (8-byte aligned, little-endian):
//   Header (80 bytes):
//     0..8   magic "SIMTBMW1"
//     8..12  u32 version (1)
//     12..16 u32 numSections (N)
//     16..20 u32 numFiles (F)
//     20..24 u32 numTerms (T)
//     24..28 u32 numFields (10)
//     28..32 u32 blockSize (128)
//     32..36 u32 metaOffset
//     36..40 u32 metaBytes
//     40..44 u32 pathsOffset        (pathOffsets u32[F+1] + utf8 path bytes)
//     44..48 u32 pathsBytes
//     48..52 u32 sectionMetaOffset  (sectionRowId u32[N] + sectionToFile u32[N] + sectionKind u8[N])
//     52..56 u32 docFieldLensOffset (u16[N * 10])
//     56..60 u32 prefixTableOffset  (u32[257] term index boundaries by first UTF-8 byte)
//     60..64 u32 termDictOffset     (u32[T*9] records + utf8 term strings)
//     64..68 u32 termDictBytes
//     68..72 u32 blockMetaOffset    (blockMaxDocId u32[B] + blockMaxTfNorm f32[B] + blockPostingEnd u32[B])
//     72..76 u32 totalBlocks (B)
//     76..80 u32 postingsOffset

import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { LOCAL_DIR } from '../state.mjs';
import { cmp } from '../util/sort.mjs';
import { BM25F_B, BM25F_FIELDS, BM25F_WEIGHTS } from './bm25f.mjs';

export const BMW_INDEX_FILE = join(LOCAL_DIR, 'lexical.bmw');
export const BMW_DELTA_FILE = join(LOCAL_DIR, 'lexical.delta');

export const MAGIC = 'SIMTBMW1';
export const VERSION = 1;
export const HEADER_BYTES = 80;
export const NUM_FIELDS = BM25F_FIELDS.length;
export const BLOCK_SIZE = 128;
export const ALL_FIELDS_MASK = (1 << NUM_FIELDS) - 1;
export const TERM_RECORD_INTS = 9;
export const TERM_RECORD_BYTES = TERM_RECORD_INTS * 4;
export const KIND_ENUM = ['code', 'doc', 'config', 'spec', 'test'];
const KIND_MAP = new Map(KIND_ENUM.map((k, i) => [k, i]));
export const FIELD_B = Float64Array.from(BM25F_FIELDS.map((name) => BM25F_B[name] ?? 0.75));
export const FIELD_W = Float64Array.from(BM25F_WEIGHTS);

const CACHE = new Map();
let tmpSeq = 0;

function align8(n) {
  return (n + 7) & ~7;
}

function writeVarint(out, offset, value) {
  let v = value >>> 0;
  let pos = offset;
  while (v >= 0x80) {
    out[pos++] = (v & 0x7f) | 0x80;
    v >>>= 7;
  }
  out[pos++] = v;
  return pos;
}

async function writeAtomic(file, data) {
  await mkdir(dirname(file), { recursive: true });
  tmpSeq += 1;
  const tmp = `${file}.${process.pid}.${tmpSeq}.tmp`;
  await writeFile(tmp, data);
  await rename(tmp, file);
}

export async function writeBmwSidecar(root, buf) {
  await writeAtomic(join(root, BMW_INDEX_FILE), buf);
}

export async function clearBmwDelta(root) {
  try {
    await unlink(join(root, BMW_DELTA_FILE));
  } catch { /* absent */ }
}

/** Encode FTS section rows into a deterministic SIMTBMW1 buffer. */
export function encodeBmwBuffer(rows, { build = '', tree = '', avgdl = null } = {}) {
  const sortedRows = [...(rows ?? [])].sort((a, b) => {
    const pa = a.ref ?? a.path ?? '';
    const pb = b.ref ?? b.path ?? '';
    return cmp(pa, pb) || (Number(a.rowid ?? 0) - Number(b.rowid ?? 0));
  });

  const numSections = sortedRows.length;
  const filePaths = [];
  const pathToFileId = new Map();
  const sectionRowId = new Uint32Array(numSections);
  const sectionToFile = new Uint32Array(numSections);
  const sectionKind = new Uint8Array(numSections);
  const docFieldLens = new Uint16Array(numSections * NUM_FIELDS);
  const fieldSum = new Float64Array(NUM_FIELDS);
  const termMap = new Map();

  const kindList = [];
  const kindToId = new Map();
  for (let docId = 0; docId < numSections; docId += 1) {
    const row = sortedRows[docId];
    const path = row.ref ?? row.path ?? '';
    let fileId = pathToFileId.get(path);
    if (fileId === undefined) {
      fileId = filePaths.length;
      pathToFileId.set(path, fileId);
      filePaths.push(path);
    }
    const kindStr = row.kind ?? 'code';
    let kindId = kindToId.get(kindStr);
    if (kindId === undefined) {
      kindId = kindList.length;
      kindToId.set(kindStr, kindId);
      kindList.push(kindStr);
    }
    sectionRowId[docId] = Number(row.rowid ?? (docId + 1)) >>> 0;
    sectionToFile[docId] = fileId >>> 0;
    sectionKind[docId] = kindId & 0xff;

    const docTerms = new Map();
    for (let f = 0; f < NUM_FIELDS; f += 1) {
      const raw = row[BM25F_FIELDS[f]];
      if (!raw) continue;
      let len = 0;
      const parts = String(raw).split(' ');
      for (let i = 0; i < parts.length; i += 1) {
        const w = parts[i];
        if (!w) continue;
        len += 1;
        let entry = docTerms.get(w);
        if (!entry) {
          entry = { mask: 0, tfs: new Uint32Array(NUM_FIELDS) };
          docTerms.set(w, entry);
        }
        entry.mask |= 1 << f;
        entry.tfs[f] += 1;
      }
      docFieldLens[docId * NUM_FIELDS + f] = len > 0xffff ? 0xffff : len;
      fieldSum[f] += len;
    }

    for (const [term, info] of docTerms) {
      let postings = termMap.get(term);
      if (!postings) {
        postings = [];
        termMap.set(term, postings);
      }
      postings.push({ docId, fieldMask: info.mask, tfs: info.tfs });
    }
  }

  const effAvgdl = {};
  const avgdlArr = new Float64Array(NUM_FIELDS);
  for (let f = 0; f < NUM_FIELDS; f += 1) {
    const name = BM25F_FIELDS[f];
    const v = avgdl?.[name] ?? (numSections > 0 ? fieldSum[f] / numSections : 1);
    effAvgdl[name] = v > 0 ? v : 1;
    avgdlArr[f] = effAvgdl[name];
  }

  const numFiles = filePaths.length;
  const sortedTerms = [...termMap.keys()].sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  const numTerms = sortedTerms.length;
  const metaBytesBuf = Buffer.from(JSON.stringify({ build, tree, ftsFields: '1', avgdl: effAvgdl, kinds: kindList }), 'utf8');

  const pathBufs = filePaths.map((p) => Buffer.from(p, 'utf8'));
  const pathTotalStrBytes = pathBufs.reduce((s, b) => s + b.length, 0);
  const pathOffsets = new Uint32Array(numFiles + 1);
  const pathBytesBuf = Buffer.allocUnsafe(pathTotalStrBytes);
  let pCursor = 0;
  for (let i = 0; i < numFiles; i += 1) {
    pathOffsets[i] = pCursor;
    pathBufs[i].copy(pathBytesBuf, pCursor);
    pCursor += pathBufs[i].length;
  }
  pathOffsets[numFiles] = pCursor;
  const pathsSectionBytes = pathOffsets.byteLength + pathBytesBuf.length;

  const prefixTable = new Uint32Array(257);
  const termBufs = new Array(numTerms);
  let totalTermStrBytes = 0;
  let totalBlocks = 0;
  let worstPostingsBytes = 0;

  for (let t = 0; t < numTerms; t += 1) {
    const tb = Buffer.from(sortedTerms[t], 'utf8');
    termBufs[t] = tb;
    totalTermStrBytes += tb.length;
    const postings = termMap.get(sortedTerms[t]);
    totalBlocks += Math.ceil(postings.length / BLOCK_SIZE);
    worstPostingsBytes += postings.length * 57;
  }

  let termIdx = 0;
  for (let b = 0; b < 256; b += 1) {
    prefixTable[b] = termIdx;
    while (termIdx < numTerms && (termBufs[termIdx][0] ?? 0) === b) termIdx += 1;
  }
  prefixTable[256] = numTerms;

  const termRecords = new Uint32Array(numTerms * TERM_RECORD_INTS);
  const termStringsBuf = Buffer.allocUnsafe(totalTermStrBytes);
  const blockMaxDocId = new Uint32Array(totalBlocks);
  const blockMaxTfNorm = new Float32Array(totalBlocks);
  const blockPostingEnd = new Uint32Array(totalBlocks);
  const postingsScratch = Buffer.allocUnsafe(Math.max(64, worstPostingsBytes));

  let strPos = 0;
  let blockCursor = 0;
  let postPos = 0;

  for (let t = 0; t < numTerms; t += 1) {
    const tb = termBufs[t];
    const postings = termMap.get(sortedTerms[t]);
    const df = postings.length;
    const nb = Math.ceil(df / BLOCK_SIZE);
    const termPostStart = postPos;
    const termBlockStart = blockCursor;
    let cf = 0;
    let termMaxTf = 0;
    let prevDoc = 0;

    for (let bi = 0; bi < nb; bi += 1) {
      const start = bi * BLOCK_SIZE;
      const end = Math.min(df, start + BLOCK_SIZE);
      let maxTfNorm = 0;
      let maxDoc = 0;

      for (let pi = start; pi < end; pi += 1) {
        const p = postings[pi];
        const docId = p.docId;
        const delta = pi === start ? docId : (docId - prevDoc);
        prevDoc = docId;
        maxDoc = docId;

        postPos = writeVarint(postingsScratch, postPos, delta);
        postingsScratch.writeUInt16LE(p.fieldMask, postPos);
        postPos += 2;

        let tfNorm = 0;
        const lenBase = docId * NUM_FIELDS;
        for (let f = 0; f < NUM_FIELDS; f += 1) {
          if ((p.fieldMask & (1 << f)) === 0) continue;
          const tf = p.tfs[f];
          cf += tf;
          postPos = writeVarint(postingsScratch, postPos, tf);
          const bParam = FIELD_B[f];
          const denom = (1 - bParam) + bParam * (docFieldLens[lenBase + f] / avgdlArr[f]);
          tfNorm += FIELD_W[f] * (tf / denom);
        }
        if (tfNorm > maxTfNorm) maxTfNorm = tfNorm;
      }

      if (maxTfNorm > termMaxTf) termMaxTf = maxTfNorm;
      blockMaxDocId[blockCursor] = maxDoc >>> 0;
      blockMaxTfNorm[blockCursor] = Math.fround(maxTfNorm * 1.000001);
      blockPostingEnd[blockCursor] = (postPos - termPostStart) >>> 0;
      blockCursor += 1;
    }

    const recBase = t * TERM_RECORD_INTS;
    termRecords[recBase + 0] = strPos >>> 0;
    termRecords[recBase + 1] = tb.length >>> 0;
    termRecords[recBase + 2] = df >>> 0;
    termRecords[recBase + 3] = cf >>> 0;
    termRecords[recBase + 4] = termBlockStart >>> 0;
    termRecords[recBase + 5] = nb >>> 0;
    termRecords[recBase + 6] = termPostStart >>> 0;
    termRecords[recBase + 7] = (postPos - termPostStart) >>> 0;
    new DataView(termRecords.buffer, (recBase + 8) * 4, 4).setFloat32(0, Math.fround(termMaxTf * 1.000001), true);

    tb.copy(termStringsBuf, strPos);
    strPos += tb.length;
  }

  const postingsUsed = postingsScratch.subarray(0, postPos);
  const termDictBytes = termRecords.byteLength + termStringsBuf.length;
  const metaOffset = align8(HEADER_BYTES);
  const pathsOffset = align8(metaOffset + metaBytesBuf.length);
  const sectionMetaOffset = align8(pathsOffset + pathsSectionBytes);
  const sectionMetaBytes = sectionRowId.byteLength + sectionToFile.byteLength + sectionKind.byteLength;
  const docFieldLensOffset = align8(sectionMetaOffset + sectionMetaBytes);
  const prefixTableOffset = align8(docFieldLensOffset + docFieldLens.byteLength);
  const termDictOffset = align8(prefixTableOffset + prefixTable.byteLength);
  const blockMetaOffset = align8(termDictOffset + termDictBytes);
  const blockMetaBytes = blockMaxDocId.byteLength + blockMaxTfNorm.byteLength + blockPostingEnd.byteLength;
  const postingsOffset = align8(blockMetaOffset + blockMetaBytes);
  const totalBytes = align8(postingsOffset + postingsUsed.length);

  const out = Buffer.alloc(totalBytes);
  out.write(MAGIC, 0, 8, 'ascii');
  out.writeUInt32LE(VERSION, 8);
  out.writeUInt32LE(numSections, 12);
  out.writeUInt32LE(numFiles, 16);
  out.writeUInt32LE(numTerms, 20);
  out.writeUInt32LE(NUM_FIELDS, 24);
  out.writeUInt32LE(BLOCK_SIZE, 28);
  out.writeUInt32LE(metaOffset, 32);
  out.writeUInt32LE(metaBytesBuf.length, 36);
  out.writeUInt32LE(pathsOffset, 40);
  out.writeUInt32LE(pathsSectionBytes, 44);
  out.writeUInt32LE(sectionMetaOffset, 48);
  out.writeUInt32LE(docFieldLensOffset, 52);
  out.writeUInt32LE(prefixTableOffset, 56);
  out.writeUInt32LE(termDictOffset, 60);
  out.writeUInt32LE(termDictBytes, 64);
  out.writeUInt32LE(blockMetaOffset, 68);
  out.writeUInt32LE(totalBlocks, 72);
  out.writeUInt32LE(postingsOffset, 76);

  metaBytesBuf.copy(out, metaOffset);
  Buffer.from(pathOffsets.buffer, pathOffsets.byteOffset, pathOffsets.byteLength).copy(out, pathsOffset);
  pathBytesBuf.copy(out, pathsOffset + pathOffsets.byteLength);
  Buffer.from(sectionRowId.buffer).copy(out, sectionMetaOffset);
  Buffer.from(sectionToFile.buffer).copy(out, sectionMetaOffset + sectionRowId.byteLength);
  Buffer.from(sectionKind.buffer).copy(out, sectionMetaOffset + sectionRowId.byteLength + sectionToFile.byteLength);
  Buffer.from(docFieldLens.buffer).copy(out, docFieldLensOffset);
  Buffer.from(prefixTable.buffer).copy(out, prefixTableOffset);
  Buffer.from(termRecords.buffer).copy(out, termDictOffset);
  termStringsBuf.copy(out, termDictOffset + termRecords.byteLength);
  Buffer.from(blockMaxDocId.buffer).copy(out, blockMetaOffset);
  Buffer.from(blockMaxTfNorm.buffer).copy(out, blockMetaOffset + blockMaxDocId.byteLength);
  Buffer.from(blockPostingEnd.buffer).copy(out, blockMetaOffset + blockMaxDocId.byteLength + blockMaxTfNorm.byteLength);
  postingsUsed.copy(out, postingsOffset);
  return out;
}

/** Build SIMTBMW1 directly from an open SQLite handle. */
export function buildBmwFromDb(db, { build = '', tree = '', avgdl = null } = {}) {
  const ftsFields = db.prepare("select value from meta where key = 'fts_fields'").get()?.value;
  if (ftsFields !== '1') return null;
  const rows = db.prepare(
    `select f.rowid as rowid, f.kind, substr(n.key, 6) as ref, ${BM25F_FIELDS.join(', ')}
     from fts f join nodes n on n.id = f.node_id`,
  ).all();
  let effectiveAvgdl = avgdl;
  if (!effectiveAvgdl) {
    const rawStats = db.prepare("select value from meta where key = 'fts_field_stats'").get()?.value;
    if (rawStats) {
      try { effectiveAvgdl = JSON.parse(rawStats).avgdl; } catch { /* ignore */ }
    }
  }
  return encodeBmwBuffer(rows, { build, tree, avgdl: effectiveAvgdl });
}

/** Build or append an incremental lexical.delta for <= 64 touched files. */
export function buildBmwDeltaFromDb(db, {
  baseBuild, headBuild, tree, touchedPaths, existingDelta = null,
} = {}) {
  const rawStats = db.prepare("select value from meta where key = 'fts_field_stats'").get()?.value;
  const parsedStats = rawStats ? JSON.parse(rawStats) : { N: 0, avgdl: {} };
  const tombstones = new Set(existingDelta?.tombstonedPaths ?? []);
  for (const p of touchedPaths) tombstones.add(p);
  if (tombstones.size > 256) return null;

  const prevSections = new Map();
  for (const sec of existingDelta?.deltaSections ?? []) {
    if (!touchedPaths.has(sec.ref)) prevSections.set(`${sec.ref}#${sec.rowid}`, sec);
  }
  const touchedArr = [...touchedPaths].sort(cmp);
  let freshRows = [];
  if (touchedArr.length) {
    const hasMap = db.prepare("select 1 as ok from sqlite_master where type = 'table' and name = 'fts_node_map'").get()?.ok === 1
      && db.prepare('select 1 as ok from fts_node_map limit 1').get()?.ok === 1;
    freshRows = hasMap
      ? db.prepare(
        `select f.rowid as rowid, f.kind, substr(n.key, 6) as ref, ${BM25F_FIELDS.join(', ')}
         from nodes n
         join fts_node_map m on m.node_id = n.id
         join fts f on f.rowid = m.fts_rowid
         where n.key in (select 'file:' || value from json_each(?))
         order by ref, f.rowid`,
      ).all(JSON.stringify(touchedArr))
      : db.prepare(
        `select f.rowid as rowid, f.kind, substr(n.key, 6) as ref, ${BM25F_FIELDS.join(', ')}
         from fts f join nodes n on n.id = f.node_id
         where substr(n.key, 6) in (select value from json_each(?))
         order by ref, f.rowid`,
      ).all(JSON.stringify(touchedArr));
  }

  const deltaSections = [...prevSections.values(), ...freshRows];
  const termDf = {};
  const termCf = {};
  const touchedTerms = new Set();
  for (const sec of [...(existingDelta?.deltaSections ?? []), ...freshRows]) {
    for (const f of BM25F_FIELDS) {
      if (!sec[f]) continue;
      for (const w of String(sec[f]).split(' ')) if (w) touchedTerms.add(w);
    }
  }
  const termList = [...touchedTerms];
  if (termList.length) {
    try {
      for (const r of db.prepare(
        'select term, df, cf from term_stats where term in (select value from json_each(?))',
      ).all(JSON.stringify(termList))) {
        termCf[r.term] = r.cf;
      }
    } catch { /* term_stats optional */ }
    const dfStmt = db.prepare('select count(*) as df from fts where fts match ?');
    for (const term of termList) {
      termDf[term] = dfStmt.get(`"${term.replaceAll('"', '""')}"`)?.df ?? 0;
    }
  }

  return Buffer.from(JSON.stringify({
    format: 'SIMTBWD1',
    baseBuild,
    headBuild,
    tree,
    N: parsedStats.N ?? 0,
    avgdl: parsedStats.avgdl ?? {},
    tombstonedPaths: [...tombstones].sort(cmp),
    deltaSections,
    termDf,
    termCf,
  }), 'utf8');
}

function readBmwHeaderMetaSync(root) {
  try {
    const fd = openSync(join(root, BMW_INDEX_FILE), 'r');
    try {
      const hdr = Buffer.allocUnsafe(HEADER_BYTES);
      if (readSync(fd, hdr, 0, HEADER_BYTES, 0) < HEADER_BYTES) return null;
      if (hdr.toString('ascii', 0, 8) !== MAGIC || hdr.readUInt32LE(8) !== VERSION) return null;
      const metaOffset = hdr.readUInt32LE(32);
      const metaBytes = hdr.readUInt32LE(36);
      const metaBuf = Buffer.allocUnsafe(metaBytes);
      if (readSync(fd, metaBuf, 0, metaBytes, metaOffset) < metaBytes) return null;
      return JSON.parse(metaBuf.toString('utf8'));
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function readBmwDeltaSync(root) {
  try {
    const parsed = JSON.parse(readFileSync(join(root, BMW_DELTA_FILE), 'utf8'));
    return parsed?.format === 'SIMTBWD1' ? parsed : null;
  } catch {
    return null;
  }
}

/** Plan full vs delta BMW update inside an open SQLite transaction/handle before close. */
export function prepareBmwSyncFromDb(db, root, {
  cold = false, invalidatedFielded = false, fielded = false,
  expansionRefresh = false, priorBuild = '', build = '', tree = '', touchedPaths = new Set(),
} = {}) {
  if (!fielded) return { kind: 'clear' };
  const existingDelta = !cold ? readBmwDeltaSync(root) : null;
  const bmwMeta = !cold ? readBmwHeaderMetaSync(root) : null;

  if (!cold && !invalidatedFielded && !expansionRefresh && touchedPaths.size > 0 && touchedPaths.size <= 64) {
    let baseBuild = null;
    let deltaSeed = null;
    if (existingDelta && existingDelta.headBuild === priorBuild && bmwMeta?.build === existingDelta.baseBuild) {
      baseBuild = existingDelta.baseBuild;
      deltaSeed = existingDelta;
    } else if (bmwMeta && bmwMeta.build === priorBuild) {
      baseBuild = bmwMeta.build;
    }
    if (baseBuild) {
      const buf = buildBmwDeltaFromDb(db, {
        baseBuild,
        headBuild: build,
        tree,
        touchedPaths,
        existingDelta: deltaSeed,
      });
      if (buf) return { kind: 'delta', buf };
    }
  }

  if (!cold && !invalidatedFielded && touchedPaths.size === 0 && priorBuild === build) {
    const deltaUpToDate = existingDelta && existingDelta.headBuild === build && bmwMeta?.build === existingDelta.baseBuild;
    const baseUpToDate = !existingDelta && bmwMeta && bmwMeta.build === build;
    if (deltaUpToDate || baseUpToDate) return { kind: 'noop' };
  }

  const buf = buildBmwFromDb(db, { build, tree });
  return buf ? { kind: 'full', buf } : { kind: 'clear' };
}

export async function flushBmwSync(root, plan) {
  if (!plan || plan.kind === 'noop') return;
  if (plan.kind === 'clear') {
    await clearBmwDelta(root);
    return;
  }
  if (plan.kind === 'delta') {
    await writeAtomic(join(root, BMW_DELTA_FILE), plan.buf);
    return;
  }
  if (plan.kind === 'full') {
    await writeBmwSidecar(root, plan.buf);
    await clearBmwDelta(root);
  }
}

const toU32 = (buf, off, len) => {
  const abs = buf.byteOffset + off;
  if ((abs & 3) === 0) return new Uint32Array(buf.buffer, abs, len);
  const copy = new Uint8Array(len * 4);
  copy.set(buf.subarray(off, off + len * 4));
  return new Uint32Array(copy.buffer);
};
const toU16 = (buf, off, len) => {
  const abs = buf.byteOffset + off;
  if ((abs & 1) === 0) return new Uint16Array(buf.buffer, abs, len);
  const copy = new Uint8Array(len * 2);
  copy.set(buf.subarray(off, off + len * 2));
  return new Uint16Array(copy.buffer);
};
const toF32 = (buf, off, len) => {
  const abs = buf.byteOffset + off;
  if ((abs & 3) === 0) return new Float32Array(buf.buffer, abs, len);
  const copy = new Uint8Array(len * 4);
  copy.set(buf.subarray(off, off + len * 4));
  return new Float32Array(copy.buffer);
};

export async function openBmwReader(root) {
  const file = join(root, BMW_INDEX_FILE);
  const deltaFile = join(root, BMW_DELTA_FILE);
  let info;
  try {
    info = await stat(file);
  } catch {
    return null;
  }
  let deltaInfo = null;
  try {
    deltaInfo = await stat(deltaFile);
  } catch { /* no delta */ }

  const cached = CACHE.get(file);
  if (cached
    && cached.mtimeMs === info.mtimeMs
    && cached.size === info.size
    && (cached.deltaMtimeMs ?? null) === (deltaInfo?.mtimeMs ?? null)
    && (cached.deltaSize ?? null) === (deltaInfo?.size ?? null)) {
    return cached;
  }

  const fh = await open(file, 'r');
  try {
    const hdrBuf = Buffer.allocUnsafe(HEADER_BYTES);
    await fh.read(hdrBuf, 0, HEADER_BYTES, 0);
    if (hdrBuf.toString('ascii', 0, 8) !== MAGIC || hdrBuf.readUInt32LE(8) !== VERSION) return null;

    const numSections = hdrBuf.readUInt32LE(12);
    const numFiles = hdrBuf.readUInt32LE(16);
    const numTerms = hdrBuf.readUInt32LE(20);
    const metaOffset = hdrBuf.readUInt32LE(32);
    const metaBytes = hdrBuf.readUInt32LE(36);
    const pathsOffset = hdrBuf.readUInt32LE(40);
    const pathsBytes = hdrBuf.readUInt32LE(44);
    const sectionMetaOffset = hdrBuf.readUInt32LE(48);
    const docFieldLensOffset = hdrBuf.readUInt32LE(52);
    const prefixTableOffset = hdrBuf.readUInt32LE(56);
    const termDictOffset = hdrBuf.readUInt32LE(60);
    const termDictBytes = hdrBuf.readUInt32LE(64);
    const blockMetaOffset = hdrBuf.readUInt32LE(68);
    const totalBlocks = hdrBuf.readUInt32LE(72);
    const postingsOffset = hdrBuf.readUInt32LE(76);

    const dirSpan = blockMetaOffset + totalBlocks * 12 - metaOffset;
    const dirBuf = Buffer.alloc(dirSpan);
    await fh.read(dirBuf, 0, dirSpan, metaOffset);

    const rel = (off) => off - metaOffset;
    const meta = JSON.parse(dirBuf.toString('utf8', rel(metaOffset), rel(metaOffset) + metaBytes));
    const pathOffsets = toU32(dirBuf, rel(pathsOffset), numFiles + 1);
    const pathStringsBuf = dirBuf.subarray(rel(pathsOffset) + (numFiles + 1) * 4, rel(pathsOffset) + pathsBytes);
    const pathList = new Array(numFiles);
    for (let i = 0; i < numFiles; i += 1) {
      pathList[i] = pathStringsBuf.toString('utf8', pathOffsets[i], pathOffsets[i + 1]);
    }

    const sMetaRel = rel(sectionMetaOffset);
    const sectionRowId = toU32(dirBuf, sMetaRel, numSections);
    const sectionToFile = toU32(dirBuf, sMetaRel + numSections * 4, numSections);
    const sectionKind = new Uint8Array(dirBuf.buffer, dirBuf.byteOffset + sMetaRel + numSections * 8, numSections);
    const docFieldLens = toU16(dirBuf, rel(docFieldLensOffset), numSections * NUM_FIELDS);
    const prefixTable = toU32(dirBuf, rel(prefixTableOffset), 257);

    const tdRel = rel(termDictOffset);
    const termRecords = toU32(dirBuf, tdRel, numTerms * TERM_RECORD_INTS);
    const termStringsBuf = dirBuf.subarray(tdRel + numTerms * TERM_RECORD_BYTES, tdRel + termDictBytes);

    const bmRel = rel(blockMetaOffset);
    const blockMaxDocId = toU32(dirBuf, bmRel, totalBlocks);
    const blockMaxTfNorm = toF32(dirBuf, bmRel + totalBlocks * 4, totalBlocks);
    const blockPostingEnd = toU32(dirBuf, bmRel + totalBlocks * 8, totalBlocks);

    let delta = null;
    if (deltaInfo) {
      try {
        const parsedDelta = JSON.parse(await readFile(deltaFile, 'utf8'));
        if (parsedDelta?.format === 'SIMTBWD1' && parsedDelta.baseBuild === meta.build) delta = parsedDelta;
      } catch { /* ignore */ }
    }

    const reader = {
      file,
      mtimeMs: info.mtimeMs,
      size: info.size,
      deltaMtimeMs: deltaInfo?.mtimeMs ?? null,
      deltaSize: deltaInfo?.size ?? null,
      numSections,
      numFiles,
      numTerms,
      meta,
      pathList,
      sectionRowId,
      sectionToFile,
      sectionKind,
      docFieldLens,
      prefixTable,
      termRecords,
      termStringsBuf,
      blockMaxDocId,
      blockMaxTfNorm,
      blockPostingEnd,
      postingsOffset,
      delta,
    };

    if (CACHE.size >= 4) CACHE.delete(CACHE.keys().next().value);
    CACHE.set(file, reader);
    return reader;
  } finally {
    await fh.close();
  }
}

export function lookupTerm(reader, term) {
  const tb = Buffer.from(term, 'utf8');
  if (tb.length === 0) return null;
  const first = tb[0];
  let lo = reader.prefixTable[first];
  let hi = reader.prefixTable[first + 1] - 1;
  const { termRecords, termStringsBuf } = reader;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const recBase = mid * TERM_RECORD_INTS;
    const sOff = termRecords[recBase];
    const sLen = termRecords[recBase + 1];
    const cmpRes = Buffer.compare(tb, termStringsBuf.subarray(sOff, sOff + sLen));
    if (cmpRes === 0) {
      return {
        term,
        df: termRecords[recBase + 2],
        cf: termRecords[recBase + 3],
        blockStart: termRecords[recBase + 4],
        numBlocks: termRecords[recBase + 5],
        postingsOffset: termRecords[recBase + 6],
        postingsBytes: termRecords[recBase + 7],
        maxTfNorm: new DataView(termRecords.buffer, termRecords.byteOffset + (recBase + 8) * 4, 4).getFloat32(0, true),
      };
    }
    if (cmpRes < 0) hi = mid - 1;
    else lo = mid + 1;
  }
  return null;
}
