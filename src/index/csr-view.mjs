// Lazy typed-array view over a decoded CSR graph snapshot (ADR-272).

import { foldIdentifierText } from '../text/identifiers.mjs';
import { cmp } from '../util/sort.mjs';
import { symbolKey, symbolNodePaths } from './bind.mjs';
import { lookupHashTable } from './csr-v2-sections.mjs';
import { directionalGraph } from './directional.mjs';
import { buildLinks, pageRank, segments, stemOf, termsOf } from './map.mjs';

const NULL_U32 = 0xffffffff;
const entityKey = (value) => foldIdentifierText(value).toLowerCase();

class CsrFileView {
  #ctx;
  #id;
  constructor(ctx, id, path) {
    this.#ctx = ctx;
    this.#id = id;
    this.path = path;
  }
  get lang() { return this.#ctx.langs[this.#ctx.fileLang[this.#id]] ?? ''; }
  get blob() { return this.#ctx.blobs[this.#id]; }
  get bytes() { return this.#ctx.fileBytes[this.#id]; }
  get pkg() { return this.#ctx.pkgs[this.#ctx.filePkg[this.#id]] ?? ''; }
  get decision() { return this.#ctx.decisionById.get(this.#id) ?? null; }
  get provenance() { return 'committed'; }
  get revision() { return `staged:${this.#ctx.blobs[this.#id]}`; }
}

export function createCsrView({
  meta, N, S, E, SE, CC,
  fileBytes, fileLang, filePkg,
  hitsHub, hitsAuth, hitsBarrel,
  edgeOffsets, edgeTargets, edgeWeights, edgeKindIds,
  symOffsets, symLines, symMeta,
  symEdgeSrcType, symEdgeSrcVal, symEdgeDstType, symEdgeDstVal,
  symEdgeSrcFile, symEdgeDstFile, symEdgeKindIds, symEdgeOwnerFile,
  coSrc, coDst, coConf, coLift, coSupp, coDecayed,
  paths, blobs, symNames, symSigs,
  v2 = null,
}) {
  const pathToId = new Map();
  for (let i = 0; i < N; i += 1) pathToId.set(paths[i], i);
  const decisionById = new Map(meta.decisions ?? []);
  const symEdgePropsMap = new Map(meta.symEdgeProps ?? []);
  const symNameHash = v2?.symNameHash ?? null;
  const stemHash = v2?.stemHash ?? null;
  const suffixHash = v2?.suffixHash ?? null;
  const symEdgeByFileOffsets = v2?.symEdgeByFileOffsets ?? null;
  const symEdgeByFileIds = v2?.symEdgeByFileIds ?? null;
  const conceptNbrOffsets = v2?.conceptNbrOffsets ?? null;
  const conceptNbrIds = v2?.conceptNbrIds ?? null;
  const conceptNbrWeights = v2?.conceptNbrWeights ?? null;

  const ctx = {
    langs: meta.langs,
    pkgs: meta.pkgs,
    blobs,
    fileBytes,
    fileLang,
    filePkg,
    decisionById,
  };

  let cachedFiles = null;
  let cachedSymbols = null;
  let cachedEdges = null;
  let cachedSymEdges = null;
  let cachedCochange = null;
  let cachedHits = null;
  let cachedInOffsets = v2?.inOffsets ?? null;
  let cachedInSources = v2?.inSources ?? null;
  let cachedCoByFileOffsets = null;
  let cachedCoByFileIds = null;

  function ensureIncoming() {
    if (cachedInOffsets) return;
    const importKindId = meta.edgeKinds.indexOf('import');
    const callKindId = meta.edgeKinds.indexOf('call');
    const counts = new Uint32Array(N);
    for (let i = 0; i < E; i += 1) {
      const k = edgeKindIds[i];
      if (k !== importKindId && k !== callKindId) continue;
      const dst = edgeTargets[i];
      if (dst < N) counts[dst] += 1;
    }
    const offsets = new Uint32Array(N + 1);
    for (let i = 0; i < N; i += 1) offsets[i + 1] = offsets[i] + counts[i];
    const sources = new Uint32Array(offsets[N]);
    const write = new Uint32Array(offsets);
    for (let src = 0; src < N; src += 1) {
      for (let idx = edgeOffsets[src]; idx < edgeOffsets[src + 1]; idx += 1) {
        const k = edgeKindIds[idx];
        if (k !== importKindId && k !== callKindId) continue;
        const dst = edgeTargets[idx];
        if (dst < N) {
          sources[write[dst]] = src;
          write[dst] += 1;
        }
      }
    }
    cachedInOffsets = offsets;
    cachedInSources = sources;
  }

  function hydrateSymbol(sid, fid) {
    const metaBits = symMeta[sid];
    return {
      path: paths[fid],
      name: symNames[sid],
      kind: meta.symKinds[metaBits & 0x7fff] ?? 'symbol',
      line: symLines[sid],
      sig: symSigs[sid],
      exported: (metaBits & 0x8000) !== 0 ? 1 : 0,
    };
  }

  function ensureCoByFile() {
    if (cachedCoByFileOffsets) return;
    const counts = new Uint32Array(N);
    for (let i = 0; i < CC; i += 1) {
      counts[coSrc[i]] += 1;
      if (coDst[i] !== coSrc[i]) counts[coDst[i]] += 1;
    }
    const offsets = new Uint32Array(N + 1);
    for (let i = 0; i < N; i += 1) offsets[i + 1] = offsets[i] + counts[i];
    const ids = new Uint32Array(offsets[N]);
    const write = new Uint32Array(offsets);
    for (let i = 0; i < CC; i += 1) {
      ids[write[coSrc[i]]++] = i;
      if (coDst[i] !== coSrc[i]) ids[write[coDst[i]]++] = i;
    }
    cachedCoByFileOffsets = offsets;
    cachedCoByFileIds = ids;
  }

  function fileIdOfSym(sid) {
    let lo = 0;
    let hi = N - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >>> 1;
      if (symOffsets[mid] <= sid) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  function decodeSymRef(type, val) {
    if (type === 0) return `file:${paths[val]}`;
    if (type === 1) {
      const fid = fileIdOfSym(val);
      return symbolKey(paths[fid], symNames[val], symLines[val]);
    }
    return meta.extraNodes[val] ?? '';
  }

  function hydrateSymEdge(idx) {
    const rawProps = symEdgePropsMap.get(idx);
    const parsedProps = rawProps ? JSON.parse(rawProps) : { viaBarrels: [], lines: [] };
    return {
      src: decodeSymRef(symEdgeSrcType[idx], symEdgeSrcVal[idx]),
      kind: meta.symEdgeKinds[symEdgeKindIds[idx]],
      dst: decodeSymRef(symEdgeDstType[idx], symEdgeDstVal[idx]),
      path: paths[symEdgeOwnerFile[idx]] ?? '',
      provenance: 'committed',
      viaBarrels: parsedProps.viaBarrels ?? [],
      lines: parsedProps.lines ?? [],
    };
  }

  const csrView = {
    meta,
    fileCount: N,
    paths,
    hasPath: (path) => pathToId.has(path),
    fileId: (path) => pathToId.get(path) ?? -1,
    hasEdgeKind: (kind) => meta.edgeKinds.includes(kind),
    hasEntityHash: Boolean(symNameHash && stemHash && suffixHash),
    hasIncomingIndex: Boolean(cachedInOffsets && cachedInSources),
    hasConceptualNeighbors: Boolean(v2?.hasConceptualNeighbors && conceptNbrOffsets),
    incomingCountsForTargets(targetPaths) {
      ensureIncoming();
      const incoming = new Map();
      for (const dstPath of targetPaths) {
        const dst = pathToId.get(dstPath);
        if (dst === undefined) continue;
        const callers = new Set();
        for (let p = cachedInOffsets[dst]; p < cachedInOffsets[dst + 1]; p += 1) {
          const src = cachedInSources[p];
          if (src !== dst) callers.add(paths[src]);
        }
        if (callers.size > 0) incoming.set(dstPath, callers);
      }
      return incoming;
    },
    decisionEntries() {
      return (meta.decisions ?? []).map(([fid, raw]) => [paths[fid], raw]);
    },
    fileInfo(path) {
      const fid = pathToId.get(path);
      if (fid === undefined) return null;
      return {
        path,
        lang: meta.langs[fileLang[fid]] ?? '',
        blob: blobs[fid],
        bytes: fileBytes[fid],
        pkg: meta.pkgs[filePkg[fid]] ?? '',
        decision: decisionById.get(fid) ?? null,
        provenance: 'committed',
        revision: `staged:${blobs[fid]}`,
      };
    },
    hasSymbolName(name) {
      if (!symNameHash || !name) return false;
      const key = entityKey(String(name)).replaceAll('::', '.');
      return lookupHashTable(symNameHash, key) !== null;
    },
    hasStem(token) {
      if (!stemHash || !token) return false;
      return lookupHashTable(stemHash, entityKey(String(token))) !== null;
    },
    lookupEntityDirectory(terms, dirtyPathSet = null) {
      if (!suffixHash || !symNameHash) return null;
      const pathsMap = new Map();
      const namesMap = new Map();
      const wanted = [...new Set(terms.map(({ raw }) => entityKey(raw)))];
      for (const key of wanted) {
        const fids = lookupHashTable(suffixHash, key);
        if (fids) {
          for (let i = 0; i < fids.length; i += 1) {
            const p = paths[fids[i]];
            if (dirtyPathSet?.has(p)) continue;
            let arr = pathsMap.get(key);
            if (!arr) { arr = []; pathsMap.set(key, arr); }
            arr.push(p);
          }
        }
        const symKey = key.replaceAll('::', '.');
        const sids = lookupHashTable(symNameHash, symKey);
        if (sids) {
          for (let i = 0; i < sids.length; i += 1) {
            const sid = sids[i];
            const fid = fileIdOfSym(sid);
            const path = paths[fid];
            if (dirtyPathSet?.has(path)) continue;
            const exported = (symMeta[sid] & 0x8000) !== 0;
            let arr = namesMap.get(symKey);
            if (!arr) { arr = []; namesMap.set(symKey, arr); }
            arr.push({ path, name: symNames[sid], qualified: false, exported });
          }
        }
      }
      return { paths: pathsMap, names: namesMap, ok: true };
    },
    conceptualPartners(sources, { limit = 60, allowPath = null } = {}) {
      if (!v2?.hasConceptualNeighbors || !conceptNbrOffsets) return [];
      const sourceSet = new Set();
      const anchors = [];
      for (const item of sources ?? []) {
        const path = typeof item === 'string' ? item : item?.path;
        if (!path || sourceSet.has(path)) continue;
        sourceSet.add(path);
        const fid = pathToId.get(path);
        if (fid !== undefined) anchors.push({ fid, path });
      }
      if (!anchors.length) return [];
      const scored = [];
      for (const { fid, path: anchorPath } of anchors) {
        const start = conceptNbrOffsets[fid];
        const end = conceptNbrOffsets[fid + 1];
        for (let idx = start; idx < end; idx += 1) {
          const otherPath = paths[conceptNbrIds[idx]];
          if (sourceSet.has(otherPath) || (allowPath && !allowPath(otherPath))) continue;
          const score = conceptNbrWeights[idx];
          if (score > 0) scored.push({ path: otherPath, source: anchorPath, score });
        }
      }
      return scored
        .sort((a, b) => (a.score !== b.score ? (a.score < b.score ? 1 : -1) : cmp(a.path, b.path) || cmp(a.source, b.source)))
        .slice(0, limit);
    },
    scanEntitySymbols(wantedSymbols, wantedLengths, asciiOnly, normalizeKey, addHit) {
      if (symNameHash) {
        for (const symKey of wantedSymbols) {
          const sids = lookupHashTable(symNameHash, symKey);
          if (!sids) continue;
          for (let i = 0; i < sids.length; i += 1) {
            const sid = sids[i];
            const fid = fileIdOfSym(sid);
            const exported = (symMeta[sid] & 0x8000) !== 0;
            addHit(symKey, { path: paths[fid], name: symNames[sid], qualified: false, exported });
          }
        }
        return;
      }
      for (let fid = 0; fid < N; fid += 1) {
        const sStart = symOffsets[fid];
        const sEnd = symOffsets[fid + 1];
        if (sStart === sEnd) continue;
        const path = paths[fid];
        for (let sid = sStart; sid < sEnd; sid += 1) {
          const name = symNames[sid];
          if (!name || !wantedLengths.has(name.length)) continue;
          const symKey = asciiOnly.test(name) ? name.toLowerCase() : normalizeKey(name);
          if (wantedSymbols.has(symKey)) {
            const exported = (symMeta[sid] & 0x8000) !== 0;
            addHit(symKey, { path, name, qualified: false, exported });
          }
        }
      }
    },
    symbolEntrypointsForPaths(targetPaths, skipOwnerPaths = null) {
      const targetIds = new Set();
      for (const path of targetPaths) {
        const fid = pathToId.get(path);
        if (fid !== undefined) targetIds.add(fid);
      }
      const callsId = meta.symEdgeKinds.indexOf('calls_symbol');
      const importsId = meta.symEdgeKinds.indexOf('imports_symbol');
      if (targetIds.size === 0 || (callsId === -1 && importsId === -1)) return new Map();
      const callers = new Map();
      const skip = skipOwnerPaths?.size ? skipOwnerPaths : null;
      if (symEdgeByFileOffsets && symEdgeByFileIds) {
        const seen = new Set();
        for (const fid of targetIds) {
          for (let p = symEdgeByFileOffsets[fid]; p < symEdgeByFileOffsets[fid + 1]; p += 1) {
            const i = symEdgeByFileIds[p];
            if (seen.has(i)) continue;
            seen.add(i);
            const k = symEdgeKindIds[i];
            if (k !== callsId && k !== importsId) continue;
            if (!targetIds.has(symEdgeDstFile[i])) continue;
            if (skip && skip.has(paths[symEdgeOwnerFile[i]])) continue;
            const dst = decodeSymRef(symEdgeDstType[i], symEdgeDstVal[i]);
            const src = decodeSymRef(symEdgeSrcType[i], symEdgeSrcVal[i]);
            let set = callers.get(dst);
            if (!set) { set = new Set(); callers.set(dst, set); }
            set.add(src);
          }
        }
        return new Map([...callers].map(([key, sources]) => [key, sources.size]));
      }
      for (let i = 0; i < SE; i += 1) {
        const k = symEdgeKindIds[i];
        if (k !== callsId && k !== importsId) continue;
        if (!targetIds.has(symEdgeDstFile[i])) continue;
        if (skip && skip.has(paths[symEdgeOwnerFile[i]])) continue;
        const dst = decodeSymRef(symEdgeDstType[i], symEdgeDstVal[i]);
        const src = decodeSymRef(symEdgeSrcType[i], symEdgeSrcVal[i]);
        let set = callers.get(dst);
        if (!set) { set = new Set(); callers.set(dst, set); }
        set.add(src);
      }
      return new Map([...callers].map(([key, sources]) => [key, sources.size]));
    },
    importEdgesToTargets(targetPaths) {
      const importKindId = meta.edgeKinds.indexOf('import');
      if (importKindId === -1) return [];
      const targetIds = new Set();
      for (const path of targetPaths) {
        const fid = pathToId.get(path);
        if (fid !== undefined) targetIds.add(fid);
      }
      if (targetIds.size === 0) return [];
      const out = [];
      if (cachedInOffsets && cachedInSources) {
        const seenSrc = new Set();
        for (const dst of targetIds) {
          for (let p = cachedInOffsets[dst]; p < cachedInOffsets[dst + 1]; p += 1) {
            const src = cachedInSources[p];
            if (seenSrc.has(src)) continue;
            seenSrc.add(src);
            for (let idx = edgeOffsets[src]; idx < edgeOffsets[src + 1]; idx += 1) {
              if (edgeKindIds[idx] === importKindId && targetIds.has(edgeTargets[idx])) {
                out.push({
                  src: paths[src],
                  dst: paths[edgeTargets[idx]],
                  kind: 'import',
                  weight: edgeWeights[idx],
                  provenance: 'committed',
                });
              }
            }
          }
        }
        return out.sort((a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst));
      }
      for (let src = 0; src < N; src += 1) {
        for (let idx = edgeOffsets[src]; idx < edgeOffsets[src + 1]; idx += 1) {
          if (edgeKindIds[idx] !== importKindId) continue;
          const dst = edgeTargets[idx];
          if (targetIds.has(dst)) {
            out.push({
              src: paths[src],
              dst: paths[dst],
              kind: 'import',
              weight: edgeWeights[idx],
              provenance: 'committed',
            });
          }
        }
      }
      return out;
    },
    importersOf(targetPath) {
      const importKindId = meta.edgeKinds.indexOf('import');
      if (importKindId === -1) return [];
      const dst = pathToId.get(targetPath);
      if (dst === undefined) return [];
      ensureIncoming();
      const out = [];
      for (let p = cachedInOffsets[dst]; p < cachedInOffsets[dst + 1]; p += 1) {
        const src = cachedInSources[p];
        if (src === dst) continue;
        for (let idx = edgeOffsets[src]; idx < edgeOffsets[src + 1]; idx += 1) {
          if (edgeKindIds[idx] === importKindId && edgeTargets[idx] === dst) {
            out.push(paths[src]);
            break;
          }
        }
      }
      return out;
    },
    outImportsOf(srcPath) {
      const importKindId = meta.edgeKinds.indexOf('import');
      if (importKindId === -1) return [];
      const src = pathToId.get(srcPath);
      if (src === undefined) return [];
      const out = [];
      for (let idx = edgeOffsets[src]; idx < edgeOffsets[src + 1]; idx += 1) {
        if (edgeKindIds[idx] === importKindId && edgeTargets[idx] < N) {
          out.push(paths[edgeTargets[idx]]);
        }
      }
      return out;
    },
    _raw: {
      meta, N, S, E, SE, CC, paths, pathToId,
      edgeOffsets, edgeTargets, edgeWeights, edgeKindIds,
      symOffsets, symNames, symMeta,
      symEdgeByFileOffsets, symEdgeByFileIds,
      symEdgeSrcType, symEdgeSrcVal, symEdgeDstType, symEdgeDstVal,
      symEdgeSrcFile, symEdgeDstFile, symEdgeKindIds, symEdgeOwnerFile,
      coSrc, coDst, coConf,
      symNameHash, stemHash, suffixHash,
      decodeSymRef, hydrateSymEdge, fileIdOfSym,
      ensureIncoming, getIncoming: () => ({ offsets: cachedInOffsets, sources: cachedInSources }),
      ensureCoByFile, getCoByFile: () => ({ offsets: cachedCoByFileOffsets, ids: cachedCoByFileIds }),
    },
    testImportEdges(isTestFn) {
      const importKindId = meta.edgeKinds.indexOf('import');
      const testPaths = [];
      const isTestById = new Uint8Array(N);
      for (let i = 0; i < N; i += 1) {
        if (isTestFn(paths[i])) {
          isTestById[i] = 1;
          testPaths.push(paths[i]);
        }
      }
      if (importKindId === -1) return { edges: [], testPaths };
      const edges = [];
      for (let src = 0; src < N; src += 1) {
        if (!isTestById[src]) continue;
        const srcPath = paths[src];
        for (let idx = edgeOffsets[src]; idx < edgeOffsets[src + 1]; idx += 1) {
          if (edgeKindIds[idx] !== importKindId) continue;
          const dst = edgeTargets[idx];
          if (dst < N && !isTestById[dst]) edges.push({ src: srcPath, dst: paths[dst] });
        }
      }
      return { edges, testPaths };
    },
    filesArray() {
      if (!cachedFiles) {
        cachedFiles = new Array(N);
        for (let i = 0; i < N; i += 1) cachedFiles[i] = new CsrFileView(ctx, i, paths[i]);
      }
      return cachedFiles;
    },
    symbolsForPaths(pathSet) {
      const out = [];
      for (const path of pathSet) {
        const fid = pathToId.get(path);
        if (fid === undefined) continue;
        for (let sid = symOffsets[fid]; sid < symOffsets[fid + 1]; sid += 1) {
          out.push(hydrateSymbol(sid, fid));
        }
      }
      return out;
    },
    symbolsArray() {
      if (!cachedSymbols) {
        cachedSymbols = new Array(S);
        let fid = 0;
        for (let sid = 0; sid < S; sid += 1) {
          while (fid + 1 < N && symOffsets[fid + 1] <= sid) fid += 1;
          cachedSymbols[sid] = hydrateSymbol(sid, fid);
        }
      }
      return cachedSymbols;
    },
    edgesArray() {
      if (!cachedEdges) {
        cachedEdges = new Array(E);
        let src = 0;
        for (let i = 0; i < E; i += 1) {
          while (src + 1 < N && edgeOffsets[src + 1] <= i) src += 1;
          const t = edgeTargets[i];
          cachedEdges[i] = {
            src: paths[src],
            dst: t < N ? paths[t] : meta.extraTargets[t - N],
            kind: meta.edgeKinds[edgeKindIds[i]],
            weight: edgeWeights[i],
            provenance: 'committed',
          };
        }
      }
      return cachedEdges;
    },
    symbolEdgesArray() {
      if (!cachedSymEdges) {
        cachedSymEdges = new Array(SE);
        for (let i = 0; i < SE; i += 1) cachedSymEdges[i] = hydrateSymEdge(i);
      }
      return cachedSymEdges;
    },
    cochangeArray() {
      if (!cachedCochange) {
        cachedCochange = new Array(CC);
        for (let i = 0; i < CC; i += 1) {
          cachedCochange[i] = {
            src: paths[coSrc[i]],
            dst: paths[coDst[i]],
            kind: 'cochange',
            confidence: coConf[i],
            weight: coConf[i],
            lift: coLift[i],
            support: coSupp[i],
            decayedWeight: coDecayed[i],
          };
        }
      }
      return cachedCochange;
    },
    hitsMap() {
      if (!meta.hasHits) return null;
      if (!cachedHits) {
        cachedHits = new Map();
        for (let i = 0; i < N; i += 1) {
          const auth = hitsAuth[i];
          const hub = hitsHub[i];
          const barrel = Boolean(hitsBarrel[i]);
          if (auth !== 0 || hub !== 0 || barrel) {
            cachedHits.set(paths[i], { authority: auth, hub, barrel });
          }
        }
      }
      return cachedHits;
    },
    rankByFileGraph({ task, allowPath = null, limit = 60 } = {}) {
      const { text, terms } = termsOf(task);
      const scopeMatch = String(task ?? '').trim().match(/^[a-z]+\(([^)]+)\):/i);
      const scopeTokens = new Set(
        scopeMatch ? scopeMatch[1].toLowerCase().split(/[,/.\s_-]+/).filter((t) => t.length >= 2) : [],
      );
      for (const token of scopeTokens) terms.add(token);
      if (terms.size === 0 || N === 0) return { resolver: [], pagerank: [] };

      const cap = Math.max(3, Math.floor(N * 0.15));
      const common = (freq) => freq > cap || (N > 1 && freq === N);
      const singular = (word) => (word.length > 4 && word.endsWith('s') ? word.slice(0, -1) : word);
      const forms = new Set([...terms].flatMap((term) => [term, singular(term)]));
      const longTerms = [...terms].filter((term) => term.length >= 5);
      const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const preParts = [...new Set([...forms].map((t) => escapeRe(t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t)))];
      const prefilter = preParts.length ? new RegExp(preParts.join('|'), 'i') : null;
      const useHashFast = Boolean(stemHash && symNameHash && (N > 512 || longTerms.length === 0));

      const spelled = [];
      if (useHashFast && suffixHash) {
        const candIds = new Set();
        for (const rawTok of text.split(/\s+/)) {
          const clean = rawTok.replace(/^['"`(\[]+|['"`)\],:;!?]+$/g, '');
          if (!clean) continue;
          const sf = lookupHashTable(suffixHash, entityKey(clean));
          if (sf) for (let i = 0; i < sf.length; i += 1) candIds.add(sf[i]);
        }
        for (const qTerm of [...forms, ...segments(text)]) {
          const st = lookupHashTable(stemHash, qTerm);
          if (st) for (let i = 0; i < st.length; i += 1) candIds.add(st[i]);
        }
        for (const fid of candIds) {
          const path = paths[fid];
          if (allowPath && !allowPath(path)) continue;
          if (text.includes(path.toLowerCase())) spelled.push(path);
        }
        spelled.sort(cmp);
      } else {
        for (let i = 0; i < N; i += 1) {
          const path = paths[i];
          if (allowPath && !allowPath(path)) continue;
          if (text.includes(path.toLowerCase())) spelled.push(path);
        }
      }
      const scores = new Map();
      if (spelled.length > 0) {
        for (const path of spelled) scores.set(path, 8);
      } else {
        const segFreq = new Map();
        const termFreq = new Map();
        const matchedFiles = [];
        if (useHashFast) {
          const candFids = new Set();
          const lookupKeys = new Set([...forms, ...scopeTokens]);
          for (const k of [...lookupKeys]) {
            if (k.length > 3 && k.endsWith('s')) lookupKeys.add(k.slice(0, -1));
            for (const sub of k.split(/[^a-z0-9]+/)) if (sub.length >= 2) lookupKeys.add(sub);
          }
          for (const key of lookupKeys) {
            const fids = lookupHashTable(stemHash, key);
            if (fids) for (let i = 0; i < fids.length; i += 1) candFids.add(fids[i]);
          }
          for (const fid of [...candFids].sort((a, b) => a - b)) {
            const path = paths[fid];
            if (prefilter && !prefilter.test(path)) continue;
            if (allowPath && !allowPath(path)) continue;
            const lower = path.toLowerCase();
            const segs = segments(lower);
            const rawSegs = scopeTokens.size ? lower.split(/[^a-z0-9]+/).filter((s) => s.length >= 2) : [];
            for (const seg of segs) segFreq.set(seg, (segFreq.get(seg) ?? 0) + 1);
            for (const term of terms) {
              if (term.length >= 6 && lower.includes(term)) termFreq.set(term, (termFreq.get(term) ?? 0) + 1);
            }
            matchedFiles.push({ path, lower, segs, rawSegs });
          }
        } else {
          for (let i = 0; i < N; i += 1) {
            const path = paths[i];
            if (prefilter && !prefilter.test(path)) continue;
            if (allowPath && !allowPath(path)) continue;
            const lower = path.toLowerCase();
            const segs = segments(lower);
            const rawSegs = scopeTokens.size ? lower.split(/[^a-z0-9]+/).filter((s) => s.length >= 2) : [];
            for (const seg of segs) segFreq.set(seg, (segFreq.get(seg) ?? 0) + 1);
            for (const term of terms) {
              if (term.length >= 6 && lower.includes(term)) termFreq.set(term, (termFreq.get(term) ?? 0) + 1);
            }
            matchedFiles.push({ path, lower, segs, rawSegs });
          }
        }
        const symFreq = new Map();
        const fileSymHits = new Map();
        if (useHashFast) {
          for (const symKey of terms) {
            if (symKey.length < 3) continue;
            const sids = lookupHashTable(symNameHash, symKey);
            if (!sids) continue;
            for (let i = 0; i < sids.length; i += 1) {
              const sid = sids[i];
              const fid = fileIdOfSym(sid);
              const path = paths[fid];
              if (allowPath && !allowPath(path)) continue;
              const lower = symNames[sid].toLowerCase();
              let perFile = fileSymHits.get(path);
              if (!perFile) { perFile = new Set(); fileSymHits.set(path, perFile); }
              if (!perFile.has(lower)) {
                perFile.add(lower);
                symFreq.set(lower, (symFreq.get(lower) ?? 0) + 1);
              }
            }
          }
        } else {
          for (let fid = 0; fid < N; fid += 1) {
            const sStart = symOffsets[fid];
            const sEnd = symOffsets[fid + 1];
            if (sStart === sEnd) continue;
            const path = paths[fid];
            if (allowPath && !allowPath(path)) continue;
            for (let sid = sStart; sid < sEnd; sid += 1) {
              const name = symNames[sid];
              if (name.length < 3 || (prefilter && !prefilter.test(name))) continue;
              const lower = name.toLowerCase();
              if (!(terms.has(lower) || longTerms.some((term) => lower.includes(term)))) continue;
              let perFile = fileSymHits.get(path);
              if (!perFile) { perFile = new Set(); fileSymHits.set(path, perFile); }
              if (!perFile.has(lower)) {
                perFile.add(lower);
                symFreq.set(lower, (symFreq.get(lower) ?? 0) + 1);
              }
            }
          }
        }
        for (const { path, lower, segs, rawSegs } of matchedFiles) {
          let score = 0;
          const stem = stemOf(lower);
          if (stem.length >= 3 && terms.has(stem) && !common(segFreq.get(stem) ?? 0)) score += 4;
          const seenScope = new Set();
          for (const seg of rawSegs) {
            const word = scopeTokens.has(seg) ? seg : singular(seg);
            if (scopeTokens.has(word) && !seenScope.has(word)) {
              seenScope.add(word);
              score += 5;
            }
          }
          for (const seg of segs) {
            const word = forms.has(seg) ? seg : singular(seg);
            if (seenScope.has(word)) continue;
            if (forms.has(word) && !common(segFreq.get(word) ?? 0)) score += 2;
          }
          for (const term of terms) {
            const freq = termFreq.get(term) ?? 0;
            if (term.length < 6 || freq === 0 || !lower.includes(term) || common(freq)) continue;
            score += 3;
            if (freq === 1 && /\d/.test(term)) score += 8 * Math.min(text.split(term).length - 1, 3);
          }
          if (score > 0) scores.set(path, score);
        }
        for (const [path, names] of fileSymHits) {
          let hits = 0;
          for (const name of names) {
            const freq = symFreq.get(name) ?? 0;
            if (terms.has(name) && freq <= 5) hits += 1;
            else if (freq <= 2 && longTerms.some((term) => name.includes(term))) hits += 1;
          }
          if (hits > 0) scores.set(path, (scores.get(path) ?? 0) + Math.min(hits, 8));
        }
      }
      if (scores.size === 0) return { resolver: [], pagerank: [] };

      const resolver = [...scores.entries()]
        .map(([path, score]) => ({ path, score }))
        .sort((a, b) => (a.score !== b.score ? (a.score < b.score ? 1 : -1) : cmp(a.path, b.path)))
        .slice(0, limit);
      const seeds = new Set(resolver.slice(0, 40).map(({ path }) => path));
      ensureIncoming();
      const keepIds = new Set();
      for (const path of seeds) {
        const fid = pathToId.get(path);
        if (fid === undefined) continue;
        keepIds.add(fid);
        for (let idx = edgeOffsets[fid]; idx < edgeOffsets[fid + 1]; idx += 1) {
          const k = meta.edgeKinds[edgeKindIds[idx]];
          if (k !== 'import' && k !== 'call') continue;
          const dst = edgeTargets[idx];
          if (dst < N && (!allowPath || allowPath(paths[dst]))) keepIds.add(dst);
        }
        for (let idx = cachedInOffsets[fid]; idx < cachedInOffsets[fid + 1]; idx += 1) {
          const src = cachedInSources[idx];
          if (!allowPath || allowPath(paths[src])) keepIds.add(src);
        }
      }
      const kept = [...keepIds].map((id) => paths[id]).sort(cmp);
      const index = new Map(kept.map((path, i) => [path, i]));
      const localEdges = [];
      for (const srcId of keepIds) {
        const srcPath = paths[srcId];
        for (let idx = edgeOffsets[srcId]; idx < edgeOffsets[srcId + 1]; idx += 1) {
          const k = meta.edgeKinds[edgeKindIds[idx]];
          if (k !== 'import' && k !== 'call') continue;
          const dst = edgeTargets[idx];
          if (dst >= N) continue;
          const dstPath = paths[dst];
          if (index.has(dstPath)) {
            localEdges.push({ src: srcPath, dst: dstPath, kind: k, weight: edgeWeights[idx] });
          }
        }
      }
      const links = buildLinks(kept, localEdges, index);
      const pr = pageRank(kept, links, scores);
      const pagerank = kept
        .map((path, i) => ({ path, score: pr[i] }))
        .sort((a, b) => (a.score !== b.score ? (a.score < b.score ? 1 : -1) : cmp(a.path, b.path)))
        .slice(0, limit);
      return { resolver, pagerank };
    },
    seededSymbolStructure(seedPaths, cochangeRows = null) {
      const seedIds = new Set();
      for (const p of seedPaths) {
        const fid = pathToId.get(p);
        if (fid !== undefined) seedIds.add(fid);
      }
      const hop1Nodes = new Set();
      const hop1FileIds = new Set(seedIds);
      const coKindId = meta.edgeKinds.indexOf('cochange');
      const useIndexedEdges = Boolean(symEdgeByFileOffsets && symEdgeByFileIds && coKindId === -1);

      if (useIndexedEdges) {
        const seenHop1 = new Set();
        for (const fid of seedIds) {
          for (let p = symEdgeByFileOffsets[fid]; p < symEdgeByFileOffsets[fid + 1]; p += 1) {
            const i = symEdgeByFileIds[p];
            if (seenHop1.has(i)) continue;
            seenHop1.add(i);
            const sf = symEdgeSrcFile[i];
            const df = symEdgeDstFile[i];
            if (seedIds.has(sf)) {
              hop1Nodes.add(decodeSymRef(symEdgeDstType[i], symEdgeDstVal[i]));
              if (df !== NULL_U32) hop1FileIds.add(df);
            }
            if (seedIds.has(df)) {
              hop1Nodes.add(decodeSymRef(symEdgeSrcType[i], symEdgeSrcVal[i]));
              if (sf !== NULL_U32) hop1FileIds.add(sf);
            }
          }
        }
      } else {
        for (let i = 0; i < SE; i += 1) {
          const sf = symEdgeSrcFile[i];
          const df = symEdgeDstFile[i];
          if (seedIds.has(sf)) hop1Nodes.add(decodeSymRef(symEdgeDstType[i], symEdgeDstVal[i]));
          if (seedIds.has(df)) hop1Nodes.add(decodeSymRef(symEdgeSrcType[i], symEdgeSrcVal[i]));
        }
      }

      if (CC > 0) {
        ensureCoByFile();
        for (const fid of seedIds) {
          for (let p = cachedCoByFileOffsets[fid]; p < cachedCoByFileOffsets[fid + 1]; p += 1) {
            const i = cachedCoByFileIds[p];
            if (coSrc[i] === fid) {
              hop1Nodes.add(`file:${paths[coDst[i]]}`);
              hop1FileIds.add(coDst[i]);
            }
            if (coDst[i] === fid) {
              hop1Nodes.add(`file:${paths[coSrc[i]]}`);
              hop1FileIds.add(coSrc[i]);
            }
          }
        }
      }
      if (coKindId !== -1) {
        for (const fid of seedIds) {
          for (let idx = edgeOffsets[fid]; idx < edgeOffsets[fid + 1]; idx += 1) {
            if (edgeKindIds[idx] === coKindId && edgeTargets[idx] < N) {
              hop1Nodes.add(`file:${paths[edgeTargets[idx]]}`);
            }
          }
        }
        for (let src = 0; src < N; src += 1) {
          for (let idx = edgeOffsets[src]; idx < edgeOffsets[src + 1]; idx += 1) {
            if (edgeKindIds[idx] === coKindId && seedIds.has(edgeTargets[idx])) {
              hop1Nodes.add(`file:${paths[src]}`);
            }
          }
        }
      }
      if (cochangeRows && CC === 0) {
        for (const { src, dst } of cochangeRows) {
          if (seedPaths.has(src)) {
            hop1Nodes.add(`file:${dst}`);
            const df = pathToId.get(dst);
            if (df !== undefined) hop1FileIds.add(df);
          }
          if (seedPaths.has(dst)) {
            hop1Nodes.add(`file:${src}`);
            const sf = pathToId.get(src);
            if (sf !== undefined) hop1FileIds.add(sf);
          }
        }
      }

      const coEdges = [];
      if (CC > 0) {
        const seenCo = new Set();
        for (const fid of hop1FileIds) {
          for (let p = cachedCoByFileOffsets[fid]; p < cachedCoByFileOffsets[fid + 1]; p += 1) {
            const i = cachedCoByFileIds[p];
            if (seenCo.has(i)) continue;
            seenCo.add(i);
            const sKey = `file:${paths[coSrc[i]]}`;
            const dKey = `file:${paths[coDst[i]]}`;
            if (seedIds.has(coSrc[i]) || seedIds.has(coDst[i]) || hop1Nodes.has(sKey) || hop1Nodes.has(dKey)) {
              coEdges.push({ src: sKey, dst: dKey, kind: 'cochange', weight: coConf[i] });
            }
          }
        }
      }
      if (coKindId !== -1) {
        for (let src = 0; src < N; src += 1) {
          const sKey = `file:${paths[src]}`;
          const sHit = seedIds.has(src) || hop1Nodes.has(sKey);
          for (let idx = edgeOffsets[src]; idx < edgeOffsets[src + 1]; idx += 1) {
            if (edgeKindIds[idx] !== coKindId) continue;
            const dst = edgeTargets[idx];
            if (dst >= N) continue;
            const dKey = `file:${paths[dst]}`;
            if (sHit || seedIds.has(dst) || hop1Nodes.has(dKey)) {
              coEdges.push({ src: sKey, dst: dKey, kind: 'cochange', weight: edgeWeights[idx] });
            }
          }
        }
      }
      if (cochangeRows && CC === 0) {
        for (const { src, dst, weight } of cochangeRows) {
          const sKey = `file:${src}`;
          const dKey = `file:${dst}`;
          if (seedPaths.has(src) || seedPaths.has(dst) || hop1Nodes.has(sKey) || hop1Nodes.has(dKey)) {
            coEdges.push({ src: sKey, dst: dKey, kind: 'cochange', weight });
          }
        }
      }

      const localEdges = [];
      const localPaths = new Set(seedPaths);
      if (useIndexedEdges) {
        const seenEdges = new Set();
        for (const fid of hop1FileIds) {
          for (let p = symEdgeByFileOffsets[fid]; p < symEdgeByFileOffsets[fid + 1]; p += 1) {
            const i = symEdgeByFileIds[p];
            if (seenEdges.has(i)) continue;
            seenEdges.add(i);
            const sf = symEdgeSrcFile[i];
            const df = symEdgeDstFile[i];
            const sSeed = seedIds.has(sf);
            const dSeed = seedIds.has(df);
            const srcKey = decodeSymRef(symEdgeSrcType[i], symEdgeSrcVal[i]);
            const dstKey = decodeSymRef(symEdgeDstType[i], symEdgeDstVal[i]);
            if (sSeed || dSeed || hop1Nodes.has(srcKey) || hop1Nodes.has(dstKey)) {
              localEdges.push(hydrateSymEdge(i));
              if (sf !== NULL_U32) localPaths.add(paths[sf]);
              if (df !== NULL_U32) localPaths.add(paths[df]);
            }
          }
        }
      } else {
        for (let i = 0; i < SE; i += 1) {
          const sf = symEdgeSrcFile[i];
          const df = symEdgeDstFile[i];
          const sSeed = seedIds.has(sf);
          const dSeed = seedIds.has(df);
          const srcKey = decodeSymRef(symEdgeSrcType[i], symEdgeSrcVal[i]);
          const dstKey = decodeSymRef(symEdgeDstType[i], symEdgeDstVal[i]);
          if (sSeed || dSeed || hop1Nodes.has(srcKey) || hop1Nodes.has(dstKey)) {
            localEdges.push(hydrateSymEdge(i));
            if (sf !== NULL_U32) localPaths.add(paths[sf]);
            if (df !== NULL_U32) localPaths.add(paths[df]);
          }
        }
      }
      for (const ce of coEdges) {
        localPaths.add(ce.src.slice(5));
        localPaths.add(ce.dst.slice(5));
      }
      const haveContains = new Set();
      for (const edge of localEdges) {
        if (edge.kind === 'contains') haveContains.add(`${edge.src}\0${edge.dst}`);
      }
      const localSyms = csrView.symbolsForPaths(localPaths);
      for (const sym of localSyms) {
        const src = `file:${sym.path}`;
        const dst = symbolKey(sym.path, sym.name, sym.line);
        const id = `${src}\0${dst}`;
        if (!haveContains.has(id)) {
          haveContains.add(id);
          localEdges.push({ src, dst, kind: 'contains', path: sym.path });
        }
      }
      const nodes = symbolNodePaths([...localPaths], localEdges);
      const byName = new Map();
      for (const sym of localSyms) {
        if (!seedPaths.has(sym.path)) continue;
        const key = symbolKey(sym.path, sym.name, sym.line);
        if (!nodes.has(key)) continue;
        const name = JSON.stringify([sym.path, sym.name]);
        const values = byName.get(name) ?? [];
        values.push(key);
        byName.set(name, values);
      }
      return { nodes, byName, links: directionalGraph([...localEdges, ...coEdges]) };
    },
  };

  return csrView;
}
