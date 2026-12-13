import { dirname, posix } from 'node:path';

import { STOPWORDS } from '../text/tokens.mjs';
import { cmp } from '../util/sort.mjs';
import { fieldQueryTerms, fieldTokens } from './bm25f.mjs';
import { isUntangledCommit } from './commit-ir.mjs';

export const DOC_EXPANSION_STATE_DDL = `create table if not exists doc_expansion_state(
  source_id integer primary key,
  first_fts_rowid integer not null,
  history_terms text not null,
  anchor_terms text not null
);
create index if not exists idx_doc_expansion_nonempty on doc_expansion_state(source_id) where history_terms != '' or anchor_terms != '';
create table if not exists doc_anchor_refs(
  source_id integer not null,
  target text not null,
  terms text not null
);
create index if not exists idx_doc_anchor_refs_source on doc_anchor_refs(source_id);
create index if not exists idx_doc_anchor_refs_target on doc_anchor_refs(target);`;

const HISTORY_COMMIT_CAP = 20;
const HISTORY_TERM_CAP = 40;
const ANCHOR_TERM_CAP = 32;

const COMMIT_NOISE = new Set([
  'add', 'added', 'adds', 'chore', 'clean', 'cleanup', 'commit', 'doc', 'docs',
  'feat', 'fix', 'fixed', 'fixes', 'implement', 'implemented', 'init', 'initial',
  'lint', 'merge', 'minor', 'misc', 'move', 'moved', 'perf', 'refactor', 'remove',
  'removed', 'rename', 'renamed', 'revert', 'style', 'test', 'tests', 'todo',
  'update', 'updated', 'updates', 'use', 'using', 'wip',
]);

function fileStem(path) {
  const slash = path.lastIndexOf('/');
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  return base.replace(/\.(?:test|spec)\.[^.]+$/i, '').replace(/\.[^.]+$/i, '');
}

