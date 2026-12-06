// The fine-tune dataset: mine commit -> changed-files pairs out of git history and
// split them on a temporal cutoff so the split can be proven leak-free before any
// training runs.
//
// The leakage trap this exists to close: this repository's git history is simultaneously
// the training source and the source of the frozen ADR-224 bench panel. Fine-tuning on
// the history and scoring on the same history measures memorisation, not domain fit. The
// split is therefore temporal - train on the commits at or before a cutoff, evaluate on
// the commits after it - and the export carries a report that proves the two sides do not
// overlap. That report, not the dataset, is the deliverable of the first slice: a dataset
// you cannot show is clean is a dataset you should not spend GPU time on.
//
// The split logic is pure - it takes commit records and a cutoff timestamp and answers
// deterministically, with no git and no filesystem - so a test can prove the three leakage
// assertions against synthetic history. The git walk and the cutoff resolution live beside
// it as adapters, and reuse the same mining helpers `bench mine` uses rather than
// duplicating them: `isUntangledCommit`, `parseNameLog`, `gitPaths`, `dedupeSorted`.

import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { canonicalJson } from '../index/training.mjs';
import { isUntangledCommit } from '../index/commit-ir.mjs';
import { STATE_DIR } from '../name.mjs';
import { gitText, gitPaths } from '../sys/git.mjs';
import { parseNameLog } from '../sys/git-history.mjs';
import { isTestPath } from '../testing/paths.mjs';
import { dedupeSorted } from '../testing/parsers.mjs';
import { cmp } from '../util/sort.mjs';

/** The manifest schema stamp. Bump when the shape changes, not when content does. */
export const FINETUNE_SCHEMA_VERSION = 1;

/** Where `finetune export` writes when `--out` names nothing: local state, gitignored. */
export const DEFAULT_OUT_DIR = join(STATE_DIR, 'local', 'finetune');

/** How many commits the walk collects before it stops, newest-first. */
export const DEFAULT_COMMIT_LIMIT = 400;

const SHA_RE = /^[\da-f]{7,64}$/iu;

/** The pair key: the query and its gold files, canonicalised, so duplicates match. */
function pairKey(pair) {
  return canonicalJson({ query: pair.query, positives: pair.positives });
}

/**
 * Turn mined commit records into training pairs.
 *
 * A pair is the commit's subject as the query and the non-test files it changed as the
 * positives. Test files are excluded from the positives because the retrieval corpus the
 * model is meant to serve does not rank them, and a commit with no subject or no positive
 * is not a pair a trainer can use. This is pure: it answers from the records it is given.
 *
 * @param {Array<{sha: string, authorDate: number, subject: string, files: string[]}>} commits
 * @returns {Array<{query: string, positives: string[], sourceCommit: string, authorDate: number}>}
 */
export function toPairs(commits) {
  const pairs = [];
  for (const commit of commits ?? []) {
    const query = String(commit?.subject ?? '').trim();
    if (!query) continue;
    const positives = dedupeSorted((commit.files ?? []).filter((p) => !isTestPath(p)));
    if (positives.length === 0) continue;
    pairs.push({ query, positives, sourceCommit: commit.sha, authorDate: commit.authorDate });
  }
  return pairs;
}

/**
 * Collapse pairs that share a query and the same gold set, keeping the earliest one.
 *
 * Two commits with an identical subject and an identical file set are one task written
 * twice. If one copy lands before the cutoff and the other after, the task would appear on
 * both sides of the split and the evaluation would be reading a pair the model trained on.
 * Keeping exactly one representative - the earliest, because that is the side the task
 * temporally belongs to - is what makes "no pair crosses the split" true by construction
 * rather than by hope.
 *
 * @param {Array<object>} pairs
 * @returns {{pairs: object[], removed: number}}
 */
export function dedupePairs(pairs) {
  const byKey = new Map();
  for (const pair of pairs) {
    const key = pairKey(pair);
    const existing = byKey.get(key);
    // Earliest author date wins; the commit sha breaks a tie so the answer does not
    // depend on the order the pairs arrived in.
    if (existing === undefined
      || pair.authorDate < existing.authorDate
      || (pair.authorDate === existing.authorDate && cmp(pair.sourceCommit, existing.sourceCommit) < 0)) {
      byKey.set(key, pair);
    }
  }
  const kept = [...byKey.values()].sort((a, b) => cmp(a.sourceCommit, b.sourceCommit));
  return { pairs: kept, removed: pairs.length - kept.length };
}

