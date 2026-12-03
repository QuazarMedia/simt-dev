import { createHash } from 'node:crypto';
import { canonicalJson } from '../util/canonical.mjs';
import { describeBuiltinEncoder } from './embed-builtin.mjs';

export const EMBED_BATCH_SIZE = 32;
const MAX_INPUT_LENGTH = 4096;

const digest = (value) => createHash('sha256').update(canonicalJson(value)).digest('hex');
const inputPolicy = Object.freeze({
  document: 'path+first-legacy-fts-section-v1',
  query: 'plain-task-v1',
  maxCodeUnits: MAX_INPUT_LENGTH,
  documentBatchSize: EMBED_BATCH_SIZE,
});

export function embeddingInput(path, firstSection) {
  return `${path}\n${firstSection ?? path}`.slice(0, MAX_INPUT_LENGTH);
}

export function embeddingQuery(task) {
  return String(task ?? '').slice(0, MAX_INPUT_LENGTH);
}

export async function describeEncoder(endpoint) {
  if (!endpoint || endpoint.blocked) return null;
  const { mode, model } = endpoint;
  const builtin = mode === 'builtin' ? await describeBuiltinEncoder(model) : null;
  if (mode === 'builtin' && !builtin) return null;
  const descriptor = { mode, model, inputPolicy, ...(builtin ? {
    builtin: builtin.policy,
  } : {
    endpoint: endpoint.baseUrl,
    revision: endpoint.revision ?? null,
    protocol: 'openai-embeddings-v1',
  }) };
  return { ...descriptor, key: digest(descriptor), session: builtin, dimensions: builtin?.policy.dimensions ?? null };
}

export function embeddingIdentity(encoder, dimensions, responseModel = encoder.model) {
  return digest({ key: encoder.key, dimensions, responseModel });
}
