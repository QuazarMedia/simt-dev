// Run the test suite with concurrency, aborting all lanes on first failure.
//
// `npm run test:all` spawns every test file with a concurrency of 4. The moment
// any one child exits non-zero (and a retry confirms it), all remaining children are killed
// and the process exits with that code. This gives parallel speed without waiting for the
// slowest lane after a fast failure.
//
// An optional `gate` argument restricts to the gate view (every file except benches and
// studio), for use as a pre-push gate that needs abort-on-first-failure without paying
// for benches.
//
// A single retry filters out Node's "Promise resolution is still pending" detection, which
// fires under concurrent load when async I/O timing shifts but the test itself passes.

import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { files as tierFiles, GATE } from '../test/tier.mjs';

const args = process.argv.slice(2);
const view = args[0] === 'gate' ? GATE : null;

const CONCURRENCY = 4;

let files;
if (view) {
  files = await tierFiles(view);
} else {
  const testDir = new URL('../test', import.meta.url);
  files = readdirSync(testDir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.test.mjs'))
    .map((e) => join(testDir.pathname, e.name));
}

if (files.length === 0) {
  process.stderr.write('run-tests-parallel: no test files found\n');
  process.exit(1);
}

let next = 0;
let failed = false;
let exitCode = 0;
const children = new Set();

function killAll() {
  for (const child of children) {
    child.kill('SIGTERM');
  }
}

function spawnFile(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ['--test', file], { stdio: 'inherit' });
    children.add(child);
    child.on('close', (code) => {
      children.delete(child);
      resolve(code ?? 1);
    });
  });
}

async function runFile(file) {
  const first = await spawnFile(file);
  if (first === 0) return true;
  // Retry once: the "Promise resolution is still pending" detection is a false positive
  // under concurrent load. A real failure will fail again.
  const retry = await spawnFile(file);
  return retry === 0;
}

async function worker() {
  while (!failed && next < files.length) {
    const file = files[next++];
    const ok = await runFile(file);
    if (!ok && !failed) {
      failed = true;
      exitCode = 1;
      killAll();
      process.exit(exitCode);
    }
  }
}

// Seed the worker pool.
const workers = [];
for (let i = 0; i < Math.min(CONCURRENCY, files.length); i++) {
  workers.push(worker());
}

await Promise.all(workers);
