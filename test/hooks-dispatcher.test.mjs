import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

import { runGates } from '../src/hooks/dispatcher.mjs';
import { tailCollector } from '../src/hooks/runner.mjs';
import { chunkFilesForArgv, tokenizeArgv } from '../src/hooks/argv-template.mjs';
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

test('GH09: {files} argv templates prevent shell injection, chunk under ARG_MAX, and restage non-format staged gates', async () => {
  const { chmod } = await import('node:fs/promises');
  const root = await fixture({
    files: {
      'fix.mjs': [
        'import { writeFileSync } from "node:fs";',
        'const args = process.argv.slice(2);',
        'writeFileSync("seen-args.json", JSON.stringify(args));',
        'for (const f of args) writeFileSync(f, "// fixed\\n");',
      ].join('\n'),
    },
  });
  // Filename with spaces, quotes, and $(...) shell metacharacters must pass literally without shell expansion.
  const tricky = "a 'b' $(touch pwned) c.js";
  await writeFile(join(root, tricky), 'const x=1;\n');
  const nonAscii = 'café-données.js';
  await writeFile(join(root, nonAscii), 'const y=2;\n');
  await writeFile(join(root, 'README.md'), '# docs\n');
  await git(['add', '--', tricky, nonAscii, 'README.md'], { cwd: root });

  const manifest = {
    gates: {
      preCommit: ['lint'],
      prePush: [],
      commands: {
        lint: { cmd: 'node fix.mjs {files}', staged: true, extensions: ['.js'] },
      },
    },
  };
  const res = await runGates('pre-commit', { root, manifest });
  assert.equal(res.failed, false, JSON.stringify(res));
  // Shell injection did not run $(touch pwned).
  const pwned = await readFile(join(root, 'pwned'), 'utf8').catch(() => null);
  assert.equal(pwned, null, 'shell metacharacters in filename must never execute');
  const seenArgs = JSON.parse(await readFile(join(root, 'seen-args.json'), 'utf8'));
  assert.deepEqual(seenArgs.sort(), [tricky, nonAscii].sort());
  // Non-format staged gate restages rewritten files including non-ASCII and space-containing paths!
  const restageRow = res.gates.find((g) => g.name === 'restage');
  assert.equal(restageRow?.status, 'passed');
  const stagedAfter = (await exec('git', ['show', `:${nonAscii}`], { cwd: root })).stdout;
  assert.equal(stagedAfter, '// fixed\n');

  // Verify ARG_MAX chunking splits oversized file lists into multiple bounded argv batches.
  const tokens = tokenizeArgv('eslint --fix {files}');
  assert.equal(tokens.ok, true);
  const chunks = chunkFilesForArgv(tokens.tokens, ['a/1.js', 'b/2.js', 'c/3.js', 'd/4.js'], { maxBytes: 30 });
  assert.ok(chunks.length >= 2, `expected multi-chunk split, got ${JSON.stringify(chunks)}`);
  assert.deepEqual(chunks.flatMap((c) => c.slice(2)), ['a/1.js', 'b/2.js', 'c/3.js', 'd/4.js']);

  // Verify shell operators in {files} templates are refused fail-closed.
  const badRes = await runGates('pre-commit', {
    root,
    manifest: { gates: { preCommit: ['lint'], prePush: [], commands: { lint: 'echo ok && node fix.mjs {files}' } } },
  });
  assert.equal(badRes.failed, true);
  assert.match(badRes.gates[0].detail, /shell operators/);
  void chmod;
});