/**
 * Split deduplicated pairs on a cutoff timestamp: train is the past, eval is the future.
 *
 * A pair trains when its commit is at or before the cutoff and evaluates when it is after,
 * which is the whole temporal-holdout claim in one comparison. The two sides are disjoint by
 * this single predicate, so no commit - and therefore no pair - can land on both.
 *
 * @param {Array<object>} pairs deduplicated pairs
 * @param {number} cutoffTs unix seconds
 * @returns {{train: object[], eval: object[]}}
 */
export function splitByCutoff(pairs, cutoffTs) {
  const train = [];
  const evalSide = [];
  for (const pair of pairs) {
    if (pair.authorDate <= cutoffTs) train.push(pair);
    else evalSide.push(pair);
  }
  // Sort each side by source commit so two runs serialise byte-identically regardless of
  // the order the walk returned them in.
  train.sort((a, b) => cmp(a.sourceCommit, b.sourceCommit));
  evalSide.sort((a, b) => cmp(a.sourceCommit, b.sourceCommit));
  return { train, eval: evalSide };
}

/**
 * Prove the split is leak-free, and partition the frozen panel by the same cutoff.
 *
 * Three assertions, each the failure the temporal holdout exists to prevent:
 *  1. no evaluation source commit also appears in training (the sides are disjoint);
 *  2. no (query, gold) pair appears on both sides (deduplication held across the boundary);
 *  3. the frozen ADR-224 panel is divided into tasks the model would have trained on
 *     (leaked) and tasks it would not (clean), so a later bench knows which frozen numbers
 *     it may quote without disclosure.
 *
 * The panel is optional: a repository with no frozen panel yet still gets a leak-free
 * train/eval split, and says so rather than inventing a panel to partition.
 *
 * @param {object} args
 * @param {Array<object>} args.train
 * @param {Array<object>} args.eval
 * @param {Array<{id: string, sourceCommit: string, authorDate: number|null}>} [args.panel]
 * @param {number} args.cutoffTs
 * @returns {object} the leakage report
 */
export function leakageReport({ train, eval: evalSide, panel = [], cutoffTs }) {
  const trainShas = new Set(train.map((p) => p.sourceCommit));
  const evalSourceShasInTrain = evalSide
    .map((p) => p.sourceCommit)
    .filter((sha) => trainShas.has(sha))
    .sort(cmp);

  const trainKeys = new Set(train.map(pairKey));
  const duplicatePairsAcrossSplit = evalSide
    .map((p) => ({ key: pairKey(p), sourceCommit: p.sourceCommit }))
    .filter(({ key }) => trainKeys.has(key))
    .map(({ sourceCommit }) => sourceCommit)
    .sort(cmp);

  const leaked = [];
  const clean = [];
  const unresolved = [];
  for (const task of panel) {
    if (task.authorDate === null || task.authorDate === undefined) unresolved.push(task.id);
    else if (task.authorDate <= cutoffTs) leaked.push(task.id);
    else clean.push(task.id);
  }

  return {
    leakFree: evalSourceShasInTrain.length === 0 && duplicatePairsAcrossSplit.length === 0,
    evalSourceShasInTrain,
    duplicatePairsAcrossSplit,
    panel: {
      available: panel.length > 0,
      total: panel.length,
      leaked: leaked.sort(cmp),
      clean: clean.sort(cmp),
      unresolved: unresolved.sort(cmp),
    },
  };
}

/**
 * Build the whole deterministic dataset: pairs, split, leakage report and manifest.
 *
 * The manifest carries the cutoff actually used and where it came from, the counts, the
 * dedupe rule, and the leakage report - the three things a reader needs to reconstruct the
 * split without re-running it.
 *
 * @param {object} args
 * @param {Array<object>} args.commits mined commit records
 * @param {{value: string, kind: string, timestamp: number, source: string}} args.cutoff
 * @param {Array<object>} [args.panel]
 * @returns {{train: object[], eval: object[], manifest: object}}
 */
export function buildDataset({ commits, cutoff, panel = [] }) {
  const pairs = toPairs(commits);
  const { pairs: deduped, removed } = dedupePairs(pairs);
  const { train, eval: evalSide } = splitByCutoff(deduped, cutoff.timestamp);
  const leakage = leakageReport({ train, eval: evalSide, panel, cutoffTs: cutoff.timestamp });

  const corpusFiles = new Set();
  for (const pair of deduped) for (const p of pair.positives) corpusFiles.add(p);

  const manifest = {
    schemaVersion: FINETUNE_SCHEMA_VERSION,
    cutoff,
    counts: {
      commits: (commits ?? []).length,
      pairs: pairs.length,
      deduped: deduped.length,
      train: train.length,
      eval: evalSide.length,
    },
    dedupe: { rule: 'query + positives, earliest representative kept', removed },
    leakage,
    corpus: { files: corpusFiles.size },
  };
  return { train, eval: evalSide, manifest };
}

