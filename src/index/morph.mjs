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
 * Precompute inverted 3-gram and 4-gram posting lists over a vocabulary so
 * repeated `matchMorphVocabulary` calls scan only n-gram-sharing candidates.
 */
export function buildMorphIndex(vocabTerms) {
  const cleanVocab = [...new Set((vocabTerms ?? []).map((t) => String(t).toLowerCase()).filter((t) => t.length >= 3))].sort(cmp);
  const vocabSet = new Set(cleanVocab);
  const grams3 = new Array(cleanVocab.length);
  const grams4 = new Array(cleanVocab.length);
  const inv3 = new Map();
  const inv4 = new Map();
  for (let i = 0; i < cleanVocab.length; i += 1) {
    const w = cleanVocab[i];
    const g3 = extractNgrams(w, 3);
    grams3[i] = g3;
    for (const g of g3) {
      let arr = inv3.get(g);
      if (!arr) { arr = []; inv3.set(g, arr); }
      arr.push(i);
    }
    if (w.length >= 5) {
      const g4 = extractNgrams(w, 4);
      grams4[i] = g4;
      for (const g of g4) {
        let arr = inv4.get(g);
        if (!arr) { arr = []; inv4.set(g, arr); }
        arr.push(i);
      }
    } else {
      grams4[i] = g3;
    }
  }
  return { cleanVocab, vocabSet, grams3, grams4, inv3, inv4 };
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
  morphIndex = null,
} = {}) {
  if (!queryTerms?.length) return [];
  if (!morphIndex) {
    const cleanVocab = [];
    const seenV = new Set();
    for (let i = 0; i < (vocabTerms?.length ?? 0); i += 1) {
      const w = String(vocabTerms[i]).toLowerCase();
      if (w.length >= 3 && !seenV.has(w)) { seenV.add(w); cleanVocab.push(w); }
    }
    if (!cleanVocab.length) return [];
    const byTerm = new Map();
    for (const rawQ of queryTerms) {
      const q = String(rawQ ?? '').toLowerCase();
      if (q.length < 3) continue;
      const df = termDf ? (termDf.get(q) ?? 0) : (seenV.has(q) ? maxDfForExpand + 1 : 0);
      if (df > maxDfForExpand) continue;
      const qG3 = extractNgrams(q, 3);
      const qG4 = q.length >= 5 ? extractNgrams(q, 4) : qG3;
      const qPref2 = q.slice(0, 2);
      const qSuf2 = q.slice(-2);
      const qMid3 = [];
      for (let i = 0; i <= q.length - 3; i += 1) qMid3.push(q.slice(i, i + 3));
      const qPref3 = q.slice(0, 3);
      const qSuf3 = q.slice(-3);
      const qMid4 = [];
      for (let i = 0; i <= q.length - 4; i += 1) qMid4.push(q.slice(i, i + 4));
      const qLen = q.length;
      const qMinDice = Math.max(0.01, minSim - 0.15);
      const maxLenForDice = Math.floor((qLen * (2 - qMinDice)) / qMinDice) + 2;
      const matches = [];
      for (let ci = 0; ci < cleanVocab.length; ci += 1) {
        const c = cleanVocab[ci];
        if (c === q) continue;
        const cLen = c.length;
        if (cLen > maxLenForDice && !c.startsWith(qPref3)) continue;
        const use3 = qLen <= 4 || cLen <= 4;
        let hit = false;
        if (use3) {
          if (c.startsWith(qPref2) || c.endsWith(qSuf2)) {
            hit = true;
          } else {
            for (let k = 0; k < qMid3.length; k += 1) {
              if (c.includes(qMid3[k])) { hit = true; break; }
            }
          }
        } else {
          if (c.startsWith(qPref3) || c.endsWith(qSuf3)) {
            hit = true;
          } else {
            for (let k = 0; k < qMid4.length; k += 1) {
              if (c.includes(qMid4[k])) { hit = true; break; }
            }
          }
        }
        if (!hit) continue;
        const n = use3 ? 3 : 4;
        const dice = ngramDice(use3 ? qG3 : qG4, extractNgrams(c, n));
        const prefix = commonPrefixLength(q, c);
        const minLen = qLen < cLen ? qLen : cLen;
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
  const { cleanVocab, vocabSet, grams3, grams4, inv3, inv4 } = morphIndex;
  if (!cleanVocab.length) return [];

  const byTerm = new Map();

  for (const rawQ of queryTerms) {
    const q = String(rawQ ?? '').toLowerCase();
    if (q.length < 3) continue;
    const df = termDf ? (termDf.get(q) ?? 0) : (vocabSet.has(q) ? maxDfForExpand + 1 : 0);
    if (df > maxDfForExpand) continue;

    const qG3 = extractNgrams(q, 3);
    const qG4 = q.length >= 5 ? extractNgrams(q, 4) : qG3;
    const candIds = new Set();
    // Any match with minSim > 0.15 (stemBonus cap) must share at least one n-gram.
    if (q.length <= 4) {
      for (const g of qG3) {
        const list = inv3.get(g);
        if (list) for (let i = 0; i < list.length; i += 1) candIds.add(list[i]);
      }
    } else {
      for (const g of qG4) {
        const list = inv4.get(g);
        if (list) for (let i = 0; i < list.length; i += 1) candIds.add(list[i]);
      }
      // Short vocab words (len <= 4) use cn = 3 against q's 3-grams.
      for (const g of qG3) {
        const list = inv3.get(g);
        if (list) {
          for (let i = 0; i < list.length; i += 1) {
            if (cleanVocab[list[i]].length <= 4) candIds.add(list[i]);
          }
        }
      }
    }

    const matches = [];
    for (const ci of candIds) {
      const c = cleanVocab[ci];
      if (c === q) continue;
      const use3 = Math.min(q.length, c.length) <= 4;
      const dice = ngramDice(use3 ? qG3 : qG4, use3 ? grams3[ci] : grams4[ci]);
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
