import { cmp } from '../util/sort.mjs';
import { fieldQueryTokenRoles, fieldTokens } from './bm25f.mjs';
import { readSqliteBatch } from './persist.mjs';

export const DEFAULT_QUERY_TERM_BETA = Object.freeze({
  bias: -1.4,
  idf: 2.2,
  ident: 1.4,
  focus: 0.6,
  scope: 1.2,
  pos: 0.4,
  locality: 1.1,
});

export const SHORT_REGIME_MAX_TERMS = 7;
export const VERBOSE_PRUNE_THRESHOLD = 24;
export const VERBOSE_TERM_CAP = 20;

const SHORT_BOILERPLATE = new Set([
  'add', 'fix', 'update', 'support', 'ensure', 'make', 'use', 'handle',
  'allow', 'keep', 'move', 'change', 'clean', 'refactor', 'implement',
  'improve', 'check', 'run', 'set', 'get', 'pass', 'return',
]);

const SCATTERED_PROSE = new Set([
  ...SHORT_BOILERPLATE,
  'please', 'carefully', 'properly', 'whether', 'inspect', 'verify',
  'review', 'handles', 'behave', 'behaves', 'error', 'errors', 'value',
  'values', 'file', 'files', 'option', 'options', 'config', 'data',
  'issue', 'issues', 'problem', 'fails', 'failing', 'failed', 'broken',
  'behavior', 'currently', 'expected', 'instead', 'always', 'never',
]);

const round4 = (v) => Math.round(v * 1e4) / 1e4;
const sigmoid = (x) => 1 / (1 + Math.exp(-Math.max(-30, Math.min(30, x))));

function bm25PlusIdf(N, df) {
  return Math.log(1 + (N - df + 0.5) / (df + 0.5));
}

/** Extract lowercase tokens inside conventional-commit `type(scope): ...` prefix. */
export function conventionalScopeTokens(task) {
  const match = String(task ?? '').trim().match(/^[a-z]+\(([^)]+)\):/i);
  if (!match) return new Set();
  return new Set(
    match[1]
      .toLowerCase()
      .split(/[,/.\s_-]+/)
      .filter((t) => t.length >= 2),
  );
}

/** Extract error codes, CLI flags, ADR IDs, and dotted/slashed path literals. */
export function extractLiteralTokens(task) {
  const literals = new Set();
  const raw = String(task ?? '');
  const matches = raw.match(/(?:--?[a-z0-9][a-z0-9-]*|\b[A-Z]{2,}-[A-Z0-9-]+\b|\bADR-\d+\b|[a-z0-9_]+(?:\/[a-z0-9_.-]+)+)/gi) ?? [];
  for (const m of matches) {
    for (const tok of fieldTokens(m).split(' ')) {
      if (tok && tok.length >= 2) literals.add(tok);
    }
  }
  return literals;
}

function titleClauseTermSet(task) {
  const raw = String(task ?? '').trim();
  if (!raw) return new Set();
  const splitIdx = raw.search(/\n|\.\s|[!?]\s/);
  const firstClause = splitIdx >= 0 ? raw.slice(0, splitIdx) : raw;
  return new Set(fieldTokens(firstClause).split(' ').filter(Boolean));
}

/**
 * Compute directory-locality concentration `1 - H_dir(t) / ln(max(2, D))`
 * from a map `{ topDir -> count }`.
 */
export function computeCodeLocality(dirCounts) {
  if (!dirCounts || !(dirCounts.size > 0)) return null;
  let total = 0;
  for (const count of dirCounts.values()) total += count;
  if (!(total > 0)) return null;
  if (dirCounts.size === 1) return 1;
  let h = 0;
  for (const count of dirCounts.values()) {
    const p = count / total;
    if (p > 0) h -= p * Math.log(p);
  }
  const denom = Math.log(Math.max(2, dirCounts.size));
  return Math.max(0, Math.min(1, round4(1 - h / denom)));
}

/**
 * Compute Shannon entropy `H(t(.|w))` (in bits, normalized by log2(16) = 4)
 * from `translation_model` rows for each prose term `w`.
 */
export function translationEntropyByTerm(modelRows) {
  const byTerm = new Map();
  for (const row of modelRows ?? []) {
    if (!row?.proseTerm || !(row.p > 0)) continue;
    let sum = byTerm.get(row.proseTerm);
    if (!sum) {
      sum = [];
      byTerm.set(row.proseTerm, sum);
    }
    sum.push(row.p);
  }
  const entropy = new Map();
  for (const [term, probs] of byTerm) {
    let total = 0;
    for (const p of probs) total += p;
    if (!(total > 0)) continue;
    let h = 0;
    for (const p of probs) {
      const q = p / total;
      if (q > 0) h -= q * Math.log2(q);
    }
    entropy.set(term, Math.min(1, Math.max(0, h / 4)));
  }
  return entropy;
}