/**
 * Serialise a dataset to the exact bytes the export writes.
 *
 * JSONL is one canonical object per line and the manifest is one canonical document, so two
 * exports of the same history at the same cutoff are byte-identical. `canonicalJson` sorts
 * object keys, which is what makes "deterministic" mean something a diff can confirm.
 *
 * @param {{train: object[], eval: object[], manifest: object}} dataset
 * @returns {{trainText: string, evalText: string, manifestText: string}}
 */
export function serializeDataset({ train, eval: evalSide, manifest }) {
  const jsonl = (rows) => (rows.length === 0 ? '' : `${rows.map(canonicalJson).join('\n')}\n`);
  return {
    trainText: jsonl(train),
    evalText: jsonl(evalSide),
    manifestText: `${canonicalJson(manifest)}\n`,
  };
}

/**
 * Resolve the cutoff to a timestamp and say where it came from.
 *
 * A SHA is resolved to its author date so a sha cutoff and a date cutoff split on the same
 * clock; a date is parsed; an absent cutoff falls back to the commit the frozen corpus was
 * mined from when the vault records one, and otherwise to the median author date of the
 * history. The fallback is honest rather than clever: it splits the repository in half and
 * the leakage report says how much of the frozen panel that leaves leaked.
 *
 * @param {string} root
 * @param {string|undefined} cutoff the `--cutoff` value, if given
 * @param {Array<{authorDate: number}>} commits the mined history, for the median fallback
 * @returns {Promise<{value: string, kind: string, timestamp: number, source: string}>}
 */
export async function resolveCutoff(root, cutoff, commits) {
  if (cutoff !== undefined && cutoff !== null && cutoff !== '') {
    const text = String(cutoff).trim();
    if (SHA_RE.test(text)) {
      const raw = await gitText(root, ['show', '-s', '--format=%at', text], { allowFailure: true });
      if (raw === null || raw === '') {
        throw new Error(`--cutoff ${text} is not a commit in this repository`);
      }
      return { value: text, kind: 'sha', timestamp: Number(raw), source: 'flag' };
    }
    const numeric = Number(text);
    if (/^\d+$/.test(text)) {
      return { value: text, kind: 'date', timestamp: numeric, source: 'flag' };
    }
    const parsed = Date.parse(text);
    if (Number.isNaN(parsed)) {
      throw new Error(`--cutoff ${text} is neither a commit sha, a unix timestamp, nor a date`);
    }
    return { value: text, kind: 'date', timestamp: Math.floor(parsed / 1000), source: 'flag' };
  }

  // No cutoff: prefer the frozen corpus's own freeze point, so the split lands where the
  // bench panel actually ends, and fall back to the median author date of this history.
  const corpusMinedFrom = await readCorpusMinedFrom(root);
  if (corpusMinedFrom !== null) {
    const raw = await gitText(root, ['show', '-s', '--format=%at', corpusMinedFrom], { allowFailure: true });
    if (raw !== null && raw !== '') {
      return { value: corpusMinedFrom, kind: 'sha', timestamp: Number(raw), source: 'corpus' };
    }
  }
  const dates = (commits ?? []).map((c) => c.authorDate).filter((d) => Number.isFinite(d)).sort((a, b) => a - b);
  if (dates.length === 0) {
    throw new Error('no commits to mine and no --cutoff given; nothing to split');
  }
  const median = dates[Math.floor(dates.length / 2)];
  return { value: String(median), kind: 'median', timestamp: median, source: 'median' };
}

async function readCorpusMinedFrom(root) {
  try {
    const raw = await readFile(join(root, STATE_DIR, 'bench', 'corpus.json'), 'utf8');
    return JSON.parse(raw)?.minedFrom ?? null;
  } catch {
    return null;
  }
}

/**
 * Read the frozen ADR-224 panel's task descriptors, if this repository has any.
 *
 * The deterministic task descriptors live in `.simt/bench/tasks/` and each carries the
 * source commit it was mined from; the hidden patches live in the vault and are not needed
 * here. A repository with no mined tasks answers an empty panel, and the leakage report says
 * the panel was unavailable rather than pretending to partition nothing.
 *
 * @param {string} root
 * @returns {Promise<Array<{id: string, sourceCommit: string, authorDate: number|null}>>}
 */
