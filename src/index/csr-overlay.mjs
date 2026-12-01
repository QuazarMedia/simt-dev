// Overlay-aware CSR view wrapper for small worktree edits (<= 16 dirty files).
// Keeps 50k-file CSR lookups O(1)/O(deg) without materializing base files, symbols, or edges.

import { foldIdentifierText } from '../text/identifiers.mjs';
import { cmp } from '../util/sort.mjs';
import { symbolKey, symbolNodePaths } from './bind.mjs';
import { lookupHashTable } from './csr-v2-sections.mjs';
import { directionalGraph } from './directional.mjs';
import { buildLinks, pageRank, segments, stemOf, termsOf } from './map.mjs';

const NULL_U32 = 0xffffffff;
const ASCII_ONLY = /^[\x00-\x7f]+$/;
const entityKey = (value) => foldIdentifierText(value).toLowerCase();

function pathOfSymNode(node) {
  if (!node || typeof node !== 'string') return '';
  if (node.startsWith('file:')) return node.slice(5);
  if (node.startsWith('sym:')) {
    const hash = node.indexOf('#', 4);
    return hash > 4 ? node.slice(4, hash) : '';
  }
  return '';
}

function addToMap(map, key, val) {
  let list = map.get(key);
  if (!list) { list = []; map.set(key, list); }
  list.push(val);
}

/**
 * Find symbol dependency edges between `targetPaths` matching `symbolNodePaths`
 * semantics (a `sym:` endpoint is mapped only when a `contains` edge binds it).
 */
export function symbolDepEdgesBetweenCsr(csrView, targetPaths, depKinds) {
  const raw = csrView._raw;
  if (!raw) return [];
  const targetSet = targetPaths instanceof Set ? targetPaths : new Set(targetPaths);
  const targetIds = new Set();
  for (const path of targetSet) {
    const fid = raw.pathToId.get(path);
    if (fid !== undefined) targetIds.add(fid);
  }
  if (targetIds.size < 2) return [];
  const overlay = csrView._overlay ?? null;
  const skipOwners = overlay?.skipOwners ?? null;
  const narrowEdges = overlay?.narrowEdges ?? [];
  const containsKindId = raw.meta.symEdgeKinds.indexOf('contains');
  const hasContains = containsKindId !== -1 || narrowEdges.some((e) => e.kind === 'contains');
  const containsNodes = hasContains ? new Set() : null;
  if (containsNodes) {
    if (containsKindId !== -1 && raw.symEdgeByFileOffsets && raw.symEdgeByFileIds) {
      for (const fid of targetIds) {
        for (let p = raw.symEdgeByFileOffsets[fid]; p < raw.symEdgeByFileOffsets[fid + 1]; p += 1) {
          const i = raw.symEdgeByFileIds[p];
          if (raw.symEdgeKindIds[i] === containsKindId && !(skipOwners && skipOwners.has(raw.paths[raw.symEdgeOwnerFile[i]]))) {
            containsNodes.add(raw.decodeSymRef(raw.symEdgeDstType[i], raw.symEdgeDstVal[i]));
          }
        }
      }
    } else if (containsKindId !== -1) {
      for (let i = 0; i < raw.SE; i += 1) {
        if (raw.symEdgeKindIds[i] === containsKindId && targetIds.has(raw.symEdgeDstFile[i]) && !(skipOwners && skipOwners.has(raw.paths[raw.symEdgeOwnerFile[i]]))) {
          containsNodes.add(raw.decodeSymRef(raw.symEdgeDstType[i], raw.symEdgeDstVal[i]));
        }
      }
    }
    for (const edge of narrowEdges) {
      if (edge.kind === 'contains') containsNodes.add(edge.dst);
    }
  }
  const out = [];
  const visit = (i) => {
    const kind = raw.meta.symEdgeKinds[raw.symEdgeKindIds[i]];
    if (!depKinds.has(kind)) return;
    const sf = raw.symEdgeSrcFile[i];
    const df = raw.symEdgeDstFile[i];
    if (sf === NULL_U32 || df === NULL_U32 || sf === df || !targetIds.has(sf) || !targetIds.has(df)) return;
    if (skipOwners && skipOwners.has(raw.paths[raw.symEdgeOwnerFile[i]])) return;
    const st = raw.symEdgeSrcType[i];
    const dt = raw.symEdgeDstType[i];
    if (!hasContains && (st !== 0 || dt !== 0)) return;
    const src = raw.decodeSymRef(st, raw.symEdgeSrcVal[i]);
    const dst = raw.decodeSymRef(dt, raw.symEdgeDstVal[i]);
    if (st !== 0 && !containsNodes.has(src)) return;
    if (dt !== 0 && !containsNodes.has(dst)) return;
    out.push({ kind, srcFile: raw.paths[sf], dstFile: raw.paths[df], src, dst });
  };
  if (raw.symEdgeByFileOffsets && raw.symEdgeByFileIds) {
    const seen = new Set();
    for (const fid of targetIds) {
      for (let p = raw.symEdgeByFileOffsets[fid]; p < raw.symEdgeByFileOffsets[fid + 1]; p += 1) {
        const i = raw.symEdgeByFileIds[p];
        if (!seen.has(i)) { seen.add(i); visit(i); }
      }
    }
  } else {
    for (let i = 0; i < raw.SE; i += 1) visit(i);
  }
  for (const edge of narrowEdges) {
    if (!depKinds.has(edge.kind)) continue;
    const srcOk = edge.src.startsWith('file:') || (containsNodes && containsNodes.has(edge.src));
    const dstOk = edge.dst.startsWith('file:') || (containsNodes && containsNodes.has(edge.dst));
    if (!srcOk || !dstOk) continue;
    const sf = pathOfSymNode(edge.src);
    const df = pathOfSymNode(edge.dst);
    if (sf && df && sf !== df && targetSet.has(sf) && targetSet.has(df)) {
      out.push({ kind: edge.kind, srcFile: sf, dstFile: df, src: edge.src, dst: edge.dst });
    }
  }
  return out;
}

