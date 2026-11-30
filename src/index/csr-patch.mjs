// Incremental `graph.csr` v2 patcher for small commits (ADR-272).
//
// Avoids rescanning 50k symbols, edges, path hash tables, and `file_terms`
// conceptual neighbors on small incremental commits while preserving exact
// v2 binary compatibility with `buildCsrBufferFromDb`.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  buildCsrBufferFromDb,
  CSR_FILE,
  decodeCsrSectionsBuffer,
  encodeCsrBufferFromParts,
  encodeJoinedStrings,
} from './csr-snapshot.mjs';
import { buildEntityHashTables, patchConceptNeighborsFromDb } from './csr-v2-sections.mjs';

function hashSpecFromTable(ht) {
  return {
    K: ht.K,
    cap: ht.cap,
    postCount: ht.postCount,
    strBytes: ht.keysBuf.byteLength,
  };
}

/**
 * Patch `graph.csr` v2 incrementally from `db` and prior on-disk `graph.csr`.
 * Falls back to `buildCsrBufferFromDb` (reusing `priorConcepts` when valid) if
 * topology, symbols, or membership changed.
 */
export function patchOrBuildCsrFromDb(db, root, {
  cold = false,
  priorBuild = '',
  changedPaths = [],
  removedPaths = [],
  edgeOwners = [],
  hitsChanged = true,
  symbolsChanged = true,
  edgesChanged = true,
  symEdgesChanged = true,
  cochangeChanged = true,
} = {}) {
  let prior = null;
  if (!cold && root) {
    try {
      const raw = readFileSync(join(root, CSR_FILE));
      const decoded = decodeCsrSectionsBuffer(raw);
      if (decoded?.isV2 && decoded.v2 && (!priorBuild || decoded.meta.build === priorBuild)) {
        prior = decoded;
      }
    } catch {
      prior = null;
    }
  }

  if (!prior || (changedPaths.length + removedPaths.length) > 64) {
    return buildCsrBufferFromDb(db);
  }

  const priorPathSet = new Set(prior.paths);
  const allExisting = removedPaths.length === 0 && changedPaths.every((p) => priorPathSet.has(p));

  const priorConcepts = prior.v2.hasConceptualNeighbors
    ? {
      oldPaths: prior.paths,
      oldOffsets: prior.v2.conceptNbrOffsets,
      oldIds: prior.v2.conceptNbrIds,
      oldWeights: prior.v2.conceptNbrWeights,
      changedPaths,
      removedPaths,
    }
    : null;

  const priorPathTables = allExisting
    ? {
      N: prior.N,
      pathsBuf: prior.strBufs[0],
      stemHash: prior.v2.stemHash,
      suffixHash: prior.v2.suffixHash,
    }
    : null;

  const priorHits = !hitsChanged && allExisting
    ? {
      N: prior.N,
      hitsHub: prior.hitsHub,
      hitsAuth: prior.hitsAuth,
      hitsBarrel: prior.hitsBarrel,
      hasHits: Boolean(prior.meta?.hasHits),
    }
    : null;

  const canPatchSymbols = !symbolsChanged
    || (allExisting && edgeOwners.length === 0 && !hitsChanged && !edgesChanged && !symEdgesChanged && prior.SE === 0);

  if (!allExisting || edgeOwners.length > 0 || hitsChanged || edgesChanged || symEdgesChanged || !canPatchSymbols) {
    return buildCsrBufferFromDb(db, { priorConcepts, priorPathTables, priorHits });
  }

  const metaRows = db.prepare(
    "select key, value from meta where key in ('tree','build','fts_fields','git_index_stat','binding_version','binding_coverage','binding_unresolved','binding_star_exports','generated_regions_json')",
  ).all();
  const metaMap = new Map(metaRows.map((r) => [r.key, r.value]));

  const N = prior.N;
  const pathToId = new Map();
  for (let i = 0; i < N; i += 1) pathToId.set(prior.paths[i], i);

  const fileBytes = Uint32Array.from(prior.fileBytes);
  const fileLang = Uint32Array.from(prior.fileLang);
  const filePkg = Uint32Array.from(prior.filePkg);
  const blobs = [...prior.blobs];
  const langs = [...(prior.meta.langs ?? [])];
  const langIdx = new Map(langs.map((v, i) => [v, i]));
  const pkgs = [...(prior.meta.pkgs ?? [])];
  const pkgIdx = new Map(pkgs.map((v, i) => [v, i]));
  const intern = (list, map, val) => {
    const s = val ?? '';
    let id = map.get(s);
    if (id === undefined) {
      id = list.length;
      list.push(s);
      map.set(s, id);
    }
    return id;
  };

  const changedRows = changedPaths.length
    ? db.prepare(
      `select s.path, s.revision as blob, s.lang, s.bytes,
         json_extract(s.props, '$.pkg') as pkg,
         json_extract(s.props, '$.decision') as decision
       from sources s where s.kind = 'blob' and s.path in (select value from json_each(?))`,
    ).all(JSON.stringify(changedPaths))
    : [];

  const decisionsMap = new Map(prior.meta.decisions ?? []);
  for (const row of changedRows) {
    const fid = pathToId.get(row.path);
    if (fid === undefined) return buildCsrBufferFromDb(db, { priorConcepts });
    blobs[fid] = row.blob ?? '';
    fileBytes[fid] = Number(row.bytes ?? 0) >>> 0;
    fileLang[fid] = intern(langs, langIdx, row.lang ?? '');
    filePkg[fid] = intern(pkgs, pkgIdx, row.pkg ?? '');
    if (row.decision) decisionsMap.set(fid, row.decision);
    else decisionsMap.delete(fid);
  }
  const decisions = [...decisionsMap.entries()].sort((a, b) => a[0] - b[0]);

  const patchedConcepts = priorConcepts ? patchConceptNeighborsFromDb(db, N, pathToId, priorConcepts) : null;
  if (priorConcepts && !patchedConcepts) return buildCsrBufferFromDb(db, { priorPathTables, priorHits });

  let S = prior.S;
  let symOffsets = prior.symOffsets;
  let symLines = prior.symLines;
  let symMeta = prior.symMeta;
  let symNamesBuf = prior.strBufs[2];
  let symSigsBuf = prior.strBufs[3];
  let symNameHash = prior.v2.symNameHash;
  const symKinds = [...(prior.meta.symKinds ?? [])];
  const symKindIdx = new Map(symKinds.map((v, i) => [v, i]));

  if (symbolsChanged && changedPaths.length > 0) {
    const changedFids = [];
    for (const p of changedPaths) {
      const fid = pathToId.get(p);
      if (fid !== undefined) changedFids.push(fid);
    }
    changedFids.sort((a, b) => a - b);
    const hasPlainPrior = changedFids.some((fid) => prior.edgeOffsets[fid] !== prior.edgeOffsets[fid + 1]);
    const hasPlainNow = Boolean(db.prepare(
      `select 1 from sources s cross join edges e on e.owner_source_id = s.id
       where s.kind = 'blob' and s.path in (select value from json_each(?))
         and coalesce(e.props, '') = '' limit 1`,
    ).get(JSON.stringify(changedPaths)));
    if (hasPlainPrior || hasPlainNow) {
      return buildCsrBufferFromDb(db, { priorConcepts, priorPathTables, priorHits });
    }
    const symRows = db.prepare(
      `select s.path as path, n.name as name, json_extract(n.props, '$.kind') as kind,
         n.line as line, json_extract(n.props, '$.sig') as sig,
         json_extract(n.props, '$.exported') as exported
       from sources s cross join nodes n on n.source_id = s.id
       where s.kind = 'blob' and s.path in (select value from json_each(?)) and n.kind = 'symbol'
       order by s.path, n.line, n.name, n.kind`,
    ).all(JSON.stringify(changedPaths));
    const newSymsByFid = new Map();
    for (const row of symRows) {
      const fid = pathToId.get(row.path);
      if (fid === undefined) continue;
      let arr = newSymsByFid.get(fid);
      if (!arr) { arr = []; newSymsByFid.set(fid, arr); }
      arr.push(row);
    }
    let delta = 0;
    for (const fid of changedFids) {
      delta += (newSymsByFid.get(fid)?.length ?? 0) - (prior.symOffsets[fid + 1] - prior.symOffsets[fid]);
    }
    S = prior.S + delta;
    symOffsets = new Uint32Array(N + 1);
    symLines = new Uint32Array(S);
    symMeta = new Uint16Array(S);
    const symNames = new Array(S);
    const symSigs = new Array(S);
    let cursorFile = 0;
    let cursorOut = 0;
    const copyRun = (fromFile, toFile) => {
      if (fromFile >= toFile) return;
      const oldStart = prior.symOffsets[fromFile];
      const oldEnd = prior.symOffsets[toFile];
      const shift = cursorOut - oldStart;
      for (let f = fromFile; f < toFile; f += 1) symOffsets[f] = prior.symOffsets[f] + shift;
      if (oldEnd > oldStart) {
        symLines.set(prior.symLines.subarray(oldStart, oldEnd), cursorOut);
        symMeta.set(prior.symMeta.subarray(oldStart, oldEnd), cursorOut);
        for (let k = oldStart; k < oldEnd; k += 1) {
          symNames[cursorOut] = prior.symNames[k];
          symSigs[cursorOut] = prior.symSigs[k];
          cursorOut += 1;
        }
      }
    };
    for (const fid of changedFids) {
      copyRun(cursorFile, fid);
      symOffsets[fid] = cursorOut;
      const rows = newSymsByFid.get(fid) ?? [];
      for (const row of rows) {
        symLines[cursorOut] = Number(row.line ?? 0) >>> 0;
        const kindId = intern(symKinds, symKindIdx, row.kind ?? 'symbol');
        symMeta[cursorOut] = (row.exported ? 0x8000 : 0) | (kindId & 0x7fff);
        symNames[cursorOut] = row.name ?? '';
        symSigs[cursorOut] = row.sig ?? '';
        cursorOut += 1;
      }
      cursorFile = fid + 1;
    }
    copyRun(cursorFile, N);
    symOffsets[N] = S;
    symNamesBuf = encodeJoinedStrings(symNames);
    symSigsBuf = encodeJoinedStrings(symSigs);
    symNameHash = buildEntityHashTables(prior.paths, symNames, symOffsets, { skipPathTables: true }).symNameHash;
  }

  let coSrc = prior.coSrc;
  let coDst = prior.coDst;
  let coConf = prior.coConf;
  let coLift = prior.coLift;
  let coSupp = prior.coSupp;
  let coDecayed = prior.coDecayed;
  let cochangeCount = prior.meta.cochangeCount ?? prior.coSrc.length;
  if (cochangeChanged) {
    const coRows = db.prepare(
      `select src_path as src, dst_path as dst, confidence, lift, support, decayed_weight as decayedWeight
       from cochange order by src_path, confidence desc, lift desc, support desc, dst_path`,
    ).all().filter((r) => pathToId.has(r.src) && pathToId.has(r.dst));
    const CC = coRows.length;
    coSrc = new Uint32Array(CC);
    coDst = new Uint32Array(CC);
    coConf = new Float64Array(CC);
    coLift = new Float64Array(CC);
    coSupp = new Uint32Array(CC);
    coDecayed = new Float64Array(CC);
    for (let i = 0; i < CC; i += 1) {
      const r = coRows[i];
      coSrc[i] = pathToId.get(r.src);
      coDst[i] = pathToId.get(r.dst);
      coConf[i] = Number(r.confidence ?? 0);
      coLift[i] = Number(r.lift ?? 0);
      coSupp[i] = Number(r.support ?? 0) >>> 0;
      coDecayed[i] = Number(r.decayedWeight ?? 0);
    }
    cochangeCount = CC;
  }

  const conceptNbrOffsets = patchedConcepts ? patchedConcepts.conceptNbrOffsets : prior.v2.conceptNbrOffsets;
  const conceptNbrIds = patchedConcepts ? patchedConcepts.conceptNbrIds : prior.v2.conceptNbrIds;
  const conceptNbrWeights = patchedConcepts ? patchedConcepts.conceptNbrWeights : prior.v2.conceptNbrWeights;
  const hasConceptualNeighbors = patchedConcepts ? patchedConcepts.hasConceptualNeighbors : prior.v2.hasConceptualNeighbors;

  const blobsBuf = encodeJoinedStrings(blobs);
  const strBufs = [prior.strBufs[0], blobsBuf, symNamesBuf, symSigsBuf];
  const meta = {
    ...prior.meta,
    build: metaMap.get('build') ?? '',
    tree: metaMap.get('tree') ?? '',
    gitIndexStat: metaMap.get('git_index_stat') ?? null,
    ftsFields: metaMap.get('fts_fields') ?? '0',
    bindingVersion: metaMap.has('binding_version') ? Number(metaMap.get('binding_version')) : prior.meta.bindingVersion,
    bindingCoverage: metaMap.has('binding_coverage') ? JSON.parse(metaMap.get('binding_coverage')) : prior.meta.bindingCoverage,
    bindingUnresolved: metaMap.has('binding_unresolved') ? JSON.parse(metaMap.get('binding_unresolved')) : prior.meta.bindingUnresolved,
    bindingStarExports: metaMap.has('binding_star_exports') ? JSON.parse(metaMap.get('binding_star_exports')) : prior.meta.bindingStarExports,
    generatedRegions: metaMap.has('generated_regions_json') ? JSON.parse(metaMap.get('generated_regions_json')) : null,
    langs,
    pkgs,
    symKinds,
    decisions,
    cochangeCount,
    strLens: {
      paths: strBufs[0].byteLength,
      blobs: strBufs[1].byteLength,
      symNames: strBufs[2].byteLength,
      symSigs: strBufs[3].byteLength,
    },
    v2: {
      symNameHash: hashSpecFromTable(symNameHash),
      stemHash: hashSpecFromTable(prior.v2.stemHash),
      suffixHash: hashSpecFromTable(prior.v2.suffixHash),
      inEdgeCount: prior.v2.inSources.length,
      symEdgeFileRefCount: prior.v2.symEdgeByFileIds.length,
      hasConceptualNeighbors,
      conceptNbrCount: conceptNbrIds.length,
    },
  };

  const arrays = [
    fileBytes, fileLang, filePkg,
    prior.hitsHub, prior.hitsAuth, prior.hitsBarrel,
    prior.edgeOffsets, prior.edgeTargets, prior.edgeWeights, prior.edgeKindIds,
    symOffsets, symLines, symMeta,
    prior.symEdgeSrcType, prior.symEdgeSrcVal, prior.symEdgeDstType, prior.symEdgeDstVal,
    prior.symEdgeSrcFile, prior.symEdgeDstFile, prior.symEdgeKindIds, prior.symEdgeOwnerFile,
    coSrc, coDst, coConf, coLift, coSupp, coDecayed,
  ];
  const v2Arrays = [
    prior.v2.inOffsets, prior.v2.inSources,
    prior.v2.symEdgeByFileOffsets, prior.v2.symEdgeByFileIds,
    conceptNbrOffsets, conceptNbrIds, conceptNbrWeights,
  ];
  return encodeCsrBufferFromParts({
    meta,
    N: prior.N,
    S,
    E: prior.E,
    SE: prior.SE,
    arrays,
    strBufs,
    hashTables: [symNameHash, prior.v2.stemHash, prior.v2.suffixHash],
    v2Arrays,
  });
}
