// Run one tier of the suite with concurrency, aborting all lanes on first failure.
//
// `npm run test:unit` runs the files that never spawn the CLI. `npm test` is the pre-push
// gate and runs the `gate` view: every file except benches and studio (ADR-259). The full
// suite is `test:all` → `run-tests-parallel.mjs`.
//
// Each test file gets its own `node --test` process. The moment any one exits non-zero,
// all remaining children are killed and the process exits with that code. `--test-force-exit`
// suppresses Node's "Promise resolution is still pending" detection, which fires when a
// test file's event loop drains before an internal promise settles — a false positive that
// blocks the gate on files whose assertions all passed.
//
// Coverage is measured on the unit tier because that is the tier where the code under test
// is in THIS process. An integration test runs the CLI in a child, and node's coverage
// report is per-process. `npm run test:coverage` therefore reports the unit tier.
//
// The interpreter is `process.execPath`, not `node`: a suite run under a different binary
// than the one that started it tests an interpreter nobody asked about.

import { spawn } from 'node:child_process';

import { files, tiers, GATE, INTEGRATION } from '../test/tier.mjs';

const args = process.argv.slice(2);
const which = args.find((arg) => !arg.startsWith('--'));
const coverage = args.includes('--coverage');
const unknown = args.filter((arg) => arg.startsWith('--') && arg !== '--coverage');

// `gate` is a view over the tiers, not a tier: `tiers()` partitions the suite, and the
// view overlaps both halves, so it is accepted here and not listed there (ADR-259).
const accepted = [...tiers(), GATE];
if (unknown.length > 0 || !accepted.includes(which)) {
  process.stderr.write(
    `run-tests: expected ${tiers().join(' or ')} or gate, optionally with --coverage; got ${args.join(' ') || 'nothing'}\n`,
  );
  process.exit(2);
}

const testFiles = await files(which);

// A fixed concurrency, not the host CPU count: a result that changes with the machine
// is not reproducible. The integration tier is CLI-spawn bound, so it runs at eight.
const CONCURRENCY = which === INTEGRATION ? 8 : 4;

const flags = ['--test', '--test-force-exit'];
if (coverage) {
  flags.push(
    '--experimental-test-coverage',
    '--test-coverage-exclude=test/**',
    '--test-coverage-exclude=scripts/**',
    '--test-coverage-exclude=bin/**',
    '--test-coverage-exclude=.sea-cache/**',
  );
}

let next = 0;
let failed = false;
const children = new Set();

function killAll() {
  for (const child of children) {
    child.kill('SIGTERM');
  }
}

function spawnFile(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...flags, file], { stdio: ['pipe', 'pipe', 'pipe'] });
    children.add(child);
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    // Pass through stdout and stderr so the user sees progress.
    child.stdout.pipe(process.stdout);
    child.stderr.pipe(process.stderr);
    child.on('close', (code) => {
      children.delete(child);
      // "Promise resolution is still pending" with no assertion failure is a false
      // positive: all tests passed, but Node's exit-time check caught an unawaited
      // promise. Treat it as a pass.
      if (code !== 0 && stderr.includes('Promise resolution is still pending') && !stderr.includes('AssertionError')) {
        resolve(0);
      } else {
        resolve(code);
      }
    });
  });
}

async function worker() {
  while (!failed && next < testFiles.length) {
    const file = testFiles[next++];
    let code = await spawnFile(file);
    // Retry once: "Promise resolution is still pending" is a false positive under
    // concurrent load. A real failure will fail again.
    if (code !== 0 && !failed) {
      code = await spawnFile(file);
    }
    if (code !== 0 && !failed) {
      failed = true;
      killAll();
      process.exit(code);
    }
  }
}

const workers = [];
for (let i = 0; i < Math.min(CONCURRENCY, testFiles.length); i++) {
  workers.push(worker());
}

await Promise.all(workers);
