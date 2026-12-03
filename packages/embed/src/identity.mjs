import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { MODEL_FILE, INFERENCE_BATCH_SIZE } from './inference.mjs';

const files = [MODEL_FILE, 'config.json', 'tokenizer.json', 'tokenizer_config.json'];
const codeFiles = ['tokenizer.mjs', 'bert-controls.json', 'inference.mjs'];
let cached = null;

export async function describeModel(modelDir) {
  const paths = files.map((file) => join(modelDir, file));
  const stamps = await Promise.all(paths.map(async (path) => {
    const { ino, size, mtimeNs, ctimeNs } = await stat(path, { bigint: true });
    return `${ino}:${size}:${mtimeNs}:${ctimeNs}`;
  }));
  const key = JSON.stringify([modelDir, stamps]);
  if (cached?.key === key) return cached.result;

  const result = Promise.all([
    ...paths.map((path) => readFile(path)),
    ...codeFiles.map((file) => readFile(new URL(file, import.meta.url))),
  ]).then((bytes) => {
    const dimensions = JSON.parse(bytes[1]).hidden_size;
    const sequenceLength = JSON.parse(bytes[2]).truncation?.max_length ?? 128;
    if (![dimensions, sequenceLength].every((value) => Number.isInteger(value) && value > 0)) {
      throw new Error('the builtin encoder has invalid dimensions or sequence length');
    }
    const digests = Object.fromEntries([...files, ...codeFiles].map((file, i) => [
      file, createHash('sha256').update(bytes[i]).digest('hex'),
    ]));
    return { dimensions, sequenceLength, pooling: 'attention-mask-mean+l2', batchSize: INFERENCE_BATCH_SIZE, digests };
  }).catch((error) => {
    if (cached?.key === key) cached = null;
    throw error;
  });
  cached = { key, result };
  return result;
}
