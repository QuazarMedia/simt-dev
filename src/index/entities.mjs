import { foldIdentifierText } from '../text/identifiers.mjs';
import { STOPWORDS } from '../text/tokens.mjs';
import { cmp } from '../util/sort.mjs';
import {
  BM25F_FIELDS, BM25F_WEIGHTS, LEGACY_BM25F_FIELDS, LEGACY_BM25F_WEIGHTS,
  V3_BM25F_FIELDS, V3_BM25F_WEIGHTS, fieldCandidateStatement, fieldProximity, fieldQueryTerms, queryPairs,
} from './bm25f.mjs';
import { searchBmwBm25F } from './bmw-index.mjs';
import { readSqliteBatch } from './persist.mjs';
import { readGraph, searchFtsBm25F } from './store.mjs';

const TERM = /\x60([^\x60\r\n]+)\x60|"([^"\r\n]+)"|(?:\.\/|\.{2}\/|\/)?[\p{L}\p{N}_$-]+(?:(?:[./]|::)[\p{L}\p{N}_$-]+)*/gu;
const V3_METADATA = V3_BM25F_FIELDS.filter((name) => name !== 'body' && name !== 'invocations' && name !== 'string_literals');
export const V4_METADATA = BM25F_FIELDS.filter((name) => name !== 'body' && name !== 'invocations' && name !== 'string_literals');
const BODY = ['body'];

const COMMON_SYMBOL_WORDS = new Set([
  'check', 'open', 'plan', 'run', 'map', 'test', 'status', 'error',
  'read', 'write', 'format', 'parse', 'score', 'rank', 'limit', 'index',
]);

