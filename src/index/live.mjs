import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';

import { git, gitPaths } from '../sys/git.mjs';
import { cmp } from '../util/sort.mjs';
import { bindSymbols, BINDING_VERSION, symbolNodePaths } from './bind.mjs';
import { createOverlayCsrView } from './csr-overlay.mjs';
import { readCsrSnapshot } from './csr-snapshot.mjs';
import { createImportResolver, extract, resolveImports } from './extract.mjs';
import { readCochange, readLiveSnapshot, readNarrowBindings } from './graph-read.mjs';
import { buildOverlay, filterAllowed, readWorktreeFile, revisionOf } from './overlay.mjs';
import { gitIndexStamp, readSqliteRows, treeDigest } from './persist.mjs';
import {
  BLOB_CAP, blobSizes, blobTexts, buildFieldedFtsBodies, buildFtsBodies,
  langOf, lsFiles, packageOf, readEmbeddings,
} from './store.mjs';

const FAST_UNSAFE = /(?:^|\/)(?:\.|\.\.|\.env(?:\.[^/]*)?)(?:\/|$)/u;
function safePath(path) {
  return path.length > 0 && !path.startsWith('/') && !path.endsWith('/') && !path.includes('//') && !FAST_UNSAFE.test(path);
}

// `status --porcelain` names a path from the repository's top level whatever the working
// directory, where `ls-files` names it from the directory. With a root below the top, the
// two lists then disagree on every path, and a file outside the root appears at all.
async function worktreeChanges(root) {
  const [prefix, records] = await Promise.all([
    git(root, ['rev-parse', '--show-prefix']),
    gitPaths(root, ['status', '--porcelain=v1', '--untracked-files=all', '--no-renames', '--', '.'], {
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    }),
  ]);
  const base = prefix.replace(/\n$/u, '');
  const changes = new Map();
  for (const record of records) {
    const full = record.slice(3);
    if (!full.startsWith(base)) continue;
    const path = full.slice(base.length);
    const status = record.slice(0, 2);
    const deleted = status[1] === 'D' || status === 'D ';
    if (!deleted || !changes.has(path)) changes.set(path, { path, status: deleted ? 'deleted' : 'modified' });
  }
  return [...changes.values()];
}

/**
 * What a line count may read. The deny list `candidatePaths` applies is about what the index
 * may hold, which is not a statement about what is long: `.simt/docs/plans/` is where this
 * tool tells a repository to keep its trackers, and a tracker is a file like any other.
 */
export function countablePaths(changes) {
  return changes.filter(({ path }) => safePath(path));
}

export function candidatePaths(changes, policy) {
  return filterAllowed(changes.filter(({ path }) => safePath(path) && (policy?.allows?.(path) ?? true)), policy).allowed;
}

export function readWorktreeState(root) {
  return Promise.all([lsFiles(root), worktreeChanges(root)]);
}

/** For readers that only need to identify a live path, with no content reads. */
export async function livePaths(root, { policy } = {}) {
  const [listed, dirty] = await readWorktreeState(root);
  const paths = new Set(candidatePaths(listed, policy).map(({ path }) => path));
  for (const change of candidatePaths(dirty, policy)) {
    if (change.status === 'deleted') paths.delete(change.path);
    else paths.add(change.path);
  }
  return [...paths].sort(cmp);
}

function parseFile(root, path, body, file, options) {
  const pulled = extract(path, body, file.lang, { references: options.binding });
  const { imports, symbols, ...bindings } = pulled;
  return {
    file: { ...file, imports, ...bindings, resolution: 'builtin' },
    symbols,
    fts: options.text ? buildFtsBodies(path, symbols, body, root) : [],
    fielded: options.fielded ? buildFieldedFtsBodies(path, symbols, body, root) : [],
  };
}

function keyed(rows, field) {
  const grouped = new Map();
  for (const row of rows) {
    const key = row[field];
    const prior = grouped.get(key);
    if (prior) prior.push(row);
    else grouped.set(key, [row]);
  }
  return grouped;
}

function edgeKey({ src, kind, dst }) {
  return JSON.stringify([src, kind, dst]);
}

/**
 * Reconcile cached staged blobs and dirty files without writing the index.
 * Callers on a latency-sensitive surface can refuse the transient cold build.
 */
