#!/usr/bin/env node
// Build a plain-words benchmark panel (dev:ADR-318). `export` writes what the writer of the
// rewordings may see; `build` turns the fixed rewordings into a corpus manifest for
// `qualify-retrieval.mjs --corpus-manifest`. Neither calls a model. `verdict` pools the
// `rankings.json.gz` of finished runs and applies the decision rule of dev:ADR-318.
//
// An --exclude file is a corpus manifest, a JSON list of shas, or one full sha per line.

import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { formatV4Manifest } from '../packages/bench/src/multitask-corpus.mjs';
import { buildPlainWordsPanel, exportWriterInput } from '../packages/bench/src/plain-words.mjs';
import { decidePlainWords } from '../packages/bench/src/retrieval-ablation.mjs';
import { RANKINGS_FILE, readReceipt } from './qualify-receipt.mjs';

const USAGE = `usage: node scripts/plain-words.mjs export --repo <path> [--ref <ref>] [--limit <n>] [--exclude <file>]... [--out <file>]
       node scripts/plain-words.mjs build --repo <path> --prompts <file> --out <file> [--ref <ref>] [--exclude <file>]...
       node scripts/plain-words.mjs verdict <run-dir>... --candidate <arm> --control <arm>... --shipped <arm>`;

const { values, positionals: [command, ...directories] } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: 'string' },
    ref: { type: 'string' },
    limit: { type: 'string' },
    prompts: { type: 'string' },
    out: { type: 'string' },
    exclude: { type: 'string', multiple: true, default: [] },
    candidate: { type: 'string' },
    control: { type: 'string', multiple: true, default: [] },
    shipped: { type: 'string' },
  },
});

async function readList(file) {
  const text = await readFile(file, 'utf8');
  return /^\s*[[{]/.test(text) ? JSON.parse(text) : text.split(/\s+/).filter(Boolean);
}

const complete = {
  export: values.repo,
  build: values.repo && values.prompts && values.out,
  verdict: directories.length && values.candidate && values.control.length && values.shipped,
};
if (!complete[command]) {
  process.stderr.write(`${USAGE}\n`);
  process.exit(2);
}
const root = resolve(values.repo ?? '.');
const exclude = await Promise.all(values.exclude.map(readList));

if (command === 'verdict') {
  const runs = await Promise.all(directories.map((dir) => readReceipt(join(dir, RANKINGS_FILE))));
  const decision = await decidePlainWords(runs, {
    suite: runs[0].suite, candidate: values.candidate, controls: values.control, shipped: values.shipped,
  });
  process.stdout.write(`${JSON.stringify(decision, null, 2)}\n`);
} else if (command === 'export') {
  const rows = await exportWriterInput(root, {
    ref: values.ref, limit: values.limit ? Number(values.limit) : undefined, exclude,
  });
  const json = `${JSON.stringify(rows, null, 2)}\n`;
  if (values.out) await writeFile(values.out, json);
  else process.stdout.write(json);
  process.stderr.write(`exported ${rows.length} commits\n`);
} else {
  try {
    const manifest = await buildPlainWordsPanel(root, await readList(values.prompts), { ref: values.ref, exclude });
    await writeFile(values.out, formatV4Manifest(manifest));
    process.stderr.write(`wrote ${manifest.tasks.length} tasks to ${values.out}\n`);
  } catch (error) {
    if (!error.rejected) throw error;
    process.stdout.write(`${JSON.stringify(error.rejected, null, 2)}\n`);
    process.stderr.write(`${error.message}; nothing written\n`);
    process.exitCode = 1;
  }
}