export function queryEntities(task) {
  const seen = new Map();
  for (const [match, code, quoted] of String(task ?? '').normalize('NFKC').matchAll(TERM)) {
    const raw = (code ?? quoted ?? match).trim().replace(/^\.\//, '');
    if (!raw) continue;
    const isQuoted = Boolean(code ?? quoted);
    const prev = seen.get(raw);
    if (!prev || (isQuoted && !prev.quoted)) seen.set(raw, { raw, quoted: isQuoted });
  }
  return [...seen.values()];
}

const isDistinctiveIdentifier = (name) => /[a-z][A-Z]/.test(name) || /[_-]/.test(name) || /\d/.test(name);

function isCalibratedSymbol(name, symbol, df) {
  if (df > 3) return false;
  if (COMMON_SYMBOL_WORDS.has(name.toLowerCase())) return false;
  return symbol.exported === 1 || symbol.exported === true || isDistinctiveIdentifier(name);
}

const entityKey = (value) => foldIdentifierText(value).toLowerCase();

function add(map, key, value) {
  const bucket = map.get(key) ?? [];
  bucket.push(value);
  map.set(key, bucket);
}

function entityDirectory(files, symbols) {
  const paths = new Map();
  const names = new Map();
  for (const path of new Set(files.map((file) => typeof file === 'string' ? file : file.path))) {
    const parts = entityKey(path).split('/');
    for (let index = 0; index < parts.length; index += 1) add(paths, parts.slice(index).join('/'), path);
  }
  for (const symbol of symbols) {
    if (!symbol.name || !symbol.path) continue;
    const qualified = symbol.qualname ?? symbol.qualifiedName;
    const exported = symbol.exported === 1 || symbol.exported === true;
    add(names, entityKey(symbol.name), { path: symbol.path, name: symbol.name, qualified: false, exported });
    if (qualified && qualified !== symbol.name) {
      add(names, entityKey(qualified).replaceAll('::', '.'), { path: symbol.path, name: qualified, qualified: true, exported });
    }
  }
  return { paths, names };
}

function selectByDirectory(paths, context, current) {
  const candidates = [...new Set(paths)];
  if (candidates.length < 2) return candidates[0];
  const scored = candidates.map((path) => {
    const slash = path.lastIndexOf('/');
    const terms = slash < 0 ? [] : fieldQueryTerms(path.slice(0, slash));
    return { path, score: terms.filter((word) => (context.get(word) ?? 0) > Number(current.has(word))).length };
  }).sort((a, b) => b.score - a.score || cmp(a.path, b.path));
  return scored[0].score > scored[1].score ? scored[0].path : undefined;
}

export function createEntityResolver({
  files = [], symbols = [], csrView = null, _dirtyFiles = false, _dirtySymbols = false,
} = {}) {
  if (csrView?.hasEntityHash && (csrView.overlayAware || (!_dirtyFiles && !_dirtySymbols))) {
    return (task, { context = '' } = {}) => {
      const terms = queryEntities(task);
      const directory = terms.length ? csrView.lookupEntityDirectory(terms) : { paths: new Map(), names: new Map() };
      return resolveAnchors(task, directory ?? { paths: new Map(), names: new Map() }, context, terms);
    };
  }
  const directory = entityDirectory(files, symbols);
  return (task, { context = '' } = {}) => resolveAnchors(task, directory, context);
}

function filteredDirectory(files, symbols, terms, csrView = null) {
  const paths = new Map();
  const names = new Map();
  if (!terms.length) return { paths, names };
  if (csrView?.hasEntityHash && (!files || !files.length)) {
    return csrView.lookupEntityDirectory(terms);
  }
  const wanted = new Set(terms.map(({ raw }) => entityKey(raw)));
  const wantedBasenames = new Set([...wanted].map((target) => {
    const slash = target.lastIndexOf('/');
    return slash < 0 ? target : target.slice(slash + 1);
  }));
  const wantedSymbols = new Set([...wanted].map((k) => k.replaceAll('::', '.')));
  const asciiOnly = /^[\x00-\x7f]+$/;
  for (const entry of files) {
    const path = typeof entry === 'string' ? entry : entry.path;
    const slash = path.lastIndexOf('/');
    const base = slash < 0 ? path : path.slice(slash + 1);
    const baseKey = asciiOnly.test(base) ? base.toLowerCase() : entityKey(base);
    if (!wantedBasenames.has(baseKey)) continue;
    const key = asciiOnly.test(path) ? path.toLowerCase() : entityKey(path);
    for (const target of wanted) {
      if (key === target || key.endsWith('/' + target)) add(paths, target, path);
    }
  }
  const wantedLengths = new Set();
  for (const sym of wantedSymbols) wantedLengths.add(sym.length);
  if (csrView) {
    csrView.scanEntitySymbols(wantedSymbols, wantedLengths, asciiOnly, entityKey, (k, hit) => add(names, k, hit));
    return { paths, names };
  }
  for (const symbol of symbols) {
    const name = symbol.name;
    if (!name || !symbol.path) continue;
    let exported = null;
    if (wantedLengths.has(name.length)) {
      const symKey = asciiOnly.test(name) ? name.toLowerCase() : entityKey(name);
      if (wantedSymbols.has(symKey)) {
        exported = symbol.exported === 1 || symbol.exported === true;
        add(names, symKey, { path: symbol.path, name, qualified: false, exported });
      }
    }
    const qualified = symbol.qualname ?? symbol.qualifiedName;
    if (qualified && qualified !== name && (wantedLengths.has(qualified.length) || qualified.includes('::'))) {
      const qualKey = (asciiOnly.test(qualified) ? qualified.toLowerCase() : entityKey(qualified)).replaceAll('::', '.');
      if (wantedSymbols.has(qualKey)) {
        exported ??= symbol.exported === 1 || symbol.exported === true;
        add(names, qualKey, { path: symbol.path, name: qualified, qualified: true, exported });
      }
    }
  }
  return { paths, names };
}

export function resolveEntityAnchors(task, { files = [], symbols = [], csrView = null } = {}) {
  const terms = queryEntities(task);
  return resolveAnchors(task, filteredDirectory(files, symbols, terms, csrView), '', terms);
}

export function resolveAnchors(task, { paths, names }, shared, precomputedTerms = null) {
  const terms = precomputedTerms ?? queryEntities(task);
  const contexts = terms.map(({ raw }) => new Set(fieldQueryTerms(raw)));
  const context = new Map(fieldQueryTerms(shared).map((word) => [word, 1]));
  for (const words of contexts) {
    for (const word of words) context.set(word, (context.get(word) ?? 0) + 1);
  }
  const results = new Map();
  for (const [index, { raw, quoted }] of terms.entries()) {
    const key = entityKey(raw);
    const matching = paths.get(key) ?? [];
    const exact = matching.find((path) => path === raw);
    const exactFold = matching.filter((path) => entityKey(path) === key);
    const path = exact ?? selectByDirectory(exactFold.length ? exactFold : matching, context, contexts[index]);
    if (path) {
      const hits = results.get(path) ?? [];
      hits.push({ kind: entityKey(path) === key ? 'path' : 'suffix', query: raw, matched: path });
      results.set(path, hits);
    }

    if (STOPWORDS.has(key)) continue;
    const allSymbols = names.get(key.replaceAll('::', '.')) ?? [];
    const df = new Set(allSymbols.map(({ path: symbolPath }) => symbolPath)).size;
    const calibrated = quoted
      ? allSymbols
      : allSymbols.filter((symbol) => symbol.qualified || isCalibratedSymbol(symbol.name, symbol, df));
    if (!calibrated.length) continue;
    const caseMatches = calibrated.filter(({ name }) => name.replaceAll('::', '.') === raw.replaceAll('::', '.'));
    const candidates = caseMatches.length ? caseMatches : calibrated;
    const target = selectByDirectory(candidates.map(({ path }) => path), context, contexts[index]);
    if (!target) continue;
    const hits = results.get(target) ?? [];
    for (const symbol of candidates.filter(({ path }) => path === target)) {
      const kind = symbol.qualified ? 'qualified-symbol' : 'symbol';
      if (!hits.some((hit) => hit.kind === kind && hit.query === raw && hit.matched === symbol.name)) {
        hits.push(quoted ? { kind, query: raw, matched: symbol.name, quoted: true } : { kind, query: raw, matched: symbol.name });
      }
    }
    results.set(target, hits);
  }
  return new Map([...results].sort(([a], [b]) => cmp(a, b)).map(([path, hits]) => [path,
    hits.sort((a, b) => cmp(a.kind, b.kind) || cmp(a.query, b.query) || cmp(a.matched, b.matched)),
  ]));
}

const round = (value) => Math.round(value * 1e6) / 1e6;
const ANCHOR_POINTS = Object.freeze({ path: 4, suffix: 3, 'qualified-symbol': 2, symbol: 1.5 });

function normalizeHits(rows) {
  const highest = rows.reduce((top, row) => Math.max(top, row.score), 0);
  return new Map(rows.map(({ path, score }) => [path, highest > 0 ? score / highest : 0]));
}

export function fuseEntitySignals(anchors, metadata, body, proximity, pairs) {
  const fieldsByPath = normalizeHits(metadata);
  const bodyByPath = normalizeHits(body);
  const paths = new Set([...anchors.keys(), ...fieldsByPath.keys(), ...bodyByPath.keys(), ...proximity.keys()]);
  return [...paths].map((path) => {
    const matches = anchors.get(path) ?? [];
    const pathScore = Math.max(0, ...matches.filter(({ kind }) => kind === 'path' || kind === 'suffix')
      .map(({ kind }) => ANCHOR_POINTS[kind]));
    const symbolScore = Math.max(0, ...matches.filter(({ kind }) => kind === 'symbol' || kind === 'qualified-symbol')
      .map(({ kind }) => ANCHOR_POINTS[kind]));
    const phrase = [...(proximity.get(path) ?? [])].sort((a, b) => a - b).map((index) => pairs[index]);
    const components = {
      path: pathScore, symbol: symbolScore,
      bm25f: round(fieldsByPath.get(path) ?? 0),
      proximity: round(pairs.length ? 0.75 * phrase.length / pairs.length : 0),
      section: round((bodyByPath.get(path) ?? 0) * 0.5),
    };
    const tier1 = matches.some(({ kind, quoted }) =>
      kind === 'path' || kind === 'suffix' || kind === 'qualified-symbol' || quoted === true);
    const tier = tier1 ? 1 : symbolScore ? 2 : components.bm25f || components.proximity ? 3 : 4;
    const score = Object.values(components).reduce((total, value) => total + value, 0);
    return { path, tier, score, components, matches, phrase };
  }).sort((a, b) => a.tier - b.tier || b.score - a.score || cmp(a.path, b.path));
}

const ASCII_ONLY = /^[\x00-\x7f]+$/;

async function sqliteDirectoryAndProximity(root, terms, pairs, {
  dirtyPathSet = null, overlayFiles = null, overlaySymbols = null, useDirectory = true, includeProximity = false,
  fields = V3_BM25F_FIELDS, expectedBuild = null, expectedTree = null,
} = {}) {
  const paths = new Map();
  const names = new Map();
  const wanted = [...new Set(terms.map(({ raw }) => entityKey(raw)))];
  const wantedSymbols = [...new Set(wanted.map((k) => k.replaceAll('::', '.')))];
  const allAsciiSymbols = wantedSymbols.every((k) => ASCII_ONLY.test(k));
  const doDir = useDirectory && terms.length > 0 && allAsciiSymbols;
  let doProx = includeProximity && pairs.length > 0;
  let bmwProxRows = null;
  if (doProx && root) {
    const pairTerms = [...new Set(pairs.flat())];
    const bmwProx = await searchBmwBm25F(root, pairTerms.join(' '), {
      fields, limit: 96, hydrateRows: true, expectedBuild, expectedTree,
    });
    if (bmwProx) {
      bmwProxRows = bmwProx.rows;
      doProx = false;
    }
  }
  if (!doDir && !doProx) {
    return {
      directory: terms.length === 0 ? { paths, names, ok: true } : { ok: false },
      proximity: { hits: bmwProxRows ? fieldProximity(bmwProxRows, pairs, { fields }) : new Map(), error: null },
    };
  }
  const runBatch = async (columns, weights) => {
    const batch = [];
    let dirIdx = -1;
    let proxIdx = -1;
    if (doDir) {
      dirIdx = batch.length;
      batch.push(
        ['select 1 as ok from path_suffixes limit 1'],
        ["select 1 as ok from sources where kind = 'blob' limit 1"],
        ['select suffix, path from path_suffixes where suffix in (select value from json_each(?))', [JSON.stringify(wanted)]],
        [
          `select s.path as path, n.name as name, json_extract(n.props, '$.exported') as exported
           from nodes n join sources s on s.id = n.source_id
           where s.kind = 'blob' and n.kind = 'symbol' and lower(n.name) in (select value from json_each(?))`,
          [JSON.stringify(wantedSymbols)],
        ],
      );
    }
    if (doProx) {
      proxIdx = batch.length;
      const pairTerms = [...new Set(pairs.flat())];
      const active = fields.filter((name) => columns.includes(name));
      const [sql, params] = fieldCandidateStatement(pairTerms, active, 96, { columns, weights });
      batch.push([sql, params]);
    }
    const res = await readSqliteBatch(root, batch, { legacySql: null });
    return { ...res, dirIdx, proxIdx };
  };
  let { results, error, dirIdx, proxIdx } = await runBatch(BM25F_FIELDS, BM25F_WEIGHTS);
  if (doProx && error && String(error.message ?? error).includes('no such column')) {
    ({ results, error, dirIdx, proxIdx } = await runBatch(V3_BM25F_FIELDS, V3_BM25F_WEIGHTS));
  }
  if (doProx && error && String(error.message ?? error).includes('no such column')) {
    ({ results, error, dirIdx, proxIdx } = await runBatch(LEGACY_BM25F_FIELDS, LEGACY_BM25F_WEIGHTS));
  }
  let directory = { ok: false };
  if (doDir && !error) {
    const hasSuffixes = (results?.[dirIdx]?.length ?? 0) > 0;
    const hasSources = (results?.[dirIdx + 1]?.length ?? 0) > 0;
    if (hasSuffixes || !hasSources) {
      for (const row of results?.[dirIdx + 2] ?? []) {
        if (dirtyPathSet?.has(row.path)) continue;
        add(paths, row.suffix, row.path);
      }
      for (const row of results?.[dirIdx + 3] ?? []) {
        if (dirtyPathSet?.has(row.path)) continue;
        add(names, entityKey(row.name), {
          path: row.path,
          name: row.name,
          qualified: false,
          exported: row.exported === 1 || row.exported === true,
        });
      }
      if (dirtyPathSet?.size && (overlayFiles?.length || overlaySymbols?.length)) {
        const over = filteredDirectory(overlayFiles ?? [], overlaySymbols ?? [], terms);
        for (const [k, vals] of over.paths) {
          for (const v of vals) add(paths, k, v);
        }
        for (const [k, vals] of over.names) {
          for (const v of vals) add(names, k, v);
        }
      }
      directory = { paths, names, ok: true };
    }
  }
  const proxRows = bmwProxRows ?? (doProx ? (results?.[proxIdx] ?? []) : []);
  return {
    directory,
    proximity: { hits: (doProx || bmwProxRows) ? fieldProximity(proxRows, pairs, { fields }) : new Map(), error: doProx ? (error ?? null) : null },
  };
}

export function exactEntityCandidates(task, graph) {
  const anchors = resolveEntityAnchors(task, graph);
  const candidates = fuseEntitySignals(anchors, [], [], new Map(), []);
  return { anchors, candidates };
}

/** Rank from an already-built index, or from explicit fielded rows for live overlays. */
export async function searchEntityCandidates(root, task, {
  files, symbols, csrView = null, fts, stats = null, fields = V3_BM25F_FIELDS,
  _sqliteSynced = false, _dirtyPathSet = null, _overlayFiles = null, _overlaySymbols = null,
  expectedBuild = null, expectedTree = null,
} = {}) {
  const pairs = queryPairs(task);
  const terms = queryEntities(task);
  const metaFields = fields === BM25F_FIELDS ? V4_METADATA : V3_METADATA;
  const canUseCsrDir = Boolean(
    csrView?.hasEntityHash
    && (!(_dirtyPathSet?.size > 16))
    && (files === undefined || _sqliteSynced === true || !files.length),
  );
  const canUseSqliteDir = !canUseCsrDir && Boolean(root && (files === undefined || _sqliteSynced === true));
  const [sqliteRes, metadata, body] = await Promise.all([
    sqliteDirectoryAndProximity(root, terms, pairs, {
      dirtyPathSet: _dirtyPathSet,
      overlayFiles: _overlayFiles,
      overlaySymbols: _overlaySymbols,
      useDirectory: canUseSqliteDir,
      includeProximity: fts === undefined,
      fields,
      expectedBuild,
      expectedTree,
    }),
    searchFtsBm25F(root, task, { fts, fields: metaFields, stats, hydrateRows: false, expectedBuild, expectedTree }),
    searchFtsBm25F(root, task, { fts, fields: BODY, stats, hydrateRows: false, expectedBuild, expectedTree }),
  ]);
  const proximity = fts === undefined ? sqliteRes.proximity : { hits: fieldProximity(fts, pairs, { fields }), error: fts.error };
  let dir = sqliteRes.directory;
  if (canUseCsrDir) {
    if (csrView.overlayAware) {
      dir = terms.length === 0 ? { paths: new Map(), names: new Map(), ok: true } : csrView.lookupEntityDirectory(terms);
    } else {
      dir = terms.length === 0 ? { paths: new Map(), names: new Map(), ok: true } : csrView.lookupEntityDirectory(terms, _dirtyPathSet);
      if (dir?.ok && _dirtyPathSet?.size && (_overlayFiles?.length || _overlaySymbols?.length)) {
        const over = filteredDirectory(_overlayFiles ?? [], _overlaySymbols ?? [], terms);
        for (const [k, vals] of over.paths) {
          for (const v of vals) add(dir.paths, k, v);
        }
        for (const [k, vals] of over.names) {
          for (const v of vals) add(dir.names, k, v);
        }
      }
    }
  }
  let graphError = null;
  if (!dir.ok) {
    const graph = files && (symbols || csrView) ? { files, symbols: symbols ?? [], csrView } : await readGraph(root);
    graphError = graph.files?.error ?? graph.symbols?.error ?? null;
    dir = filteredDirectory(graph.files, graph.symbols ?? [], terms, graph.csrView ?? null);
  }
  const anchors = resolveAnchors(task, dir, '', terms);
  return {
    anchors,
    candidates: fuseEntitySignals(anchors, metadata, body, proximity.hits, pairs),
    error: graphError ?? metadata.error ?? body.error ?? proximity.error ?? null,
  };
}