export function createOverlayCsrView(base, {
  dirtyPathSet,
  addedPaths = [],
  overlayFiles = [],
  overlaySymbols = [],
  overlayEdges = [],
  dirtyEdgeSrcs = new Set(),
  narrowScope = null,
  narrowEdges = [],
}) {
  const raw = base._raw;
  const addedSet = new Set(addedPaths);
  const dirtyFileMap = new Map(overlayFiles.map((f) => [f.path, f]));
  const overlaySymNames = new Set();
  for (const sym of overlaySymbols) {
    if (!sym.name) continue;
    overlaySymNames.add(entityKey(sym.name));
    const qual = sym.qualname ?? sym.qualifiedName;
    if (qual && qual !== sym.name) overlaySymNames.add(entityKey(qual).replaceAll('::', '.'));
  }
  const overlayStems = new Set();
  for (const p of addedPaths) {
    for (const seg of segments(p.toLowerCase())) overlayStems.add(seg);
  }
  let cachedPaths = addedPaths.length === 0 ? base.paths : null;
  const allPathsArray = () => {
    if (!cachedPaths) {
      cachedPaths = [...base.paths, ...addedPaths].sort(cmp);
    }
    return cachedPaths;
  };
  const skipOwners = narrowScope?.size ? narrowScope : null;

  const view = {
    overlayAware: true,
    _raw: raw,
    _overlay: { skipOwners, narrowEdges },
    meta: base.meta,
    get fileCount() { return base.fileCount + addedPaths.length; },
    get paths() { return allPathsArray(); },
    hasPath: (p) => base.hasPath(p) || addedSet.has(p),
    fileId: (p) => base.fileId(p),
    hasEdgeKind: (kind) => (kind === 'import' && overlayEdges.length > 0 ? true : base.hasEdgeKind(kind)),
    hasEntityHash: base.hasEntityHash,
    hasIncomingIndex: base.hasIncomingIndex,
    hasConceptualNeighbors: base.hasConceptualNeighbors,
    decisionEntries() {
      return base.decisionEntries().filter(([p]) => !dirtyPathSet.has(p));
    },
    fileInfo(p) {
      return dirtyFileMap.get(p) ?? base.fileInfo(p);
    },
    hasSymbolName(name) {
      if (!name) return false;
      const key = entityKey(String(name)).replaceAll('::', '.');
      if (overlaySymNames.has(key)) return true;
      return base.hasSymbolName(name);
    },
    hasStem(token) {
      if (!token) return false;
      const key = entityKey(String(token));
      if (overlayStems.has(key)) return true;
      return base.hasStem(token);
    },
    lookupEntityDirectory(terms, extraDirty = null) {
      const mergedDirty = extraDirty?.size ? new Set([...dirtyPathSet, ...extraDirty]) : dirtyPathSet;
      const dir = base.lookupEntityDirectory(terms, mergedDirty);
      if (!dir) return null;
      const wanted = new Set(terms.map(({ raw: r }) => entityKey(r)));
      const wantedSymbols = new Set([...wanted].map((k) => k.replaceAll('::', '.')));
      for (const file of overlayFiles) {
        if (extraDirty?.has(file.path)) continue;
        const key = ASCII_ONLY.test(file.path) ? file.path.toLowerCase() : entityKey(file.path);
        for (const target of wanted) {
          if (key === target || key.endsWith('/' + target)) addToMap(dir.paths, target, file.path);
        }
      }
      for (const sym of overlaySymbols) {
        if (!sym.name || !sym.path || extraDirty?.has(sym.path)) continue;
        const symKey = ASCII_ONLY.test(sym.name) ? sym.name.toLowerCase() : entityKey(sym.name);
        if (wantedSymbols.has(symKey)) {
          addToMap(dir.names, symKey, {
            path: sym.path, name: sym.name, qualified: false,
            exported: sym.exported === 1 || sym.exported === true,
          });
        }
        const qual = sym.qualname ?? sym.qualifiedName;
        if (qual && qual !== sym.name) {
          const qualKey = (ASCII_ONLY.test(qual) ? qual.toLowerCase() : entityKey(qual)).replaceAll('::', '.');
          if (wantedSymbols.has(qualKey)) {
            addToMap(dir.names, qualKey, {
              path: sym.path, name: qual, qualified: true,
              exported: sym.exported === 1 || sym.exported === true,
            });
          }
        }
      }
      return dir;
    },
    conceptualPartners(sources, opts) {
      return base.conceptualPartners(sources, opts);
    },
    symbolsForPaths(paths) {
      const pathSet = paths instanceof Set ? paths : new Set(paths);
      const cleanSet = new Set();
      for (const p of pathSet) {
        if (!dirtyPathSet.has(p)) cleanSet.add(p);
      }
      const out = cleanSet.size ? base.symbolsForPaths(cleanSet) : [];
      for (const sym of overlaySymbols) {
        if (pathSet.has(sym.path)) out.push(sym);
      }
      return out;
    },
    symbolEntrypointsForPaths(targetPaths) {
      const targetSet = targetPaths instanceof Set ? targetPaths : new Set(targetPaths);
      const baseCounts = base.symbolEntrypointsForPaths(targetSet, skipOwners);
      if (!skipOwners || !narrowEdges.length) return baseCounts;
      const extraCallers = new Map();
      for (const edge of narrowEdges) {
        if (edge.kind !== 'calls_symbol' && edge.kind !== 'imports_symbol') continue;
        const dstPath = pathOfSymNode(edge.dst);
        if (!targetSet.has(dstPath)) continue;
        let set = extraCallers.get(edge.dst);
        if (!set) { set = new Set(); extraCallers.set(edge.dst, set); }
        set.add(edge.src);
      }
      for (const [dst, srcs] of extraCallers) {
        baseCounts.set(dst, (baseCounts.get(dst) ?? 0) + srcs.size);
      }
      return baseCounts;
    },
    importEdgesToTargets(targetPaths) {
      const targetSet = targetPaths instanceof Set ? targetPaths : new Set(targetPaths);
      const out = base.importEdgesToTargets(targetSet).filter((e) => !dirtyEdgeSrcs.has(e.src));
      for (const edge of overlayEdges) {
        if (edge.kind === 'import' && targetSet.has(edge.dst)) out.push(edge);
      }
      return out.sort((a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst));
    },
    incomingCountsForTargets(targetPaths) {
      const targetSet = targetPaths instanceof Set ? targetPaths : new Set(targetPaths);
      const incoming = base.incomingCountsForTargets(targetSet);
      for (const callers of incoming.values()) {
        for (const src of dirtyEdgeSrcs) callers.delete(src);
      }
      for (const edge of overlayEdges) {
        if ((edge.kind !== 'import' && edge.kind !== 'call') || edge.src === edge.dst || !targetSet.has(edge.dst)) continue;
        let set = incoming.get(edge.dst);
        if (!set) { set = new Set(); incoming.set(edge.dst, set); }
        set.add(edge.src);
      }
      return incoming;
    },
    importersOf(targetPath) {
      const set = new Set(base.importersOf(targetPath).filter((src) => !dirtyEdgeSrcs.has(src)));
      for (const edge of overlayEdges) {
        if (edge.kind === 'import' && edge.dst === targetPath && edge.src !== targetPath) set.add(edge.src);
      }
      return [...set];
    },
    outImportsOf(srcPath) {
      if (dirtyEdgeSrcs.has(srcPath)) {
        return overlayEdges.filter((e) => e.kind === 'import' && e.src === srcPath).map((e) => e.dst);
      }
      return base.outImportsOf(srcPath);
    },
    testImportEdges(isTestFn) {
      const res = base.testImportEdges(isTestFn);
      const testPaths = [...res.testPaths];
      for (const p of addedPaths) if (isTestFn(p)) testPaths.push(p);
      const edges = res.edges.filter((e) => !dirtyEdgeSrcs.has(e.src));
      for (const e of overlayEdges) {
        if (e.kind === 'import' && isTestFn(e.src) && !isTestFn(e.dst)) edges.push({ src: e.src, dst: e.dst });
      }
      return { edges, testPaths };
    },
    symbolDepEdgesBetween(targetPaths, depKinds) {
      const targetSet = targetPaths instanceof Set ? targetPaths : new Set(targetPaths);
      const out = base.symbolDepEdgesBetween(targetSet, depKinds, skipOwners);
      if (skipOwners && narrowEdges.length) {
        for (const edge of narrowEdges) {
          if (!depKinds.has(edge.kind)) continue;
          const sf = pathOfSymNode(edge.src);
          const df = pathOfSymNode(edge.dst);
          if (sf && df && sf !== df && targetSet.has(sf) && targetSet.has(df)) {
            out.push({ kind: edge.kind, srcFile: sf, dstFile: df, src: edge.src, dst: edge.dst });
          }
        }
      }
      return out;
    },
    rankByFileGraph({ task, allowPath = null, limit = 60 } = {}) {
      const { text, terms } = termsOf(task);
      const scopeMatch = String(task ?? '').trim().match(/^[a-z]+\(([^)]+)\):/i);
      const scopeTokens = new Set(
        scopeMatch ? scopeMatch[1].toLowerCase().split(/[,/.\s_-]+/).filter((t) => t.length >= 2) : [],
      );
      for (const token of scopeTokens) terms.add(token);
      const totalN = base.fileCount + addedPaths.length;
      if (terms.size === 0 || totalN === 0) return { resolver: [], pagerank: [] };

      const cap = Math.max(3, Math.floor(totalN * 0.15));
      const common = (freq) => freq > cap || (totalN > 1 && freq === totalN);
      const singular = (word) => (word.length > 4 && word.endsWith('s') ? word.slice(0, -1) : word);
      const forms = new Set([...terms].flatMap((term) => [term, singular(term)]));
      const longTerms = [...terms].filter((term) => term.length >= 5);
      const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const preParts = [...new Set([...forms].map((t) => escapeRe(t.length > 3 && t.endsWith('s') ? t.slice(0, -1) : t)))];
      const prefilter = preParts.length ? new RegExp(preParts.join('|'), 'i') : null;
      const useHashFast = Boolean(raw.stemHash && raw.symNameHash && (raw.N > 512 || longTerms.length === 0));

      const spelled = [];
      if (useHashFast && raw.suffixHash) {
        const candIds = new Set();
        for (const rawTok of text.split(/\s+/)) {
          const clean = rawTok.replace(/^['"`(\[]+|['"`)\],:;!?]+$/g, '');
          if (!clean) continue;
          const sf = lookupHashTable(raw.suffixHash, entityKey(clean));
          if (sf) for (let i = 0; i < sf.length; i += 1) candIds.add(sf[i]);
        }
        for (const qTerm of [...forms, ...segments(text)]) {
          const st = lookupHashTable(raw.stemHash, qTerm);
          if (st) for (let i = 0; i < st.length; i += 1) candIds.add(st[i]);
        }
        for (const fid of candIds) {
          const path = raw.paths[fid];
          if (allowPath && !allowPath(path)) continue;
          if (text.includes(path.toLowerCase())) spelled.push(path);
        }
        for (const path of addedPaths) {
          if (allowPath && !allowPath(path)) continue;
          if (text.includes(path.toLowerCase())) spelled.push(path);
        }
        spelled.sort(cmp);
      } else {
        for (const path of allPathsArray()) {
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
        const considerFile = (path) => {
          if (prefilter && !prefilter.test(path)) return;
          if (allowPath && !allowPath(path)) return;
          const lower = path.toLowerCase();
          const segs = segments(lower);
          const rawSegs = scopeTokens.size ? lower.split(/[^a-z0-9]+/).filter((s) => s.length >= 2) : [];
          for (const seg of segs) segFreq.set(seg, (segFreq.get(seg) ?? 0) + 1);
          for (const term of terms) {
            if (term.length >= 6 && lower.includes(term)) termFreq.set(term, (termFreq.get(term) ?? 0) + 1);
          }
          matchedFiles.push({ path, lower, segs, rawSegs });
        };
        if (useHashFast) {
          const candFids = new Set();
          const lookupKeys = new Set([...forms, ...scopeTokens]);
          for (const k of [...lookupKeys]) {
            if (k.length > 3 && k.endsWith('s')) lookupKeys.add(k.slice(0, -1));
            for (const sub of k.split(/[^a-z0-9]+/)) if (sub.length >= 2) lookupKeys.add(sub);
          }
          for (const key of lookupKeys) {
            const fids = lookupHashTable(raw.stemHash, key);
            if (fids) for (let i = 0; i < fids.length; i += 1) candFids.add(fids[i]);
          }
          for (const fid of [...candFids].sort((a, b) => a - b)) considerFile(raw.paths[fid]);
          for (const path of addedPaths) considerFile(path);
        } else {
          for (const path of allPathsArray()) considerFile(path);
        }

        const symFreq = new Map();
        const fileSymHits = new Map();
        const recordSym = (path, name) => {
          const lower = name.toLowerCase();
          let perFile = fileSymHits.get(path);
          if (!perFile) { perFile = new Set(); fileSymHits.set(path, perFile); }
          if (!perFile.has(lower)) {
            perFile.add(lower);
            symFreq.set(lower, (symFreq.get(lower) ?? 0) + 1);
          }
        };
        if (useHashFast) {
          for (const symKey of terms) {
            if (symKey.length < 3) continue;
            const sids = lookupHashTable(raw.symNameHash, symKey);
            if (!sids) continue;
            for (let i = 0; i < sids.length; i += 1) {
              const sid = sids[i];
              const path = raw.paths[raw.fileIdOfSym(sid)];
              if (dirtyPathSet.has(path) || (allowPath && !allowPath(path))) continue;
              recordSym(path, raw.symNames[sid]);
            }
          }
        } else {
          for (let fid = 0; fid < raw.N; fid += 1) {
            const path = raw.paths[fid];
            if (dirtyPathSet.has(path) || (allowPath && !allowPath(path))) continue;
            for (let sid = raw.symOffsets[fid]; sid < raw.symOffsets[fid + 1]; sid += 1) {
              const name = raw.symNames[sid];
              if (name.length < 3 || (prefilter && !prefilter.test(name))) continue;
              const lower = name.toLowerCase();
              if (terms.has(lower) || longTerms.some((term) => lower.includes(term))) recordSym(path, name);
            }
          }
        }
        for (const sym of overlaySymbols) {
          const name = String(sym.name ?? '');
          if (name.length < 3 || (prefilter && !prefilter.test(name))) continue;
          if (allowPath && !allowPath(sym.path)) continue;
          const lower = name.toLowerCase();
          if (terms.has(lower) || longTerms.some((term) => lower.includes(term))) recordSym(sym.path, name);
        }

        for (const { path, lower, segs, rawSegs } of matchedFiles) {
          let score = 0;
          const stem = stemOf(lower);
          if (stem.length >= 3 && terms.has(stem) && !common(segFreq.get(stem) ?? 0)) score += 4;
          const seenScope = new Set();
          for (const seg of rawSegs) {
            const word = scopeTokens.has(seg) ? seg : singular(seg);
            if (scopeTokens.has(word) && !seenScope.has(word)) { seenScope.add(word); score += 5; }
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
      raw.ensureIncoming();
      const { offsets: inOffsets, sources: inSources } = raw.getIncoming();
      const keepPaths = new Set(seeds);
      for (const path of seeds) {
        const fid = raw.pathToId.get(path);
        if (fid !== undefined) {
          if (!dirtyEdgeSrcs.has(path)) {
            for (let idx = raw.edgeOffsets[fid]; idx < raw.edgeOffsets[fid + 1]; idx += 1) {
              const k = raw.meta.edgeKinds[raw.edgeKindIds[idx]];
              if (k !== 'import' && k !== 'call') continue;
              const dst = raw.edgeTargets[idx];
              if (dst < raw.N && (!allowPath || allowPath(raw.paths[dst]))) keepPaths.add(raw.paths[dst]);
            }
          }
          for (let idx = inOffsets[fid]; idx < inOffsets[fid + 1]; idx += 1) {
            const srcPath = raw.paths[inSources[idx]];
            if (!dirtyEdgeSrcs.has(srcPath) && (!allowPath || allowPath(srcPath))) keepPaths.add(srcPath);
          }
        }
      }
      for (const edge of overlayEdges) {
        if (edge.kind !== 'import' && edge.kind !== 'call') continue;
        if (seeds.has(edge.src) && (!allowPath || allowPath(edge.dst))) keepPaths.add(edge.dst);
        if (seeds.has(edge.dst) && (!allowPath || allowPath(edge.src))) keepPaths.add(edge.src);
      }
      const kept = [...keepPaths].sort(cmp);
      const index = new Map(kept.map((path, i) => [path, i]));
      const localEdges = [];
      for (const srcPath of kept) {
        if (dirtyEdgeSrcs.has(srcPath)) continue;
        const srcId = raw.pathToId.get(srcPath);
        if (srcId === undefined) continue;
        for (let idx = raw.edgeOffsets[srcId]; idx < raw.edgeOffsets[srcId + 1]; idx += 1) {
          const k = raw.meta.edgeKinds[raw.edgeKindIds[idx]];
          if (k !== 'import' && k !== 'call') continue;
          const dst = raw.edgeTargets[idx];
          if (dst < raw.N && index.has(raw.paths[dst])) {
            localEdges.push({ src: srcPath, dst: raw.paths[dst], kind: k, weight: raw.edgeWeights[idx] });
          }
        }
      }
      for (const edge of overlayEdges) {
        if ((edge.kind === 'import' || edge.kind === 'call') && index.has(edge.src) && index.has(edge.dst)) {
          localEdges.push(edge);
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
        const fid = raw.pathToId.get(p);
        if (fid !== undefined) seedIds.add(fid);
      }
      const hop1Nodes = new Set();
      const hop1FileIds = new Set(seedIds);
      const coKindId = raw.meta.edgeKinds.indexOf('cochange');
      const useIndexed = Boolean(raw.symEdgeByFileOffsets && raw.symEdgeByFileIds && coKindId === -1);

      const visitHop1 = (i) => {
        if (skipOwners && skipOwners.has(raw.paths[raw.symEdgeOwnerFile[i]])) return;
        const sf = raw.symEdgeSrcFile[i];
        const df = raw.symEdgeDstFile[i];
        if (seedIds.has(sf)) {
          hop1Nodes.add(raw.decodeSymRef(raw.symEdgeDstType[i], raw.symEdgeDstVal[i]));
          if (df !== NULL_U32) hop1FileIds.add(df);
        }
        if (seedIds.has(df)) {
          hop1Nodes.add(raw.decodeSymRef(raw.symEdgeSrcType[i], raw.symEdgeSrcVal[i]));
          if (sf !== NULL_U32) hop1FileIds.add(sf);
        }
      };
      if (useIndexed) {
        const seen = new Set();
        for (const fid of seedIds) {
          for (let p = raw.symEdgeByFileOffsets[fid]; p < raw.symEdgeByFileOffsets[fid + 1]; p += 1) {
            const i = raw.symEdgeByFileIds[p];
            if (!seen.has(i)) { seen.add(i); visitHop1(i); }
          }
        }
      } else {
        for (let i = 0; i < raw.SE; i += 1) visitHop1(i);
      }
      for (const edge of narrowEdges) {
        const sf = pathOfSymNode(edge.src);
        const df = pathOfSymNode(edge.dst);
        if (seedPaths.has(sf)) {
          hop1Nodes.add(edge.dst);
          const id = raw.pathToId.get(df);
          if (id !== undefined) hop1FileIds.add(id);
        }
        if (seedPaths.has(df)) {
          hop1Nodes.add(edge.src);
          const id = raw.pathToId.get(sf);
          if (id !== undefined) hop1FileIds.add(id);
        }
      }

      const coEdges = [];
      if (raw.CC > 0) {
        raw.ensureCoByFile();
        const { offsets: coOff, ids: coIds } = raw.getCoByFile();
        for (const fid of seedIds) {
          for (let p = coOff[fid]; p < coOff[fid + 1]; p += 1) {
            const i = coIds[p];
            if (raw.coSrc[i] === fid) { hop1Nodes.add(`file:${raw.paths[raw.coDst[i]]}`); hop1FileIds.add(raw.coDst[i]); }
            if (raw.coDst[i] === fid) { hop1Nodes.add(`file:${raw.paths[raw.coSrc[i]]}`); hop1FileIds.add(raw.coSrc[i]); }
          }
        }
        const seenCo = new Set();
        for (const fid of hop1FileIds) {
          for (let p = coOff[fid]; p < coOff[fid + 1]; p += 1) {
            const i = coIds[p];
            if (seenCo.has(i)) continue;
            seenCo.add(i);
            const sKey = `file:${raw.paths[raw.coSrc[i]]}`;
            const dKey = `file:${raw.paths[raw.coDst[i]]}`;
            if (seedIds.has(raw.coSrc[i]) || seedIds.has(raw.coDst[i]) || hop1Nodes.has(sKey) || hop1Nodes.has(dKey)) {
              coEdges.push({ src: sKey, dst: dKey, kind: 'cochange', weight: raw.coConf[i] });
            }
          }
        }
      } else if (cochangeRows) {
        for (const { src, dst } of cochangeRows) {
          if (seedPaths.has(src)) { hop1Nodes.add(`file:${dst}`); const id = raw.pathToId.get(dst); if (id !== undefined) hop1FileIds.add(id); }
          if (seedPaths.has(dst)) { hop1Nodes.add(`file:${src}`); const id = raw.pathToId.get(src); if (id !== undefined) hop1FileIds.add(id); }
        }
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
      const visitLocal = (i) => {
        if (skipOwners && skipOwners.has(raw.paths[raw.symEdgeOwnerFile[i]])) return;
        const sf = raw.symEdgeSrcFile[i];
        const df = raw.symEdgeDstFile[i];
        const srcKey = raw.decodeSymRef(raw.symEdgeSrcType[i], raw.symEdgeSrcVal[i]);
        const dstKey = raw.decodeSymRef(raw.symEdgeDstType[i], raw.symEdgeDstVal[i]);
        if (seedIds.has(sf) || seedIds.has(df) || hop1Nodes.has(srcKey) || hop1Nodes.has(dstKey)) {
          localEdges.push(raw.hydrateSymEdge(i));
          if (sf !== NULL_U32) localPaths.add(raw.paths[sf]);
          if (df !== NULL_U32) localPaths.add(raw.paths[df]);
        }
      };
      if (useIndexed) {
        const seenEdges = new Set();
        for (const fid of hop1FileIds) {
          for (let p = raw.symEdgeByFileOffsets[fid]; p < raw.symEdgeByFileOffsets[fid + 1]; p += 1) {
            const i = raw.symEdgeByFileIds[p];
            if (!seenEdges.has(i)) { seenEdges.add(i); visitLocal(i); }
          }
        }
      } else {
        for (let i = 0; i < raw.SE; i += 1) visitLocal(i);
      }
      for (const edge of narrowEdges) {
        const sf = pathOfSymNode(edge.src);
        const df = pathOfSymNode(edge.dst);
        if (seedPaths.has(sf) || seedPaths.has(df) || hop1Nodes.has(edge.src) || hop1Nodes.has(edge.dst)) {
          localEdges.push(edge);
          if (sf) localPaths.add(sf);
          if (df) localPaths.add(df);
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
      const localSyms = view.symbolsForPaths(localPaths);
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
  return view;
}
