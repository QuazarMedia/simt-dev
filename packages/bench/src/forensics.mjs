import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

import { loadLiveGraph } from '../../../src/index/live.mjs';
import { rankMapV2 } from '../../../src/index/map-v2.mjs';
import { reindex } from '../../../src/index/store.mjs';
import { git } from '../../../src/sys/git.mjs';
import { STOPWORDS, tokenize } from '../../../src/text/tokens.mjs';
import { cmp } from '../../../src/util/sort.mjs';
import { gradeRanking } from './retrieval-metrics.mjs';

const CODES_URL = new URL('./forensics-codes.json', import.meta.url);
const NON_CODE_EXTS = new Set(['.md', '.yml', '.yaml', '.json', '.css', '.txt', '.sh']);

export const V3_FORENSICS_OPTIONS = Object.freeze({
  commitIr: true,
  conceptMap: true,
  qppFusion: true,
  sdm: true,
  hitsWalk: true,
  explain: true,
});

export async function loadForensicsCodes(url = CODES_URL) {
  const codes = JSON.parse(await readFile(url, 'utf8'));
  return [...codes].sort((a, b) => a.priority - b.priority || cmp(a.code, b.code));
}

function matchClause(facts, { fact, op, value }) {
  const actual = facts[fact];
  switch (op) {
    case '==': return actual === value;
    case '!=': return actual !== value;
    case '>=': return Number(actual) >= Number(value);
    case '<=': return Number(actual) <= Number(value);
    case '>': return Number(actual) > Number(value);
    case '<': return Number(actual) < Number(value);
    default: return false;
  }
}

export function evaluateForensicsCodes(facts, codes) {
  const flagged = [];
  for (const entry of codes) {
    if (Array.isArray(entry.when) && entry.when.every((clause) => matchClause(facts, clause))) {
      flagged.push(entry.code);
    }
  }
  return { flagged, primary: flagged[0] ?? 'unclassified' };
}

function importerCounts(graph) {
  const counts = new Map();
  for (const edge of graph?.edges ?? []) {
    if (edge.kind !== 'import' || typeof edge.dst !== 'string') continue;
    const dst = edge.dst.startsWith('file:') ? edge.dst.slice(5) : edge.dst;
    counts.set(dst, (counts.get(dst) ?? 0) + 1);
  }
  return counts;
}

export function extractTaskFacts({
  goldFiles,
  ranked,
  evidence = [],
  importers = new Map(),
  prompt = '',
  goldTexts = {},
}) {
  const rankByPath = new Map(ranked.map((row, idx) => [row.path, idx + 1]));
  const evidenceByPath = new Map(evidence.map((row) => [row.path, row]));
  const goldRanks = Object.fromEntries(goldFiles.map((p) => [p, rankByPath.get(p) ?? null]));
  const bestGoldPath = [...goldFiles].sort((a, b) => {
    const ra = goldRanks[a] ?? Number.MAX_SAFE_INTEGER;
    const rb = goldRanks[b] ?? Number.MAX_SAFE_INTEGER;
    return ra - rb || cmp(a, b);
  })[0] ?? null;
  const bestGoldRank = bestGoldPath ? goldRanks[bestGoldPath] : null;
  const top1 = ranked[0] ?? null;
  const top1IsGold = top1 ? goldFiles.includes(top1.path) : false;
  const top1Ev = top1 ? evidenceByPath.get(top1.path) ?? null : null;
  const goldEv = bestGoldPath ? evidenceByPath.get(bestGoldPath) ?? null : null;

  const queryTerms = tokenize(prompt).filter((t) => !STOPWORDS.has(t));
  let goldSharesQueryToken = false;
  for (const path of goldFiles) {
    const bag = new Set([...tokenize(path), ...tokenize(goldTexts[path] ?? '')]);
    if (queryTerms.some((t) => bag.has(t))) {
      goldSharesQueryToken = true;
      break;
    }
  }

  const top1CommitIr = top1Ev?.channels?.commit_ir?.score ?? 0;
  const goldCommitIr = goldEv?.channels?.commit_ir?.score ?? 0;
  const top1Imp = top1 ? (importers.get(top1.path) ?? 0) : 0;
  const goldImp = bestGoldPath ? (importers.get(bestGoldPath) ?? 0) : 0;
  const hasMissedNonCodeGold = goldFiles.some((p) => NON_CODE_EXTS.has(extname(p)) && !(goldRanks[p] > 0 && goldRanks[p] <= 10));

  return {
    goldCount: goldFiles.length,
    bestGoldPath,
    bestGoldRank,
    goldRanks,
    allGoldPast30: bestGoldRank === null || bestGoldRank > 30,
    hasMissedNonCodeGold,
    commitIrTop1Pull: !top1IsGold && top1CommitIr > 0 && top1CommitIr > goldCommitIr,
    top1MoreImporters: !top1IsGold && top1Imp > goldImp,
    goldSharesQueryToken,
    top1EntityHijack: !top1IsGold && Number(top1?.resolver ?? 0) >= 1 && (top1Ev?.channels?.bm25f?.score ?? 0) < 0.5,
    top1IsMarkdown: !top1IsGold && Boolean(top1?.path?.endsWith('.md')),
    top1Evidence: top1Ev,
    bestGoldEvidence: goldEv,
  };
}

