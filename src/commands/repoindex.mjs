// `simt index` rebuilds the local cache from git. The cache is not repository
// content: it is gitignored, and a second run with the same blobs writes the same
// rows (ADR-089).

import { EXIT, emit, emitJson, fail, isJson, warnAndNote } from '../output/index.mjs';
import { CLI } from '../name.mjs';
import { SQLITE_FILE, reindex } from '../index/store.mjs';
import { isModernRetrieval, retrievalMode } from '../index/retrieval-mode.mjs';
import { openIndex } from '../index/open.mjs';
import { commandRoot } from '../repo-root.mjs';
import { embedRemedy } from '../local/config.mjs';
import { git } from '../sys/git.mjs';

export async function indexCommand(args, flags) {
  if (args.length > 0) return fail(`unknown index argument ${args[0]}`, EXIT.USAGE, `run: ${CLI} index`);
  const root = commandRoot(flags);
  // The cache's own query surface. `search` and `rank` were reachable only by importing the
  // handle, so the only way to ask the index a question was to rebuild it and read the files.
  const wantsSearch = typeof flags.search === 'string' && flags.search !== '';
  const wantsRank = typeof flags.rank === 'string' && flags.rank !== '';
  if (wantsSearch || wantsRank) {
    if (wantsSearch && wantsRank) {
      return fail('index takes one of --search or --rank', EXIT.USAGE, `run: ${CLI} index --search "<task>"`);
    }
    const task = wantsSearch ? flags.search : flags.rank;
    const limit = flags.limit === undefined ? undefined : Number(flags.limit);
    const opened = await openIndex(root, { build: false });
    if (opened.ok !== true) {
      return fail(`could not open the index (${opened.error.message})`, EXIT.FAIL, `run: ${CLI} index`);
    }
    try {
      const answer = wantsSearch ? await opened.search(task, { limit }) : await opened.rank(task, { limit });
      if (answer.ok !== true) return fail(answer.error.message, EXIT.FAIL, `run: ${CLI} index`);
      const rows = Array.isArray(answer.data) ? answer.data : [];
      const provenance = await opened.basis();
      const payload = {
        ok: true,
        command: 'index',
        root,
        asked: wantsSearch ? 'search' : 'rank',
        task,
        rows,
        basis: provenance.ok === true ? provenance.data : null,
      };
      if (isJson(flags)) {
        emitJson(payload);
        return EXIT.OK;
      }
      const lines = rows.map((row) => `${String(row.score ?? 0).padStart(8)}  ${row.path}${row.kind === undefined ? '' : `  ${row.kind}`}`);
      emit(lines.length === 0 ? '(no rows)' : lines.join('\n'));
      return EXIT.OK;
    } finally {
      if (typeof opened.close === 'function') opened.close();
    }
  }
  // `--open` asks what the index already holds instead of rebuilding it. The cache is a
  // question-answering structure, and before this the only way to ask it was to pay for a
  // rebuild: an empty answer and a stale answer looked the same from outside.
  if (flags.open === true) {
    const opened = await openIndex(root, { build: false });
    if (opened.ok !== true) {
      return fail(`could not open the index (${opened.error.message})`, EXIT.FAIL, `run: ${CLI} index`);
    }
    try {
      const status = await opened.status();
      if (status.ok !== true) return fail(status.error.message, EXIT.FAIL, `run: ${CLI} index`);
      const payload = { ok: true, command: 'index', root, open: true, ...status.data };
      if (isJson(flags)) {
        emitJson(payload);
        return EXIT.OK;
      }
      const freshness = status.data.freshness ?? { state: status.data.stale ? 'stale' : 'current' };
      const basis = status.data.basis?.index ?? {};
      emit([
        `files     ${status.data.counts.files}`,
        `symbols   ${status.data.counts.symbols}`,
        `edges     ${status.data.counts.edges}`,
        `freshness ${freshness.state}${freshness.reason ? ` - ${freshness.reason}` : ''}`,
        `stale     ${freshness.state === 'stale' ? 'yes - run: simt index' : freshness.state === 'current' ? 'no' : freshness.state}`,
        `basis     ${basis.available ? `index ${basis.build}` : 'no build'} · rows staged · overlay none`,
      ].join('\n'));
      return EXIT.OK;
    } finally {
      if (typeof opened.close === 'function') await opened.close();
    }
  }
  const retrieval = retrievalMode(flags.retrieval);
  if (retrieval === null) return fail('unknown retrieval mode', EXIT.USAGE, 'pass --retrieval v1, v2, v3, v4 or v5');
  let result;
  try {
    result = await reindex(root, {
      fielded: isModernRetrieval(retrieval),
      embed: flags.embed === true,
      allowRemote: flags.allowRemote === true,
    });
  } catch (error) {
    if (error?.code === 'INDEX_BUSY') {
      return fail(`could not index this repository (${error.message})`, EXIT.FAIL, 'wait a moment and run the index again');
    }
    return fail(
      `could not index this repository (${error.message})`,
      EXIT.UNSUPPORTED,
      'run this inside a git repository',
    );
  }
  const file = SQLITE_FILE;
  const ignored = await isIgnored(root, file);
  const payload = { ok: true, command: 'index', root, file, ignored, ...result };
  if (result.embedWarning) warnAndNote(result.embedWarning, { json: isJson(flags) });
  // `--embed` asked for a dense channel and got none: that is not a successful build
  // with a footnote. ADR-292 ruling 2 says the state carries the reason, so the reason
  // and the remedy travel to text, JSON and the exit code alike.
  const embedFailure =
    flags.embed !== true
      ? null
      : result.embedState === 'unavailable'
        ? {
          error: `--embed asked for the builtin model but it did not load (${result.embedError ?? 'unknown error'})`,
          remedy: `${embedRemedy(result.embedCause)}, then rerun: ${CLI} index --embed`,
        }
        : result.embedState === 'failed'
          ? {
            error: `--embed failed (${result.embedError ?? 'no reason given'})`,
            remedy: `run: ${CLI} local doctor to probe the endpoint, then rerun: ${CLI} index --embed`,
          }
          : null;
  if (isJson(flags)) {
    if (embedFailure) {
      emitJson({ ...payload, ok: false, ...embedFailure, exitCode: EXIT.FAIL });
      return EXIT.FAIL;
    }
    emitJson(payload);
    return EXIT.OK;
  }
  const lines = [
    `files    ${result.files}`,
    `updated  ${result.updated}`,
    `removed  ${result.removed}`,
    `skipped  ${result.skipped ?? 0}`,
    `symbols  ${result.symbols}`,
    `edges    ${result.edges}`,
    ...(result.embedCoverage
      ? [`vectors  ${result.embedCoverage.vectors}/${result.embedCoverage.files} files (${Math.round(result.embedCoverage.ratio * 100)}%)`]
      : []),
    ...(result.commitEmbedCoverage
      ? [`vectors  ${result.commitEmbedCoverage.vectors}/${result.commitEmbedCoverage.commits} commits (${Math.round(result.commitEmbedCoverage.ratio * 100)}%)`]
      : []),
    `ms       ${result.ms}`,
  ];
  if (flags.embed !== true && (result.embedState === 'failed' || result.embedState === 'unavailable')) {
    lines.push(`note     changed files or new commits were not embedded (${result.embedError ?? 'unknown error'}); rerun: ${CLI} index --embed`);
  }
  if (result.parsers === 'missing') lines.push('note     index.parsers did not load, so the built-in extractors ran');
  if (result.parsers === 'refused') {
    // The state covers a missing entry and a malformed block alike; naming only the
    // missing entry would send a repository with `trust: []` to add a line to a value
    // that is the problem. `check` carries the finding's own words.
    lines.push('note     index.parsers was not run: the trust policy does not permit it; `simt check` names the reason');
  }
  if (result.learning) {
    const l = result.learning;
    lines.push(
      `ranker   adopted=${l.adopted ? 1 : 0} dMRR_lb=${Number(l.deltaMrrLower95 ?? 0).toFixed(4)} reg=${((l.regressionRate ?? 0) * 100).toFixed(1)}% ece=${Number(l.holdoutEce ?? 0).toFixed(4)}`,
    );
  }
  if (!ignored) lines.push(`note     ${file} is not gitignored, and the cache is not meant to be committed`);
  emit(lines.join('\n'));
  if (embedFailure) return fail(embedFailure.error, EXIT.FAIL, embedFailure.remedy);
  return EXIT.OK;
}

async function isIgnored(root, file) {
  try {
    await git(root, ['check-ignore', '-q', '--', file]);
    return true;
  } catch {
    return false;
  }
}