/**
 * Query-length-conditioned deterministic key-concept term weights `omega(w)`
 * quantised to `1e-4`, with short-query protection (`L_q <= 7`) and verbose
 * directory-locality + title-clause distillation (`L_q >= 8`, capped at 20).
 */
export function computeQueryTermWeights(task, {
  stats = null,
  identVocab = null,
  pathStemVocab = null,
  dirCountsByTerm = null,
  translationRows = null,
  beta = DEFAULT_QUERY_TERM_BETA,
} = {}) {
  const tokenRoles = fieldQueryTokenRoles(task);
  if (!tokenRoles.length) {
    return { weights: new Map(), terms: [], distillation: { regime: 'short', keptTerms: [], prunedCount: 0 } };
  }

  const regime = tokenRoles.length <= SHORT_REGIME_MAX_TERMS ? 'short' : 'verbose';
  const scopeSet = conventionalScopeTokens(task);
  const literalSet = extractLiteralTokens(task);
  const titleTerms = titleClauseTermSet(task);
  const entropyMap = translationEntropyByTerm(translationRows);
  const N = stats?.N ?? 0;
  const maxIdf = N > 0 ? Math.log(1 + N + 0.5) : 1;
  const denomPos = Math.max(1, tokenRoles.length - 1);

  const scoredTerms = [];
  for (let i = 0; i < tokenRoles.length; i += 1) {
    const { token, role } = tokenRoles[i];
    const df = stats?.df?.[i];
    const fIdf = N > 0 && df !== undefined && maxIdf > 0
      ? Math.min(1, Math.max(0, bm25PlusIdf(N, df) / maxIdf))
      : 0.5;
    const isNumericOnly = /^\d+$/.test(token);
    const rawIdent = isNumericOnly
      ? 0
      : (identVocab
        ? (identVocab.has(token) || (pathStemVocab?.has(token) ?? false) || literalSet.has(token) ? 1 : 0)
        : ((role === 'exact' || literalSet.has(token)) ? 1 : 0));
    const fIdent = rawIdent ? round4(0.25 + 0.75 * fIdf) : 0;
    const hNorm = entropyMap.get(token);
    const fFocus = hNorm !== undefined ? 1 - hNorm : 0.5;
    const fScope = scopeSet.has(token) ? 1 : 0;
    const fPos = 1 - i / denomPos;
    const rawLocality = computeCodeLocality(dirCountsByTerm?.get(token));
    const isBoiler = (regime === 'short' ? SHORT_BOILERPLATE : SCATTERED_PROSE).has(token);
    const isBoilerProtected = rawIdent > 0 || fScope > 0 || (regime === 'short' && fIdf >= 0.45);
    const fLocality = rawLocality !== null
      ? (isBoiler && !isBoilerProtected ? Math.min(0.25, rawLocality) : rawLocality)
      : (isBoiler && !isBoilerProtected ? 0.1 : (rawIdent ? 0.85 : 0.55));
    const inTitle = titleTerms.has(token);

    let weight;
    if (regime === 'short') {
      weight = SHORT_BOILERPLATE.has(token) && !isBoilerProtected ? 0.80 : 1.0;
    } else if (tokenRoles.length <= VERBOSE_PRUNE_THRESHOLD) {
      if (isBoiler && !isBoilerProtected) {
        const z = (beta.bias ?? DEFAULT_QUERY_TERM_BETA.bias)
          + (beta.idf ?? DEFAULT_QUERY_TERM_BETA.idf) * fIdf
          + (beta.ident ?? DEFAULT_QUERY_TERM_BETA.ident) * fIdent
          + (beta.focus ?? DEFAULT_QUERY_TERM_BETA.focus) * fFocus
          + (beta.scope ?? DEFAULT_QUERY_TERM_BETA.scope) * fScope
          + (beta.pos ?? DEFAULT_QUERY_TERM_BETA.pos) * fPos
          + (beta.locality ?? DEFAULT_QUERY_TERM_BETA.locality) * fLocality;
        weight = Math.min(0.75, 0.55 + 0.20 * sigmoid(z));
      } else {
        weight = 1.0;
      }
    } else if (isNumericOnly) {
      weight = 0.25;
    } else {
      const z = (beta.bias ?? DEFAULT_QUERY_TERM_BETA.bias)
        + (beta.idf ?? DEFAULT_QUERY_TERM_BETA.idf) * fIdf
        + (beta.ident ?? DEFAULT_QUERY_TERM_BETA.ident) * fIdent
        + (beta.focus ?? DEFAULT_QUERY_TERM_BETA.focus) * fFocus
        + (beta.scope ?? DEFAULT_QUERY_TERM_BETA.scope) * fScope
        + (beta.pos ?? DEFAULT_QUERY_TERM_BETA.pos) * fPos
        + (beta.locality ?? DEFAULT_QUERY_TERM_BETA.locality) * fLocality;
      const base = isBoiler && !isBoilerProtected
        ? Math.min(0.32, 0.15 + 0.25 * sigmoid(z))
        : (0.20 + 0.70 * sigmoid(z));
      const clauseMult = inTitle && (!isBoiler || isBoilerProtected) ? 1.35 : 1.0;
      const floor = isBoiler && !isBoilerProtected ? 0.15 : 0.35;
      weight = Math.min(1.0, Math.max(floor, round4(base * clauseMult)));
    }

    scoredTerms.push({
      index: i,
      token,
      role,
      weight,
      df,
      rawIdent,
      fScope,
      isBoilerProtected,
      features: {
        idf: round4(fIdf),
        ident: fIdent,
        focus: round4(fFocus),
        scope: fScope,
        pos: round4(fPos),
        locality: round4(fLocality),
        titleClause: inTitle ? 1 : 0,
      },
    });
  }

  let kept = scoredTerms;
  const pruned = new Set();
  if (regime === 'verbose' && scoredTerms.length > VERBOSE_PRUNE_THRESHOLD) {
    const top = [...scoredTerms]
      .sort((a, b) => b.weight - a.weight || a.index - b.index || cmp(a.token, b.token))
      .slice(0, VERBOSE_TERM_CAP);
    const keepSet = new Set(top.map((t) => t.token));
    const retained = [];
    for (const t of scoredTerms) {
      if (keepSet.has(t.token) || t.rawIdent > 0 || t.fScope > 0) {
        retained.push(t);
      } else if (
        SCATTERED_PROSE.has(t.token)
        && !t.isBoilerProtected
        && N > 0
        && t.df !== undefined
        && t.df > 0.25 * N
      ) {
        pruned.add(t.token);
      } else {
        retained.push({ ...t, weight: round4(Math.min(t.weight, 0.15)) });
      }
    }
    kept = retained;
  }

  const weights = new Map();
  for (const entry of kept) weights.set(entry.token, entry.weight);
  if (pruned.size > 0) weights.pruned = pruned;

  return {
    weights,
    terms: scoredTerms.map(({ index: _idx, df: _df, rawIdent: _ri, fScope: _fs, isBoilerProtected: _prot, ...rest }) => rest),
    distillation: {
      regime,
      keptTerms: kept.map((t) => t.token),
      prunedCount: pruned.size,
    },
  };
}

