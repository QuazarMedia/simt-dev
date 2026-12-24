// `simt finetune evaluate` — the holdout evaluator, reported as a gate finding (FT06).
//
// The delta this command prints answers one question: does serving the fine-tuned model
// raise gold-file recall@10 on tasks the model did not train on? The answer is a finding,
// never a switch. Each model embeds the export's commit messages, ranks the commits before
// each holdout task the way the index's commit channel does (dev:ADR-318), and the report is
// the paired mean difference with a bootstrap CI.
//
// Two properties make the number readable:
//
//  - It is paired. Both models score the same tasks over the same commits and the same
//    text, so the difference is not an artefact of one model seeing more of either.
//  - It is temporal. The tasks come from `finetune export`'s eval side, which is the
//    commits after the cutoff, and the receipt carries the export's leakage report. A
//    task with no earlier commit, or no gold file at its parent, is counted unmeasured.
//
// The receipt is deterministic: the commit selection, the task order and the bootstrap
// seed are all fixed, so two runs over the same tree serialise identically.

import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { recallAt10 } from '../index/map.mjs';
import { COCHANGE_WINDOW } from '../index/cochange.mjs';
import { scoreCommitDense } from '../index/commit-dense.mjs';
import { candidatePaths } from '../index/overlay.mjs';
import { registerEmbeddingMatrix, vectorNorm } from '../index/vector-values.mjs';
import { DEFAULT_OUT_DIR, FINETUNE_SCHEMA_VERSION } from './dataset.mjs';
import { STATE_DIR } from '../name.mjs';
import { gitPaths, gitText } from '../sys/git.mjs';

/** Where the receipt lands when `--out` names nothing: local state, gitignored. */
export const DEFAULT_RECEIPT_DIR = join(STATE_DIR, 'local', 'finetune-eval');

/** The bundled model a fine-tuned model is measured against. */
export const BASELINE_MODEL = 'simt-embed-v1-int8';

/** How many holdout tasks are scored by default. A cap on wall-clock time, not on the
 *  claim: the receipt records the number it actually used. */
export const DEFAULT_TASK_LIMIT = 200;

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
  const pairedBaseline = [];
  const pairedCandidate = [];
  for (let i = 0; i < Math.min(baseline.length, candidate.length); i += 1) {
    const left = baseline[i];
    const right = candidate[i];
    if (typeof left !== 'number' || typeof right !== 'number') continue;
    deltas.push(right - left);
    pairedBaseline.push(left);
    pairedCandidate.push(right);
  }
  const mean = (values) => (values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length);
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

/**
 * What the index held when a task was asked: the commits before it, aged from that point,
 * and the files of its parent tree. Gold the tree does not hold cannot be ranked.
 */
async function taskView(root, commits, task) {
  const self = commits.find((commit) => commit.sha === task.sourceCommit);
  if (!self) return null;
  const history = commits
    .filter((commit) => commit.age > self.age && commit.age - self.age <= COCHANGE_WINDOW)
    .map((commit) => ({ ...commit, age: commit.age - self.age - 1 }));
  const tree = await gitPaths(root, ['ls-tree', '-r', '--name-only', `${self.sha}^`]);
  const live = new Set(candidatePaths(tree.map((path) => ({ path }))).map(({ path }) => path));
  const gold = (task.positives ?? []).filter((path) => live.has(path));
  return history.length && gold.length ? { query: String(task.query ?? ''), history, live, gold } : null;
}

