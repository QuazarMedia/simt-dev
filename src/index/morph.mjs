import { cmp } from '../util/sort.mjs';

const DEFAULT_MIN_SIM = 0.45;
const DEFAULT_TOP_K = 3;

function extractNgrams(token, n) {
  const padded = `<${token}>`;
  if (padded.length <= n) return new Set([padded]);
  const grams = new Set();
  for (let i = 0; i <= padded.length - n; i += 1) {
    grams.add(padded.slice(i, i + n));
  }
  return grams;
}

function ngramDice(aGrams, bGrams) {
  if (!aGrams.size || !bGrams.size) return 0;
  let overlap = 0;
  const [smaller, larger] = aGrams.size <= bGrams.size ? [aGrams, bGrams] : [bGrams, aGrams];
  for (const g of smaller) {
    if (larger.has(g)) overlap += 1;
  }
  return (2 * overlap) / (aGrams.size + bGrams.size);
}

function commonPrefixLength(a, b) {
  const lim = Math.min(a.length, b.length);
  let i = 0;
  while (i < lim && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
  return i;
}

export function scoreMorphSimilarity(queryToken, candidateToken) {
  const q = String(queryToken ?? '').toLowerCase();
  const c = String(candidateToken ?? '').toLowerCase();
  if (q.length < 3 || c.length < 3) return 0;
  if (q === c) return 1;
  const n = Math.min(q.length, c.length) <= 4 ? 3 : 4;
  const dice = ngramDice(extractNgrams(q, n), extractNgrams(c, n));
  const prefix = commonPrefixLength(q, c);
  const minLen = Math.min(q.length, c.length);
  const stemBonus = (prefix >= 4 && (prefix === minLen || prefix / minLen >= 0.7)) ? 0.15 : 0;
  return Math.min(1, dice + stemBonus);
}

/**
 * Find morphological subword bridges against a sorted repository vocabulary
 * for out-of-vocabulary or low-document-frequency query terms.
 */
export function matchMorphVocabulary(queryTerms, vocabTerms, {
  termDf = null,
  maxDfForExpand = 2,
  minSim = DEFAULT_MIN_SIM,
  topPerTerm = DEFAULT_TOP_K,
  maxTotal = 12,
} = {}) {
  const cleanVocab = [...new Set((vocabTerms ?? []).map((t) => String(t).toLowerCase()).filter((t) => t.length >= 3))].sort(cmp);
  if (!cleanVocab.length || !queryTerms?.length) return [];

  const vocabSet = new Set(cleanVocab);
  const byTerm = new Map();
  const vocabGrams = new Map();

  for (const rawQ of queryTerms) {
    const q = String(rawQ ?? '').toLowerCase();
    if (q.length < 3) continue;
    const df = termDf ? (termDf.get(q) ?? 0) : (vocabSet.has(q) ? maxDfForExpand + 1 : 0);
    if (df > maxDfForExpand) continue;

    const n = q.length <= 4 ? 3 : 4;
    const qGrams = extractNgrams(q, n);
    const matches = [];

    for (const c of cleanVocab) {
      if (c === q) continue;
      const cn = Math.min(q.length, c.length) <= 4 ? 3 : 4;
      let cGrams = vocabGrams.get(`${cn}:${c}`);
      if (!cGrams) {
        cGrams = extractNgrams(c, cn);
        vocabGrams.set(`${cn}:${c}`, cGrams);
      }
      const qG = cn === n ? qGrams : extractNgrams(q, cn);
      const dice = ngramDice(qG, cGrams);
      const prefix = commonPrefixLength(q, c);
      const minLen = Math.min(q.length, c.length);
      const stemBonus = (prefix >= 4 && (prefix === minLen || prefix / minLen >= 0.7)) ? 0.15 : 0;
      const sim = Math.min(1, dice + stemBonus);
      if (sim >= minSim) matches.push({ term: c, score: Math.round(sim * 1e6) / 1e6, from: q });
    }
    matches.sort((a, b) => b.score - a.score || cmp(a.term, b.term));
    for (const m of matches.slice(0, topPerTerm)) {
      const prev = byTerm.get(m.term);
      if (!prev || m.score > prev.score) byTerm.set(m.term, m);
    }
  }

  return [...byTerm.values()]
    .sort((a, b) => b.score - a.score || cmp(a.term, b.term))
    .slice(0, maxTotal);
}
