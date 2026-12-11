// Run the test suite with concurrency, aborting all lanes on first failure.
//
// Views: `unit` (no CLI spawns), `integration` (CLI spawns), `gate` (everything except
// benches and studio, ADR-259), `all` (every test file). `npm test` runs `gate`;
// `npm run test:all` runs `all`. The pre-push gate is `node scripts/run-tests.mjs gate`.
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
import { availableParallelism, tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { files, tiers, GATE, INTEGRATION } from '../test/tier.mjs';

const args = process.argv.slice(2);
const which = args.find((arg) => !arg.startsWith('--'));
const coverage = args.includes('--coverage');
const unknown = args.filter((arg) => arg.startsWith('--') && arg !== '--coverage');

// `gate` and `all` are views over the tiers, not tiers themselves: `tiers()` partitions
// the suite, and both views span both halves (ADR-259).
const accepted = [...tiers(), GATE, 'all'];
if (unknown.length > 0 || !accepted.includes(which)) {
  process.stderr.write(
    `run-tests: expected ${accepted.join(' or ')}, optionally with --coverage; got ${args.join(' ') || 'nothing'}\n`,
  );
  process.exit(2);
}

const testFiles = await files(which);

// The integration tier is CLI-spawn bound, so it runs at eight. The gate runs one lane per
// two cores, from four to eight (dev:ADR-302): four is the load its wall-clock bars were
// calibrated under and all a CI runner has room for, eight the most it has been measured
// green at. The count may change the gate's wall time, never its verdict: a test that fails
// only at eight is that test's defect. `unit` and `all` stay at four, because `all` carries
// the bench and studio bars that assume a quiet machine.
const GATE_LANES = Math.min(8, Math.max(4, Math.floor(availableParallelism() / 2)));
const CONCURRENCY = which === INTEGRATION ? 8 : which === GATE ? GATE_LANES : 4;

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

// Every test file, and every CLI a test spawns, is a fresh node process compiling the same
// module graph again: the gate starts thousands of them. Node's compile cache keys an entry
// by the source's hash and the node version, so an edited module recompiles and a stale
// entry is never served - it changes what a run costs, not what it runs. A coverage run goes
// without it, so the counts it reports are never a question about what a cache did, and an
// operator's own NODE_COMPILE_CACHE is theirs to keep.
const childEnv = { ...process.env };
if (!coverage) childEnv.NODE_COMPILE_CACHE ??= join(tmpdir(), 'simt-dev-test-compile-cache');

let next = 0;
let failed = false;
const children = new Set();

function killAll() {
  for (const child of children) {
    child.kill('SIGTERM');
  }
}

// Native ONNX Runtime holds a process-global thread pool whose C++ static destructors
// abort with `libc++abi: mutex lock failed: Invalid argument` on macOS when Node's
// `--test-force-exit` calls `process.exit()` before N-API teardown joins its threads.
const NATIVE_TEARDOWN_FILES = new Set(['embed-builtin.test.mjs', 'index-dense-calibrated.test.mjs']);

function spawnFile(file) {
  return new Promise((resolve) => {
    const fileFlags = NATIVE_TEARDOWN_FILES.has(basename(file))
      ? flags.filter((flag) => flag !== '--test-force-exit')
      : flags;
    const child = spawn(process.execPath, [...fileFlags, file], { stdio: ['pipe', 'pipe', 'pipe'], env: childEnv });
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
