import { randomUUID } from 'node:crypto';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { LOCAL_DIR } from '../state.mjs';
import { cmp, topK } from '../util/sort.mjs';
import { commitIrQuery, isUntangledCommit } from './commit-ir.mjs';
import { readSqliteRows } from './persist.mjs';
import { createStatCache } from './stat-cache.mjs';

export const COMMIT_GRAPH_DDL = `create table if not exists commit_graph(
  commit_idx integer primary key,
  sha text not null,
  age integer not null,
  file_count integer not null,
  files_json text not null,
  edge_weight real not null
)`;

export const COMMIT_CSR_FILE = join(LOCAL_DIR, 'commit-graph.csr');
const MAGIC = 'SIMTCW01';
const HEADER_BYTES = 32;
const AGE_HALF_LIFE = 150;
const SEED_LIMIT = 20;
const DEFAULT_RESTART = 0.3;
const DEFAULT_ITERATIONS = 4;

const align8 = (n) => (n + 7) & ~7;
const round6 = (value) => Math.round(value * 1e6) / 1e6;
const decoder = new TextDecoder();

export function buildCommitGraphRows(commitRecords, { root = null, eligible = null } = {}) {
  const rows = [];
  for (const [age, record] of (commitRecords ?? []).entries()) {
    const unique = [...new Set(record?.paths ?? [])].sort(cmp);
    if (!isUntangledCommit(unique, root)) continue;
    const liveFiles = eligible === null ? unique : unique.filter((path) => eligible.has(path));
    if (!liveFiles.length) continue;
    const edgeWeight = (2 ** (-age / AGE_HALF_LIFE)) / Math.log2(1 + unique.length);
    if (!(edgeWeight > 0)) continue;
    rows.push({
      commitIdx: rows.length,
      sha: record?.sha ?? '',
      age,
      fileCount: unique.length,
      files: liveFiles,
      edgeWeight,
    });
  }
  return rows;
}

export function writeCommitGraph(db, commitGraphRows) {
  db.exec(COMMIT_GRAPH_DDL);
  db.exec('delete from commit_graph');
  const insert = db.prepare(
    'insert into commit_graph(commit_idx, sha, age, file_count, files_json, edge_weight) values (?, ?, ?, ?, ?, ?)',
  );
  for (const row of commitGraphRows ?? []) {
    insert.run(
      row.commitIdx,
      row.sha ?? '',
      row.age ?? 0,
      row.fileCount ?? row.files?.length ?? 1,
      JSON.stringify(row.files ?? []),
      row.edgeWeight ?? 0,
    );
  }
  db.prepare('insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value')
    .run('commit_graph', '1');
}

