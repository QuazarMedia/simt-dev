// The @simt-dev/embed adapter: ships the INT8 embedding models and a minimal
// inference runtime. Installing this package alongside simt-dev makes builtin
// embed mode available. Without it, embed-builtin.mjs returns null vectors.

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));

// The models this build bundles, and the only names it answers to: a name the
// registry does not carry is refused, never answered with another model's vectors
// (ADR-292, ADR-295). A fine-tuned model is not bundled: `finetune import` lands one
// in the consuming repository's own store and declares it in that repository's
// manifest, so it survives the checkout and never has to be part of a release
// (ADR-298).
export const MODELS = Object.freeze({
  'simt-embed-v1-int8': Object.freeze({ dir: join(PACKAGE_ROOT, 'models', 'simt-embed-v1-int8') }),
});

// The default model: what an unspecified name resolves to. MODEL_DIR and MODEL_NAME
// stay exported for callers that serve exactly one model.
export const MODEL_NAME = 'simt-embed-v1-int8';
export const MODEL_DIR = MODELS[MODEL_NAME].dir;

export { createTokenizer } from './tokenizer.mjs';
export { createEmbedder } from './inference.mjs';
export { describeModel } from './identity.mjs';