export async function loadLiveGraph(root, options = {}) {
  const { build = true, text = false, fielded = false, nativeLexical = false, binding = false,
    embed = false, cochange = false, policy, retainTargets = [], rangePaths = [],
    checkScope = false } = options;
  const useStampFast = Boolean(nativeLexical && !options.gitState);
  let snapshot;
  let listed = null;
  let changes;
  let embeddings;
  let changesets;
  let stampMatched = false;

  // A stamp git wrote within the last second can be a torn read, so it cannot vouch for the
  // tree; the snapshot's tree comparison then needs a real digest, and binding undefined
  // crashes node:sqlite. Unsafe (or absent) stamps take the slow path that computes one.
  const stamp = useStampFast ? await gitIndexStamp(root) : null;
  const fastStamp = stamp?.safe ? stamp.stamp : null;
  const csrEligible = Boolean(useStampFast && !text && !policy && retainTargets.length === 0 && rangePaths.length === 0 && !checkScope);
  let csr = null;
  let csrMetaMap = null;

  if (fastStamp !== null) {
    if (csrEligible) {
      const [csrRes, metaRes, chgRes, embRes] = await Promise.all([
        readCsrSnapshot(root),
        readSqliteRows(root, "select key, value from meta where key in ('tree','build','fts_fields','git_index_stat','binding_version')"),
        worktreeChanges(root),
        embed ? readEmbeddings(root) : [],
      ]);
      changes = chgRes;
      embeddings = embRes;
      if (!metaRes.error && metaRes.rows?.length) {
        csrMetaMap = Object.fromEntries(metaRes.rows.map(({ key, value }) => [key, value]));
        const csrMetaOk = Boolean(csrRes && csrMetaMap.build && csrRes.meta.build === csrMetaMap.build
          && csrRes.meta.tree === csrMetaMap.tree
          && (!fielded || csrRes.meta.ftsFields === '1')
          && (!binding || csrRes.meta.bindingVersion === BINDING_VERSION));
        if (csrMetaOk) {
          if (csrMetaMap.git_index_stat === fastStamp) {
            csr = csrRes;
          } else {
            listed = await lsFiles(root);
            if (treeDigest(listed) === csrMetaMap.tree) csr = csrRes;
          }
        }
      }
    }
    if (!csr) {
      [snapshot, changes, embeddings, changesets] = await Promise.all([
        readLiveSnapshot(root, {
          text, fielded: false, binding, indexStat: fastStamp,
          bindingEdits: false, lightweight: true, rangePaths,
        }),
        changes ?? worktreeChanges(root),
        embeddings ?? (embed ? readEmbeddings(root) : []),
        cochange ? readCochange(root) : [],
      ]);
      stampMatched = Boolean(fastStamp && !snapshot.error && snapshot.meta.build && snapshot.meta.git_index_stat === fastStamp);
    }
  } else {
    const gitState = options.gitState ?? readWorktreeState(root);
    if (csrEligible) {
      const [csrRes, metaRes, gitPair, embRes] = await Promise.all([
        readCsrSnapshot(root),
        readSqliteRows(root, "select key, value from meta where key in ('tree','build','fts_fields','git_index_stat','binding_version')"),
        gitState,
        embed ? readEmbeddings(root) : [],
      ]);
      [listed, changes] = gitPair;
      embeddings = embRes;
      if (!metaRes.error && metaRes.rows?.length) {
        csrMetaMap = Object.fromEntries(metaRes.rows.map(({ key, value }) => [key, value]));
        if (csrRes && csrMetaMap.build && csrRes.meta.build === csrMetaMap.build
          && csrRes.meta.tree === csrMetaMap.tree && treeDigest(listed) === csrMetaMap.tree
          && (!fielded || csrRes.meta.ftsFields === '1')
          && (!binding || csrRes.meta.bindingVersion === BINDING_VERSION)) {
          csr = csrRes;
        }
      }
      if (!csr) {
        const dirtyCodeList = changes.filter(({ path, status }) => status !== 'deleted' && langOf(path, root) !== '').map(({ path }) => path);
        const hasDeletedCode = changes.some(({ path, status }) => status === 'deleted' && langOf(path, root) !== '');
        [snapshot, changesets] = await Promise.all([
          readLiveSnapshot(root, {
            text, fielded: false, binding, tree: treeDigest(listed),
            bindingEdits: dirtyCodeList.length > 0 || hasDeletedCode,
            dirtyPaths: hasDeletedCode ? [] : dirtyCodeList,
            lightweight: true, rangePaths,
          }),
          cochange ? readCochange(root) : [],
        ]);
      }
    } else {
      const snapshotState = binding || nativeLexical ? Promise.resolve(gitState).then(([l, dirty]) => {
        const dirtyCodeList = dirty.filter(({ path, status }) => status !== 'deleted' && langOf(path, root) !== '').map(({ path }) => path);
        const hasDeletedCode = dirty.some(({ path, status }) => status === 'deleted' && langOf(path, root) !== '');
        return readLiveSnapshot(root, {
          text, fielded: fielded && !nativeLexical, binding, tree: treeDigest(l),
          bindingEdits: dirtyCodeList.length > 0 || hasDeletedCode,
          dirtyPaths: hasDeletedCode ? [] : dirtyCodeList,
          lightweight: nativeLexical, rangePaths,
        });
      }) : readLiveSnapshot(root, { text, fielded });
      let gitPair;
      [snapshot, gitPair, embeddings, changesets] = await Promise.all([
        snapshotState, gitState, embed ? readEmbeddings(root) : [], cochange ? readCochange(root) : [],
      ]);
      [listed, changes] = gitPair;
    }
  }

  if (csr) {
    const allowedCsr = candidatePaths(changes, policy);
    const csrReads = new Map();
    let csrCanonical;
    const csrOverlay = await buildOverlay({
      changes: allowedCsr,
      read: async (path) => {
        csrCanonical ??= await realpath(root);
        const bytes = await readWorktreeFile(csrCanonical, path, BLOB_CAP);
        if (bytes === null) return null;
        const body = bytes.toString('utf8');
        csrReads.set(path, body);
        return body;
      },
    });
    const csrTombstones = new Set(csrOverlay.tombstones.map(({ path }) => path));
    const csrOverlayNodes = new Map(csrOverlay.nodes.map((node) => [node.source, node]));
    const csrProblems = new Set(csrOverlay.unreadable);
    if (csrTombstones.size === 0 && csrProblems.size === 0 && csrOverlayNodes.size <= 16) {
      let hasUnsafe = false;
      const csrView = csr.csrView;
      for (const path of csrOverlayNodes.keys()) {
        if (FAST_UNSAFE.test(path)) { hasUnsafe = true; break; }
      }
      const addedCode = [...csrOverlayNodes.keys()].some((path) => csrView.fileId(path) < 0 && langOf(path, root) !== '');
      if (!hasUnsafe && !addedCode) {
        const baseGraph = csr.materializeGraph({ includeHits: true });
        if (csrOverlayNodes.size === 0) {
          if (embed) baseGraph.embeddings = embeddings;
          if (!cochange) {
            Object.defineProperty(baseGraph, 'cochange', { value: [], enumerable: true, configurable: true, writable: true });
          }
          baseGraph._dirtyFiles = false;
          baseGraph._dirtyPathSet = null;
          baseGraph._sqliteSynced = true;
          baseGraph._worktreeChanges = changes.map((c) => c.path);
          baseGraph._gitIndexStat = csr.meta.gitIndexStat ?? fastStamp ?? null;
          baseGraph.generatedRegions = Array.isArray(csr.meta.generatedRegions) ? csr.meta.generatedRegions : null;
          baseGraph.freshness = { state: 'current', base: 'current' };
          baseGraph.basis = {
            index: { build: csr.meta.build ?? null, tree: csr.meta.tree ?? null },
            overlay: { applied: false, revision: csrOverlay.revision, readPaths: [], unreadable: [] },
          };
          return baseGraph;
        }
        const packageCache = new Map();
        const parsedDirty = new Map();
        const dirtyCodePaths = [];
        const addedPaths = [];
        const overlayFiles = [];
        const overlaySymbols = [];
        const fieldedRows = [];
        for (const [path, node] of csrOverlayNodes) {
          const fid = csrView.fileId(path);
          const old = fid >= 0 ? csrView.fileInfo(path) : null;
          const body = csrReads.get(path);
          const lang = old?.lang || langOf(path, root);
          const file = {
            path, lang, blob: null, bytes: Buffer.byteLength(body),
            pkg: old?.pkg ?? await packageOf(root, path, packageCache),
            provenance: 'worktree', revision: node.revision,
          };
          const parsed = parseFile(root, path, body, file, { text: false, fielded, binding });
          parsedDirty.set(path, { file, parsed });
          overlayFiles.push(file);
          if (parsed.symbols.length) overlaySymbols.push(...parsed.symbols);
          if (parsed.fielded.length) fieldedRows.push(...parsed.fielded);
          if (fid < 0) addedPaths.push(path);
          if (lang) dirtyCodePaths.push(path);
        }
        addedPaths.sort(cmp);
        const overlayEdges = [];
        const dirtyEdgeSrcs = new Set(dirtyCodePaths);
        if (dirtyCodePaths.length > 0) {
          const addedSet = new Set(addedPaths);
          const pathSetAdapter = {
            has: (p) => csrView.hasPath(p) || addedSet.has(p),
            [Symbol.iterator]: function* () {
              yield* csrView.paths;
              yield* addedPaths;
            },
          };
          const resolveImport = createImportResolver(pathSetAdapter);
          for (const path of dirtyCodePaths) {
            const { file, parsed } = parsedDirty.get(path);
            for (const edge of resolveImports(path, parsed.file.imports ?? [], pathSetAdapter, file.lang, resolveImport)) {
              overlayEdges.push({ ...edge, provenance: 'worktree' });
            }
          }
        }
        let narrowScope = null;
        let narrowEdges = [];
        if (binding && dirtyCodePaths.length > 0 && csr.meta.bindingVersion === BINDING_VERSION) {
          narrowScope = new Set(dirtyCodePaths);
          for (const path of dirtyCodePaths) {
            for (const p of csrView.importersOf(path)) narrowScope.add(p);
            for (const p of csrView.outImportsOf(path)) narrowScope.add(p);
          }
          for (const edge of overlayEdges) {
            if (edge.kind === 'import' && csrView.hasPath(edge.dst)) narrowScope.add(edge.dst);
          }
          const symbolTargetPaths = new Set(narrowScope);
          for (const path of narrowScope) {
            for (const dst of csrView.outImportsOf(path)) symbolTargetPaths.add(dst);
          }
          for (const edge of overlayEdges) {
            if (edge.kind === 'import' && csrView.hasPath(edge.dst)) symbolTargetPaths.add(edge.dst);
          }
          const needFromDb = [...symbolTargetPaths].filter((path) => !parsedDirty.has(path));
          const byPath = new Map();
          for (const path of needFromDb) {
            const info = csrView.fileInfo(path);
            if (info) byPath.set(path, info);
          }
          let dbBindings = null;
          const parsedNeighbours = new Map();
          if (needFromDb.length > 0 && needFromDb.length <= 16) {
            try {
              const bodies = await Promise.all(needFromDb.map((path) => readFile(join(root, path), 'utf8')));
              for (let i = 0; i < needFromDb.length; i += 1) {
                const path = needFromDb[i];
                const row = byPath.get(path);
                if (!row) continue;
                parsedNeighbours.set(path, parseFile(root, path, bodies[i], row, { text: false, fielded: false, binding: true }).file);
              }
            } catch {
              parsedNeighbours.clear();
            }
          }
          if (needFromDb.length > 0 && parsedNeighbours.size < needFromDb.length) {
            dbBindings = await readNarrowBindings(root, needFromDb);
          }
          const evidence = [];
          for (const path of symbolTargetPaths) {
            const dirtyEntry = parsedDirty.get(path);
            if (dirtyEntry) evidence.push(dirtyEntry.parsed.file);
            else if (parsedNeighbours.has(path)) evidence.push(parsedNeighbours.get(path));
            else {
              const extra = dbBindings?.get(path);
              const row = byPath.get(path);
              if (row && extra) evidence.push({ ...row, ...extra });
            }
          }
          const scopeSymbols = [
            ...(needFromDb.length ? csrView.symbolsForPaths(new Set(needFromDb)) : []),
            ...overlaySymbols.filter(({ path }) => symbolTargetPaths.has(path)),
          ];
          const { ownerRows } = bindSymbols(evidence, scopeSymbols);
          narrowEdges = [...ownerRows]
            .filter(([path]) => narrowScope.has(path))
            .flatMap(([path, owner]) =>
              owner.edges.map((edge) => ({ path, ...edge, provenance: csrReads.has(path) ? 'worktree' : 'committed' })));
        }
        const dirtyPathSet = new Set(parsedDirty.keys());
        const overlayCsrView = createOverlayCsrView(csrView, {
          dirtyPathSet, addedPaths, overlayFiles, overlaySymbols,
          overlayEdges, dirtyEdgeSrcs, narrowScope, narrowEdges,
        });
        let cachedFiles = null;
        let cachedSymbols = null;
        let cachedEdges = null;
        let cachedSymbolGraph = null;
        const out = {
          fts: [], fieldedRows,
          embeddings: embed ? embeddings.filter(({ path }) => !csrReads.has(path)) : [],
          stale: false, ranges: new Map(),
          nativeLexical: csr.meta.ftsFields === '1',
          csrView: overlayCsrView,
          _dirtyFiles: true,
          _dirtySymbols: parsedDirty.size > 0,
          _dirtyEdges: dirtyCodePaths.length > 0,
          _dirtyBinding: binding && dirtyCodePaths.length > 0,
          _dirtyPathSet: dirtyPathSet,
          _overlayFiles: overlayFiles,
          _overlaySymbols: overlaySymbols,
          _sqliteSynced: true,
          _worktreeChanges: changes.map((c) => c.path),
          _gitIndexStat: csr.meta.gitIndexStat ?? fastStamp ?? null,
          generatedRegions: Array.isArray(csr.meta.generatedRegions) ? csr.meta.generatedRegions : null,
          freshness: { state: 'current', base: 'current' },
          basis: {
            index: { build: csr.meta.build ?? null, tree: csr.meta.tree ?? null },
            overlay: { applied: csrOverlay.nodes.length > 0, revision: csrOverlay.revision, readPaths: csrOverlay.readPaths, unreadable: [] },
          },
        };
        Object.defineProperties(out, {
          files: {
            enumerable: true, configurable: true,
            get() {
              if (!cachedFiles) {
                cachedFiles = [...baseGraph.files];
                for (const [path, { file }] of parsedDirty) {
                  const fid = csrView.fileId(path);
                  if (fid >= 0) cachedFiles[fid] = file;
                  else {
                    let lo = 0; let hi = cachedFiles.length;
                    while (lo < hi) { const mid = (lo + hi) >>> 1; if (cmp(cachedFiles[mid].path, path) < 0) lo = mid + 1; else hi = mid; }
                    cachedFiles.splice(lo, 0, file);
                  }
                }
              }
              return cachedFiles;
            },
          },
          symbols: {
            enumerable: true, configurable: true,
            get() {
              if (!cachedSymbols) {
                cachedSymbols = baseGraph.symbols.filter(({ path }) => !dirtyPathSet.has(path));
                if (overlaySymbols.length) cachedSymbols.push(...overlaySymbols);
              }
              return cachedSymbols;
            },
          },
          edges: {
            enumerable: true, configurable: true,
            get() {
              if (!cachedEdges) {
                cachedEdges = dirtyEdgeSrcs.size
                  ? [...baseGraph.edges.filter(({ src }) => !dirtyEdgeSrcs.has(src)), ...overlayEdges]
                  : baseGraph.edges;
              }
              return cachedEdges;
            },
          },
          symbolGraph: {
            enumerable: true, configurable: true,
            get() {
              if (!cachedSymbolGraph) {
                const baseSg = baseGraph.symbolGraph;
                cachedSymbolGraph = (narrowScope && baseSg)
                  ? { ...baseSg, edges: [...baseSg.edges.filter(({ path }) => !narrowScope.has(path)), ...narrowEdges] }
                  : baseSg;
              }
              return cachedSymbolGraph;
            },
          },
        });
        if (cochange) {
          const desc = Object.getOwnPropertyDescriptor(baseGraph, 'cochange');
          if (desc) Object.defineProperty(out, 'cochange', desc);
          else out.cochange = [];
        } else {
          out.cochange = [];
        }
        const hitsDesc = Object.getOwnPropertyDescriptor(baseGraph, 'hits');
        if (hitsDesc) Object.defineProperty(out, 'hits', hitsDesc);
        return out;
      }
    }
    // CSR ineligible due to unsafe/added/deleted/overflow overlay: fetch snapshot from SQLite.
    const dirtyCodeList = changes.filter(({ path, status }) => status !== 'deleted' && langOf(path, root) !== '').map(({ path }) => path);
    const hasDeletedCode = changes.some(({ path, status }) => status === 'deleted' && langOf(path, root) !== '');
    [snapshot, changesets] = await Promise.all([
      readLiveSnapshot(root, {
        text, fielded: false, binding,
        ...(fastStamp !== null ? { indexStat: fastStamp, bindingEdits: false } : {
          tree: treeDigest(listed),
          bindingEdits: dirtyCodeList.length > 0 || hasDeletedCode,
          dirtyPaths: hasDeletedCode ? [] : dirtyCodeList,
        }),
        lightweight: true, rangePaths,
      }),
      cochange ? readCochange(root) : [],
    ]);
    stampMatched = Boolean(fastStamp && !snapshot.error && snapshot.meta.build && snapshot.meta.git_index_stat === fastStamp);
  }

  const result = { files: [], symbols: [], edges: [], fts: [], fieldedRows: [], embeddings: [] };
  if (snapshot.error || (!build && !snapshot.meta.build)) {
    return { ...result, cold: true, broken: Boolean(snapshot.error), indexError: snapshot.error ?? null };
  }

  const allowed = candidatePaths(changes, policy);
  const reads = new Map();
  let canonicalRoot;
  const overlay = await buildOverlay({
    changes: allowed,
    read: async (path) => {
      canonicalRoot ??= await realpath(root);
      const bytes = await readWorktreeFile(canonicalRoot, path, BLOB_CAP);
      if (bytes === null) return null;
      const body = bytes.toString('utf8');
      reads.set(path, body);
      return body;
    },
  });
  const tombstones = new Set(overlay.tombstones.map(({ path }) => path));
  const overlayNodes = new Map(overlay.nodes.map((node) => [node.source, node]));
  const problems = new Set(overlay.unreadable);

  if (
    stampMatched && !text && !policy && retainTargets.length === 0 && rangePaths.length === 0 && !checkScope
    && tombstones.size === 0 && problems.size === 0 && overlayNodes.size <= 16
    && (!fielded || snapshot.meta.fts_fields === '1')
    && (!binding || snapshot.binding?.version === BINDING_VERSION)
  ) {
    let hasUnsafe = false;
    const matchedDirty = new Map();
    for (const row of snapshot.files) {
      if (FAST_UNSAFE.test(row.path)) { hasUnsafe = true; break; }
      if (overlayNodes.has(row.path)) matchedDirty.set(row.path, row);
    }
    const addedPaths = [...overlayNodes.keys()].filter((path) => !matchedDirty.has(path));
    const addedCode = addedPaths.some((path) => langOf(path, root) !== '');
    if (!hasUnsafe && !addedCode) {
      const packageCache = new Map();
      const parsedDirty = new Map();
      const dirtyCodePaths = [];
      for (const [path, node] of overlayNodes) {
        const old = matchedDirty.get(path);
        const body = reads.get(path);
        const lang = old?.lang || langOf(path, root);
        const file = {
          path, lang, blob: null, bytes: Buffer.byteLength(body),
          pkg: old?.pkg ?? await packageOf(root, path, packageCache),
          provenance: 'worktree', revision: node.revision,
        };
        const parsed = parseFile(root, path, body, file, { text: false, fielded, binding });
        parsedDirty.set(path, { file, parsed });
        if (lang) dirtyCodePaths.push(path);
      }

      const files = new Array(snapshot.files.length);
      for (let i = 0; i < snapshot.files.length; i += 1) {
        const row = snapshot.files[i];
        const dirtyEntry = parsedDirty.get(row.path);
        files[i] = dirtyEntry ? dirtyEntry.file : {
          path: row.path, lang: row.lang, blob: row.blob, bytes: row.bytes, pkg: row.pkg,
          provenance: 'committed', revision: `staged:${row.blob}`,
        };
      }
      if (addedPaths.length > 0) {
        for (const path of addedPaths) {
          const entry = parsedDirty.get(path).file;
          let lo = 0;
          let hi = files.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (cmp(files[mid].path, path) < 0) lo = mid + 1;
            else hi = mid;
          }
          files.splice(lo, 0, entry);
        }
      }

      let symbols = snapshot.symbols;
      let edges = snapshot.edges;
      const fieldedRows = [];
      if (parsedDirty.size > 0) {
        symbols = snapshot.symbols.filter(({ path }) => !parsedDirty.has(path));
        for (const { parsed } of parsedDirty.values()) {
          if (parsed.symbols.length) symbols.push(...parsed.symbols);
          if (parsed.fielded.length) fieldedRows.push(...parsed.fielded);
        }
        if (dirtyCodePaths.length > 0) {
          const pathSet = new Set(files.map(({ path }) => path));
          const resolveImport = createImportResolver(pathSet);
          edges = snapshot.edges.filter(({ src }) => !parsedDirty.has(src));
          for (const path of dirtyCodePaths) {
            const { file, parsed } = parsedDirty.get(path);
            for (const edge of resolveImports(path, parsed.file.imports ?? [], pathSet, file.lang, resolveImport)) {
              edges.push({ ...edge, provenance: 'worktree' });
            }
          }
        }
      }

      let symbolGraph = snapshot.binding;
      if (binding && dirtyCodePaths.length > 0 && symbolGraph) {
        const narrowScope = new Set(dirtyCodePaths);
        for (const { src, dst, kind } of snapshot.edges) {
          if (kind && kind !== 'import') continue;
          if (narrowScope.has(dst)) narrowScope.add(src);
          else if (narrowScope.has(src)) narrowScope.add(dst);
        }
        const needFromDb = [...narrowScope].filter((path) => !parsedDirty.has(path));
        const byPath = new Map();
        if (needFromDb.length > 0) {
          const needSet = new Set(needFromDb);
          for (const row of files) {
            if (needSet.has(row.path)) {
              byPath.set(row.path, row);
              if (byPath.size === needSet.size) break;
            }
          }
        }
        // For small narrow scopes (<= 8 untouched neighbours), parsing the local
        // files directly avoids spawning an extra sqlite3 process (~14 ms).
        let dbBindings = null;
        const parsedNeighbours = new Map();
        if (needFromDb.length > 0 && needFromDb.length <= 8) {
          try {
            const bodies = await Promise.all(needFromDb.map((path) => readFile(join(root, path), 'utf8')));
            for (let i = 0; i < needFromDb.length; i += 1) {
              const path = needFromDb[i];
              const row = byPath.get(path);
              if (!row) continue;
              parsedNeighbours.set(path, parseFile(root, path, bodies[i], row, { text: false, fielded: false, binding: true }).file);
            }
          } catch {
            parsedNeighbours.clear();
          }
        }
        if (needFromDb.length > 0 && parsedNeighbours.size < needFromDb.length) {
          dbBindings = await readNarrowBindings(root, needFromDb);
        }
        const evidence = [];
        for (const path of narrowScope) {
          const dirtyEntry = parsedDirty.get(path);
          if (dirtyEntry) {
            evidence.push(dirtyEntry.parsed.file);
          } else if (parsedNeighbours.has(path)) {
            evidence.push(parsedNeighbours.get(path));
          } else {
            const extra = dbBindings?.get(path);
            const row = byPath.get(path);
            if (row && extra) evidence.push({ ...row, ...extra });
          }
        }
        const scopeSymbols = symbols.filter(({ path }) => narrowScope.has(path));
        const { ownerRows } = bindSymbols(evidence, scopeSymbols);
        const keptEdges = symbolGraph.edges.filter(({ path }) => !narrowScope.has(path));
        const updatedEdges = [...ownerRows].flatMap(([path, owner]) =>
          owner.edges.map((edge) => ({ path, ...edge, provenance: reads.has(path) ? 'worktree' : 'committed' })));
        symbolGraph = { ...symbolGraph, edges: [...keptEdges, ...updatedEdges] };
      }

      return {
        files, symbols, edges, fts: [], fieldedRows,
        embeddings: embed ? embeddings.filter(({ path }) => !reads.has(path)) : [],
        symbolGraph, stale: false, ranges: new Map(),
        cochange: changesets,
        nativeLexical: nativeLexical && snapshot.meta.fts_fields === '1',
        _worktreeChanges: changes.map((c) => c.path),
        _gitIndexStat: snapshot.meta.git_index_stat ?? fastStamp ?? null,
        generatedRegions: snapshot.meta.generated_regions_json ? JSON.parse(snapshot.meta.generated_regions_json) : null,
        freshness: { state: 'current', base: 'current' },
        basis: {
          index: { build: snapshot.meta.build ?? null, tree: snapshot.meta.tree ?? null },
          overlay: {
            applied: overlay.nodes.length > 0, revision: overlay.revision,
            readPaths: overlay.readPaths, unreadable: [],
          },
        },
      };
    }
  }

  if (listed === null) {
    listed = await lsFiles(root);
    const dirtyCodeList = changes.filter(({ path, status }) => status !== 'deleted' && langOf(path, root) !== '').map(({ path }) => path);
    const hasDeletedCode = changes.some(({ path, status }) => status === 'deleted' && langOf(path, root) !== '');
    if (binding && (dirtyCodeList.length > 0 || hasDeletedCode || treeDigest(listed) !== snapshot.meta.tree)) {
      snapshot = await readLiveSnapshot(root, {
        text, fielded: false, binding, tree: treeDigest(listed),
        bindingEdits: dirtyCodeList.length > 0 || hasDeletedCode,
        dirtyPaths: hasDeletedCode ? [] : dirtyCodeList,
        lightweight: true, rangePaths,
      });
    }
  }

  const base = new Map(candidatePaths(snapshot.files, policy).map((file) => [file.path, file]));
  const eligible = candidatePaths(listed, policy);
  const staged = new Map(eligible.map((file) => [file.path, file]));
  const paths = new Set([...staged.keys(), ...overlayNodes.keys()]);
  for (const path of tombstones) paths.delete(path);
  const mismatched = treeDigest(listed) !== snapshot.meta.tree;
  const stagedChanges = eligible.filter((file) => !tombstones.has(file.path) && !reads.has(file.path) && !problems.has(file.path)
    && (file.blob !== base.get(file.path)?.blob || (fielded && snapshot.meta.fts_fields !== '1')));
  const allowedBlobs = build ? stagedChanges.filter(({ path, mode }) => mode.startsWith('100') && (text || fielded || langOf(path, root))) : [];
  const sizes = await blobSizes(root, allowedBlobs.map(({ blob }) => blob));
  const blobBodies = await blobTexts(root, allowedBlobs.filter(({ blob }) => sizes.get(blob) <= BLOB_CAP).map(({ blob }) => blob));
  const symbolRows = keyed(snapshot.symbols, 'path');
  const legacyRows = keyed(snapshot.fts, 'ref');
  const fieldRows = keyed(snapshot.fieldedRows, 'ref');
  const cachedEdges = keyed(snapshot.edges, 'src');
  const packageCache = new Map();
  const changedPathSet = paths.size !== base.size || [...paths].some((path) => !base.has(path));
  const resolvePaths = new Set([...paths, ...retainTargets]);
  const resolveImport = createImportResolver(resolvePaths);
  const dirtyCodePaths = [...new Set([...overlayNodes.keys(), ...problems, ...stagedChanges
    .filter(({ path, blob }) => blob !== base.get(path)?.blob).map(({ path }) => path)])]
    .filter((path) => base.get(path)?.lang || langOf(path, root));
  const dirtyCode = dirtyCodePaths.length > 0;
  const narrowRebind = Boolean(
    binding && nativeLexical && dirtyCode && !changedPathSet && !mismatched
    && problems.size === 0 && dirtyCodePaths.length <= 16
    && snapshot.binding?.version === BINDING_VERSION,
  );
  let narrowScope = null;
  if (narrowRebind) {
    narrowScope = new Set(dirtyCodePaths);
    for (const { src, dst, kind } of snapshot.edges) {
      if (kind && kind !== 'import') continue;
      if (narrowScope.has(dst)) narrowScope.add(src);
      else if (narrowScope.has(src)) narrowScope.add(dst);
    }
  }
  const canRebind = binding && !narrowRebind && (dirtyCode || (changedPathSet && !nativeLexical) || snapshot.binding?.version !== BINDING_VERSION);
  const evidence = [];
  const wantedRanges = new Set(rangePaths);
  const ranges = new Map();
  for (const path of [...paths].sort(cmp)) {
    const old = base.get(path);
    const entry = staged.get(path);
    const node = overlayNodes.get(path);
    const stagedBody = blobBodies.get(entry?.blob);
    const body = reads.get(path) ?? stagedBody ?? undefined;
    const stagedSame = entry && entry.blob === old?.blob;
    const lang = old?.lang || langOf(path, root);
    const missingRead = problems.has(path) || (!stagedSame && !node && stagedBody === undefined && lang && entry?.mode !== '120000');
    if (missingRead) problems.add(path);
    const file = {
      path, lang, blob: node ? null : entry?.blob ?? null,
      bytes: body === undefined ? old?.bytes ?? sizes.get(entry?.blob) ?? 0 : Buffer.byteLength(body),
      pkg: old?.pkg ?? await packageOf(root, path, packageCache),
      provenance: node ? 'worktree' : 'committed',
      revision: node?.revision ?? (entry ? revisionOf('staged', entry.blob) : null),
    };
    const kept = stagedSame && entry.mode.startsWith('100') && !node && !missingRead;
    const regenerated = body !== undefined && !kept ? parseFile(root, path, body, file, { text, fielded, binding }) : null;
    const cachedSymbols = symbolRows.get(path) ?? [];
    const selected = regenerated ?? (kept ? {
      file: old, symbols: cachedSymbols, fts: legacyRows.get(path) ?? [],
      fielded: fielded && body !== undefined ? buildFieldedFtsBodies(path, cachedSymbols, body, root) : fieldRows.get(path) ?? [],
    } : null);
    result.files.push(file);
    if (!selected) continue;
    result.symbols.push(...selected.symbols);
    result.fts.push(...selected.fts);
    result.fieldedRows.push(...selected.fielded);
    if (canRebind || (narrowRebind && narrowScope.has(path)) || wantedRanges.has(path)) {
      const { bindings, imports, ...source } = selected.file;
      const parsed = {
        ...source,
        imports: typeof imports === 'string' ? JSON.parse(imports) : imports ?? [],
        ...(bindings ? JSON.parse(bindings) : {}),
      };
      if (canRebind || (narrowRebind && narrowScope.has(path))) evidence.push(parsed);
      if (wantedRanges.has(path)) ranges.set(path, parsed.chunk?.scopes ?? []);
    }
    const useCached = !regenerated && (!changedPathSet && retainTargets.length === 0 || selected.file.resolution === 'adapter');
    const rawImports = selected.file.imports;
    const edges = useCached ? cachedEdges.get(path) ?? [] : resolveImports(path, typeof rawImports === 'string' ? JSON.parse(rawImports) : rawImports ?? [], resolvePaths, lang, resolveImport);
    result.edges.push(...edges.map((edge) => ({ ...edge, provenance: node ? 'worktree' : 'committed' })));
  }
  if (embed) result.embeddings = embeddings.filter(({ path }) => paths.has(path) && !reads.has(path)
    && !problems.has(path) && staged.get(path)?.blob === base.get(path)?.blob);
  let symbolGraph = snapshot.binding;
  if (canRebind) {
    const { ownerRows, bindingCoverage, unresolved, starExports } = bindSymbols(evidence, result.symbols);
    const fromCache = new Map((snapshot.binding?.edges ?? []).map((edge) => [edgeKey(edge), edge]));
    const edges = [...ownerRows].flatMap(([path, owner]) => owner.edges.map((edge) => {
      const old = fromCache.get(edgeKey(edge));
      const live = reads.has(path) || !old || old.viaBarrels.join('\0') !== edge.viaBarrels.join('\0')
        || old.lines.join('\0') !== edge.lines.join('\0');
      return { path, ...edge, provenance: live ? 'worktree' : 'committed' };
    }));
    symbolGraph = { edges, bindingCoverage, unresolved, starExports, version: BINDING_VERSION };
  } else if (narrowRebind && symbolGraph) {
    const scopeSymbols = result.symbols.filter(({ path }) => narrowScope.has(path));
    const { ownerRows } = bindSymbols(evidence, scopeSymbols);
    const keptEdges = symbolGraph.edges
      .filter(({ path }) => !narrowScope.has(path))
      .map((row) => ({ ...row, provenance: 'committed' }));
    const updatedEdges = [...ownerRows].flatMap(([path, owner]) =>
      owner.edges.map((edge) => ({ path, ...edge, provenance: reads.has(path) ? 'worktree' : 'committed' })));
    symbolGraph = { ...symbolGraph, edges: [...keptEdges, ...updatedEdges] };
  } else if (symbolGraph) {
    const nodes = base.size === snapshot.files.length && !changedPathSet ? null : symbolNodePaths(paths, symbolGraph.edges);
    symbolGraph.edges = symbolGraph.edges.filter(({ src, dst }) => !nodes || (nodes.has(src) && nodes.has(dst)))
      .map((row) => ({ ...row, provenance: 'committed' }));
    symbolGraph.unresolved = symbolGraph.unresolved.filter(({ path }) => paths.has(path));
    symbolGraph.starExports = symbolGraph.starExports.filter((path) => paths.has(path));
  }
  const stale = problems.size > 0 || (!build && mismatched);
  return {
    ...result, symbolGraph, stale, ranges,
    ...(checkScope ? { previousEdges: snapshot.edges } : {}),
    ...(!mismatched && !changedPathSet && !problems.size && overlay.nodes.length === 0 && tombstones.size === 0 ? { _sqliteSynced: true } : {}),
    cochange: changesets.filter(({ src, dst }) => paths.has(src) && paths.has(dst)),
    nativeLexical: nativeLexical && snapshot.meta.fts_fields === '1',
    _worktreeChanges: changes.map((c) => c.path),
    _gitIndexStat: snapshot.meta.git_index_stat ?? fastStamp ?? null,
    generatedRegions: snapshot.meta.generated_regions_json ? JSON.parse(snapshot.meta.generated_regions_json) : null,
    freshness: { state: stale ? 'stale' : 'current', base: snapshot.meta.build ? mismatched ? 'stale' : 'current' : 'cold' },
    basis: {
      index: { build: snapshot.meta.build ?? null, tree: snapshot.meta.tree ?? null },
      overlay: { applied: overlay.nodes.length > 0 || tombstones.size > 0, revision: overlay.revision,
        readPaths: overlay.readPaths, unreadable: [...problems].sort(cmp) },
    },
  };
}