/** Build typed-array bipartite CSR structures (`commits <-> files`). */
export function buildCommitCsr(graphRows, { build = '' } = {}) {
  const rows = graphRows ?? [];
  const C = rows.length;
  const pathSet = new Set();
  for (const row of rows) {
    for (const file of row.files ?? []) pathSet.add(file);
  }
  const filePaths = [...pathSet].sort(cmp);
  const F = filePaths.length;
  const pathToId = new Map(filePaths.map((p, i) => [p, i]));

  const cOffsets = new Uint32Array(C + 1);
  const fDegrees = new Uint32Array(F);
  const fWeightSums = new Float64Array(F);
  let E = 0;

  for (let c = 0; c < C; c += 1) {
    cOffsets[c] = E;
    const files = rows[c].files ?? [];
    const w = rows[c].edgeWeight ?? 1;
    E += files.length;
    for (const file of files) {
      const fid = pathToId.get(file);
      fDegrees[fid] += 1;
      fWeightSums[fid] += w;
    }
  }
  cOffsets[C] = E;

  const cTargets = new Uint32Array(E);
  const cInvDeg = new Float64Array(C);
  const commitShas = new Array(C);
  const shaToCommit = new Map();
  for (let c = 0; c < C; c += 1) {
    commitShas[c] = rows[c].sha ?? '';
    if (commitShas[c]) shaToCommit.set(commitShas[c], c);
    const files = rows[c].files ?? [];
    cInvDeg[c] = files.length > 0 ? 1 / files.length : 0;
    let pos = cOffsets[c];
    for (const file of files) {
      cTargets[pos] = pathToId.get(file);
      pos += 1;
    }
  }

  const fOffsets = new Uint32Array(F + 1);
  let fPos = 0;
  for (let f = 0; f < F; f += 1) {
    fOffsets[f] = fPos;
    fPos += fDegrees[f];
  }
  fOffsets[F] = fPos;

  const fCursor = new Uint32Array(fOffsets.subarray(0, F));
  const fTargets = new Uint32Array(E);
  const fWeights = new Float64Array(E);
  for (let c = 0; c < C; c += 1) {
    const w = rows[c].edgeWeight ?? 1;
    const start = cOffsets[c];
    const end = cOffsets[c + 1];
    for (let e = start; e < end; e += 1) {
      const f = cTargets[e];
      const slot = fCursor[f];
      fCursor[f] = slot + 1;
      fTargets[slot] = c;
      const denom = fWeightSums[f];
      fWeights[slot] = denom > 0 ? w / denom : 0;
    }
  }

  return {
    build,
    commitCount: C,
    fileCount: F,
    edgeCount: E,
    commitShas,
    filePaths,
    shaToCommit,
    pathToId,
    cOffsets,
    cTargets,
    cInvDeg,
    fOffsets,
    fTargets,
    fWeights,
  };
}

export function encodeCommitCsrBuffer(csr) {
  const metaBuf = Buffer.from(JSON.stringify({ build: csr.build ?? '' }), 'utf8');
  const shaBuf = Buffer.from((csr.commitShas ?? []).join('\0'), 'utf8');
  const pathBuf = Buffer.from((csr.filePaths ?? []).join('\0'), 'utf8');
  const C = csr.commitCount;
  const F = csr.fileCount;
  const E = csr.edgeCount;

  const sizes = [
    align8(metaBuf.byteLength),
    align8((C + 1) * 4),
    align8(E * 4),
    align8(C * 8),
    align8((F + 1) * 4),
    align8(E * 4),
    align8(E * 8),
    align8(shaBuf.byteLength),
    align8(pathBuf.byteLength),
  ];
  const total = HEADER_BYTES + sizes.reduce((a, b) => a + b, 0);
  const out = Buffer.alloc(total);
  out.write(MAGIC, 0, 'ascii');
  out.writeUInt32LE(metaBuf.byteLength, 8);
  out.writeUInt32LE(C, 12);
  out.writeUInt32LE(F, 16);
  out.writeUInt32LE(E, 20);
  out.writeUInt32LE(shaBuf.byteLength, 24);
  out.writeUInt32LE(pathBuf.byteLength, 28);

  let off = HEADER_BYTES;
  metaBuf.copy(out, off);
  off += sizes[0];

  const writeTyped = (src, bytes, aligned) => {
    Buffer.from(src.buffer, src.byteOffset, bytes).copy(out, off);
    off += aligned;
  };
  writeTyped(csr.cOffsets, (C + 1) * 4, sizes[1]);
  writeTyped(csr.cTargets, E * 4, sizes[2]);
  writeTyped(csr.cInvDeg, C * 8, sizes[3]);
  writeTyped(csr.fOffsets, (F + 1) * 4, sizes[4]);
  writeTyped(csr.fTargets, E * 4, sizes[5]);
  writeTyped(csr.fWeights, E * 8, sizes[6]);
  shaBuf.copy(out, off);
  off += sizes[7];
  pathBuf.copy(out, off);
  return out;
}

