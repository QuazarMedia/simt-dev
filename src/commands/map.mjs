// `simt map` ranks the files a task is most likely to touch (ADR-091).
// The staged cache is combined with working-tree edits for the current answer.

import { EXIT, emit, emitJson, fail, isJson, present, warnAndNote } from '../output/index.mjs';
import { CLI } from '../name.mjs';
import { requestEmbeddings } from '../index/embed-request.mjs';
import { isModernRetrieval, retrievalMode } from '../index/retrieval-mode.mjs';
import { DEFAULT_BUDGET, renderMap } from '../index/map.mjs';
import { formatRecall, measureRecall } from '../index/recall.mjs';
import { rankServedMap } from '../index/served-map.mjs';
import { commandRoot } from '../repo-root.mjs';

const LEVELS = new Set(['outline', 'names', 'signatures']);

export async function mapCommand(args, flags) {
  if (args.length > 0) return fail(`unknown map argument ${args[0]}`, EXIT.USAGE, `run: ${CLI} map`);
  const root = commandRoot(flags);
  const retrieval = retrievalMode(flags.retrieval);
  if (retrieval === null) {
    return fail(`unknown retrieval version ${flags.retrieval}`, EXIT.USAGE, 'use --retrieval v1, v2, v3, v4 or v5');
  }
  if (flags.recall === true) return recall(root, retrieval, flags);
  const level = flags.level ?? 'outline';
  if (!LEVELS.has(level)) {
    return fail(`unknown level ${level}`, EXIT.USAGE, 'use outline, names or signatures');
  }
  const budget = flags.budget === undefined ? DEFAULT_BUDGET : Number(flags.budget);
  if (!Number.isInteger(budget) || budget < 0) {
    return fail(`budget must be a non-negative integer`, EXIT.USAGE, `run: ${CLI} map --budget 2048`);
  }
  const task = typeof flags.task === 'string' ? flags.task : '';
  const experimental = isModernRetrieval(retrieval);
  let served;
  try {
    const allowRemote = flags.allowRemote === true;
    const dense = await requestEmbeddings(root, task, { embed: flags.embed === true, allowRemote });
    served = await rankServedMap(root, task, {
      retrieval,
      embed: dense.embed,
      embedQuery: dense.embedQuery,
      allowRemote,
      explain: flags.explain === true,
    });
    const why = dense.note();
    if (why) warnAndNote(why, { json: isJson(flags) });
  } catch (error) {
    return fail(`could not map this repository (${error.message})`, EXIT.UNSUPPORTED, 'run this inside a git repository');
  }
  const { loaded, result, ranked } = served;
  const symbolSource = loaded.csrView && (loaded.csrView.overlayAware || !loaded._dirtySymbols) ? loaded.csrView : loaded.symbols;
  const rendered = renderMap(ranked, symbolSource, { level, budget });
  // What the ranking is an answer to. `unmatched` says no path or symbol mentioned the
  // task; the list can then be the graph hub or BM25 body hits, both context rather than
  // a match. Reading a fused score as a hit is how `map --task zebracorn` looked useful,
  // because that score is positive for a body hit and for every graph neighbour. The
  // match is the resolver score the brief filters on.
  const matched = result?.matched ?? ranked.filter((row) => row.resolver > 0).length;
  const basis = task.trim().length === 0 ? 'no-task' : matched > 0 ? 'matched' : 'unmatched';
  const payload = {
    ok: true,
    command: 'map',
    root,
    level,
    budget,
    matched,
    basis,
    freshness: loaded.freshness?.state ?? 'unknown',
    ...(loaded.basis.overlay.applied ? { provenance: loaded.basis } : {}),
    shown: rendered.shown,
    total: rendered.total,
    truncated: rendered.truncated,
    files: rendered.files,
    text: rendered.text,
    ...(experimental ? { retrieval } : {}),
    ...(result && flags.explain === true ? {
      evidence: result.evidence,
      feedback: result.feedback,
      ...(result.qpp ? { qpp: result.qpp } : {}),
    } : {}),
  };
  if (isJson(flags)) {
    emitJson(payload);
    return EXIT.OK;
  }
  const lines = [
    `level    ${level}`,
    `basis    ${basis}${basis === 'unmatched' ? " (no path or symbol matches this task's words; the ranking is context, not a match)" : ''}`,
    `shown    ${rendered.shown}`,
    `total    ${rendered.total}`,
    `budget   ${budget}`,
  ];
  if (loaded.freshness && loaded.freshness.state !== 'current') {
    lines.push(`freshness ${loaded.freshness.state}${loaded.freshness.reason ? ` - ${loaded.freshness.reason}` : ''}`);
  }
  if (rendered.text) lines.push(rendered.text);
  if (payload.evidence) {
    for (const row of payload.evidence) {
      const channels = Object.entries(row.channels).map(([name, channel]) => {
        const path = channel.witness?.steps.map(({ kind, dst }) => `${kind} ${dst}`).join(' → ');
        const fields = channel.matchedFields?.join(', ');
        const matches = channel.matches?.map(({ matched }) => matched).join(', ');
        const commits = name === 'commit_dense'
          ? channel.commits.map(({ sha, subject }) => `${sha.slice(0, 8)}${subject ? ` ${subject}` : ''}`).join('; ')
          : '';
        const nats = typeof channel.nats === 'number' ? ` ${channel.nats >= 0 ? '+' : ''}${channel.nats.toFixed(3)} nats` : '';
        return `${name} #${channel.rank} (${channel.score.toFixed(4)}${nats})${path ? ` [${channel.witness.seed} → ${path}]` : ''}${fields ? ` [${fields}]` : ''}${matches ? ` [${matches}]` : ''}${commits ? ` [${commits}]` : ''}`;
      });
      const gamNote = Array.isArray(row.gamContribs)
        ? `  gam=${Number(row.gamScore ?? 0).toFixed(3)} [${row.gamContribs.filter((c) => Math.abs(c.value) >= 0.05).map((c) => `${c.feature}:${c.value >= 0 ? '+' : ''}${c.value.toFixed(2)}`).join(' ')}]`
        : '';
      lines.push(`evidence  ${row.path}  ${channels.join('  ')}${gamNote}`);
    }
    const expansion = payload.feedback?.expansion ?? [];
    if (expansion.length) lines.push(`feedback  ${expansion.map(({ term, sources }) => `${term} (${sources.join(', ')})`).join(', ')}`);
    if (payload.qpp) {
      const qppText = Object.entries(payload.qpp)
        .map(([name, meta]) => `${name}=${meta.effectiveWeight} (nqc=${meta.nqc}, gap=${meta.topGap})`)
        .join(', ');
      if (qppText) lines.push(`qpp       ${qppText}`);
    }
  }
  emit(lines.join('\n'));
  return EXIT.OK;
}

async function recall(root, retrieval, flags) {
  let result;
  try {
    result = await measureRecall(root, {
      retrieval,
      embed: flags.embed === true,
      allowRemote: flags.allowRemote === true,
    });
  } catch (error) {
    return fail(`could not measure recall (${error.message})`, EXIT.UNSUPPORTED, `run ${CLI} index in a git repository`);
  }
  const payload = { ok: true, command: 'map', root, recall: result };
  present(payload, () => formatRecall(result), flags);
  return EXIT.OK;
}
