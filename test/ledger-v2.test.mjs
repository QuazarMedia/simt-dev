// Ledger v2: a seeded index, a bounded read and a rotation (review 0003 Q75).
//
// The three costs the row names are all in this file: hashing every path on every gate run,
// reading a year of lines to answer "what just ran", and a file that grows without a bound.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { git } from './fixture.mjs';
import { LEDGER_FILE, readLedgerTail, recordRun, rotateLedger, seedIndex } from '../src/ledger/index.mjs';
import { readEvents } from '../src/state/events.mjs';

async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'simt-ledger-v2-'));
  await git(['init', '-q', root]);
  await writeFile(join(root, 'a.txt'), 'a\n');
  await git(['-C', root, 'add', 'a.txt']);
  await git(['-C', root, 'commit', '-qm', 'initial']);
  return root;
}

test('a seeded index lists what the real index lists', async () => {
  const root = await repo();
  try {
    await writeFile(join(root, 'b.txt'), 'b\n');
    await git(['-C', root, 'add', 'b.txt']);
    const copy = join(root, 'seeded-index');
    assert.ok(await seedIndex(root, copy));
    const staged = (target) =>
      execFileSync('git', ['ls-files', '--stage'], {
        cwd: root,
        env: { ...process.env, GIT_INDEX_FILE: target },
        encoding: 'utf8',
      });
    assert.equal(staged(copy), staged(join(root, '.git', 'index')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a run records the command and the wall time under both names', async () => {
  const root = await repo();
  try {
    const line = await recordRun(root, { cmd: 'npm test', exit: 0, ms: 12, output: 'ok' });
    assert.equal(line.command, 'npm test');
    assert.equal(line.cmd, 'npm test');
    assert.equal(line.wallMs, 12);
    assert.equal(line.ms, 12);
    const { events } = await readEvents(root);
    assert.equal(events.filter((e) => e.kind === 'gate.finished').length, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a tail read answers with the last entries and drops a half line', async () => {
  const root = await repo();
  try {
    for (let i = 0; i < 5; i += 1) {
      await recordRun(root, { cmd: `run ${i}`, exit: 0, ms: i, output: 'ok' });
    }
    const { entries } = await readLedgerTail(root, { entries: 2 });
    assert.deepEqual(entries.map((e) => e.command), ['run 3', 'run 4']);
    // A budget of one and a half lines: the read starts mid-line and must drop that half
    // rather than parse it. Derived from the line, so a field added to the record does not
    // silently turn this into a zero-line read that proves nothing.
    const one = (await readFile(join(root, LEDGER_FILE), 'utf8')).split('\n')[0];
    const sliced = await readLedgerTail(root, { entries: 10, bytes: Math.floor(one.length * 1.5) });
    assert.equal(sliced.partial, true);
    assert.ok(sliced.entries.length >= 1);
    assert.ok(sliced.entries.every((e) => typeof e.tree === 'string'), 'a half line was parsed as evidence');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a ledger past the ceiling archives the older half and keeps the newest', async () => {
  const root = await repo();
  try {
    const lines = Array.from({ length: 8 }, (_, i) =>
      JSON.stringify({ v: 2, tree: `t${i}`, exit: 0, cmd: `run ${i}` }),
    );
    await mkdir(join(root, '.simt', 'local'), { recursive: true });
    await writeFile(join(root, LEDGER_FILE), `${lines.join('\n')}\n`);
    const result = await rotateLedger(root, { maxLines: 4 });
    assert.deepEqual(result, { rotated: true, archived: 6, kept: 2 });
    const kept = (await readFile(join(root, LEDGER_FILE), 'utf8')).trim().split('\n');
    const archived = (await readFile(join(root, `${LEDGER_FILE}.1`), 'utf8')).trim().split('\n');
    assert.equal(kept.length, 2);
    assert.equal(archived.length, 6);
    assert.match(kept[1], /run 7/);
    assert.match(archived[0], /run 0/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('GH04: atomic rotateLedger survives concurrent calls without truncating or leaving temp files', async () => {
  const { readdir } = await import('node:fs/promises');
  const root = await repo();
  try {
    const lines = Array.from({ length: 12 }, (_, i) =>
      JSON.stringify({ v: 2, tree: `t${i}`, exit: 0, cmd: `run ${i}` }),
    );
    await mkdir(join(root, '.simt', 'local'), { recursive: true });
    await writeFile(join(root, LEDGER_FILE), `${lines.join('\n')}\n`);
    await Promise.all([
      rotateLedger(root, { maxLines: 6 }),
      rotateLedger(root, { maxLines: 6 }),
      rotateLedger(root, { maxLines: 6 }),
    ]);
    const keptText = await readFile(join(root, LEDGER_FILE), 'utf8');
    const kept = keptText.trim().split('\n');
    assert.ok(kept.length >= 1, 'ledger was truncated');
    for (const raw of kept) assert.doesNotThrow(() => JSON.parse(raw));
    const files = await readdir(join(root, '.simt', 'local'));
    assert.deepEqual(files.filter((f) => f.includes('.tmp-')), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('GH04: SHA-256 object IDs and precomputed tree snapshots + phase/gateConfigDigest work end-to-end', async () => {
  const { createTreeSnapshotter, gateConfigDigest, isGitOid } = await import('../src/ledger/index.mjs');
  const { parsePushedRefs } = await import('../src/hooks/push-skip.mjs');
  const { runGates } = await import('../src/hooks/dispatcher.mjs');
  const sha256a = 'a'.repeat(64);
  const sha256b = 'b'.repeat(64);
  assert.equal(isGitOid(sha256a), true);
  assert.equal(isGitOid('c'.repeat(40)), true);
  assert.equal(isGitOid('c'.repeat(39)), false);
  const parsed = parsePushedRefs(`refs/heads/main ${sha256a} refs/heads/main ${sha256b}\n`);
  assert.equal(parsed.error, null);
  assert.equal(parsed.refs[0].localSha, sha256a);

  const root = await repo();
  try {
    const snap = createTreeSnapshotter(root);
    const first = await snap.get();
    const second = await snap.get();
    assert.strictEqual(first, second, 'phase-shared tree snapshot reused the same promise/result');

    const line = await recordRun(root, {
      cmd: 'npm test',
      exit: 0,
      ms: 5,
      output: 'ok',
      gate: 'test',
      kind: 'test',
      worktreeTree: sha256a,
      indexTree: sha256b,
      phase: 'pre-commit',
      gateConfigDigest: gateConfigDigest({ cmd: 'npm test' }),
    });
    assert.equal(line.tree, sha256a);
    assert.equal(line.indexTree, sha256b);
    assert.equal(line.phase, 'pre-commit');
    assert.match(line.gateConfigDigest, /^sha256-/);

    await writeFile(
      join(root, 'package.json'),
      JSON.stringify({ name: 'fx', scripts: { lint: 'exit 0', test: 'exit 0' } }),
    );
    await writeFile(
      join(root, 'simt.json'),
      JSON.stringify({ id: 'fx', gates: { preCommit: ['lint', 'test'], prePush: [] } }),
    );
    await git(['-C', root, 'add', 'package.json', 'simt.json']);
    const run = await runGates('pre-commit', {
      root,
      manifest: { gates: { preCommit: ['lint', 'test'], prePush: [] } },
    });
    assert.equal(run.failed, false);
    const { events } = await readEvents(root);
    const started = events.filter((e) => e.kind === 'gate.started');
    const finished = events.filter((e) => e.kind === 'gate.finished');
    assert.equal(started.length, 2);
    assert.ok(finished.length >= 3);
    assert.deepEqual(started.map((e) => e.data.gate).sort(), ['lint', 'test']);
    assert.ok(started.every((e) => e.data.phase === 'pre-commit' && typeof e.data.gateConfigDigest === 'string'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('GH04: resolveAlreadyPassedSkip tolerates older corrupt lines and refuses corrupt tail lines', async () => {
  const { inspectAlreadyPassedSkip, resolveAlreadyPassedSkip } = await import('../src/hooks/push-skip.mjs');
  const root = await repo();
  try {
    const tree = execFileSync('git', ['-C', root, 'rev-parse', 'HEAD^{tree}'], { encoding: 'utf8' }).trim();
    await mkdir(join(root, '.simt', 'local'), { recursive: true });
    // Older corrupt line followed by clean passing run for HEAD tree: tolerated with warning.
    const passLine = JSON.stringify({
      v: 2,
      tree,
      subjectTree: tree,
      exit: 0,
      gate: 'test',
      kind: 'test',
      cmd: 'npm test',
      outcome: 'passed',
    });
    await writeFile(join(root, LEDGER_FILE), `{corrupt old line\n${passLine}\n`);
    const tolerated = await inspectAlreadyPassedSkip(root, 'HEAD');
    assert.ok(tolerated.skip !== null);
    assert.equal(tolerated.warnings.length, 1);

    // Corrupt line AFTER the passing run: refused fail-closed with diagnostic.
    await writeFile(join(root, LEDGER_FILE), `${passLine}\n{corrupt tail line\n`);
    const refused = await inspectAlreadyPassedSkip(root, 'HEAD');
    assert.equal(refused.skip, null);
    assert.match(refused.diagnostic, /corrupt ledger tail record/);
    assert.equal(await resolveAlreadyPassedSkip(root, 'HEAD'), null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