export async function runForensics({
  repoRoot,
  workdir,
  tasks,
  gold,
  options = V3_FORENSICS_OPTIONS,
  missThresholdRr = 0.5,
  onProgress = null,
}) {
  const codes = await loadForensicsCodes();
  const ordered = [...tasks].sort((a, b) => cmp(a.base, b.base) || cmp(a.id, b.id));
  let currentBase = null;
  let graph = null;
  let importers = new Map();

  const byStratum = new Map();
  const missed = [];

  for (let idx = 0; idx < ordered.length; idx += 1) {
    const task = ordered[idx];
    const goldFiles = gold[task.id]?.files ?? [];
    if (!goldFiles.length) continue;
    if (task.base !== currentBase) {
      currentBase = task.base;
      await git(workdir, ['checkout', '-q', '--detach', currentBase]);
      await reindex(workdir, { fielded: true });
      graph = await loadLiveGraph(workdir, {
        fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true,
      });
      importers = importerCounts(graph);
    }
    if (onProgress) onProgress({ index: idx + 1, total: ordered.length, task });

    const res = await rankMapV2(workdir, graph, task.prompt, { ...options, explain: true });
    const ranking = res.ranked.map((r) => r.path);
    const metrics = gradeRanking(ranking, goldFiles);

    const goldTexts = {};
    for (const p of goldFiles) {
      try {
        goldTexts[p] = await readFile(join(workdir, p), 'utf8');
      } catch {
        goldTexts[p] = '';
      }
    }

    const facts = extractTaskFacts({
      goldFiles,
      ranked: res.ranked,
      evidence: res.evidence,
      importers,
      prompt: task.prompt,
      goldTexts,
    });

    const stat = byStratum.get(task.stratum) ?? {
      tasks: 0,
      recallAt10Sum: 0,
      rrSum: 0,
      ndcgAt10Sum: 0,
      directLexicalCount: 0,
      conceptExpansionCount: 0,
      totalGold: 0,
      goldNeverInTop30: 0,
      nonCodeGoldTotal: 0,
      nonCodeGoldMissedTop30: 0,
      missedCount: 0,
      flaggedCounts: Object.fromEntries(codes.map((c) => [c.code, 0])),
      primaryCounts: Object.fromEntries(codes.map((c) => [c.code, 0])),
    };
    stat.tasks += 1;
    stat.recallAt10Sum += metrics.recallAt10 ?? 0;
    stat.rrSum += metrics.reciprocalRank ?? 0;
    stat.ndcgAt10Sum += metrics.ndcgAt10 ?? 0;
    if (res.feedback?.reason === 'direct-lexical') stat.directLexicalCount += 1;
    if ((res.feedback?.conceptExpansions?.length ?? 0) > 0) stat.conceptExpansionCount += 1;
    for (const p of goldFiles) {
      stat.totalGold += 1;
      const r = facts.goldRanks[p];
      const outside30 = r === null || r > 30;
      if (outside30) stat.goldNeverInTop30 += 1;
      if (NON_CODE_EXTS.has(extname(p))) {
        stat.nonCodeGoldTotal += 1;
        if (outside30) stat.nonCodeGoldMissedTop30 += 1;
      }
    }

    if ((metrics.reciprocalRank ?? 0) < missThresholdRr) {
      stat.missedCount += 1;
      const { flagged, primary } = evaluateForensicsCodes(facts, codes);
      for (const code of flagged) stat.flaggedCounts[code] = (stat.flaggedCounts[code] ?? 0) + 1;
      if (primary in stat.primaryCounts) stat.primaryCounts[primary] += 1;
      else stat.primaryCounts[primary] = (stat.primaryCounts[primary] ?? 0) + 1;

      missed.push({
        id: task.id,
        stratum: task.stratum,
        prompt: task.prompt,
        reciprocalRank: metrics.reciprocalRank,
        recallAt10: metrics.recallAt10,
        goldRanks: facts.goldRanks,
        top10: ranking.slice(0, 10),
        top1Evidence: facts.top1Evidence,
        bestGoldPath: facts.bestGoldPath,
        bestGoldEvidence: facts.bestGoldEvidence,
        flaggedCodes: flagged,
        primaryCode: primary,
      });
    }
    byStratum.set(task.stratum, stat);
  }

  const summary = {};
  for (const [stratum, s] of [...byStratum.entries()].sort(([a], [b]) => cmp(a, b))) {
    summary[stratum] = {
      tasks: s.tasks,
      recallAt10: s.tasks ? Math.round((s.recallAt10Sum / s.tasks) * 1e6) / 1e6 : 0,
      mrr: s.tasks ? Math.round((s.rrSum / s.tasks) * 1e6) / 1e6 : 0,
      ndcgAt10: s.tasks ? Math.round((s.ndcgAt10Sum / s.tasks) * 1e6) / 1e6 : 0,
      directLexicalCount: s.directLexicalCount,
      conceptExpansionCount: s.conceptExpansionCount,
      totalGold: s.totalGold,
      goldNeverInTop30: s.goldNeverInTop30,
      nonCodeGoldTotal: s.nonCodeGoldTotal,
      nonCodeGoldMissedTop30: s.nonCodeGoldMissedTop30,
      missedCount: s.missedCount,
      flaggedCounts: s.flaggedCounts,
      primaryCounts: s.primaryCounts,
    };
  }
  return { repoRoot, codes: codes.map(({ code, label }) => ({ code, label })), summary, missed: missed.sort((a, b) => cmp(a.id, b.id)) };
}
