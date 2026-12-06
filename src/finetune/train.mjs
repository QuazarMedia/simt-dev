// `simt finetune train` — drive the external trainer and verify the bundle it declares.
//
// The boundary this module holds (ADR-296, amended by ADR-297): the training code ships
// with the @simt-dev/embed package, is spawned as a child process and never imported.
// The Node side carries no torch, no sentence-transformers and no dependency of any
// kind (ADR-012), and the Python environment is provisioned by the reader. What this
// module owns is the contract: the argument shape handed to the trainer, the artefacts
// that must exist, and the rule that a bundle is accepted only when every byte on disk
// matches the hash its trainer declared.
//
// Validation runs before the spawn in both modes: a dry-run refuses the same dataset
// and trainer an applied run would, so the plan it prints is the plan that runs.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CLI, STATE_DIR } from '../name.mjs';
import { DEFAULT_OUT_DIR, FINETUNE_SCHEMA_VERSION } from './dataset.mjs';

/** Where the bundle lands when `--out` names nothing: local state, gitignored, and not
 *  inside the dataset directory - a bundle is a product of the dataset, not part of it. */
export const DEFAULT_MODEL_OUT_DIR = join(STATE_DIR, 'local', 'finetune-model');

/** The declaration the trainer must write: every artefact it produced, with its hash. */
export const TRAIN_RESULT_FILE = 'train-result.json';

/**
 * The artefacts the builtin inference contract requires (packages/embed/src/inference.mjs
 * loads the INT8 file and the config beside it; the tokenizer files carry the vocabulary
 * and the sequence length). The fp32 export is not required - INT8 is what serves - but
 * every file a trainer declares is verified, declared or not.
 */
export const REQUIRED_ARTEFACTS = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_int8.onnx'];

/**
 * The trainer the command runs when `--trainer` names nothing: the `train.py` beside
 * the installed `@simt-dev/embed` (ADR-297). The bare specifier resolves through the
 * same door the adapter import uses (`src/finetune/import.mjs`), so the trainer and
 * the runtime that must import its bundle are always found in the same install - and
 * a trainer from anywhere else produces bundles this runtime cannot verify.
 *
 * @returns {string | null} The trainer path, or null when `@simt-dev/embed` is not
 *   installed beside simt-dev - a usage error the caller turns into a remedy.
 */
export function defaultTrainerPath() {
  let entry;
  try {
    entry = import.meta.resolve('@simt-dev/embed');
  } catch {
    return null;
  }
  return fileURLToPath(new URL('../train/train.py', entry));
}

