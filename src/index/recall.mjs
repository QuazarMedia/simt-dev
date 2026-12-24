// `simt map --recall`: the served ranking, scored against the mined tasks' gold files.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { pairedMeanCi, mean } from '../measure/stats.mjs';
import { CLI } from '../name.mjs';
import { gitText } from '../sys/git.mjs';
import { resolveVaultDir } from '../testing/vault.mjs';
import { goldPaths, recallAt10 } from './map.mjs';
import { hasVectorSignal } from './persist.mjs';
import { retrievalMode } from './retrieval-mode.mjs';
import { rankServedMap } from './served-map.mjs';
import { readFiles } from './store.mjs';
import { compatibleQueryVector } from './vectors.mjs';

/** The gain in mean reciprocal rank the embedding channel has to show (ADR-318 ruling 3). */
export const EMBED_MRR_GAIN_BAR = 0.03;

/**
 * The bar is a release gate, never a runtime switch: it is read from mined tasks and gold
 * patches held outside the worktree, so a verdict kept as state would rank the same tree
 * differently on the machine that measured it and in CI. ADR-131 ruling 2 also keeps the
 * vector path out of every run that did not name it (ADR-224, ADR-318 ruling 4).
 */
export const EMBEDDINGS_SWITCH = '--embed';
export const EMBEDDINGS_DEFAULT = 'off';
export const EMBEDDINGS_DEFAULT_REASON = `off — ${EMBEDDINGS_SWITCH} is the only switch, and no measurement changes the default (ADR-131 ruling 2)`;

function reciprocalRank(ranked, gold) {
  const first = ranked.findIndex((row) => gold.includes(row.path));
  return first === -1 ? 0 : 1 / (first + 1);
}

const scoreRanking = (ranked, gold) => ({ recall: recallAt10(ranked, gold), rr: reciprocalRank(ranked, gold) });

/**
 * Mean recall@10 and reciprocal rank over mined tasks whose gold patch is in the vault,
 * each task ranked as `simt map` ranks it. A missing vault is unmeasured, not a zero: the
 * absence of a hidden patch is not evidence the map missed the file (ADR-076).
 *
 * With `embed`, the same tasks are ranked again with embeddings and compared pairwise.
 * `recall` and `mrr` stay the default ranking's figures (ADR-224).
 *
 * @param {string} root
 * @param {{retrieval?: string, vaultRoot?: string, embed?: boolean, allowRemote?: boolean,
 *   fetchImpl?: typeof fetch}} [opts]
 */
export async function measureRecall(root, opts = {}) {
  const retrieval = opts.retrieval ?? retrievalMode();
  // A figure without the tree it measured is read as a statement about the code, not
  // about the checkout it ran in (ADR-225 ruling 2). Read the commit, the file count and
  // the worktree state together with the rows so every answer, measured or not, can name
  // them; a commit and a count are identical before and after an uncommitted edit.
  const [commit, dirty, files] = await Promise.all([
    gitText(root, ['rev-parse', 'HEAD']).then((out) => out?.trim() || null).catch(() => null),
    gitText(root, ['status', '--porcelain=v1', '--untracked-files=normal'], { allowFailure: true })
      .then((out) => (out === null ? null : out.length > 0))
      .catch(() => null),
    readFiles(root, opts),
  ]);
  const tree = { commit, files: files.length, dirty };
  const unmeasured = (reason, missing = 0) => ({
    measured: false, reason, retrieval, tasks: 0, missing, recall: null, tree,
  });
  const tasksDir = join(root, '.simt', 'bench', 'tasks');
  let names;
  try {
    names = (await readdir(tasksDir)).filter((name) => name.endsWith('.json')).sort();
  } catch {
    return unmeasured('no tasks');
  }
  if (files.length === 0) return unmeasured('no index');

  const vault = opts.vaultRoot ?? resolveVaultDir(root);
  const scores = [];
  const embedScores = [];
  const embedQueries = { attempted: 0, embedded: 0 };
  let embedVectors = { total: 0, withSignal: 0 };
  let embedUnavailableReason = null;
  let missing = 0;
  for (const name of names) {
    const task = JSON.parse(await readFile(join(tasksDir, name), 'utf8'));
    let gold = [];
    try {
      gold = goldPaths(await readFile(join(vault, task.id, 'gold.patch'), 'utf8'));
    } catch {
      // Counted as missing below, like a patch that changes nothing.
    }
    if (gold.length === 0) {
      missing += 1;
      continue;
    }
    const prompt = task.prompt ?? '';
    const { ranked } = await rankServedMap(root, prompt, { retrieval });
    scores.push(scoreRanking(ranked, gold));

    if (opts.embed !== true || embedUnavailableReason !== null) continue;
    const served = await rankServedMap(root, prompt, {
      retrieval, embed: true, allowRemote: opts.allowRemote === true, fetchImpl: opts.fetchImpl,
    });
    const vectors = served.loaded.embeddings.length ? served.loaded.embeddings : served.commits;
    embedVectors = {
      total: vectors.length,
      withSignal: vectors.filter((row) => hasVectorSignal(row.vec)).length,
    };
    // Placeholder vectors rank nothing, so the arm would score the base ranking and report
    // "no gain" for a channel that never ran: absent, not zero (ADR-292 ruling 5).
    if (embedVectors.withSignal === 0) {
      embedUnavailableReason = embedVectors.total === 0
        ? `no stored vectors; run \`${CLI} index --embed\``
        : 'every stored vector is zero (a zero-vector index)';
      continue;
    }
    embedQueries.attempted += 1;
    if (compatibleQueryVector(vectors, served.queryVector)) embedQueries.embedded += 1;
    embedScores.push(scoreRanking(served.ranked, gold));
  }
  if (scores.length === 0) return unmeasured('no gold patches', missing);
  // The arm can also be empty for a reason no vector count shows: every query embedding
  // failed, so no task was ranked with one.
  if (embedQueries.attempted > 0 && embedQueries.embedded === 0) {
    embedUnavailableReason ??= 'no query vector was produced for any task';
  }
  const recall = mean(scores.map((row) => row.recall));
  const mrr = mean(scores.map((row) => row.rr));
  const armRan = embedUnavailableReason === null && embedScores.length > 0;
  const embedRecall = armRan ? mean(embedScores.map((row) => row.recall)) : null;
  const embedMrr = armRan ? mean(embedScores.map((row) => row.rr)) : null;
  const mrrDelta = armRan ? embedMrr - mrr : null;
  // One task has no spread to resample: its "interval" would be the point itself.
  const mrrCi95 = armRan && embedScores.length > 1
    ? pairedMeanCi(embedScores.map((row, i) => row.rr - scores[i].rr)).ci95
    : null;
  return {
    measured: true,
    reason: '',
    retrieval,
    tasks: scores.length,
    missing,
    // The headline is the ranking a default run gets. The embedding arm is reported
    // beside it, never substituted for it (ADR-224).
    recall,
    baseRecall: recall,
    mrr,
    embedRecall,
    embedDelta: armRan ? embedRecall - recall : null,
    embedMrr,
    mrrDelta,
    mrrCi95,
    gainClearsBar: mrrCi95 !== null && mrrDelta + 1e-9 >= EMBED_MRR_GAIN_BAR && mrrCi95[0] > 0,
    embedVectors,
    embedQueries,
    embedUnavailableReason,
    embeddingsDefault: EMBEDDINGS_DEFAULT,
    embeddingsDefaultReason: EMBEDDINGS_DEFAULT_REASON,
    tree,
  };
}

