// `simt finetune evaluate` — the holdout evaluator, reported as a gate finding (FT06).
//
// The delta this command prints is the one ADR-224 asks about: does serving the
// fine-tuned model raise gold-file recall@10 on tasks the model did not train on, by at
// least the bar? The answer is a finding, never a switch. The command embeds the
// repository's tracked files at the dataset's cutoff with each model in turn, ranks them
// for every holdout query, and reports the paired mean difference with a bootstrap CI.
//
// Two properties make the number readable:
//
//  - It is paired. Both models score the same tasks over the same document policy and
//    the same corpus snapshot, so the difference is not an artefact of one model seeing
//    more files or a longer document text.
//  - It is temporal. The tasks come from `finetune export`'s eval side, which is the
//    commits after the cutoff, and the receipt carries the export's leakage report. A
//    task whose gold file is gone from the corpus snapshot is counted unmeasured rather
//    than scored against a corpus that cannot answer it.
//
// The receipt is deterministic: the corpus selection, the task order and the bootstrap
// seed are all fixed, so two runs over the same tree serialise identically.

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { EMBED_RECALL_GAIN_BAR, recallAt10 } from '../index/map.mjs';
import { embeddingInput } from '../index/encoder.mjs';
import { cosineSimilarity } from '../index/vectors.mjs';
import { DEFAULT_OUT_DIR, FINETUNE_SCHEMA_VERSION } from './dataset.mjs';
import { STATE_DIR } from '../name.mjs';
import { gitPaths, gitText } from '../sys/git.mjs';
import { cmp } from '../util/sort.mjs';

/** Where the receipt lands when `--out` names nothing: local state, gitignored. */
export const DEFAULT_RECEIPT_DIR = join(STATE_DIR, 'local', 'finetune-eval');

/** The bundled model a fine-tuned model is measured against. */
export const BASELINE_MODEL = 'simt-embed-v1-int8';

/** How many holdout tasks are scored by default, and how many corpus files they may be
 *  scored over. Both are caps on wall-clock time, not on the claim: the receipt records
 *  the numbers it actually used. */
export const DEFAULT_TASK_LIMIT = 200;
export const DEFAULT_CORPUS_LIMIT = 2000;

/** The bootstrap: fixed seed, fixed resample count, percentile interval. */
export const BOOTSTRAP_SEED = 0x53494d54;
export const BOOTSTRAP_ITERATIONS = 2000;

/**
 * The paired difference over tasks both arms measured.
 *
 * @param {(number|null)[]} baseline
 * @param {(number|null)[]} candidate
 * @returns {{deltas: number[], baseline: number|null, candidate: number|null, delta: number|null, tasks: number}}
 */
export function pairedDeltas(baseline, candidate) {
  const deltas = [];
  for (let i = 0; i < Math.min(baseline.length, candidate.length); i += 1) {
    const left = baseline[i];
    const right = candidate[i];
    if (typeof left !== 'number' || typeof right !== 'number') continue;
    deltas.push(right - left);
  }
  const mean = (values) => (values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length);
  const pairedBaseline = [];
  const pairedCandidate = [];
  for (let i = 0; i < Math.min(baseline.length, candidate.length); i += 1) {
    if (typeof baseline[i] !== 'number' || typeof candidate[i] !== 'number') continue;
    pairedBaseline.push(baseline[i]);
    pairedCandidate.push(candidate[i]);
  }
  return {
    deltas,
    baseline: mean(pairedBaseline),
    candidate: mean(pairedCandidate),
    delta: mean(deltas),
    tasks: deltas.length,
  };
}

/** A small deterministic PRNG: the bootstrap must answer the same interval on every run. */
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Percentile bootstrap CI for the mean of paired deltas.
 *
 * @param {number[]} deltas
 * @param {{iterations?: number, seed?: number, confidence?: number}} [options]
 * @returns {{low: number, high: number, confidence: number, iterations: number, seed: number}|null}
 *   null when there are no deltas: an interval over no tasks is not a measurement.
 */