export function decodeCommitCsrBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.byteLength < HEADER_BYTES) return null;
  if (buf.subarray(0, 8).toString('ascii') !== MAGIC) return null;
  const metaLen = buf.readUInt32LE(8);
  const C = buf.readUInt32LE(12);
  const F = buf.readUInt32LE(16);
  const E = buf.readUInt32LE(20);
  const shaLen = buf.readUInt32LE(24);
  const pathLen = buf.readUInt32LE(28);

  const sizes = [
    align8(metaLen),
    align8((C + 1) * 4),
    align8(E * 4),
    align8(C * 8),
    align8((F + 1) * 4),
    align8(E * 4),
    align8(E * 8),
    align8(shaLen),
    align8(pathLen),
  ];
  const expected = HEADER_BYTES + sizes.reduce((a, b) => a + b, 0);
  if (buf.byteLength < expected) return null;

  let off = HEADER_BYTES;
  const meta = JSON.parse(decoder.decode(buf.subarray(off, off + metaLen)) || '{}');
  off += sizes[0];

  const readU32 = (len, aligned) => {
    const view = new Uint32Array(buf.buffer, buf.byteOffset + off, len);
    off += aligned;
    return view;
  };
  const readF64 = (len, aligned) => {
    const view = new Float64Array(buf.buffer, buf.byteOffset + off, len);
    off += aligned;
    return view;
  };
  const cOffsets = readU32(C + 1, sizes[1]);
  const cTargets = readU32(E, sizes[2]);
  const cInvDeg = readF64(C, sizes[3]);
  const fOffsets = readU32(F + 1, sizes[4]);
  const fTargets = readU32(E, sizes[5]);
  const fWeights = readF64(E, sizes[6]);
  const shaStr = shaLen > 0 ? decoder.decode(buf.subarray(off, off + shaLen)) : '';
  off += sizes[7];
  const pathStr = pathLen > 0 ? decoder.decode(buf.subarray(off, off + pathLen)) : '';

  const commitShas = shaLen > 0 ? shaStr.split('\0') : [];
  const filePaths = pathLen > 0 ? pathStr.split('\0') : [];
  const shaToCommit = new Map();
  for (let c = 0; c < commitShas.length; c += 1) {
    if (commitShas[c]) shaToCommit.set(commitShas[c], c);
  }
  const pathToId = new Map();
  for (let f = 0; f < filePaths.length; f += 1) pathToId.set(filePaths[f], f);

  return {
    build: meta.build ?? '',
    commitCount: C,
    fileCount: F,
    edgeCount: E,
    commitShas,
    filePaths,
    shaToCommit,
    pathToId,
    cOffsets,
    cTargets,
    cInvDeg,
    fOffsets,
    fTargets,
    fWeights,
  };
}

export async function writeCommitCsr(root, buf) {
  const target = join(root, COMMIT_CSR_FILE);
  // Unique per write, not per process: concurrent builders in one process share
  // process.pid, so a pid-suffixed tmp name collides and the second rename hits
  // ENOENT on the file the first write already moved into place.
  const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, buf);
  await rename(tmp, target);
}

const CSR_CACHE = createStatCache();

/** The decoded graph is shared across callers and queries: treat it as read-only. */
export function readCommitCsr(root) {
  return CSR_CACHE.read(join(root, COMMIT_CSR_FILE), decodeCommitCsrBuffer);
}

const DERIVED = new WeakMap();

function derivedWalkArrays(csr) {
  let derived = DERIVED.get(csr);
  if (derived) return derived;
  const { cOffsets, cInvDeg, fOffsets } = csr;
  const C = csr.commitCount;
  const F = csr.fileCount;
  const fDeg = new Uint32Array(F);
  const posDeg = [];
  for (let f = 0; f < F; f += 1) {
    const d = fOffsets[f + 1] - fOffsets[f];
    fDeg[f] = d;
    if (d > 0) posDeg.push(d);
  }
  posDeg.sort((a, b) => a - b);
  const medDeg = posDeg.length
    ? (posDeg.length % 2 === 1 ? posDeg[posDeg.length >>> 1] : (posDeg[(posDeg.length >>> 1) - 1] + posDeg[posDeg.length >>> 1]) * 0.5)
    : 1;
  const dMin = Math.max(2, medDeg * 1.5);
  const fDegDamp = new Float64Array(F);
  for (let f = 0; f < F; f += 1) {
    fDegDamp[f] = (Math.max(dMin, fDeg[f]) / dMin) ** -0.35;
  }
  const cSizeStep = new Float64Array(C);
  for (let c = 0; c < C; c += 1) {
    const mc = cOffsets[c + 1] - cOffsets[c];
    cSizeStep[c] = mc > 0 ? (cInvDeg[c] * (mc ** -0.25)) : 0;
  }
  derived = { fDegDamp, cSizeStep };
  DERIVED.set(csr, derived);
  return derived;
}