/** Lay the vectors out as the index's reader does, so a ranking names each commit by sha. */
function commitMatrix(commits, vectorBySha) {
  const rows = commits.map((commit) => ({ ...commit, vec: vectorBySha.get(commit.sha) }));
  const dims = rows[0].vec.length;
  const data = new Float32Array(rows.length * dims);
  rows.forEach((row, index) => data.set(row.vec, index * dims));
  const norms = Float64Array.from(rows, (_, index) => vectorNorm(data.subarray(index * dims, (index + 1) * dims)));
  registerEmbeddingMatrix(rows, { dims, data, norms, paths: rows.map((row) => row.sha), field: 'sha' });
  return rows;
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
 * @param {(name: string, root: string) => Promise<object>} [options.loadEncoder] test seam
 * @returns {Promise<object>} `{ok: true, receipt, text}` or `{ok: false, error, remedy}`
 */
export async function evaluateHoldout({
  root,
  datasetDir,
  model,
  baseline = BASELINE_MODEL,
  limit = DEFAULT_TASK_LIMIT,
  loadEncoder = defaultLoadEncoder,
}) {
  const dataset = resolve(root, String(datasetDir ?? DEFAULT_OUT_DIR));

  let manifest;
  let rows;
  let commits;
  const readRows = async (file) => (await readFile(join(dataset, file), 'utf8'))
    .split('\n').filter((line) => line.trim() !== '').map((line) => JSON.parse(line));
  try {
    manifest = JSON.parse(await readFile(join(dataset, 'manifest.json'), 'utf8'));
    rows = await readRows('eval.jsonl');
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

  try {
    commits = await readRows('commits.jsonl');
  } catch (error) {
    return { ok: false, error: `cannot read the export at ${dataset}: ${error?.message ?? String(error)}`, remedy: 'run: simt finetune export --yes' };
  }

  const tasks = rows.slice(0, Number.isFinite(limit) && limit > 0 ? limit : rows.length);
  if (tasks.length === 0) {
    return {
      ok: false,
      error: `the export at ${dataset} has no holdout pairs to evaluate`,
      remedy: 'run: simt finetune export --cutoff <sha|date> --yes so the future at the cutoff evaluates',
    };
  }

  let views;
  try {
    views = [];
    for (const task of tasks) views.push(await taskView(root, commits, task));
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), remedy: 'check the holdout commits are in this repository, then re-run the evaluation' };
  }
  const corpus = [...new Map(views.flatMap((view) => view?.history ?? []).map((commit) => [commit.sha, commit])).values()];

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
    const vectors = await embedAll(encoder, corpus.map((commit) => commit.text));
    const vectorBySha = new Map(corpus.map((commit, index) => [commit.sha, vectors[index]]));
    const recalls = new Array(tasks.length).fill(null);
    for (const [index, view] of views.entries()) {
      if (!view) continue;
      const vector = await encoder.embedOne(view.query);
      if (!vector) continue;
      const ranked = scoreCommitDense(commitMatrix(view.history, vectorBySha), vector, { allowPath: (path) => view.live.has(path) });
      recalls[index] = recallAt10(ranked, view.gold);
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
  const head = await gitText(root, ['rev-parse', 'HEAD'], { allowFailure: true });

  const receipt = {
    schemaVersion: 2,
    command: 'finetune evaluate',
    model: { name: candidateArm.name, source: candidateArm.source, sha256: candidateArm.sha256, dimensions: candidateArm.dimensions },
    baseline: { name: baselineArm.name, source: baselineArm.source, sha256: baselineArm.sha256, dimensions: baselineArm.dimensions },
    dataset: { dir: dataset, cutoff: manifest.cutoff ?? null, leakage: manifest.leakage ?? null },
    tree: { commit: head?.trim() || null },
    corpus: { commits: corpus.length, documentPolicy: 'commit-message-v1' },
    tasks: { total: tasks.length, evaluated: paired.tasks, unmeasured: tasks.length - paired.tasks },
    recall: { baseline: paired.baseline, model: paired.candidate, delta: paired.delta },
    ci,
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
    `corpus     ${receipt.corpus.commits} commit messages`,
    `tasks      ${receipt.tasks.evaluated} evaluated, ${receipt.tasks.unmeasured} unmeasured (of ${receipt.tasks.total})`,
    `recall@10  baseline ${format(receipt.recall.baseline)}  model ${format(receipt.recall.model)}`,
    `delta      ${signed} (${interval})`,
    `leakage    ${receipt.dataset.leakage?.leakFree === true ? 'leak-free' : 'not proven leak-free'}; panel leaked ${receipt.dataset.leakage?.panel?.leaked?.length ?? 0}, clean ${receipt.dataset.leakage?.panel?.clean?.length ?? 0}, unresolved ${receipt.dataset.leakage?.panel?.unresolved?.length ?? 0}`,
  ].join('\n');
}
