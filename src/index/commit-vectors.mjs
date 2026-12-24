// One vector per commit `commit_fts` holds. Like the file vectors, they are built only under
// `--embed` or into a generation already stored, and read only when a caller asks (ADR-341).

import { COMMIT_BODY_BYTES, truncateUtf8 } from './commit-ir.mjs';
import { embedGeneration, openEncoder, readStoredVectors } from './embed-build.mjs';
import { readSqliteRows } from './persist.mjs';
import { readVectorGeneration, vectorCoverage } from './vector-refresh.mjs';
import { sameEncoder } from './vector-store.mjs';

/** The text embedded for a commit: what is served is what fine-tuning has to train on (dev:ADR-318). */
export function commitEmbeddingInput({ subject, body }) {
  return `${subject ?? ''}\n${truncateUtf8(body ?? '', COMMIT_BODY_BYTES)}`;
}

// The cross join keeps `commit_fts` outermost: it has no index on `sha`.
const STORED_COMMITS_SQL = `select v.sha, v.model, v.dims, v.vec, v.encoder, v.encoder_key as encoderKey,
      c.age, c.file_count as fileCount, c.files_json as filesJson, c.subject
    from commit_fts c cross join commit_vectors v on v.sha = c.sha`;

/**
 * The stored commit vectors, newest first: `{ sha, age, fileCount, files, subject, vec, model,
 * dims, encoder, encoderKey }`, with `subject` in the tokenized form `commit_fts` holds. Pass the
 * array itself to `rankByCosine`, which then names each result by `sha`. Reads nothing unless
 * `embed` is set.
 */
export async function readCommitVectors(root, { embed = false, fresh = false } = {}) {
  if (!embed) return [];
  return readStoredVectors(root, STORED_COMMITS_SQL, {
    fresh,
    field: 'sha',
    shape: (rows) => rows.map(({ filesJson, ...row }) => ({ ...row, files: JSON.parse(filesJson) })),
  });
}

/** The commits `commit_fts` will hold after this build, with their raw text. */
async function indexedCommits(root, cochange, basis) {
  const shas = cochange
    ? cochange.commitFtsRows.map((row) => row.sha)
    : (await readSqliteRows(root, 'select sha from commit_fts')).rows.map((row) => row.sha);
  const records = new Map((cochange ?? basis)?.commitRecords?.map((record) => [record.sha, record]));
  return [...new Set(shas)]
    .filter((sha) => sha && records.has(sha))
    .map((sha) => {
      const { subject, body } = records.get(sha);
      return { sha, subject, body };
    });
}

/**
 * The commit half of an embedding build. `cochange` is this build's rewritten history, or null when
 * the stored `commit_fts` stands and `basis` carries its records. `refresh` is the stored generation
 * a build without `--embed` extends; with neither, nothing happens.
 */
export async function buildCommitEmbeddings(root, { cochange, basis, embed, refresh = null, allowRemote, fetchImpl }) {
  const off = { state: 'off', rows: [], basis: null };
  if (!embed && !refresh) return off;
  const commits = await indexedCommits(root, cochange, basis);
  const prior = await readCommitVectors(root, { embed: true, fresh: true });
  const lacking = (generation) => {
    const held = new Set(generation ? prior.map((row) => row.sha) : []);
    return commits.filter((commit) => !held.has(commit.sha));
  };
  if (refresh && !lacking(sameEncoder(prior[0], refresh)).length) return off;
  const opened = await openEncoder(root, { allowRemote, refresh });
  if (opened.state) return opened;
  const compatible = refresh ? sameEncoder(prior[0], refresh) : prior[0]?.encoderKey === opened.encoder.key;
  const missing = lacking(compatible);
  if (!missing.length) return { ...off, state: 'cached' };
  return embedGeneration(opened, {
    entries: commits,
    missing,
    prior: compatible ? prior[0] : undefined,
    refresh,
    inputsFor: (entries) => entries.map(commitEmbeddingInput),
    allowRemote,
    fetchImpl,
  });
}

/** Commit coverage for an index report, or null when neither files nor commits hold a vector. */
export async function commitVectorCoverage(root, fileCoverage) {
  const generation = await readVectorGeneration(root, 'commit_vectors');
  if (!generation && !fileCoverage) return null;
  const { rows } = await readSqliteRows(root, "select count(*) as n from commit_fts where sha != ''");
  return vectorCoverage(generation ?? { vectors: 0 }, Number(rows[0]?.n ?? 0), 'commits');
}
