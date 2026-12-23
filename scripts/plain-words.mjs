#!/usr/bin/env node
// Build a plain-words benchmark panel (dev:ADR-318). `export` writes what the writer of the
// rewordings may see; `build` turns the fixed rewordings into a corpus manifest for
// `qualify-retrieval.mjs --corpus-manifest`. Neither calls a model.
//
// An --exclude file is a corpus manifest, a JSON list of shas, or one full sha per line.

import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { formatV4Manifest } from '../packages/bench/src/multitask-corpus.mjs';
import { buildPlainWordsPanel, exportWriterInput } from '../packages/bench/src/plain-words.mjs';

const USAGE = `usage: node scripts/plain-words.mjs export --repo <path> [--ref <ref>] [--limit <n>] [--exclude <file>]... [--out <file>]
       node scripts/plain-words.mjs build --repo <path> --prompts <file> --out <file> [--ref <ref>] [--exclude <file>]...`;

const { values, positionals: [command] } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: 'string' },
    ref: { type: 'string' },
    limit: { type: 'string' },
    prompts: { type: 'string' },
    out: { type: 'string' },
    exclude: { type: 'string', multiple: true, default: [] },
  },
});

async function readList(file) {
  const text = await readFile(file, 'utf8');
  return /^\s*[[{]/.test(text) ? JSON.parse(text) : text.split(/\s+/).filter(Boolean);
}

if (!values.repo || !(command === 'export' || (command === 'build' && values.prompts && values.out))) {
  process.stderr.write(`${USAGE}\n`);
  process.exit(2);
}
const root = resolve(values.repo);
const exclude = await Promise.all(values.exclude.map(readList));

if (command === 'export') {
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
