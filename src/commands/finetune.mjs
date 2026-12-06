// `simt finetune export` / `simt finetune env` / `simt finetune train` — mine commit ->
// changed-files pairs out of git history into a temporal-holdout fine-tune dataset with a
// leakage report that proves the split is clean, provision the repo-local trainer
// environment from the pins the package ships, then drive the external trainer over that
// dataset and verify the bundle it declares.
//
// These commands are the data, orchestration and validation layer only. They never train:
// the trainer is external Python (ADR-012 keeps the Node runtime dependency-free; ADR-296
// settles the boundary - training code is invoked, never imported), and this is the half
// that decides what the trainer is allowed to see and what it must prove back. The leakage
// report is the point of the first run — a dataset whose evaluation side overlaps its
// training side measures memorisation, and spending GPU time on it is worse than not
// running it.

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { EXIT, emit, emitJson, fail, isJson, writeMode } from '../output/index.mjs';
import { CLI } from '../name.mjs';
import { canonicalJson } from '../index/training.mjs';
import { readLocalConfig } from '../local/config.mjs';
import { commandRoot } from '../repo-root.mjs';
import { DEFAULT_OUT_DIR, exportFinetuneDataset } from '../finetune/dataset.mjs';
import { BASELINE_MODEL, DEFAULT_RECEIPT_DIR, evaluateHoldout } from '../finetune/evaluate.mjs';
import { importFinetuneBundle } from '../finetune/import.mjs';
import { runFinetuneEnv } from '../finetune/env.mjs';
import { runFinetuneTrain } from '../finetune/train.mjs';

export async function finetuneExportCommand(args, flags) {
  const root = commandRoot(flags, args);
  const mode = writeMode(flags);

  let result;
  try {
    result = await exportFinetuneDataset({
      root,
      cutoff: flags.cutoff,
      limit: flags.limit !== undefined ? Number(flags.limit) : undefined,
      apply: mode.apply,
      outDir: flags.out,
    });
  } catch (error) {
    // A cutoff the repository cannot resolve is a bad argument; a history the tool cannot
    // walk is a failure. The remedy is the command that fixes each.
    return fail(
      String(error?.message ?? error),
      EXIT.USAGE,
      `run: ${CLI} finetune export [--cutoff <sha|date>] --yes`,
    );
  }

  if (!result.ok) {
    return fail(result.error, EXIT.FAIL, `run: ${CLI} finetune export --root <path>`);
  }

  // A split that is not leak-free must not be presented as one. By construction the two
  // sides are disjoint, so this is a safety net that fails loudly rather than a branch the
  // happy path expects to take.
  if (!result.leakage.leakFree) {
    return fail(
      `the split is not leak-free: ${result.leakage.evalSourceShasInTrain.length} eval source commits appear in training, `
      + `${result.leakage.duplicatePairsAcrossSplit.length} pairs cross the boundary`,
      EXIT.FAIL,
      `run: ${CLI} finetune export --cutoff <sha|date> --yes`,
    );
  }

  const panel = result.leakage.panel;
  const panelLine = panel.available
    ? `leaked ${panel.leaked.length}, clean ${panel.clean.length}, unresolved ${panel.unresolved.length}`
    : 'unavailable (no frozen bench panel in this repository)';

  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'finetune export',
      root,
      cutoff: result.cutoff,
      counts: result.counts,
      leakage: result.leakage,
      outDir: result.outDir,
      written: result.written,
      dryRun: !mode.apply,
    });
    return EXIT.OK;
  }

  const written = mode.apply
    ? `wrote    train.jsonl, eval.jsonl, manifest.json -> ${result.outDir}`
    : `dry-run  nothing written; apply with: ${CLI} finetune export --cutoff ${result.cutoff.value} --yes`;

  emit([
    `finetune export`,
    `root       ${root}`,
    `cutoff     ${result.cutoff.value} (${result.cutoff.kind}, from ${result.cutoff.source}) @ ${result.cutoff.timestamp}`,
    `commits    ${result.counts.commits} mined`,
    `pairs      ${result.counts.deduped} after dedupe (${result.counts.pairs} before, ${result.manifest.dedupe.removed} removed)`,
    `train      ${result.counts.train} pairs`,
    `eval       ${result.counts.eval} pairs`,
    `leak-free  yes`,
    `panel      ${panelLine}`,
    `corpus     ${result.manifest.corpus.files} files`,
    written,
  ].join('\n'));

  return EXIT.OK;
}

export async function finetuneEnvCommand(args, flags) {
  const root = commandRoot(flags, args);
  const mode = writeMode(flags);

  const result = await runFinetuneEnv({
    root,
    requirements: flags.requirements,
    python: flags.python,
    apply: mode.apply,
    json: isJson(flags),
  });

  // The module separates the two failures a reader can act on differently: pins or an
  // interpreter the reader must fix (usage) and a provision step that started and
  // failed (run). Each exit carries its own remedy.
  if (!result.ok) {
    return fail(result.error, result.kind === 'usage' ? EXIT.USAGE : EXIT.FAIL, result.remedy);
  }

  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'finetune env',
      root,
      envDir: result.envDir,
      requirements: result.requirements,
      provisionedWith: result.provisionedWith,
      envPython: result.envPython,
      gitignoreUpdated: result.gitignoreUpdated,
      written: result.written,
      dryRun: !mode.apply,
      next: result.written
        ? `${CLI} finetune train --python ${result.envPython} --yes`
        : `${CLI} finetune env --yes`,
    });
    return EXIT.OK;
  }

  const applied = mode.apply
    ? `provisioned ${result.envPython}${result.gitignoreUpdated ? ' (.gitignore updated)' : ''}`
    : `dry-run    nothing written; apply with: ${CLI} finetune env --yes`;

  emit([
    `finetune env`,
    `root       ${root}`,
    `pins       ${result.requirements}`,
    `env        ${result.envDir}`,
    applied,
    `next       ${result.written
      ? `${CLI} finetune train --python ${result.envPython} --yes`
      : `${CLI} finetune env --yes`}`,
  ].join('\n'));

  return EXIT.OK;
}