export function bootstrapCi(deltas, { iterations = BOOTSTRAP_ITERATIONS, seed = BOOTSTRAP_SEED, confidence = 0.95 } = {}) {
  if (!Array.isArray(deltas) || deltas.length === 0) return null;
  const random = mulberry32(seed);
  const means = [];
  for (let i = 0; i < iterations; i += 1) {
    let sum = 0;
    for (let j = 0; j < deltas.length; j += 1) sum += deltas[Math.floor(random() * deltas.length)];
    means.push(sum / deltas.length);
  }
  means.sort((a, b) => a - b);
  const tail = (1 - confidence) / 2;
  const at = (quantile) => means[Math.min(means.length - 1, Math.max(0, Math.floor(quantile * (means.length - 1))))];
  return { low: at(tail), high: at(1 - tail), confidence, iterations, seed };
}

/**
 * The document text the evaluator embeds: the same `embeddingInput` the index uses, with
 * no FTS section (the evaluator reads no index, so both arms see the path alone).
 *
 * @param {string} path
 * @returns {string}
 */
export function evaluationDocument(path) {
  return embeddingInput(path);
}

/**
 * Rank a corpus for one query vector and score recall@10.
 *
 * @param {{path: string, vec: Float32Array|number[]}[]} corpus
 * @param {Float32Array|number[]} queryVector
 * @param {string[]} gold
 * @returns {number} recall@10
 */
