import { cmp } from '../util/sort.mjs';
import { fieldQueryTokenRoles } from './bm25f.mjs';
import { readSqliteBatch } from './persist.mjs';

export const DEFAULT_QUERY_TERM_BETA = Object.freeze({
  bias: -1.4,
  idf: 2.2,
  ident: 1.4,
  focus: 0.6,
  scope: 1.2,
  pos: 0.4,
});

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
 * Deterministic key-concept term weights `omega(w) = sigma(beta . f(w))`
 * quantised to `1e-4`.
 */
export function computeQueryTermWeights(task, {
  stats = null,
  identVocab = null,
  translationRows = null,
  beta = DEFAULT_QUERY_TERM_BETA,
} = {}) {
  const tokenRoles = fieldQueryTokenRoles(task);
  if (!tokenRoles.length) return { weights: new Map(), terms: [] };

  const scopeSet = conventionalScopeTokens(task);
  const entropyMap = translationEntropyByTerm(translationRows);
  const N = stats?.N ?? 0;
  const maxIdf = N > 0 ? Math.log(1 + N + 0.5) : 1;
  const denomPos = Math.max(1, tokenRoles.length - 1);

  const weights = new Map();
  const terms = [];
  for (let i = 0; i < tokenRoles.length; i += 1) {
    const { token, role } = tokenRoles[i];
    const df = stats?.df?.[i];
    const fIdf = N > 0 && df !== undefined && maxIdf > 0
      ? Math.min(1, Math.max(0, bm25PlusIdf(N, df) / maxIdf))
      : 0.5;
    const rawIdent = identVocab
      ? (identVocab.has(token) ? 1 : 0)
      : (role === 'exact' ? 1 : 0);
    const fIdent = rawIdent ? round4(0.25 + 0.75 * fIdf) : 0;
    const hNorm = entropyMap.get(token);
    const fFocus = hNorm !== undefined ? 1 - hNorm : 0.5;
    const fScope = scopeSet.has(token) ? 1 : 0;
    const fPos = 1 - i / denomPos;

    const z = (beta.bias ?? DEFAULT_QUERY_TERM_BETA.bias)
      + (beta.idf ?? DEFAULT_QUERY_TERM_BETA.idf) * fIdf
      + (beta.ident ?? DEFAULT_QUERY_TERM_BETA.ident) * fIdent
      + (beta.focus ?? DEFAULT_QUERY_TERM_BETA.focus) * fFocus
      + (beta.scope ?? DEFAULT_QUERY_TERM_BETA.scope) * fScope
      + (beta.pos ?? DEFAULT_QUERY_TERM_BETA.pos) * fPos;

    const weight = Math.max(0.05, round4(0.4 + 0.6 * sigmoid(z)));
    weights.set(token, weight);
    terms.push({
      token,
      role,
      weight,
      features: {
        idf: round4(fIdf),
        ident: fIdent,
        focus: round4(fFocus),
        scope: fScope,
        pos: round4(fPos),
      },
    });
  }
  return { weights, terms };
}

/**
 * Resolve `identVocab` (`nodes.lower_name`) and `translation_model` entropies in
 * one SQLite batch (or from in-memory `symbols` when offline), then compute weights.
 */
export async function resolveQueryTermWeights(root, task, {
  stats = null,
  symbols = null,
  translationRows = null,
  beta = DEFAULT_QUERY_TERM_BETA,
  native = true,
} = {}) {
  const tokenRoles = fieldQueryTokenRoles(task);
  if (!tokenRoles.length) return { weights: new Map(), terms: [] };
  const queryTerms = tokenRoles.map(({ token }) => token).sort(cmp);

  let identVocab = null;
  let modelRows = translationRows;

  if (native && root) {
    const queries = [
      [
        `select distinct lower(name) as name from nodes
         where kind = 'symbol' and lower(name) in (select value from json_each(?))`,
        [JSON.stringify(queryTerms)],
      ],
    ];
    if (!modelRows) {
      queries.push([
        `select prose_term as proseTerm, code_term as codeTerm, p
         from translation_model where prose_term in (select value from json_each(?))`,
        [JSON.stringify(queryTerms)],
      ]);
    }
    const { results, error } = await readSqliteBatch(root, queries, { legacySql: null });
    if (!error && Array.isArray(results)) {
      identVocab = new Set((results[0] ?? []).map((r) => r.name).filter(Boolean));
      if (!modelRows && results[1]) modelRows = results[1];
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

  return computeQueryTermWeights(task, {
    stats,
    identVocab,
    translationRows: modelRows ?? [],
    beta,
  });
}