export async function finetuneTrainCommand(args, flags) {
  const root = commandRoot(flags, args);
  const mode = writeMode(flags);

  const result = await runFinetuneTrain({
    root,
    datasetDir: flags.dataset,
    outDir: flags.out,
    python: flags.python,
    trainer: flags.trainer,
    apply: mode.apply,
  });

  // The module separates the two failures a reader can act on differently: a dataset or
  // trainer the reader must fix (usage) and a trainer that started and did not deliver
  // (run). Each exit carries its own remedy.
  if (!result.ok) {
    return fail(result.error, result.kind === 'usage' ? EXIT.USAGE : EXIT.FAIL, result.remedy);
  }

  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'finetune train',
      root,
      datasetDir: result.datasetDir,
      outDir: result.outDir,
      python: result.python,
      trainer: result.trainer,
      argv: result.argv,
      counts: result.counts,
      written: result.written,
      dryRun: !mode.apply,
      artifacts: result.artifacts,
    });
    return EXIT.OK;
  }

  const applied = mode.apply
    ? `verified   ${result.artifacts.length} declared artefacts -> ${result.outDir}`
    : `dry-run    nothing spawned; apply with: ${CLI} finetune train --yes`;

  emit([
    `finetune train`,
    `root       ${root}`,
    `dataset    ${result.datasetDir} (${result.counts.train} train pairs, ${result.counts.eval} eval pairs)`,
    `trainer    ${result.python} ${result.trainer}`,
    `out        ${result.outDir}`,
    applied,
  ].join('\n'));

  return EXIT.OK;
}

export async function finetuneEvaluateCommand(args, flags) {
  const root = commandRoot(flags, args);
  const mode = writeMode(flags);

  // The model to evaluate is the name the repository selected, unless the caller names
  // another: `finetune import` prints the `local.embed.model` line that makes this the
  // next command a reader runs.
  let model = flags.model;
  if (model === undefined || model === '') {
    const config = await readLocalConfig(root);
    model = config.embed?.model;
  }
  if (model === undefined || model === '') {
    return fail(
      'no model to evaluate',
      EXIT.USAGE,
      `pass: ${CLI} finetune evaluate --model <name>, or set \`local.embed.model\` in simt.json`,
    );
  }

  const result = await evaluateHoldout({
    root,
    datasetDir: flags.dataset,
    model,
    baseline: flags.baseline ?? BASELINE_MODEL,
    limit: flags.limit !== undefined ? Number(flags.limit) : undefined,
  });

  if (!result.ok) {
    return fail(result.error, EXIT.FAIL, result.remedy);
  }

  const receiptPath = flags.out
    ? resolve(String(flags.out))
    : join(root, DEFAULT_RECEIPT_DIR, `${String(model)}.json`);

  let written = false;
  if (mode.apply) {
    await mkdir(dirname(receiptPath), { recursive: true });
    await writeFile(receiptPath, `${canonicalJson(result.receipt)}\n`, 'utf8');
    written = true;
  }

  if (isJson(flags)) {
    emitJson({ ok: true, command: 'finetune evaluate', root, receiptPath, written, dryRun: !mode.apply, receipt: result.receipt });
    return EXIT.OK;
  }

  emit([
    result.text,
    written
      ? `receipt    ${receiptPath}`
      : `receipt    nothing written; apply with: ${CLI} finetune evaluate --model ${model} --yes`,
  ].join('\n'));

  return EXIT.OK;
}

export async function finetuneImportCommand(args, flags) {
  const root = commandRoot(flags, args);
  const mode = writeMode(flags);

  let result;
  try {
    result = await importFinetuneBundle({
      root,
      fromDir: flags.from,
      name: flags.name,
      apply: mode.apply,
    });
  } catch (error) {
    // The bundle's own failures surface as {ok:false}; anything that throws here is the
    // command's plumbing, and the remedy is the command with its declaration argument.
    return fail(
      String(error?.message ?? error),
      EXIT.USAGE,
      `run: ${CLI} finetune import --name <model> [--from <dir>] --yes`,
    );
  }

  if (!result.ok) {
    return fail(result.error, result.kind === 'usage' ? EXIT.USAGE : EXIT.RUN, result.remedy);
  }

  if (isJson(flags)) {
    emitJson(result);
    return EXIT.OK;
  }

  const landed = result.alreadyPresent
    ? `already    ${result.targetDir} holds this bundle; nothing to import`
    : result.written
      ? `landed     ${result.name} -> ${result.targetDir} (${result.artifacts.length} inference artefacts)`
      : `dry-run    nothing copied; apply with: ${CLI} finetune import --yes`;

  emit([
    `finetune import`,
    `root       ${root}`,
    `bundle     ${result.fromDir} (${result.declared} declared artefacts)`,
    `model      ${result.name}`,
    `target     ${result.targetDir}`,
    `digest     ${result.bundleSha256}`,
    `declared   ${result.registry.path} (${result.registry.declared ? 'in simt.json' : 'on apply'})`,
    `validated  runtime loads and answers (${result.validation.dimensions} dimensions)`,
    landed,
    'select     set `local.embed.model` to "' + result.name + '" in simt.json, then run: ' + CLI + ' local doctor',
  ].join('\n'));

  return EXIT.OK;
}