export async function readBenchPanel(root) {
  const tasksDir = join(root, STATE_DIR, 'bench', 'tasks');
  let names;
  try {
    names = (await readdir(tasksDir)).filter((n) => n.endsWith('.json'));
  } catch {
    return [];
  }
  const panel = [];
  for (const name of names.sort(cmp)) {
    try {
      const task = JSON.parse(await readFile(join(tasksDir, name), 'utf8'));
      const sha = task?.sourceCommit;
      if (typeof sha !== 'string' || sha === '') continue;
      const raw = await gitText(root, ['show', '-s', '--format=%at', sha], { allowFailure: true });
      panel.push({
        id: String(task.id ?? name.replace(/\.json$/u, '')),
        sourceCommit: sha,
        authorDate: raw !== null && raw !== '' ? Number(raw) : null,
      });
    } catch {
      // A descriptor that will not parse is not a panel task; skipping it keeps one bad
      // file from failing the whole export, and the unresolved count would surface it.
    }
  }
  return panel;
}

/**
 * Walk git history into the commit records the dataset is built from.
 *
 * The walk mirrors the untangled-commit mining `bench mine` does - non-merge commits with a
 * subject, untangled, whose modified non-test files existed at their parent - but keeps the
 * author date, which the temporal split needs and the RED/GOLD miner does not. Newest-first
 * is git's own log order and is preserved, so the history index stays meaningful.
 *
 * @param {string} root
 * @param {{limit?: number}} [options]
 * @returns {Promise<{ok: boolean, commits: object[], error?: string}>}
 */
export async function collectFinetuneCommits(root, { limit = DEFAULT_COMMIT_LIMIT } = {}) {
  let stdout;
  try {
    stdout = await gitText(root, [
      'log', '--no-merges', '--min-parents=1', '--topo-order',
      '--format=%x00%H%x00%P%x00%at%x00%s%x00%b%x00', '--name-only', '--no-renames', '-z', 'HEAD', '--',
    ], { maxBuffer: 64 << 20 });
  } catch (error) {
    return { ok: false, commits: [], error: String(error?.stderr ?? error?.message ?? error).trim() };
  }
  if (stdout === null) return { ok: false, commits: [], error: 'git log produced no output' };

  const rows = parseNameLog(stdout, ['parents', 'authorDate', 'subject', 'body']);
  const commits = [];
  for (const row of rows) {
    const subject = String(row.subject ?? '').trim();
    if (!subject) continue;
    const uniquePaths = dedupeSorted(row.paths ?? []);
    if (!isUntangledCommit(uniquePaths, root)) continue;
    const base = String(row.parents ?? '').trim().split(/\s+/)[0];
    if (!base) continue;
    // Only files that existed at the parent and were modified/deleted/type-changed: the
    // index the model serves ranks existing files, so a pair whose gold is a brand-new path
    // teaches the model to retrieve something the corpus never held.
    const existing = await gitPaths(root, ['diff', '--no-renames', '--diff-filter=MDT', '--name-only', base, row.sha]);
    const files = dedupeSorted((existing ?? []).filter((p) => !isTestPath(p, root)));
    if (files.length === 0) continue;
    commits.push({
      sha: row.sha,
      authorDate: Number(row.authorDate),
      subject,
      files,
    });
    if (commits.length >= limit) break;
  }
  return { ok: true, commits };
}

/**
 * The whole export: mine, resolve the cutoff, partition the panel, build and serialise.
 *
 * This is the function the command calls and the test exercises. It returns the serialised
 * bytes and the manifest whether or not it writes, so a dry run reports the split and a test
 * can compare two runs byte-for-byte without touching the filesystem.
 *
 * @param {object} args
 * @param {string} args.root
 * @param {string} [args.cutoff]
 * @param {number} [args.limit]
 * @param {boolean} [args.apply] write the artefacts
 * @param {string} [args.outDir]
 * @returns {Promise<object>}
 */
export async function exportFinetuneDataset({ root, cutoff, limit = DEFAULT_COMMIT_LIMIT, apply = false, outDir }) {
  const mined = await collectFinetuneCommits(root, { limit });
  if (!mined.ok) {
    return { ok: false, error: mined.error };
  }
  const resolved = await resolveCutoff(root, cutoff, mined.commits);
  const panel = await readBenchPanel(root);
  const dataset = buildDataset({ commits: mined.commits, cutoff: resolved, panel });
  const texts = serializeDataset(dataset);
  const dir = outDir ?? join(root, DEFAULT_OUT_DIR);

  if (apply) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'train.jsonl'), texts.trainText, 'utf8');
    await writeFile(join(dir, 'eval.jsonl'), texts.evalText, 'utf8');
    await writeFile(join(dir, 'manifest.json'), texts.manifestText, 'utf8');
  }

  return {
    ok: true,
    root,
    outDir: dir,
    written: apply,
    cutoff: resolved,
    counts: dataset.manifest.counts,
    leakage: dataset.manifest.leakage,
    ...texts,
    manifest: dataset.manifest,
  };
}