test('GH09: ecosystem-driven formatters (biome, ruff) and pre-push check-only format mode', async () => {
  const { chmod, unlink } = await import('node:fs/promises');
  // Biome in Node repo
  const nodeRoot = await fixture({
    files: { 'biome.json': '{}', 'src/app.ts': 'const a=1;\n' },
  });
  const biomeLog = join(nodeRoot, '.git', 'biome-argv.txt');
  await mkdir(join(nodeRoot, 'node_modules', '.bin'), { recursive: true });
  await writeFile(
    join(nodeRoot, 'node_modules', '.bin', 'biome'),
    `#!/bin/sh\nprintf "%s\\n" "$@" > "${biomeLog}"\nexit 0\n`,
  );
  await chmod(join(nodeRoot, 'node_modules', '.bin', 'biome'), 0o755);
  await git(['add', '-A'], { cwd: nodeRoot });
  await git(['commit', '-qm', 'base'], { cwd: nodeRoot });

  await writeFile(join(nodeRoot, 'src/app.ts'), 'const a = 2;\n');
  await git(['add', 'src/app.ts'], { cwd: nodeRoot });
  const preCommitBiome = await runGates('pre-commit', {
    root: nodeRoot,
    manifest: { gates: { preCommit: ['format'], prePush: [] } },
  });
  assert.equal(preCommitBiome.failed, false, JSON.stringify(preCommitBiome));
  const argvPre = (await readFile(biomeLog, 'utf8')).trim().split('\n');
  assert.deepEqual(argvPre, ['format', '--write', 'src/app.ts']);

  await unlink(biomeLog);
  await git(['commit', '-qm', 'edit'], { cwd: nodeRoot });
  const prePushBiome = await runGates('pre-push', {
    root: nodeRoot,
    manifest: { gates: { preCommit: [], prePush: ['format'] } },
  });
  assert.equal(prePushBiome.failed, false, JSON.stringify(prePushBiome));
  assert.match(prePushBiome.gates[0].detail, /\(check\)$/);
  const argvPush = (await readFile(biomeLog, 'utf8')).trim().split('\n');
  assert.deepEqual(argvPush.slice(0, 2), ['format', '--check']);
  assert.ok(argvPush.includes('src/app.ts'));

  // Ruff in Python repo (.venv/bin/ruff)
  const pyRoot = await fixture({
    files: { 'pyproject.toml': '[project]\nname="p"\n', 'app.py': 'x=1\n' },
  });
  await mkdir(join(pyRoot, '.venv', 'bin'), { recursive: true });
  await writeFile(
    join(pyRoot, '.venv', 'bin', 'ruff'),
    '#!/bin/sh\nprintf "%s\\n" "$@" > ruff-argv.txt\nexit 0\n',
  );
  await chmod(join(pyRoot, '.venv', 'bin', 'ruff'), 0o755);
  await git(['add', 'app.py'], { cwd: pyRoot });
  const pyRes = await runGates('pre-commit', {
    root: pyRoot,
    manifest: { gates: { preCommit: ['format'], prePush: [] } },
  });
  assert.equal(pyRes.failed, false, JSON.stringify(pyRes));
  const ruffArgv = (await readFile(join(pyRoot, 'ruff-argv.txt'), 'utf8')).trim().split('\n');
  assert.deepEqual(ruffArgv, ['format', 'app.py']);
});

test('GH09: gates.filters skips gates when no matching paths or extensions are touched', async () => {
  const root = await fixture({
    files: { 'docs/guide.md': '# hi\n', 'src/index.js': 'export const a = 1;\n' },
  });
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'base'], { cwd: root });

  await writeFile(join(root, 'docs/guide.md'), '# updated\n');
  await git(['add', 'docs/guide.md'], { cwd: root });
  const manifest = {
    gates: {
      preCommit: ['lint', 'test'],
      prePush: [],
      commands: { lint: 'exit 1', test: 'echo ok' },
      filters: {
        lint: { paths: ['src/**'], extensions: ['.js', '.ts'] },
      },
    },
  };
  const docsOnly = await runGates('pre-commit', { root, manifest });
  assert.equal(docsOnly.failed, false, JSON.stringify(docsOnly));
  const lintSkipped = docsOnly.gates.find((g) => g.name === 'lint');
  assert.equal(lintSkipped.status, 'skipped');
  assert.equal(lintSkipped.detail, 'no matching files touched');
  assert.equal(docsOnly.gates.find((g) => g.name === 'test').status, 'passed');

  // Touching src/index.js triggers the filtered lint gate (which exits 1).
  await writeFile(join(root, 'src/index.js'), 'export const a = 2;\n');
  await git(['add', 'src/index.js'], { cwd: root });
  const srcTouched = await runGates('pre-commit', { root, manifest });
  assert.equal(srcTouched.failed, true);
  assert.equal(srcTouched.gates.find((g) => g.name === 'lint').status, 'failed');
});

// Review 0007 CL20 (ADR-324). The sequence that landed a failing registry: a fix left unstaged
// earns a pass, and reverting the fix reproduces the staged tree exactly - so an index-only
// match skipped the gate on a working tree that fails.
async function registryRepo() {
  const root = await fixture({
    scripts: { lint: 'node check.mjs' },
    files: {
      'check.mjs': "import { readFileSync } from 'node:fs';\nconst ok = readFileSync('registry.txt', 'utf8').trim() === 'good';\nprocess.exit(ok ? 0 : 1);\n",
      'registry.txt': 'bad\n',
      'skill.md': 'one\n',
    },
  });
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'base'], { cwd: root });
  return root;
}

