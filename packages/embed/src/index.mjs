// The @simt-dev/embed adapter: ships the INT8 embedding model and a minimal
// inference runtime. Installing this package alongside simt-dev makes builtin
// embed mode available. Without it, embed-builtin.mjs returns null vectors.

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));

export const MODEL_DIR = join(PACKAGE_ROOT, 'models', 'simt-embed-v1-int8');
export const MODEL_NAME = 'simt-embed-v1-int8';

export { createTokenizer } from './tokenizer.mjs';
export { createEmbedder } from './inference.mjs';
export { describeModel } from './identity.mjs';
