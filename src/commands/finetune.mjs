// `simt finetune export` — mine commit -> changed-files pairs out of git history and write
// a temporal-holdout fine-tune dataset with a leakage report that proves the split is clean.
//
// This command is the data, orchestration and validation layer only. It never trains: the
// trainer is external Python (ADR-012 keeps the Node runtime dependency-free), and this is
// the half that decides what the trainer is allowed to see. The leakage report is the point
// of the run — a dataset whose evaluation side overlaps its training side measures
// memorisation, and spending GPU time on it is worse than not running it.

import { EXIT, emit, emitJson, fail, isJson, writeMode } from '../output/index.mjs';
import { CLI } from '../name.mjs';
import { commandRoot } from '../repo-root.mjs';
import { DEFAULT_OUT_DIR, exportFinetuneDataset } from '../finetune/dataset.mjs';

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