test('CL20: a lint pass earned with an unstaged fix does not excuse the run once the fix is reverted', async () => {
  const root = await registryRepo();
  const manifest = { gates: { preCommit: ['lint'], prePush: [] } };
  await writeFile(join(root, 'skill.md'), 'two\n');
  await git(['add', 'skill.md'], { cwd: root });

  await writeFile(join(root, 'registry.txt'), 'good\n');
  const fixed = await runGates('pre-commit', { root, manifest });
  assert.equal(fixed.gates[0].status, 'passed', JSON.stringify(fixed.gates));

  await writeFile(join(root, 'registry.txt'), 'bad\n');
  const reverted = await runGates('pre-commit', { root, manifest });
  assert.equal(reverted.gates[0].status, 'failed', JSON.stringify(reverted.gates));
  assert.equal(reverted.failed, true);
});

test('CL20: the same staged and working tree still skip, with or without unstaged edits beside them', async () => {
  const root = await registryRepo();
  const manifest = { gates: { preCommit: ['lint'], prePush: [] } };
  await writeFile(join(root, 'registry.txt'), 'good\n');
  await git(['add', 'registry.txt'], { cwd: root });

  const first = await runGates('pre-commit', { root, manifest });
  assert.equal(first.gates[0].status, 'passed', JSON.stringify(first.gates));
  const clean = await runGates('pre-commit', { root, manifest });
  assert.equal(clean.gates[0].status, 'skipped', JSON.stringify(clean.gates));
  assert.match(clean.gates[0].detail, /already passed on staged tree/);
  assert.equal(clean.gates[0].adr, 'ADR-281');

  // An unstaged edit changes the working tree, so the next run is owed; the run after it
  // is on the same pair of trees and skips again.
  await writeFile(join(root, 'skill.md'), 'unstaged\n');
  const dirty = await runGates('pre-commit', { root, manifest });
  assert.equal(dirty.gates[0].status, 'passed', JSON.stringify(dirty.gates));
  const dirtyAgain = await runGates('pre-commit', { root, manifest });
  assert.equal(dirtyAgain.gates[0].status, 'skipped', JSON.stringify(dirtyAgain.gates));
});

test('CL20: a gate that reads only the staged bytes keeps the index match', async () => {
  const root = await fixture({ files: { 'a.js': 'export const a = 1;\n' } });
  await git(['add', '-A'], { cwd: root });
  const manifest = {
    gates: {
      preCommit: ['secret-scan', 'fmt'],
      prePush: [],
      commands: { fmt: { cmd: 'node -e "process.exit(0)" {files}', staged: true } },
    },
  };
  const first = await runGates('pre-commit', { root, manifest });
  assert.deepEqual(first.gates.map((g) => g.status), ['passed', 'passed'], JSON.stringify(first.gates));

  // The working tree moves; the staged bytes they read do not.
  await writeFile(join(root, 'scratch.txt'), 'untracked\n');
  const second = await runGates('pre-commit', { root, manifest });
  assert.deepEqual(second.gates.map((g) => g.status), ['skipped', 'skipped'], JSON.stringify(second.gates));
});

test('CL20: slice finish and the hook decide the skip alike (splitPreCommitGates)', async () => {
  const { splitPreCommitGates } = await import('../src/hooks/precommit-skip.mjs');
  const root = await registryRepo();
  const manifest = { gates: { preCommit: ['lint'], prePush: [] } };
  await writeFile(join(root, 'skill.md'), 'two\n');
  await git(['add', 'skill.md'], { cwd: root });
  await writeFile(join(root, 'registry.txt'), 'good\n');
  await runGates('pre-commit', { root, manifest });

  assert.deepEqual((await splitPreCommitGates(root, ['lint'], manifest)).skipped.map((s) => s.name), ['lint']);
  await writeFile(join(root, 'registry.txt'), 'bad\n');
  const split = await splitPreCommitGates(root, ['lint'], manifest);
  assert.deepEqual(split.fresh, ['lint']);
  assert.deepEqual(split.skipped, []);
});

test('CL20: a gate that leaves an unignored file behind ran in a working tree that no longer exists, so it runs again', async () => {
  const root = await fixture({
    scripts: { lint: 'node count.mjs' },
    files: { 'count.mjs': "import { appendFileSync } from 'node:fs';\nappendFileSync('lint-runs.txt', '1\\n');\n" },
  });
  await git(['add', '-A'], { cwd: root });
  const manifest = { gates: { preCommit: ['lint'], prePush: [] } };
  assert.equal((await runGates('pre-commit', { root, manifest })).gates[0].status, 'passed');
  const again = await runGates('pre-commit', { root, manifest });
  assert.equal(again.gates[0].status, 'passed', JSON.stringify(again.gates));
});