export function recallForVector(corpus, queryVector, gold) {
  const ranked = corpus
    .map((row) => ({ path: row.path, score: cosineSimilarity(row.vec, queryVector) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => (a.score !== b.score ? (a.score < b.score ? 1 : -1) : cmp(a.path, b.path)));
  return recallAt10(ranked, gold);
}

/** The default encoder loader: the builtin runtime, resolved through the repository's
 *  declaration first (ADR-298). Imported lazily so importing this module never loads
 *  onnxruntime. */
async function defaultLoadEncoder(name, root) {
  const builtin = await import('../index/embed-builtin.mjs');
  const descriptor = await builtin.describeBuiltinEncoder(name, { root });
  if (!descriptor) throw new Error(builtin.builtinEmbedFailure().error ?? `model "${name}" is unavailable`);
  return {
    name,
    source: descriptor.source,
    sha256: descriptor.sha256,
    dimensions: descriptor.policy.dimensions,
    embedBatch: async (texts) => builtin.embedBuiltinBatch(name, texts, descriptor),
    embedOne: async (text) => builtin.embedBuiltin(name, text, descriptor),
  };
}

/** Corpus files at the snapshot the split was made against. */
async function corpusPaths(root, ref) {
  const listed = await gitPaths(root, ['ls-tree', '-r', '--name-only', ref]);
  if (listed === null) throw new Error(`cannot list the tracked files at ${ref}`);
  return [...new Set(listed)].sort(cmp);
}

/**
 * Keep every gold path and fill the rest to the cap, deterministically. Truncating the
 * corpus by path alone would drop a task's gold file and turn a miss into an
 * unmeasurable task; keeping the gold set preserves the question the split asked.
 */
function cappedCorpus(paths, goldSet, limit) {
  if (!Number.isFinite(limit) || limit <= 0 || paths.length <= limit) return paths;
  const kept = [];
  for (const path of paths) if (goldSet.has(path)) kept.push(path);
  for (const path of paths) {
    if (kept.length >= limit) break;
    if (!goldSet.has(path)) kept.push(path);
  }
  return kept.sort(cmp);
}

async function embedAll(encoder, texts, batchSize = 32) {
  const out = [];
  for (let i = 0; i < texts.length; i += batchSize) {
    const batch = texts.slice(i, i + batchSize);
    const vectors = await encoder.embedBatch(batch);
    if (!Array.isArray(vectors) || vectors.length !== batch.length) {
      throw new Error(`"${encoder.name}" returned an incompatible batch (${vectors?.length ?? 'none'} vectors for ${batch.length} inputs)`);
    }
    out.push(...vectors);
  }
  return out;
}

/**
 * Evaluate one fine-tuned model against the bundled baseline on the export's holdout.
 *
 * @param {object} options
 * @param {string} options.root
 * @param {string} [options.datasetDir]
 * @param {string} options.model the model to evaluate, resolved by name
 * @param {string} [options.baseline]
 * @param {number} [options.limit] task cap
 * @param {number} [options.corpusLimit] corpus cap
 * @param {(name: string, root: string) => Promise<object>} [options.loadEncoder] test seam
 * @returns {Promise<object>} `{ok: true, receipt, text}` or `{ok: false, error, remedy}`
 */
export async function evaluateHoldout({
  root,
  datasetDir,
  model,
  baseline = BASELINE_MODEL,
  limit = DEFAULT_TASK_LIMIT,
  corpusLimit = DEFAULT_CORPUS_LIMIT,
  loadEncoder = defaultLoadEncoder,
}) {
  const dataset = resolve(root, String(datasetDir ?? DEFAULT_OUT_DIR));

  let manifest;
  let rows;
  try {
    manifest = JSON.parse(await readFile(join(dataset, 'manifest.json'), 'utf8'));
    const text = await readFile(join(dataset, 'eval.jsonl'), 'utf8');
    rows = text.split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
  } catch (error) {
    return {
      ok: false,
      error: `cannot read the export at ${dataset}: ${error?.message ?? String(error)}`,
      remedy: 'run: simt finetune export --yes first - the evaluator scores the holdout that export wrote',
    };
  }
  if (manifest?.schemaVersion !== FINETUNE_SCHEMA_VERSION) {
    return {
      ok: false,
      error: `dataset manifest is schemaVersion ${manifest?.schemaVersion ?? 'unknown'}; this build evaluates schemaVersion ${FINETUNE_SCHEMA_VERSION}`,
      remedy: 're-run: simt finetune export --yes to rewrite the dataset in the current schema',
    };
  }

  const tasks = rows.slice(0, Number.isFinite(limit) && limit > 0 ? limit : rows.length);
  if (tasks.length === 0) {
    return {
      ok: false,
      error: `the export at ${dataset} has no holdout pairs to evaluate`,
      remedy: 'run: simt finetune export --cutoff <sha|date> --yes so the future at the cutoff evaluates',
    };
  }

  // The snapshot: the cutoff commit when the export recorded a SHA, otherwise HEAD. The
  // receipt names both, because a corpus read from a different commit than the one the
  // split was made against is a different question.
  const ref = manifest?.cutoff?.kind === 'sha' ? String(manifest.cutoff.value) : 'HEAD';
  let paths;
  try {
    paths = await corpusPaths(root, ref);
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), remedy: 'check the cutoff commit is in this repository, then re-run the evaluation' };
  }
  if (paths.length === 0) {
    return { ok: false, error: `no tracked files at ${ref}`, remedy: 'check the cutoff commit, then re-run the evaluation' };
  }

  const goldSets = tasks.map((task) => new Set((task.positives ?? []).filter((path) => paths.includes(path))));
  const goldAll = new Set(goldSets.flatMap((set) => [...set]));
  const corpus = cappedCorpus(paths, goldAll, corpusLimit);
  const corpusSet = new Set(corpus);
  const measuredIndexes = [];
  for (let i = 0; i < tasks.length; i += 1) {
    const gold = goldSets[i];
    const complete = gold.size > 0 && [...gold].every((path) => corpusSet.has(path));
    if (complete) measuredIndexes.push(i);
  }

  const documents = corpus.map((path) => evaluationDocument(path));
  const load = async (name) => {
    if (name === undefined || name === null || String(name).trim() === '') {
      throw new Error('no model name given');
    }
    const encoder = await loadEncoder(String(name), root);
    if (!encoder) throw new Error(`model "${name}" is unavailable`);
    return encoder;
  };

  const arm = async (name) => {
    const encoder = await load(name);
    const docVectors = await embedAll(encoder, documents);
    const corpusRows = corpus.map((path, index) => ({ path, vec: docVectors[index] }));
    const recalls = new Array(tasks.length).fill(null);
    for (const index of measuredIndexes) {
      const vector = await encoder.embedOne(String(tasks[index].query ?? ''));
      if (!vector) {
        recalls[index] = null;
        continue;
      }
      recalls[index] = recallForVector(corpusRows, vector, [...goldSets[index]]);
    }
    return {
      name,
      source: encoder.source ?? null,
      sha256: encoder.sha256 ?? null,
      dimensions: encoder.dimensions ?? null,
      recalls,
    };
  };

  let baselineArm;
  let candidateArm;
  try {
    baselineArm = await arm(baseline);
    candidateArm = await arm(model);
  } catch (error) {
    return { ok: false, error: `the evaluator could not embed: ${error?.message ?? String(error)}`, remedy: 'fix the model or the interpreter that loads it, then re-run the evaluation' };
  }

  const paired = pairedDeltas(baselineArm.recalls, candidateArm.recalls);
  const ci = bootstrapCi(paired.deltas);
  const verdict = paired.delta !== null && paired.delta + 1e-9 >= EMBED_RECALL_GAIN_BAR ? 'clears' : 'below';
  const head = await gitText(root, ['rev-parse', 'HEAD'], { allowFailure: true });

  const receipt = {
    schemaVersion: 1,
    command: 'finetune evaluate',
    model: { name: candidateArm.name, source: candidateArm.source, sha256: candidateArm.sha256, dimensions: candidateArm.dimensions },
    baseline: { name: baselineArm.name, source: baselineArm.source, sha256: baselineArm.sha256, dimensions: baselineArm.dimensions },
    dataset: { dir: dataset, cutoff: manifest.cutoff ?? null, leakage: manifest.leakage ?? null },
    tree: { commit: head?.trim() || null, corpusRef: ref },
    corpus: { files: corpus.length, available: paths.length, limit: corpusLimit, documentPolicy: 'path-v1' },
    tasks: { total: tasks.length, evaluated: paired.tasks, unmeasured: tasks.length - paired.tasks },
    recall: { baseline: paired.baseline, model: paired.candidate, delta: paired.delta },
    ci: ci === null ? null : { low: ci.low, high: ci.high, confidence: ci.confidence, iterations: ci.iterations, seed: ci.seed },
    bar: { value: EMBED_RECALL_GAIN_BAR, verdict, mode: 'report-only' },
  };

  return { ok: true, receipt, text: formatReceipt(receipt) };
}