/**
 * A scanner returning which of `terms` occur as whitespace-separated tokens of a text, in one
 * pass and without splitting it: a probe row's body is large and only query terms are asked about.
 */
export function queryTokenScanner(terms) {
  const usable = [...terms].filter((t) => t && !/\s/.test(t));
  if (!usable.length) return () => new Set();
  const alternation = usable.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const pattern = new RegExp(`(?<![^\\s])(?:${alternation})(?![^\\s])`, 'g');
  return (text) => {
    const found = new Set();
    pattern.lastIndex = 0;
    for (let m = pattern.exec(text); m; m = pattern.exec(text)) found.add(m[0]);
    return found;
  };
}

/**
 * Resolve `identVocab` (`nodes.lower_name` + path stems), directory locality,
 * and `translation_model` entropies in one SQLite batch, then compute weights.
 */
export async function resolveQueryTermWeights(root, task, {
  stats = null,
  symbols = null,
  csrView = null,
  translationRows = null,
  beta = DEFAULT_QUERY_TERM_BETA,
  native = true,
} = {}) {
  const tokenRoles = fieldQueryTokenRoles(task);
  if (!tokenRoles.length) {
    return { weights: new Map(), terms: [], distillation: { regime: 'short', keptTerms: [], prunedCount: 0 } };
  }
  const queryTerms = tokenRoles.map(({ token }) => token).sort(cmp);
  const isVerbose = tokenRoles.length > SHORT_REGIME_MAX_TERMS;

  let identVocab = null;
  let pathStemVocab = null;
  let dirCountsByTerm = null;
  let modelRows = translationRows;

  if (csrView?.hasEntityHash) {
    identVocab = new Set();
    pathStemVocab = new Set();
    for (const term of queryTerms) {
      if (csrView.hasSymbolName(term)) identVocab.add(term);
      if (csrView.hasStem(term)) pathStemVocab.add(term);
    }
  }

  if (native && root) {
    const queries = [];
    let identIdx = -1;
    let transIdx = -1;
    let ftsIdx = -1;
    let stemFtsIdx = -1;
    if (!identVocab) {
      identIdx = queries.length;
      queries.push([
        `select distinct lower(name) as name from nodes
         where kind = 'symbol' and lower(name) in (select value from json_each(?))`,
        [JSON.stringify(queryTerms)],
      ]);
    }
    if (!modelRows) {
      transIdx = queries.length;
      queries.push([
        `select prose_term as proseTerm, code_term as codeTerm, p, support
         from translation_model where prose_term in (select value from json_each(?))
         order by prose_term, p desc, code_term`,
        [JSON.stringify(queryTerms)],
      ]);
    }
    if (isVerbose) {
      const ftsProbeTerms = queryTerms.filter((t, idx) => {
        if (SCATTERED_PROSE.has(t)) return false;
        const N = stats?.N ?? 0;
        const tIdx = tokenRoles.findIndex((r) => r.token === t);
        const df = tIdx >= 0 ? stats?.df?.[tIdx] : undefined;
        if (N > 0 && df !== undefined && df > 0.25 * N) return false;
        return idx >= 0;
      });
      const probeList = ftsProbeTerms.length ? ftsProbeTerms : queryTerms;
      const ftsMatch = probeList
        .map((t) => `"${String(t).replaceAll('"', '""')}"`)
        .join(' OR ');
      ftsIdx = queries.length;
      queries.push([
        `select s.path as path, f.path_tokens as pathTokens, f.symbol_names as symbolNames, f.body as body
         from fts f join nodes n on n.id = f.node_id join sources s on s.id = n.source_id
         where fts match ? order by bm25(fts), s.path limit 160`,
        [ftsMatch],
      ]);
    } else if (!pathStemVocab) {
      const ftsMatch = queryTerms
        .map((t) => `"${String(t).replaceAll('"', '""')}"`)
        .join(' OR ');
      stemFtsIdx = queries.length;
      queries.push([
        `select f.path_tokens as pathTokens
         from fts f
         where fts match ? order by bm25(fts), f.path_tokens limit 60`,
        [ftsMatch],
      ]);
    }
    if (queries.length > 0) {
      const { results, error } = await readSqliteBatch(root, queries, { legacySql: null });
      if (!error && Array.isArray(results)) {
        if (identIdx >= 0) {
          identVocab = new Set((results[identIdx] ?? []).map((r) => r.name).filter(Boolean));
        }
        if (transIdx >= 0 && results[transIdx]) modelRows = results[transIdx];
        if (stemFtsIdx >= 0 && Array.isArray(results[stemFtsIdx])) {
          pathStemVocab ??= new Set();
          const querySet = new Set(queryTerms);
          for (const row of results[stemFtsIdx]) {
            for (const pt of String(row.pathTokens ?? '').split(/\s+/)) {
              if (pt && querySet.has(pt)) pathStemVocab.add(pt);
            }
          }
        }
        if (ftsIdx >= 0 && Array.isArray(results[ftsIdx])) {
          pathStemVocab ??= new Set();
          dirCountsByTerm = new Map();
          const querySet = new Set(queryTerms);
          const scanTokens = queryTokenScanner(querySet);
          for (const row of results[ftsIdx]) {
            const path = String(row.path ?? '');
            const slash = path.indexOf('/');
            const topDir = slash > 0 ? path.slice(0, slash) : '.';
            for (const pt of String(row.pathTokens ?? '').split(/\s+/)) {
              if (pt && querySet.has(pt)) pathStemVocab.add(pt);
            }
            const text = `${row.pathTokens ?? ''} ${row.symbolNames ?? ''} ${row.body ?? ''}`;
            for (const tok of scanTokens(text)) {
              let counts = dirCountsByTerm.get(tok);
              if (!counts) {
                counts = new Map();
                dirCountsByTerm.set(tok, counts);
              }
              counts.set(topDir, (counts.get(topDir) ?? 0) + 1);
            }
          }
        }
      }
    }
  }

  if (!identVocab && Array.isArray(symbols)) {
    const querySet = new Set(queryTerms);
    identVocab = new Set();
    for (const sym of symbols) {
      const lower = String(sym?.name ?? '').toLowerCase();
      if (querySet.has(lower)) identVocab.add(lower);
    }
  }

  const computed = computeQueryTermWeights(task, {
    stats,
    identVocab,
    pathStemVocab,
    dirCountsByTerm,
    translationRows: modelRows ?? [],
    beta,
  });
  return { ...computed, translationRows: modelRows ?? null };
}
