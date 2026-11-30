// Incremental `hyper.csr` updater for small commits (< 25 new commits).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { cmp } from '../util/sort.mjs';
import { isUntangledCommit } from './commit-ir.mjs';
import {
  buildHyperGraphFromDb,
  decodeHyperCsrBuffer,
  encodeHyperCsrBuffer,
  HYPER_CSR_FILE,
} from './hyper-csr.mjs';

const AGE_HALF_LIFE = 150;
const MIN_COMMIT_FILES = 2;
const MAX_COMMIT_FILES = 25;
const DOC_LINK_WEIGHT = 0.55;
const SYM_EDGE_WEIGHT = 0.60;
const ALPHA_DEG = 0.65;
const OUT_DEG_EXP = 0.35;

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
 * Incrementally append up to 24 new commits to `hyper.csr` when file set,
 * symbols, edges, and doc/grammar links are unchanged; otherwise fall back
 * cleanly to `buildHyperGraphFromDb`.
 */
export function patchOrBuildHyperCsrFromDb(db, root, {
  cold = false,
  priorBuild = '',
  commitRecords = null,
  changedPaths = [],
  removedPaths = [],
  symbolsChanged = true,
  edgesChanged = true,
  symEdgesChanged = false,
  docLinksChanged = true,
  cochangeRefreshed = false,
  build = '',
} = {}) {
  let prior = null;
  if (!cold && root) {
    try {
      const buf = readFileSync(join(root, HYPER_CSR_FILE));
      const decoded = decodeHyperCsrBuffer(buf);
      if (decoded && (!priorBuild || decoded.build === priorBuild)) prior = decoded;
    } catch {
      prior = null;
    }
  }

  let records = commitRecords;
  if (!Array.isArray(records)) {
    const raw = db.prepare("select value from meta where key = 'commit_ir_records'").get()?.value;
    if (raw) {
      try { records = JSON.parse(raw); } catch { records = []; }
    } else {
      records = [];
    }
  }

  const fallback = () => encodeHyperCsrBuffer(
    buildHyperGraphFromDb(db, { commitRecords: records, root, build }),
  );

  if (!prior || removedPaths.length > 0 || edgesChanged || symEdgesChanged || docLinksChanged) {
    return fallback();
  }
  if (changedPaths.length > 64 || !changedPaths.every((p) => prior.pathToId.has(p))) {
    return fallback();
  }
  if (symbolsChanged && changedPaths.length > 0) {
    const changedSet = new Set(changedPaths);
    const touchedByHunk = records.some((r) => {
      const hunks = r?.hunks;
      if (!Array.isArray(hunks) || !hunks.length) return false;
      if (!hunks.some((h) => changedSet.has(h?.path))) return false;
      const unique = [...new Set(r?.paths ?? [])];
      if (!isUntangledCommit(unique, root)) return false;
      let liveCount = 0;
      for (const p of unique) if (prior.pathToId.has(p)) liveCount += 1;
      return liveCount >= MIN_COMMIT_FILES && liveCount <= MAX_COMMIT_FILES;
    });
    if (touchedByHunk) return fallback();
    const hasAstEdge = db.prepare(
      `select 1 as ok from edges e join sources s on s.id = e.owner_source_id
       where s.kind = 'blob' and e.kind in ('import', 'call')
         and (s.path in (select value from json_each(?)) or e.dst_key in (select value from json_each(?)))
       limit 1`,
    ).get(JSON.stringify(changedPaths), JSON.stringify(changedPaths));
    if (hasAstEdge?.ok === 1) return fallback();
  }

  const headNow = records.length ? (records[0]?.sha ?? '') : '';
  let k = 0;
  if (prior.headSha) {
    k = records.findIndex((r) => r?.sha && r.sha === prior.headSha);
    if (k < 0 || k >= 25) return fallback();
  } else if (records.length > 0) {
    return fallback();
  }

  // When no new commits landed and grammar/topology didn't move, only stamp `build`.
  if (k === 0 && !cochangeRefreshed) {
    return encodeHyperCsrBuffer({ ...prior, build, headSha: headNow });
  }

  // If grammar edges exist and commit weights shifted, rebuild cleanly so unnormalized grammar degrees stay exact.
  if (k > 0 && prior.commitCount > 0 && prior.egCount > 0) return fallback();

  const newValid = [];
  for (let age = 0; age < k; age += 1) {
    const rec = records[age];
    const unique = [...new Set(rec?.paths ?? [])].sort(cmp);
    if (!isUntangledCommit(unique, root)) continue;
    const liveIds = [];
    for (const p of unique) {
      const fid = prior.pathToId.get(p);
      if (fid !== undefined) liveIds.push(fid);
    }
    if (liveIds.length < MIN_COMMIT_FILES || liveIds.length > MAX_COMMIT_FILES) continue;
    if (Array.isArray(rec?.hunks) && rec.hunks.length > 0) return fallback();
    const w = (2 ** (-age / AGE_HALF_LIFE)) * (liveIds.length ** -1.5);
    if (!(w > 0)) continue;
    newValid.push({
      sha: rec?.sha ?? '',
      historyIndex: Number.isInteger(rec?.historyIndex) ? rec.historyIndex : age,
      weight: w,
      fileIds: liveIds,
    });
  }

  // Fast exit when new commits are all single-file / tangled and no old commit expired.
  const maxAllowedIdx = records.length;
  const anyExpired = prior.commitCount > 0
    && (prior.cHistoryIdxs[prior.commitCount - 1] + k) >= maxAllowedIdx;
  if (newValid.length === 0 && !anyExpired && (prior.commitCount === 0 || k === 0)) {
    return encodeHyperCsrBuffer({ ...prior, build, headSha: headNow });
  }
  if (anyExpired && prior.esCount > 0) return fallback();

  const F = prior.fileCount;
  const keptOldCount = (() => {
    let n = 0;
    for (let c = 0; c < prior.commitCount; c += 1) {
      if (prior.cHistoryIdxs[c] + k < maxAllowedIdx) n += 1;
    }
    return n;
  })();
  if (keptOldCount !== prior.commitCount && prior.esCount > 0) return fallback();

  const C = newValid.length + keptOldCount;
  let EC = 0;
  for (const nv of newValid) EC += nv.fileIds.length;
  for (let c = 0; c < keptOldCount; c += 1) EC += prior.cOffsets[c + 1] - prior.cOffsets[c];

  const cOffsets = new Uint32Array(C + 1);
  const cTargets = new Uint32Array(EC);
  const cWeights = new Float64Array(C);
  const cHistoryIdxs = new Uint32Array(C);
  const commitShas = new Array(C);
  const fCommitCounts = new Uint32Array(F);
  const fCommitWeightSums = new Float64Array(F);

  let ecPos = 0;
  for (let i = 0; i < newValid.length; i += 1) {
    const nv = newValid[i];
    cOffsets[i] = ecPos;
    cWeights[i] = nv.weight;
    cHistoryIdxs[i] = nv.historyIndex;
    commitShas[i] = nv.sha;
    for (const fid of nv.fileIds) {
      cTargets[ecPos++] = fid;
      fCommitCounts[fid] += 1;
      fCommitWeightSums[fid] += nv.weight;
    }
  }
  const scale = 2 ** (-k / AGE_HALF_LIFE);
  for (let c = 0; c < keptOldCount; c += 1) {
    const nc = newValid.length + c;
    const w = prior.cWeights[c] * scale;
    cOffsets[nc] = ecPos;
    cWeights[nc] = w;
    cHistoryIdxs[nc] = prior.cHistoryIdxs[c] + k;
    commitShas[nc] = prior.commitShas[c];
    for (let e = prior.cOffsets[c]; e < prior.cOffsets[c + 1]; e += 1) {
      const fid = prior.cTargets[e];
      cTargets[ecPos++] = fid;
      fCommitCounts[fid] += 1;
      fCommitWeightSums[fid] += w;
    }
  }
  cOffsets[C] = ecPos;

  const rawDeg = new Float64Array(F);
  for (let f = 0; f < F; f += 1) {
    const docDeg = (prior.docOffsets[f + 1] - prior.docOffsets[f]) * DOC_LINK_WEIGHT;
    const symDeg = (prior.fSymOffsets[f + 1] - prior.fSymOffsets[f]) * SYM_EDGE_WEIGHT;
    rawDeg[f] = fCommitWeightSums[f] + docDeg + symDeg;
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

  const cNormDenom = new Float64Array(C);
  for (let c = 0; c < C; c += 1) {
    let denom = 0;
    for (let e = cOffsets[c]; e < cOffsets[c + 1]; e += 1) denom += fDegPowAlpha[cTargets[e]];
    cNormDenom[c] = denom;
  }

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
  const cSymTargets = new Uint32Array(prior.esCount);
  let csPos = 0;
  for (let i = 0; i < newValid.length; i += 1) cSymOffsets[i] = 0;
  for (let c = 0; c < keptOldCount; c += 1) {
    const nc = newValid.length + c;
    cSymOffsets[nc] = csPos;
    const s = prior.cSymOffsets[c];
    const e = prior.cSymOffsets[c + 1];
    if (e > s) {
      cSymTargets.set(prior.cSymTargets.subarray(s, e), csPos);
      csPos += e - s;
    }
  }
  cSymOffsets[C] = csPos;

  const symCommitTargets = new Uint32Array(prior.symCommitTargets.length);
  for (let i = 0; i < symCommitTargets.length; i += 1) {
    symCommitTargets[i] = prior.symCommitTargets[i] + newValid.length;
  }

  return encodeHyperCsrBuffer({
    ...prior,
    build,
    headSha: headNow,
    multiFileCommits: C,
    commitCount: C,
    ecCount: EC,
    commitShas,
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
    symCommitTargets,
  });
}
