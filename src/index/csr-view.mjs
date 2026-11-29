// Lazy typed-array view over a decoded CSR graph snapshot (R17, ADR-272).

import { cmp } from '../util/sort.mjs';
import { symbolKey, symbolNodePaths } from './bind.mjs';
import { directionalGraph } from './directional.mjs';
import { buildLinks, pageRank, segments, stemOf, termsOf } from './map.mjs';

const NULL_U32 = 0xffffffff;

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
}) {
  const pathToId = new Map();
  for (let i = 0; i < N; i += 1) pathToId.set(paths[i], i);
  const decisionById = new Map(meta.decisions ?? []);
  const symEdgePropsMap = new Map(meta.symEdgeProps ?? []);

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
  let cachedInOffsets = null;
  let cachedInSources = null;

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

  function decodeSymRef(type, val) {
    if (type === 0) return `file:${paths[val]}`;
    if (type === 1) {
      let lo = 0;
      let hi = N - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >>> 1;
        if (symOffsets[mid] <= val) lo = mid;
        else hi = mid - 1;
      }
      return symbolKey(paths[lo], symNames[val], symLines[val]);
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
    fileId: (path) => pathToId.get(path) ?? -1,
    hasEdgeKind: (kind) => meta.edgeKinds.includes(kind),
    scanEntitySymbols(wantedSymbols, wantedLengths, asciiOnly, normalizeKey, addHit) {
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
    symbolEntrypointsForPaths(targetPaths) {
      const targetIds = new Set();
      for (const path of targetPaths) {
        const fid = pathToId.get(path);
        if (fid !== undefined) targetIds.add(fid);
      }
      const callsId = meta.symEdgeKinds.indexOf('calls_symbol');
      const importsId = meta.symEdgeKinds.indexOf('imports_symbol');
      if (targetIds.size === 0 || (callsId === -1 && importsId === -1)) return new Map();
      const callers = new Map();
      for (let i = 0; i < SE; i += 1) {
        const k = symEdgeKindIds[i];
        if (k !== callsId && k !== importsId) continue;
        if (!targetIds.has(symEdgeDstFile[i])) continue;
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

      const spelled = [];
      for (let i = 0; i < N; i += 1) {
        const path = paths[i];
        if (allowPath && !allowPath(path)) continue;
        if (text.includes(path.toLowerCase())) spelled.push(path);
      }
      const scores = new Map();
      if (spelled.length > 0) {
        for (const path of spelled) scores.set(path, 8);
      } else {
        const segFreq = new Map();
        const termFreq = new Map();
        const matchedFiles = [];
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
        const symFreq = new Map();
        const fileSymHits = new Map();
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
      for (let i = 0; i < SE; i += 1) {
        const sf = symEdgeSrcFile[i];
        const df = symEdgeDstFile[i];
        if (seedIds.has(sf)) hop1Nodes.add(decodeSymRef(symEdgeDstType[i], symEdgeDstVal[i]));
        if (seedIds.has(df)) hop1Nodes.add(decodeSymRef(symEdgeSrcType[i], symEdgeSrcVal[i]));
      }
      const coKindId = meta.edgeKinds.indexOf('cochange');
      for (let i = 0; i < CC; i += 1) {
        if (seedIds.has(coSrc[i])) hop1Nodes.add(`file:${paths[coDst[i]]}`);
        if (seedIds.has(coDst[i])) hop1Nodes.add(`file:${paths[coSrc[i]]}`);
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
          if (seedPaths.has(src)) hop1Nodes.add(`file:${dst}`);
          if (seedPaths.has(dst)) hop1Nodes.add(`file:${src}`);
        }
      }

      const coEdges = [];
      for (let i = 0; i < CC; i += 1) {
        const sKey = `file:${paths[coSrc[i]]}`;
        const dKey = `file:${paths[coDst[i]]}`;
        if (seedIds.has(coSrc[i]) || seedIds.has(coDst[i]) || hop1Nodes.has(sKey) || hop1Nodes.has(dKey)) {
          coEdges.push({ src: sKey, dst: dKey, kind: 'cochange', weight: coConf[i] });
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
      for (let i = 0; i < SE; i += 1) {
        const sf = symEdgeSrcFile[i];
        const df = symEdgeDstFile[i];
        const sSeed = seedIds.has(sf);
        const dSeed = seedIds.has(df);
        const srcKey = decodeSymRef(symEdgeSrcType[i], symEdgeSrcVal[i]);
        const dstKey = decodeSymRef(symEdgeDstType[i], symEdgeDstVal[i]);
        if (sSeed || dSeed || hop1Nodes.has(srcKey) || hop1Nodes.has(dstKey)) {
          const edge = hydrateSymEdge(i);
          localEdges.push(edge);
          if (sf !== NULL_U32) localPaths.add(paths[sf]);
          if (df !== NULL_U32) localPaths.add(paths[df]);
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
