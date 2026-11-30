import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

import { runGates } from '../src/hooks/dispatcher.mjs';
import { tailCollector } from '../src/hooks/runner.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';
import { git, keepTemp, simt as simtCli } from './fixture.mjs';

const exec = promisify(execFile);

async function fixture({ scripts = {}, manifest, files = {} } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'simt-hooks-disp-'));
  keepTemp(root);
  await exec('git', ['init', '-q', '.'], { cwd: root });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fx', scripts }, null, 2));
  for (const [name, body] of Object.entries(files)) {
    const path = join(root, name);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, body);
  }
  if (manifest) await writeFile(join(root, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
  return root;
}

test('GH08: tailCollector retains bounded tail in O(1) chunks without O(N^2) copies', () => {
  const collector = tailCollector(16);
  for (let i = 0; i < 100; i += 1) {
    collector.push(Buffer.from('0123456789'));
  }
  const text = collector.text();
  assert.equal(text.length, 16);
  assert.equal(text, '4567890123456789');
  assert.equal(collector.dropped(), 1000 - 16);
});

test('GH08: parallel Phase 2 runs faster than sequential sum and preserves deterministic order', async () => {
  const root = await fixture();
  await writeFile(
    join(root, 'sleep.mjs'),
    `import { writeFileSync } from 'node:fs';
const [name, ms] = process.argv.slice(2);
const start = Date.now();
setTimeout(() => {
  writeFileSync(name + '.span', JSON.stringify({ start, end: Date.now() }));
  process.exit(0);
}, Number(ms || 350));
`,
  );
  const manifest = {
    gates: {
      preCommit: ['gate-a', 'gate-b', 'gate-c'],
      prePush: [],
      preCommitCache: false,
      concurrency: 3,
      commands: {
        'gate-a': 'node sleep.mjs gate-a 350',
        'gate-b': 'node sleep.mjs gate-b 350',
        'gate-c': 'node sleep.mjs gate-c 350',
      },
    },
  };
  const startedPar = Date.now();
  const result = await runGates('pre-commit', { root, manifest });
  const parElapsed = Date.now() - startedPar;
  assert.equal(result.failed, false, JSON.stringify(result));
  assert.deepEqual(result.gates.map((g) => g.name), ['gate-a', 'gate-b', 'gate-c']);
  const spans = await Promise.all(
    ['gate-a', 'gate-b', 'gate-c'].map(async (n) => JSON.parse(await readFile(join(root, `${n}.span`), 'utf8'))),
  );
  const maxStart = Math.max(...spans.map((s) => s.start));
  const minEnd = Math.min(...spans.map((s) => s.end));
  assert.ok(maxStart < minEnd, `expected overlapping execution spans, got ${JSON.stringify(spans)}`);

  const startedSeq = Date.now();
  const seqRes = await runGates('pre-commit', {
    root,
    manifest: { ...manifest, gates: { ...manifest.gates, concurrency: 1 } },
  });
  const seqElapsed = Date.now() - startedSeq;
  assert.equal(seqRes.failed, false);
  assert.ok(
    parElapsed < seqElapsed,
    `expected parallel (${parElapsed}ms) faster than sequential (${seqElapsed}ms)`,
  );
});

test('GH08: failFast skips later phases and cancels in-flight Phase 2 siblings', async () => {
  const root = await fixture({
    files: { 'a.js': 'const ok = 1;\n' },
  });
  await writeFile(join(root, 'secret.txt'), 'AKIAIOSFODNN7EXAMPLE\n');
  await git(['add', 'secret.txt'], { cwd: root });
  const phasedManifest = {
    gates: {
      preCommit: ['secret-scan', 'lint'],
      prePush: [],
      failFast: true,
      commands: { lint: 'node -e "require(\'fs\').writeFileSync(\'ran-lint.txt\', \'1\')"' },
    },
  };
  const phased = await runGates('pre-commit', { root, manifest: phasedManifest });
  assert.equal(phased.failed, true);
  assert.equal(phased.gates[0].name, 'secret-scan');
  assert.equal(phased.gates[0].status, 'failed');
  assert.equal(phased.gates[1].name, 'lint');
  assert.equal(phased.gates[1].status, 'skipped');
  assert.match(phased.gates[1].detail, /fail-fast/);

  const noFailFast = await runGates('pre-commit', { root, manifest: phasedManifest, failFast: false });
  assert.equal(noFailFast.gates[1].status, 'passed');

  const cleanRoot = await fixture();
  await writeFile(join(cleanRoot, 'slow.mjs'), 'setTimeout(() => process.exit(0), 10000);\n');
  const sibManifest = {
    gates: {
      preCommit: ['fast-fail', 'slow-sib'],
      prePush: [],
      concurrency: 2,
      failFast: true,
      commands: {
        'fast-fail': 'node -e "setTimeout(() => process.exit(1), 40)"',
        'slow-sib': 'node slow.mjs',
      },
    },
  };
  const started = Date.now();
  const sibRes = await runGates('pre-commit', { root: cleanRoot, manifest: sibManifest });
  const elapsed = Date.now() - started;
  assert.equal(sibRes.failed, true);
  assert.ok(elapsed < 3000, `expected slow sibling cancellation (<3000ms), took ${elapsed}ms`);
  assert.equal(sibRes.gates.find((g) => g.name === 'fast-fail').status, 'failed');
  assert.equal(sibRes.gates.find((g) => g.name === 'slow-sib').status, 'skipped');
  assert.match(sibRes.gates.find((g) => g.name === 'slow-sib').detail, /cancelled: fail-fast/);
});

test('GH08: gates.profiles selects via --profile, SIMT_GATE_PROFILE, and fails closed when unknown', async () => {
  const manifest = {
    id: 'fx',
    stack: [],
    gates: {
      preCommit: ['lint', 'test'],
      prePush: [],
      commands: { lint: 'echo lint-ok', test: 'echo test-ok' },
      profiles: {
        fast: { preCommit: ['lint'], concurrency: 1, failFast: false },
      },
    },
  };
  const root = await fixture({ manifest });

  const viaCli = await simtCli(['hooks', 'run', 'pre-commit', '--root', root, '--profile', 'fast', '--json']);
  assert.equal(viaCli.code, 0, viaCli.stdout + viaCli.stderr);
  const parsed = JSON.parse(viaCli.stdout);
  assert.deepEqual(parsed.gates.map((g) => g.name), ['lint']);

  const prevEnv = process.env.SIMT_GATE_PROFILE;
  process.env.SIMT_GATE_PROFILE = 'fast';
  try {
    const viaEnv = await runGates('pre-commit', { root, manifest });
    assert.equal(viaEnv.failed, false);
    assert.deepEqual(viaEnv.gates.map((g) => g.name), ['lint']);
  } finally {
    if (prevEnv === undefined) delete process.env.SIMT_GATE_PROFILE;
    else process.env.SIMT_GATE_PROFILE = prevEnv;
  }

  const missing = await runGates('pre-commit', { root, manifest, profile: 'does-not-exist' });
  assert.equal(missing.failed, true);
  assert.equal(missing.gates[0].name, 'profile');
  assert.match(missing.gates[0].detail, /unknown gate profile/);
});
