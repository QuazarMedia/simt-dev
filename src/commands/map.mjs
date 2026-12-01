// `simt map` ranks the files a task is most likely to touch (ADR-091).
// The staged cache is combined with working-tree edits for the current answer.

import { EXIT, emit, emitJson, fail, isJson, present } from '../output/index.mjs';
import { CLI } from '../name.mjs';
import { loadLiveGraph } from '../index/live.mjs';
import { BM25F_FIELDS, V3_BM25F_FIELDS } from '../index/bm25f.mjs';
import { isModernRetrieval, isV3OrHigher, isV4OrHigher, retrievalMode } from '../index/retrieval-mode.mjs';
import { searchFtsBm25, searchFtsBm25FBundle } from '../index/store.mjs';
import {
  DEFAULT_BUDGET,
  formatRecall,
  measureRecall,
  rankFiles,
  renderMap,
} from '../index/map.mjs';
import { embedTaskQuery } from '../index/vectors.mjs';
import { commandRoot } from '../repo-root.mjs';

const LEVELS = new Set(['outline', 'names', 'signatures']);

export async function mapCommand(args, flags) {
  if (args.length > 0) return fail(`unknown map argument ${args[0]}`, EXIT.USAGE, `run: ${CLI} map`);
  const root = commandRoot(flags);
  if (flags.recall === true) return recall(root, flags);
  const level = flags.level ?? 'outline';
  if (!LEVELS.has(level)) {
    return fail(`unknown level ${level}`, EXIT.USAGE, 'use outline, names or signatures');
  }
  const budget = flags.budget === undefined ? DEFAULT_BUDGET : Number(flags.budget);
  if (!Number.isInteger(budget) || budget < 0) {
    return fail(`budget must be a non-negative integer`, EXIT.USAGE, `run: ${CLI} map --budget 2048`);
  }
  const task = typeof flags.task === 'string' ? flags.task : '';
  const retrieval = retrievalMode(flags.retrieval);
  if (retrieval === null) {
    return fail(`unknown retrieval version ${flags.retrieval}`, EXIT.USAGE, 'use --retrieval v1, v2, v3, v4 or v5');
  }
  const experimental = isModernRetrieval(retrieval);
  const isV3 = isV3OrHigher(retrieval);
  const searching = task.trim().length > 0;
  let loaded;
  let preloadedBundle = null;
  try {
    [loaded, preloadedBundle] = await Promise.all([
      loadLiveGraph(root, {
        text: !experimental && searching,
        fielded: experimental && searching,
        nativeLexical: experimental && searching,
        binding: experimental && searching,
        cochange: experimental && searching,
        embed: flags.embed === true,
      }),
      experimental && searching ? searchFtsBm25FBundle(root, task, {
        fields: isV4OrHigher(retrieval) ? BM25F_FIELDS : V3_BM25F_FIELDS,
      }).catch(() => null) : null,
    ]);
    if (loaded.broken) throw new Error(loaded.indexError?.message ?? 'the index cannot be read');
  } catch (error) {
    return fail(`could not map this repository (${error.message})`, EXIT.UNSUPPORTED, 'run this inside a git repository');
  }
  const bm25 = !experimental && searching ? await searchFtsBm25(root, task, { fts: loaded.fts }) : [];
  const queryVector =
    flags.embed === true && loaded.embeddings.length > 0
      ? await embedTaskQuery(root, task, {
          embed: true,
          allowRemote: flags.allowRemote === true,
        })
      : null;
  const result = experimental
    ? await (await import('../index/map-v2.mjs')).rankMapV2(root, loaded, task, {
      explain: flags.explain === true,
      queryVector,
      preloadedBundle: loaded.nativeLexical && preloadedBundle && !preloadedBundle.error ? preloadedBundle : null,
      ...(isV3 ? { commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval } : {}),
    })
    : null;
  const ranked = result?.ranked ?? rankFiles({ ...loaded, bm25, queryVector, task });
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
        const nats = typeof channel.nats === 'number' ? ` ${channel.nats >= 0 ? '+' : ''}${channel.nats.toFixed(3)} nats` : '';
        return `${name} #${channel.rank} (${channel.score.toFixed(4)}${nats})${path ? ` [${channel.witness.seed} → ${path}]` : ''}${fields ? ` [${fields}]` : ''}${matches ? ` [${matches}]` : ''}`;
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

async function recall(root, flags) {
  let result;
  try {
    result = await measureRecall(root, {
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