export async function sha256File(path) {
  const buf = await readFile(path);
  return { bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
}

/**
 * Verify a bundle directory against the declaration its trainer wrote: every declared
 * artefact exists with the declared bytes, and the inference contract's artefacts are
 * all declared. `train` runs it on what the spawn just produced; `import` runs it on a
 * bundle that already exists, before any of it lands as a model.
 *
 * @param {string} outDir The bundle directory, holding TRAIN_RESULT_FILE.
 * @returns {Promise<{ok: true, artifacts: Array<{path: string, bytes: number, sha256: string}>} | {ok: false, error: string, remedy: string}>}
 */
export async function verifyDeclaredArtifacts(outDir) {
  let declared;
  try {
    declared = JSON.parse(await readFile(join(outDir, TRAIN_RESULT_FILE), 'utf8'));
  } catch {
    return {
      ok: false,
      error: `the trainer produced no ${TRAIN_RESULT_FILE} in ${outDir}`,
      remedy: `the command verifies declared artefacts only (ADR-296); a trainer that declares none cannot be verified`,
    };
  }

  const listed = new Map((declared?.artifacts ?? []).map((entry) => [entry?.path, entry]));
  const undeclared = REQUIRED_ARTEFACTS.filter((rel) => !listed.has(rel));
  if (undeclared.length > 0) {
    return {
      ok: false,
      error: `the trainer declared no ${undeclared.join(', ')}`,
      remedy: `the bundle must carry the inference contract's artefacts (ADR-296); check the trainer wrote them to ${outDir}`,
    };
  }

  const artifacts = [];
  for (const entry of declared.artifacts) {
    const path = join(outDir, String(entry.path));
    if (!existsSync(path)) {
      return {
        ok: false,
        error: `the trainer declared ${entry.path} but it is not on disk`,
        remedy: `re-run: ${CLI} finetune train --yes - a declared artefact that is missing is a broken bundle`,
      };
    }
    const actual = await sha256File(path);
    if (actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256) {
      return {
        ok: false,
        error: `${entry.path} does not match its declaration: expected ${entry.bytes} bytes / ${entry.sha256}, `
          + `found ${actual.bytes} bytes / ${actual.sha256}`,
        remedy: `the bundle on disk is not the bundle the trainer declared; re-run: ${CLI} finetune train --yes`,
      };
    }
    artifacts.push({ path: entry.path, ...actual });
  }

  return { ok: true, artifacts };
}

/** Count the non-empty lines of a JSONL file. The trainer owns per-line semantics; the
 *  orchestrator only needs the counts to report what it handed over. */
async function countJsonl(path) {
  const text = await readFile(path, 'utf8');
  return text.split('\n').filter((line) => line.trim() !== '').length;
}

function spawnTrainer(python, argv) {
  return new Promise((done) => {
    // stdio inherits: training is a long foreground act and its progress belongs to the
    // reader's terminal, not to a buffer this process holds.
    const child = spawn(python, argv, { stdio: 'inherit' });
    child.on('error', (error) => done({ error }));
    child.on('close', (code) => done({ code }));
  });
}

const PROVISION_REMEDY =
  `provision the environment: ${CLI} finetune env --yes (from the pins the package ships), `
  + 'then pass --python <path> to its interpreter; the manual venv + pip steps remain';

/**
 * Validate the dataset, spawn the trainer, verify the bundle.
 *
 * @param {{root: string, datasetDir?: string, outDir?: string, python?: string, trainer?: string, apply?: boolean}} options
 * @returns {Promise<object>} `{ok: true, ...}` on success, or
 *   `{ok: false, kind: 'usage'|'run', error, remedy}` - `usage` for a dataset or trainer
 *   the reader must fix, `run` for a trainer that started and did not deliver.
 */
export async function runFinetuneTrain({ root, datasetDir, outDir, python = 'python3', trainer, apply = false }) {
  const trainerPath = trainer ? resolve(String(trainer)) : defaultTrainerPath();
  // No installed adapter means no trainer to default to (ADR-297): the two acts a
  // reader can take are named, because the command can neither install nor invent one.
  if (trainerPath === null) {
    return {
      ok: false,
      kind: 'usage',
      error: 'no default trainer: @simt-dev/embed is not installed beside simt-dev',
      remedy: `install @simt-dev/embed beside simt-dev - it ships the trainer - or pass: ${CLI} finetune train --trainer <path>`,
    };
  }
  const dataset = resolve(String(datasetDir ?? join(root, DEFAULT_OUT_DIR)));
  const out = outDir ? resolve(String(outDir)) : join(root, DEFAULT_MODEL_OUT_DIR);
  const pythonBin = String(python);

  // A trainer path that does not exist is a bad argument, not a failure: the default
  // resolves through the installed @simt-dev/embed, so a miss means the install is
  // wrong or the reader named a bad --trainer, and naming one is the remedy.
  if (!existsSync(trainerPath)) {
    return {
      ok: false,
      kind: 'usage',
      error: `trainer script not found: ${trainerPath}`,
      remedy: `pass: ${CLI} finetune train --trainer <path> to a trainer script you name`,
    };
  }

  for (const file of ['train.jsonl', 'eval.jsonl', 'manifest.json']) {
    if (!existsSync(join(dataset, file))) {
      return {
        ok: false,
        kind: 'usage',
        error: `no ${file} in the dataset at ${dataset}`,
        remedy: `run: ${CLI} finetune export --yes first - train consumes what export wrote`,
      };
    }
  }

  let manifest;
  try {
    manifest = JSON.parse(await readFile(join(dataset, 'manifest.json'), 'utf8'));
  } catch {
    return {
      ok: false,
      kind: 'usage',
      error: `the manifest at ${dataset} is not valid JSON`,
      remedy: `re-run: ${CLI} finetune export --yes`,
    };
  }

  // A dataset from another schema is refused rather than interpreted: the fields the
  // trainer reads are named by the schema, and a silent mismatch trains on the wrong shape.
  if (manifest?.schemaVersion !== FINETUNE_SCHEMA_VERSION) {
    return {
      ok: false,
      kind: 'usage',
      error: `dataset manifest is schemaVersion ${manifest?.schemaVersion ?? 'unknown'}; this build trains schemaVersion ${FINETUNE_SCHEMA_VERSION}`,
      remedy: `re-run: ${CLI} finetune export --yes to rewrite the dataset in the current schema`,
    };
  }

  const counts = {
    train: await countJsonl(join(dataset, 'train.jsonl')),
    eval: await countJsonl(join(dataset, 'eval.jsonl')),
  };
  if (counts.train === 0) {
    return {
      ok: false,
      kind: 'usage',
      error: `the dataset at ${dataset} has no training pairs`,
      remedy: `re-run: ${CLI} finetune export --cutoff <sha|date> --yes so the past at the cutoff trains`,
    };
  }

  const argv = [trainerPath, '--dataset', dataset, '--out', out];

  if (!apply) {
    return {
      ok: true,
      root,
      datasetDir: dataset,
      outDir: out,
      python: pythonBin,
      trainer: trainerPath,
      argv,
      counts,
      written: false,
      dryRun: true,
      artifacts: [],
    };
  }

  const { code, error } = await spawnTrainer(pythonBin, argv);
  if (error) {
    return { ok: false, kind: 'run', error: `cannot start ${pythonBin}: ${error.message}`, remedy: PROVISION_REMEDY };
  }
  if (code !== 0) {
    return {
      ok: false,
      kind: 'run',
      error: `the trainer exited with code ${code}; no bundle was validated`,
      remedy: `read the trainer output above, fix the environment or the dataset, then re-run: ${CLI} finetune train --yes`,
    };
  }

  // Verification is the contract's teeth: the trainer declares what it produced, and the
  // command accepts the bundle only when every declared file exists with the declared
  // bytes. A trainer that writes a bundle but no declaration cannot be verified at all.
  const verified = await verifyDeclaredArtifacts(out);
  if (!verified.ok) {
    return { ok: false, kind: 'run', error: verified.error, remedy: verified.remedy };
  }

  return {
    ok: true,
    root,
    datasetDir: dataset,
    outDir: out,
    python: pythonBin,
    trainer: trainerPath,
    argv,
    counts,
    written: true,
    dryRun: false,
    artifacts: verified.artifacts,
  };
}