/** The report a reader sees. Every number is the receipt's own, so the two cannot drift. */
export function formatReceipt(receipt) {
  const format = (value) => (typeof value === 'number' ? value.toFixed(4) : 'unmeasured');
  const ci = receipt.ci;
  const signed = typeof receipt.recall.delta === 'number' && receipt.recall.delta >= 0
    ? `+${receipt.recall.delta.toFixed(4)}`
    : format(receipt.recall.delta);
  const interval = ci === null
    ? 'no interval (no task was measured by both arms)'
    : `${(ci.confidence * 100).toFixed(0)}% CI ${ci.low.toFixed(4)}..${ci.high.toFixed(4)} over ${ci.iterations} resamples`;
  return [
    `finetune evaluate`,
    `model      ${receipt.model.name}${receipt.model.source === 'local' ? ` (declared, sha256=${receipt.model.sha256?.slice(0, 12) ?? 'unknown'})` : ''}`,
    `baseline   ${receipt.baseline.name}`,
    `cutoff     ${receipt.dataset.cutoff?.value ?? 'unknown'} (${receipt.dataset.cutoff?.kind ?? 'unknown'}) @ ${receipt.dataset.cutoff?.timestamp ?? 'unknown'}`,
    `corpus     ${receipt.corpus.files} of ${receipt.corpus.available} files at ${receipt.tree.corpusRef}`,
    `tasks      ${receipt.tasks.evaluated} evaluated, ${receipt.tasks.unmeasured} unmeasured (of ${receipt.tasks.total})`,
    `recall@10  baseline ${format(receipt.recall.baseline)}  model ${format(receipt.recall.model)}`,
    `delta      ${signed} (${interval})`,
    `bar        +${Math.round(receipt.bar.value * 100)}-point (ADR-224): ${receipt.bar.verdict} — report-only, the shipped default is untouched`,
    `leakage    ${receipt.dataset.leakage?.leakFree === true ? 'leak-free' : 'not proven leak-free'}; panel leaked ${receipt.dataset.leakage?.panel?.leaked?.length ?? 0}, clean ${receipt.dataset.leakage?.panel?.clean?.length ?? 0}, unresolved ${receipt.dataset.leakage?.panel?.unresolved?.length ?? 0}`,
  ].join('\n');
}