const percent = (value) => `${(value * 100).toFixed(1)}%`;
const signed = (value, digits) => `${value >= 0 ? '+' : ''}${value.toFixed(digits)}`;

export function formatRecall(result) {
  const worktree =
    result?.tree?.dirty === true
      ? ', uncommitted changes'
      : result?.tree?.dirty === null
        ? ', working tree unknown'
        : '';
  const tree = result?.tree
    ? `\ntree     ${result.tree.commit ? result.tree.commit.slice(0, 8) : 'uncommitted'} (${result.tree.files} files${worktree})`
    : '';
  const mode = result?.retrieval ? `\nranking  retrieval ${result.retrieval}, as \`${CLI} map\` ranks` : '';
  if (!result?.measured || result.recall === null) {
    return `recall@10 unmeasured (${result?.reason ?? 'not run'})${mode}${tree}`;
  }
  const lines = [
    `recall@10 ${percent(result.recall)} of gold files, over ${result.tasks} mined tasks`,
    `mean reciprocal rank ${result.mrr.toFixed(3)}`,
  ];
  // An arm that was asked for and could not run is a fact worth printing: silence here
  // reads as "the dense channel adds nothing" when it never answered. A run that did not
  // ask for it says nothing about the switch (ADR-224 ruling 4).
  if (result.embedUnavailableReason) {
    lines.push(`embeddings unmeasured (${result.embedUnavailableReason}); ${EMBEDDINGS_DEFAULT_REASON}`);
  } else if (result.embedMrr !== null) {
    const { embedQueries, mrrCi95 } = result;
    const interval = mrrCi95
      ? `95% interval ${signed(mrrCi95[0], 3)} to ${signed(mrrCi95[1], 3)}`
      : 'no interval from one task';
    lines.push(
      `with ${EMBEDDINGS_SWITCH}: recall@10 ${percent(result.embedRecall)} (${signed(result.embedDelta * 100, 1)} points), `
        + `mean reciprocal rank ${result.embedMrr.toFixed(3)} (${signed(result.mrrDelta, 3)}, ${interval})`,
    );
    if (embedQueries.embedded < embedQueries.attempted) {
      lines.push(`only ${embedQueries.embedded} of ${embedQueries.attempted} tasks got a query vector; the rest ranked without one`);
    }
    lines.push(
      `embeddings ${result.gainClearsBar ? 'clear' : 'do not clear'} the gain figures (mean reciprocal rank +${EMBED_MRR_GAIN_BAR} or more, interval above 0)`,
      'these tasks are commit messages, not plain-words prompts, and no per-stratum margin or severe loss is checked: clearing these figures alone does not satisfy the bar',
      EMBEDDINGS_DEFAULT_REASON,
    );
  }
  return `${lines.join('\n')}${mode}${tree}`;
}
