// Whether a ranking run uses embeddings. `local.embed.use` is read here and nowhere else, so
// every surface takes the same answer (ADR-341).

import { embedRemedy, readLocalConfig } from '../local/config.mjs';
import { CLI, MANIFEST_FILE } from '../name.mjs';
import { builtinEmbedFailure } from './embed-builtin.mjs';
import { describeEncoder } from './encoder.mjs';
import { readVectorGeneration } from './vector-refresh.mjs';
import { embedTaskQuery } from './vectors.mjs';

const OFF = Object.freeze({ embed: false, note: () => null });
const LATE = Symbol('late');

/** Whether the manifest asks every run for embeddings. */
export async function embedOptIn(root) {
  return (await readLocalConfig(root)).embedUse === true;
}

function within(promise, ms) {
  if (!ms) return promise;
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, LATE); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/** The stored generations the configured encoder can serve, or why there are none. */
async function usableVectors(root, config) {
  const endpoint = config.embed;
  if (!endpoint) {
    return { why: config.findings.find((finding) => finding.startsWith('`local.embed')) ?? `\`local.embed\` names no model in ${MANIFEST_FILE}` };
  }
  if (endpoint.blocked) {
    return { why: '`local.embed.url` is not a loopback address, and the opt-in alone never contacts it (pass --allow-remote where the command takes it)' };
  }
  const stored = (await Promise.all(['vectors', 'commit_vectors'].map((table) => readVectorGeneration(root, table))))
    .filter(Boolean);
  if (!stored.length) return { why: `no stored vectors; run \`${CLI} index --embed\`` };
  const encoder = await describeEncoder(endpoint, { root });
  if (!encoder) {
    const { error, cause } = builtinEmbedFailure();
    const detail = cause === 'adapter' ? 'the @simt-dev/embed adapter is not installed' : error;
    return { why: `${detail}; ${embedRemedy(cause)}` };
  }
  if (!stored.some(({ encoderKey }) => encoderKey === encoder.key)) {
    return { why: `the stored vectors come from a different encoder; run \`${CLI} index --embed\`` };
  }
  return { stored };
}

/**
 * What one ranking run does about embeddings: `embed` is what to pass to the ranking,
 * `embedQuery(task)` answers its query vectors, and `note()`, read after the ranking, says why
 * an opted-in run went without them.
 *
 * `--embed` (the `embed` option) keeps its own failure behaviour. Under the opt-in alone,
 * anything missing or later than `timeoutMs` leaves the ranking a run without embeddings gives.
 */
export async function requestEmbeddings(root, task, { embed = false, allowRemote = false, fetchImpl, timeoutMs } = {}) {
  if (embed) {
    return {
      embed: true,
      embedQuery: (query) => embedTaskQuery(root, query, { embed: true, allowRemote, fetchImpl }),
      note: () => null,
    };
  }
  if (!String(task ?? '').trim()) return OFF;
  const config = await readLocalConfig(root, { allowRemote });
  if (config.embedUse !== true) return OFF;

  let why = null;
  const message = () => (why === null ? null : `embeddings not used: ${why}`);
  let stored;
  try {
    ({ stored, why = null } = await usableVectors(root, config));
  } catch (error) {
    why = error.message;
  }
  if (why !== null) return { embed: false, note: message };

  const answer = async (query) => {
    const vector = await within(embedTaskQuery(root, query, { embed: true, allowRemote, fetchImpl, timeoutMs }), timeoutMs)
      .catch(() => null);
    if (vector === LATE) why = `the encoder was not ready within ${timeoutMs} ms`;
    else if (!vector) why = 'the query could not be embedded';
    else if (!stored.some(({ encoder }) => encoder === vector.encoder)) {
      why = `the stored vectors do not match the encoder's answer; run \`${CLI} index --embed\``;
    } else return vector;
    return null;
  };
  const queries = new Map();
  return {
    embed: true,
    embedQuery: (query) => {
      if (!queries.has(query)) queries.set(query, answer(query));
      return queries.get(query);
    },
    note: message,
  };
}