/**
 * Backward bipartite random walk with restart (`r = 0.3`, 4 power iterations)
 * over CSR arrays, returning quantised (`1e-6`) file scores and the two commits
 * on the strongest path for `--explain`.
 */
export function runCommitWalk(csr, seeds, {
  restart = DEFAULT_RESTART,
  iterations = DEFAULT_ITERATIONS,
  allowPath = null,
  limit = 80,
} = {}) {
  const C = csr?.commitCount ?? 0;
  const F = csr?.fileCount ?? 0;
  if (C === 0 || F === 0 || !Array.isArray(seeds) || !seeds.length) return [];

  const { cOffsets, cTargets, fOffsets, fTargets, fWeights, commitShas, filePaths, shaToCommit } = csr;
  const { fDegDamp, cSizeStep } = derivedWalkArrays(csr);

  const seedVec = new Float64Array(C);
  let totalSeedMass = 0;
  for (const seed of seeds.slice(0, SEED_LIMIT)) {
    const idx = shaToCommit.get(seed.sha);
    const mass = Number(seed.score);
    if (idx === undefined || !(mass > 0)) continue;
    seedVec[idx] += mass;
    totalSeedMass += mass;
  }
  if (!(totalSeedMass > 0)) return [];

  const invTotal = 1 / totalSeedMass;
  let cProb = new Float64Array(C);
  let cNext = new Float64Array(C);
  const fProb = new Float64Array(F);

  const cBestSeed = new Int32Array(C).fill(-1);
  const cBestMass = new Float64Array(C);
  const fBestCommit = new Int32Array(F).fill(-1);
  const fBestSeed = new Int32Array(F).fill(-1);
  const fBestMass = new Float64Array(F);

  for (let c = 0; c < C; c += 1) {
    if (seedVec[c] > 0) {
      seedVec[c] *= invTotal;
      cProb[c] = seedVec[c];
      cBestSeed[c] = c;
      cBestMass[c] = seedVec[c];
    }
  }

  const keep = 1 - restart;
  for (let iter = 0; iter < iterations; iter += 1) {
    fProb.fill(0);
    fBestCommit.fill(-1);
    fBestSeed.fill(-1);
    fBestMass.fill(0);

    for (let c = 0; c < C; c += 1) {
      const p = cProb[c];
      if (!(p > 0)) continue;
      const step = p * cSizeStep[c];
      if (!(step > 0)) continue;
      const seedIdx = cBestSeed[c] >= 0 ? cBestSeed[c] : c;
      const start = cOffsets[c];
      const end = cOffsets[c + 1];
      for (let e = start; e < end; e += 1) {
        const f = cTargets[e];
        fProb[f] += step;
        if (step > fBestMass[f]) {
          fBestMass[f] = step;
          fBestCommit[f] = c;
          fBestSeed[f] = seedIdx;
        }
      }
    }

    cNext.fill(0);
    cBestMass.fill(0);
    cBestSeed.fill(-1);
    for (let f = 0; f < F; f += 1) {
      const p = fProb[f];
      if (!(p > 0)) continue;
      const start = fOffsets[f];
      const end = fOffsets[f + 1];
      for (let e = start; e < end; e += 1) {
        const c = fTargets[e];
        const step = keep * p * fWeights[e];
        cNext[c] += step;
        if (step > cBestMass[c] && fBestSeed[f] >= 0) {
          cBestMass[c] = step;
          cBestSeed[c] = fBestSeed[f];
        }
      }
    }
    for (let c = 0; c < C; c += 1) {
      const rMass = restart * seedVec[c];
      if (rMass > 0) {
        cNext[c] += rMass;
        if (rMass >= cBestMass[c]) {
          cBestMass[c] = rMass;
          cBestSeed[c] = c;
        }
      }
    }
    const tmp = cProb;
    cProb = cNext;
    cNext = tmp;
  }

  // Final projection C -> F after the 4th power iteration.
  fProb.fill(0);
  fBestCommit.fill(-1);
  fBestSeed.fill(-1);
  fBestMass.fill(0);
  for (let c = 0; c < C; c += 1) {
    const p = cProb[c];
    if (!(p > 0)) continue;
    const step = p * cSizeStep[c];
    if (!(step > 0)) continue;
    const seedIdx = cBestSeed[c] >= 0 ? cBestSeed[c] : c;
    const start = cOffsets[c];
    const end = cOffsets[c + 1];
    for (let e = start; e < end; e += 1) {
      const f = cTargets[e];
      fProb[f] += step;
      if (step > fBestMass[f]) {
        fBestMass[f] = step;
        fBestCommit[f] = c;
        fBestSeed[f] = seedIdx;
      }
    }
  }

  const hits = [];
  for (let f = 0; f < F; f += 1) {
    const score = round6(fProb[f] * fDegDamp[f]);
    if (!(score > 0)) continue;
    const path = filePaths[f];
    if (allowPath && !allowPath(path)) continue;
    const c1 = fBestSeed[f];
    const c2 = fBestCommit[f];
    const commits = [];
    if (c1 >= 0 && commitShas[c1]) commits.push(commitShas[c1]);
    if (c2 >= 0 && c2 !== c1 && commitShas[c2]) commits.push(commitShas[c2]);
    hits.push({
      path,
      score,
      ...(commits.length ? { commits } : {}),
    });
  }
  return topK(hits, limit, (a, b) => b.score - a.score || cmp(a.path, b.path));
}