/** Extract relative markdown `[label](target)` links from a document. */
export function extractMarkdownLinks(filePath, text) {
  if (!text || typeof text !== 'string') return [];
  const dir = dirname(filePath);
  const links = [];
  const seen = new Set();
  const re = /\[([^\]\n]{1,160})\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (const match of text.matchAll(re)) {
    const label = match[1].trim();
    let rawTarget = match[2].trim();
    if (!label || !rawTarget || rawTarget.startsWith('#')) continue;
    if (/^[a-z][a-z0-9+.-]*:/i.test(rawTarget)) continue;
    rawTarget = rawTarget.split('#')[0].split('?')[0];
    if (!rawTarget) continue;
    const resolved = posix.normalize(dir === '.' ? rawTarget : posix.join(dir, rawTarget));
    if (resolved.startsWith('..')) continue;
    const key = `${resolved}\0${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ target: resolved, text: label });
  }
  return links;
}

export function commitSubjectTokens(record) {
  return fieldQueryTerms(record?.subject ?? '')
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t) && !COMMIT_NOISE.has(t) && !/^\d+$/.test(t));
}

/**
 * Doc2Query-- style usefulness filter over untangled commit subjects:
 * keeps subject tokens from the last 20 untangled commits per file only when
 * they raise the file's BM25F score on that commit's subject without raising a
 * non-gold file above it at index time.
 */
export function computeHistoryTerms(commitRecords, {
  root = null,
  eligible = null,
  termDf = null,
  docCount = 0,
  baseScoresForCommit = null,
  ownIdentTokensByPath = null,
  tokensOf = commitSubjectTokens,
} = {}) {
  const untangled = [];
  const commitTokenFileCounts = new Map();
  const commitTokenCount = new Map();
  const fileCommitCount = new Map();
  const fileTokenCounts = new Map();
  const fileTotalTokens = new Map();

  for (const record of commitRecords ?? []) {
    const unique = [...new Set(record?.paths ?? [])].sort(cmp);
    if (!isUntangledCommit(unique, root)) continue;
    const live = eligible ? unique.filter((p) => eligible.has(p)) : unique;
    if (!live.length) continue;
    const tokens = tokensOf(record);
    if (!tokens.length) continue;
    untangled.push({ paths: live, tokens, subject: record?.subject ?? '' });
    for (const tok of new Set(tokens)) {
      commitTokenCount.set(tok, (commitTokenCount.get(tok) ?? 0) + 1);
      let set = commitTokenFileCounts.get(tok);
      if (!set) {
        set = new Set();
        commitTokenFileCounts.set(tok, set);
      }
      for (const p of live) set.add(p);
    }
    for (const p of live) {
      fileCommitCount.set(p, (fileCommitCount.get(p) ?? 0) + 1);
      let ft = fileTokenCounts.get(p);
      if (!ft) {
        ft = new Map();
        fileTokenCounts.set(p, ft);
      }
      for (const tok of tokens) {
        ft.set(tok, (ft.get(tok) ?? 0) + 1);
        fileTotalTokens.set(p, (fileTotalTokens.get(p) ?? 0) + 1);
      }
    }
  }

  const N = Math.max(docCount, eligible?.size ?? 0, 1);
  const totalCommits = Math.max(1, untangled.length);
  const perFileCommits = new Map();
  for (const entry of untangled) {
    for (const path of entry.paths) {
      let list = perFileCommits.get(path);
      if (!list) {
        list = [];
        perFileCommits.set(path, list);
      }
      if (list.length < HISTORY_COMMIT_CAP) list.push(entry);
    }
  }

  // Evaluate usefulness per commit once, then project kept tokens to files.
  const keptForCommit = untangled.map((entry) => {
    const goldSet = new Set(entry.paths);
    const kept = [];
    let baseScores = null;
    if (baseScoresForCommit) {
      const relevantPaths = new Set(goldSet);
      for (const tok of entry.tokens) {
        const files = commitTokenFileCounts.get(tok);
        if (files) for (const f of files) relevantPaths.add(f);
      }
      baseScores = baseScoresForCommit(entry, relevantPaths);
    }

    for (const tok of entry.tokens) {
      const corpusDf = termDf?.get(tok) ?? 0;
      if (N >= 16 && corpusDf > Math.max(24, Math.floor(N * 0.15))) continue;
      const spread = commitTokenFileCounts.get(tok)?.size ?? 0;
      if (totalCommits >= 10 && spread > Math.max(12, Math.floor(N * 0.15))) continue;
      const commitSpread = commitTokenCount.get(tok) ?? 0;
      if (totalCommits >= 20 && commitSpread > Math.max(4, Math.floor(totalCommits * 0.10))) continue;
      const idf = Math.log(1 + (N - corpusDf + 0.5) / (corpusDf + 0.5));
      if (!(idf > 0)) continue;

      if (baseScores) {
        const gain = idf * ((1.2 * 2.2) / (1.2 + 1.2));
        const candidateFiles = commitTokenFileCounts.get(tok) ?? new Set();
        let hurtsGold = false;
        let minGoldAfter = Infinity;
        for (const gPath of goldSet) {
          const b = baseScores.get(gPath) ?? 0;
          const after = b + gain;
          if (after < minGoldAfter) minGoldAfter = after;
        }
        for (const nonGold of candidateFiles) {
          if (goldSet.has(nonGold)) continue;
          const bNon = baseScores.get(nonGold) ?? 0;
          if (bNon + gain > 0.85 * minGoldAfter) {
            hurtsGold = true;
            break;
          }
        }
        if (hurtsGold) continue;
      }
      kept.push(tok);
    }
    return kept;
  });

  const commitIdxByEntry = new Map(untangled.map((entry, idx) => [entry, idx]));
  const result = new Map();
  for (const [path, entries] of perFileCommits) {
    const churn = fileCommitCount.get(path) ?? entries.length;
    const cap = Math.max(8, Math.floor(40 / Math.sqrt(1 + churn / 8)));
    const ownIdents = ownIdentTokensByPath?.get(path);
    const ft = fileTokenCounts.get(path);
    const fTotal = Math.max(1, fileTotalTokens.get(path) ?? 1);
    const candidates = new Map();

    for (const entry of entries) {
      const idx = commitIdxByEntry.get(entry);
      for (const tok of keptForCommit[idx] ?? []) {
        if (ownIdents?.has(tok) || candidates.has(tok)) continue;
        const pTermGivenFile = (ft?.get(tok) ?? 1) / fTotal;
        const pTerm = Math.max(1e-6, (commitTokenCount.get(tok) ?? 1) / totalCommits);
        const pmi = Math.log(pTermGivenFile / pTerm);
        if (N >= 16 && totalCommits >= 10 && churn >= 3 && (churn / totalCommits) <= 0.35 && pmi < 1.5) continue;
        const corpusDf = termDf?.get(tok) ?? 0;
        const idf = Math.log(1 + (N - corpusDf + 0.5) / (corpusDf + 0.5));
        candidates.set(tok, pmi * idf);
      }
    }
    const sorted = [...candidates.entries()]
      .sort((a, b) => (Math.abs(b[1] - a[1]) > 1e-12 ? b[1] - a[1] : 0))
      .slice(0, cap)
      .map(([tok]) => tok);
    if (sorted.length) result.set(path, sorted.join(' '));
  }
  return result;
}

function addAnchorTokens(byTarget, targetPath, rawText) {
  if (!targetPath || !rawText) return;
  const tokens = fieldTokens(rawText);
  if (!tokens) return;
  let set = byTarget.get(targetPath);
  if (!set) {
    set = new Set();
    byTarget.set(targetPath, set);
  }
  for (const tok of tokens.split(' ')) {
    if (!tok || tok.length < 2 || STOPWORDS.has(tok)) continue;
    set.add(tok);
  }
}

const ANCHOR_HUB_INDEGREE = 8;

function isPlanOrReviewDoc(path) {
  return /(?:^|\/)docs\/(?:plans|reviews)\//i.test(String(path ?? ''));
}

function isDocTarget(path) {
  const lower = String(path ?? '').toLowerCase();
  return /\.(?:md|mdx|rst|txt)$/.test(lower) || /(?:^|\/)docs?\//.test(lower);
}

/**
 * Compute `anchor_terms` per target path from:
 *  - import binding aliases (`namedImports` / `reexports` local aliases)
 *  - importer filename stems (`import` edges `src -> dst`, skipped for hubs >= 8)
 *  - titles of ADRs whose `simt-affects` names the file
 *  - link text of Markdown docs linking to the file (excluding plans/reviews on code)
 */
export function computeAnchorTerms({
  importEdges = [],
  bindingsByPath = new Map(),
  resolvedImportsByPath = new Map(),
  adrAffects = [],
  docLinks = [],
  eligible = null,
  termDf = null,
  docCount = 0,
  ownIdentTokensByPath = null,
} = {}) {
  const byTarget = new Map();
  const importersByTarget = new Map();

  for (const { src, dst } of importEdges) {
    if (!src || !dst || src === dst || (eligible && !eligible.has(dst))) continue;
    let set = importersByTarget.get(dst);
    if (!set) {
      set = new Set();
      importersByTarget.set(dst, set);
    }
    set.add(src);
  }

  for (const [dst, srcs] of importersByTarget) {
    if (srcs.size >= ANCHOR_HUB_INDEGREE) continue;
    for (const src of srcs) {
      addAnchorTokens(byTarget, dst, fileStem(src));
    }
  }

  for (const [srcPath, bindings] of bindingsByPath) {
    const resolved = resolvedImportsByPath.get(srcPath);
    for (const imp of bindings?.namedImports ?? []) {
      const spec = imp.spec ?? imp.source;
      const target = resolved?.get(spec) ?? spec;
      if (!target || (eligible && !eligible.has(target))) continue;
      if (imp.local && imp.local !== 'default') addAnchorTokens(byTarget, target, imp.local);
    }
  }

  for (const { path, title } of adrAffects) {
    if (!path || !title || (eligible && !eligible.has(path))) continue;
    addAnchorTokens(byTarget, path, title);
  }

  for (const { src, target, text } of docLinks) {
    if (!target || !text || (eligible && !eligible.has(target))) continue;
    if (src && isPlanOrReviewDoc(src) && !isDocTarget(target)) continue;
    addAnchorTokens(byTarget, target, text);
  }

  const N = Math.max(docCount, eligible?.size ?? 0, 1);
  const out = new Map();
  for (const [path, set] of byTarget) {
    const ownSet = ownIdentTokensByPath?.get(path) ?? null;
    const stemTokens = new Set(fieldTokens(fileStem(path)).split(' ').filter(Boolean));
    const filtered = [...set].filter((tok) => {
      if (ownSet?.has(tok) || stemTokens.has(tok)) return false;
      if (!termDf || N < 16) return true;
      return (termDf.get(tok) ?? 0) <= Math.max(24, Math.floor(N * 0.12));
    });
    if (termDf) {
      filtered.sort((a, b) => (termDf.get(a) ?? 0) - (termDf.get(b) ?? 0) || cmp(a, b));
    } else {
      filtered.sort(cmp);
    }
    const inDeg = importersByTarget.get(path)?.size ?? 0;
    const cap = Math.max(4, Math.floor(16 / Math.sqrt(1 + inDeg / 4)));
    if (filtered.length > 0) out.set(path, filtered.slice(0, Math.min(ANCHOR_TERM_CAP, cap)).join(' '));
  }
  return out;
}

/**
 * Incrementally maintain `history_terms` and `anchor_terms` inside SQLite for
 * `fts` first-section rows without scanning unchanged files at 50k scale.
 */
export function syncDocExpansionInDb(db, {
  ids,
  commitRecords = null,
  changedPaths = [],
  removedPaths = [],
  docLinksBySource = null,
  resolveImportFn = null,
  root = null,
  firstFtsRowidBySource = new Map(),
  rebuildAll = false,
} = {}) {
  db.exec(DOC_EXPANSION_STATE_DDL);
  if (!ids || ids.size === 0) return;

  if (rebuildAll || removedPaths.length > 0) {
    db.exec('delete from doc_expansion_state where source_id not in (select id from sources where kind = \'blob\')');
  }

  // Record newly inserted first-section FTS rowids for changed files.
  const upsertState = db.prepare(`insert into doc_expansion_state(source_id, first_fts_rowid, history_terms, anchor_terms)
    values (?, ?, ?, ?)
    on conflict(source_id) do update set
      first_fts_rowid = excluded.first_fts_rowid,
      history_terms = excluded.history_terms,
      anchor_terms = excluded.anchor_terms`);
  const updateFtsCols = db.prepare('update fts set history_terms = ?, anchor_terms = ? where rowid = ?');

  const stateCount = rebuildAll
    ? 0
    : (db.prepare('select count(*) as n from doc_expansion_state').get()?.n ?? 0);
  const sparseIncremental = !rebuildAll && stateCount > 0 && (stateCount + firstFtsRowidBySource.size >= ids.size);

  const existingState = new Map();
  if (sparseIncremental) {
    for (const row of db.prepare(
      "select source_id, first_fts_rowid, history_terms, anchor_terms from doc_expansion_state where history_terms != '' or anchor_terms != ''",
    ).all()) {
      existingState.set(row.source_id, row);
    }
    if (changedPaths.length > 0) {
      const changedIds = [];
      for (const p of changedPaths) {
        const entry = ids.get(p);
        if (entry) changedIds.push(entry.sourceId);
      }
      if (changedIds.length > 0) {
        for (const row of db.prepare(
          'select source_id, first_fts_rowid, history_terms, anchor_terms from doc_expansion_state where source_id in (select value from json_each(?))',
        ).all(JSON.stringify(changedIds))) {
          existingState.set(row.source_id, row);
        }
      }
    }
  } else {
    for (const row of db.prepare('select source_id, first_fts_rowid, history_terms, anchor_terms from doc_expansion_state').all()) {
      existingState.set(row.source_id, row);
    }
    // If cold or rebuildAll, backfill any missing `first_fts_rowid` in one pass.
    if (rebuildAll || existingState.size < ids.size - firstFtsRowidBySource.size) {
      for (const row of db.prepare('select n.source_id, min(f.rowid) as first_rowid from fts f join nodes n on n.id = f.node_id group by n.source_id').all()) {
        if (!firstFtsRowidBySource.has(row.source_id)) firstFtsRowidBySource.set(row.source_id, row.first_rowid);
      }
    }
  }

  const eligible = new Set(ids.keys());

  const docCount = db.prepare('select count(*) as n from lexical_files').get()?.n ?? ids.size;
  const dfCache = new Map();
  let termDf;
  if (rebuildAll) {
    for (const row of db.prepare('select term, df from term_stats').all()) {
      dfCache.set(row.term, row.df);
    }
    termDf = dfCache;
  } else {
    const dfStmt = db.prepare('select df from term_stats where term = ?');
    termDf = {
      get(term) {
        if (dfCache.has(term)) return dfCache.get(term);
        const df = dfStmt.get(term)?.df;
        dfCache.set(term, df);
        return df;
      },
    };
  }

  // 1. History terms: compute only if commitRecords supplied (cochange changed/rebuilt) or rebuildAll.
  let historyMap = null;
  if (Array.isArray(commitRecords)) {
    const commitPathList = [];
    const seenCommitPath = new Set();
    for (const rec of commitRecords) {
      const paths = rec?.paths ?? [];
      if (!isUntangledCommit(paths, root)) continue;
      for (const p of paths) {
        if (eligible.has(p) && !seenCommitPath.has(p)) {
          seenCommitPath.add(p);
          commitPathList.push(p);
        }
      }
    }
    const ownIdentTokensByPath = new Map();
    if (commitPathList.length > 0) {
      const targetRowids = [];
      const rowidToPath = new Map();
      const missingPaths = [];
      const lookupDes = sparseIncremental
        ? db.prepare('select first_fts_rowid from doc_expansion_state where source_id = ?')
        : null;
      for (const p of commitPathList) {
        const sid = ids.get(p)?.sourceId;
        if (sid === undefined) continue;
        let rid = firstFtsRowidBySource.get(sid) ?? existingState.get(sid)?.first_fts_rowid;
        if (!rid && lookupDes) rid = lookupDes.get(sid)?.first_fts_rowid;
        if (rid) {
          targetRowids.push(rid);
          rowidToPath.set(rid, p);
        } else {
          missingPaths.push(p);
        }
      }
      if (targetRowids.length > 0) {
        for (const row of db.prepare(
          'select rowid, path_tokens, symbol_names from fts where rowid in (select value from json_each(?))',
        ).all(JSON.stringify(targetRowids))) {
          const p = rowidToPath.get(row.rowid);
          if (!p) continue;
          const set = ownIdentTokensByPath.get(p) ?? new Set();
          for (const tok of `${row.path_tokens ?? ''} ${row.symbol_names ?? ''}`.split(/\s+/)) {
            if (tok) set.add(tok);
          }
          ownIdentTokensByPath.set(p, set);
        }
      }
      if (missingPaths.length > 0) {
        for (const row of db.prepare(
          `select s.path, f.path_tokens, f.symbol_names
           from fts f join nodes n on n.id = f.node_id join sources s on s.id = n.source_id
           where s.kind = 'blob' and s.path in (select value from json_each(?))`,
        ).all(JSON.stringify(missingPaths))) {
          const set = ownIdentTokensByPath.get(row.path) ?? new Set();
          for (const tok of `${row.path_tokens ?? ''} ${row.symbol_names ?? ''}`.split(/\s+/)) {
            if (tok) set.add(tok);
          }
          ownIdentTokensByPath.set(row.path, set);
        }
      }
    }
    const baseScoreStmt = db.prepare(
      `select s.path, ft.term
       from file_terms ft join sources s on s.id = ft.source_id
       where ft.term in (select value from json_each(?))`,
    );
    const baseScoreFilteredStmt = db.prepare(
      `select s.path, ft.term
       from sources s cross join file_terms ft on ft.source_id = s.id
       where s.kind = 'blob' and s.path in (select value from json_each(?))
         and ft.term in (select value from json_each(?))`,
    );
    historyMap = computeHistoryTerms(commitRecords, {
      root,
      eligible,
      termDf,
      docCount,
      ownIdentTokensByPath,
      baseScoresForCommit: (entry, relevantPaths) => {
        const scores = new Map();
        const rows = relevantPaths && relevantPaths.size > 0 && relevantPaths.size <= 512
          ? baseScoreFilteredStmt.all(JSON.stringify([...relevantPaths]), JSON.stringify(entry.tokens))
          : baseScoreStmt.all(JSON.stringify(entry.tokens));
        for (const r of rows) {
          const df = termDf.get(r.term) ?? 0;
          const idf = Math.log(1 + (Math.max(docCount, 1) - df + 0.5) / (df + 0.5));
          scores.set(r.path, (scores.get(r.path) ?? 0) + idf);
        }
        return scores;
      },
    });
  }

  // 2. Anchor terms: maintain per-source alias/link refs incrementally so 50k commits never rescan all props.
  const hasRefTable = db.prepare('select 1 as ok from doc_anchor_refs limit 1').get()?.ok === 1;
  const incrementalAnchor = !rebuildAll && existingState.size > 0 && (hasRefTable || changedPaths.length > 0);
  const delRefs = db.prepare('delete from doc_anchor_refs where source_id = ?');
  const addRef = db.prepare('insert into doc_anchor_refs(source_id, target, terms) values (?, ?, ?)');
  if (rebuildAll || removedPaths.length > 0) {
    db.exec('delete from doc_anchor_refs where source_id not in (select id from sources where kind = \'blob\')');
  }

  const extractSourceRefs = (row) => {
    const refs = [];
    if (row.bindings && (row.bindings.includes('"spec"') || row.bindings.includes('"source"'))) {
      try {
        const parsed = JSON.parse(row.bindings);
        if (parsed?.namedImports?.length) {
          const resMap = new Map();
          for (const imp of parsed.namedImports) {
            const spec = imp.spec ?? imp.source;
            if (!spec || !imp.local || imp.local === 'default') continue;
            let target = resMap.get(spec);
            if (target === undefined) {
              target = resolveImportFn ? (resolveImportFn(row.path, spec, row.lang) ?? spec) : spec;
              resMap.set(spec, target);
            }
            if (target && eligible.has(target)) refs.push({ target, text: imp.local });
          }
        }
      } catch { /* ignore malformed bindings */ }
    }
    const overrideLinks = docLinksBySource?.get(row.path);
    if (overrideLinks) {
      for (const l of overrideLinks) if (l?.target && l?.text && eligible.has(l.target)) refs.push(l);
    } else if (row.docLinks) {
      try {
        const parsedLinks = JSON.parse(row.docLinks);
        if (Array.isArray(parsedLinks)) {
          for (const l of parsedLinks) if (l?.target && l?.text && eligible.has(l.target)) refs.push(l);
        }
      } catch { /* ignore */ }
    }
    return refs;
  };

  if (rebuildAll || (!hasRefTable && existingState.size === 0)) {
    db.exec('delete from doc_anchor_refs');
    for (const row of db.prepare(
      `select id, path, lang, json_extract(props, '$.bindings') as bindings, json_extract(props, '$.docLinks') as docLinks
       from sources where kind = 'blob' and (
         json_type(props, '$.bindings') is not null or json_type(props, '$.docLinks') is not null
       )`,
    ).all()) {
      for (const ref of extractSourceRefs(row)) addRef.run(row.id, ref.target, ref.text);
    }
  } else if (changedPaths.length > 0) {
    const stmt = db.prepare(
      `select id, path, lang, json_extract(props, '$.bindings') as bindings, json_extract(props, '$.docLinks') as docLinks
       from sources where kind = 'blob' and path in (select value from json_each(?))`,
    );
    for (const row of stmt.all(JSON.stringify(changedPaths))) {
      delRefs.run(row.id);
      for (const ref of extractSourceRefs(row)) addRef.run(row.id, ref.target, ref.text);
    }
  }

  // On incremental runs with existing state, only recompute anchor_terms when edges/refs exist or files changed.
  const importEdges = db.prepare(
    `select substr(ns.key, 6) as src, e.dst_key as dst
     from edges e join nodes ns on ns.id = e.src_id
     where e.kind = 'import' and e.dst_id is not null`,
  ).all();

  const docLinks = [];
  for (const row of db.prepare(
    'select s.path as src, dar.target as target, dar.terms as text from doc_anchor_refs dar join sources s on s.id = dar.source_id',
  ).all()) {
    docLinks.push(row);
  }

  const adrAffects = [];
  try {
    for (const row of db.prepare(
      `select ge.dst as path, coalesce(dr.title, gn.detail, '') as title
       from governance_edges ge
       left join decision_records dr on dr.key = ge.src
       left join governance_nodes gn on gn.key = ge.src
       where ge.kind = 'affects'`,
    ).all()) {
      if (row.path && row.title) adrAffects.push({ path: row.path, title: row.title });
    }
  } catch { /* governance tables absent */ }

  const anchorTargetPaths = new Set();
  for (const { dst } of importEdges) if (dst && eligible.has(dst)) anchorTargetPaths.add(dst);
  for (const { target } of docLinks) if (target && eligible.has(target)) anchorTargetPaths.add(target);
  for (const { path } of adrAffects) if (path && eligible.has(path)) anchorTargetPaths.add(path);
  const anchorOwnIdents = new Map();
  const firstRowidStmt = db.prepare('select first_fts_rowid as rid from doc_expansion_state where source_id = ?');
  if (anchorTargetPaths.size > 0) {
    const rowids = [];
    const ridToPath = new Map();
    for (const p of anchorTargetPaths) {
      const sid = ids.get(p)?.sourceId;
      if (sid === undefined) continue;
      // A sparse `existingState` holds only sources with non-empty terms, so a file without
      // any is absent from it. Skipping it here would leave its own identifiers unfiltered
      // and leak them into its `anchor_terms`, which a cold build never does.
      const rid = firstFtsRowidBySource.get(sid) ?? existingState.get(sid)?.first_fts_rowid
        ?? firstRowidStmt.get(sid)?.rid;
      if (rid) {
        rowids.push(rid);
        ridToPath.set(rid, p);
      }
    }
    if (rowids.length > 0) {
      for (const row of db.prepare(
        'select rowid, path_tokens, symbol_names from fts where rowid in (select value from json_each(?))',
      ).all(JSON.stringify(rowids))) {
        const p = ridToPath.get(row.rowid);
        if (!p) continue;
        const set = anchorOwnIdents.get(p) ?? new Set();
        for (const tok of `${row.path_tokens ?? ''} ${row.symbol_names ?? ''}`.split(/\s+/)) {
          if (tok) set.add(tok);
        }
        anchorOwnIdents.set(p, set);
      }
    }
  }

  const anchorMap = computeAnchorTerms({
    importEdges,
    adrAffects,
    docLinks,
    eligible,
    termDf,
    docCount,
    ownIdentTokensByPath: anchorOwnIdents,
  });
  void incrementalAnchor;

  // Update only rows whose expansion strings changed or whose first_fts_rowid changed.
  const changedSet = new Set(changedPaths);
  const touchedPaths = new Set();
  let iterPaths;
  if (sparseIncremental) {
    const candidateIds = new Set();
    const candidatePaths = new Set(changedSet);
    if (historyMap) for (const p of historyMap.keys()) candidatePaths.add(p);
    for (const p of anchorMap.keys()) candidatePaths.add(p);
    for (const p of candidatePaths) {
      const sid = ids.get(p)?.sourceId;
      if (sid !== undefined && !existingState.has(sid)) candidateIds.add(sid);
    }
    if (candidateIds.size > 0) {
      for (const row of db.prepare(
        'select source_id, first_fts_rowid, history_terms, anchor_terms from doc_expansion_state where source_id in (select value from json_each(?))',
      ).all(JSON.stringify([...candidateIds]))) {
        existingState.set(row.source_id, row);
      }
    }
    // Every source holding terms is revisited, whatever the other candidates number: one
    // whose commits left the window must be cleared, and only this loop reaches it.
    for (const [p, { sourceId }] of ids) {
      if (existingState.has(sourceId)) candidatePaths.add(p);
    }
    iterPaths = [];
    for (const p of candidatePaths) {
      const entry = ids.get(p);
      if (entry) iterPaths.push([p, entry]);
    }
  } else {
    iterPaths = ids;
  }
  for (const [path, { sourceId }] of iterPaths) {
    const firstRowid = firstFtsRowidBySource.get(sourceId) ?? existingState.get(sourceId)?.first_fts_rowid;
    if (!firstRowid) continue;
    const prev = existingState.get(sourceId);
    const nextHistory = historyMap ? (historyMap.get(path) ?? '') : (prev?.history_terms ?? '');
    const nextAnchor = anchorMap.get(path) ?? '';
    if (!rebuildAll && prev && !changedSet.has(path)
      && prev.first_fts_rowid === firstRowid
      && prev.history_terms === nextHistory
      && prev.anchor_terms === nextAnchor) {
      continue;
    }
    if (nextHistory !== (prev?.history_terms ?? '') || nextAnchor !== (prev?.anchor_terms ?? '') || changedSet.has(path) || rebuildAll) {
      updateFtsCols.run(nextHistory, nextAnchor, firstRowid);
      touchedPaths.add(path);
    }
    upsertState.run(sourceId, firstRowid, nextHistory, nextAnchor);
  }
  return touchedPaths;
}
