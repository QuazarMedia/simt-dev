// Run the full test suite with concurrency, aborting all lanes on first failure.
//
// `npm run test:all` spawns every test file with a concurrency of 4. The moment
// any one child exits non-zero, all remaining children are killed and the
// process exits with that code. This gives parallel speed without waiting for
// the slowest lane after a fast failure.

import { spawn } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const CONCURRENCY = 4;
const testDir = new URL('../test', import.meta.url);
const files = readdirSync(testDir, { withFileTypes: true })
  .filter((e) => e.isFile() && e.name.endsWith('.test.mjs'))
  .map((e) => join(testDir.pathname, e.name));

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

function run() {
  if (failed) return;
  if (next >= files.length) return;

  const file = files[next++];
  const child = spawn(process.execPath, ['--test', file], { stdio: 'inherit' });
  children.add(child);

  child.on('close', (code) => {
    children.delete(child);
    if (code !== 0 && !failed) {
      failed = true;
      exitCode = code ?? 1;
      killAll();
      process.exit(exitCode);
    }
    run();
  });

  // Start the next lane up to the concurrency limit.
  if (children.size < CONCURRENCY && next < files.length && !failed) {
    run();
  }
}

// Seed the initial batch.
for (let i = 0; i < Math.min(CONCURRENCY, files.length); i++) {
  run();
}
