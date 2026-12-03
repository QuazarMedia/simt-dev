// The @simt-dev/embed adapter: ships the INT8 embedding model and its runtime.
//
// Installing this package alongside simt-dev makes builtin embed mode available.
// Without it, `embed-builtin.mjs` in the main package cannot resolve a model
// directory and returns null vectors (graceful degradation).

import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Absolute path to the bundled INT8 model directory. */
export const MODEL_DIR = join(PACKAGE_ROOT, 'models', 'simt-embed-v1-int8');

/** The model name as referenced in simt.json config. */
export const MODEL_NAME = 'simt-embed-v1-int8';