export async function loadCommitCsr(root, { graphRows = null, expectedBuild = null } = {}) {
  if (Array.isArray(graphRows)) return buildCommitCsr(graphRows);
  const disk = await readCommitCsr(root);
  if (disk && (!expectedBuild || !disk.build || disk.build === expectedBuild)) {
    return disk;
  }
  const { rows, error } = await readSqliteRows(
    root,
    'select commit_idx as commitIdx, sha, age, file_count as fileCount, files_json as filesJson, edge_weight as edgeWeight from commit_graph order by commit_idx',
    [],
    { legacySql: null },
  );
  if (error || !rows.length) return null;
  const parsed = rows.map((row) => ({
    commitIdx: row.commitIdx,
    sha: row.sha,
    age: row.age,
    fileCount: row.fileCount,
    files: JSON.parse(row.filesJson ?? '[]'),
    edgeWeight: row.edgeWeight,
  }));
  return buildCommitCsr(parsed, { build: expectedBuild ?? '' });
}

export async function searchCommitWalk(root, task, {
  seeds = null,
  csr = null,
  expectedBuild = null,
  allowPath = null,
  limit = 80,
} = {}) {
  let seedRows = seeds;
  let loadedCsr = csr;
  if (!seedRows) {
    const match = commitIrQuery(task);
    if (!match) return [];
    const [{ rows: matched, error }, csrRes] = await Promise.all([
      readSqliteRows(
        root,
        `select sha, -bm25(commit_fts, 0, 0, 0, 0, 2.0, 1.0) as score
         from commit_fts
         where commit_fts match ?
         order by score desc, age asc, sha asc
         limit ?`,
        [match, SEED_LIMIT],
      ),
      loadedCsr ? Promise.resolve(loadedCsr) : loadCommitCsr(root, { expectedBuild }),
    ]);
    if (error || !matched.length) return [];
    seedRows = matched;
    loadedCsr = csrRes;
  } else {
    loadedCsr ??= await loadCommitCsr(root, { expectedBuild });
  }
  if (!loadedCsr || !seedRows?.length) return [];
  return runCommitWalk(loadedCsr, seedRows, { allowPath, limit });
}
