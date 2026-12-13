// The evidence ledger (R17, ADR-087).
//
// The property the accept names: a green run is evidence for one tree, and editing
// any file makes that evidence about a tree that no longer exists. The private index
// is the other half — taking the tree must not stage the file the author left alone.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, readFile, rm, chmod, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { git } from './fixture.mjs';
import { treeId, recordRun, readLedger, claimsVerification, LEDGER_FILE } from '../src/ledger/index.mjs';
import { LESSONS_FILE } from '../src/memory/lessons.mjs';
import { LEASE_FILE } from '../src/lease.mjs';
import { journalIgnoreNext } from '../src/journal.mjs';
import { evidenceCommand } from '../src/commands/evidence.mjs';
import { runGates } from '../src/hooks/dispatcher.mjs';
import { hooksCommand } from '../src/commands/hooks.mjs';

async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'simt-ledger-'));
  await git(['init', '-q', root]);
  await writeFile(join(root, 'a.txt'), 'a\n');
  await git(['-C', root, 'add', 'a.txt']);
  await git(['-C', root, 'commit', '-qm', 'initial']);
  return root;
}

test('naming the tree does not stage anything', async () => {
  const root = await repo();
  await writeFile(join(root, 'left-alone.txt'), 'no\n');
  const before = (await git(['-C', root, 'status', '--porcelain'])).stdout;
  await treeId(root);
  const after = (await git(['-C', root, 'status', '--porcelain'])).stdout;
  assert.equal(after, before);
  assert.match(after, /left-alone\.txt/);
  await rm(root, { recursive: true, force: true });
});

test('naming the tree works when .gitignore ignores the state directory wholesale', async () => {
  // A .gitignore that ignores `.simt/` makes the exclude pathspecs name ignored
  // paths, and `git add` refuses them ("use -f"). The main checkout of this
  // repository is exactly that shape, and the refusal left no ledger line -
  // so the pre-push skip (ADR-120) had no evidence to find.
  const root = await repo();
  await writeFile(join(root, '.gitignore'), '.simt/\n');
  await git(['-C', root, 'add', '.gitignore']);
  await git(['-C', root, 'commit', '-qm', 'ignore the state directory']);
  const state = join(root, '.simt', 'local');
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'ledger.jsonl'), '{}\n');
  const first = await treeId(root);
  assert.match(first, /^[0-9a-f]{40}$/);
  // The state file is machine-local: editing it must not move the tree, or the
  // evidence a line names would go stale on every write to the ledger itself.
  await writeFile(join(state, 'ledger.jsonl'), '{} {}\n');
  assert.equal(await treeId(root), first);
  await rm(root, { recursive: true, force: true });
});

test('editing a file after a green run invalidates the evidence', async () => {
  const root = await repo();
  const first = await recordRun(root, { cmd: 'node --test test/x.test.mjs', exit: 0, ms: 10, output: '12 pass, 0 fail\n' });
  const shown = await readLedger(root);
  assert.equal(shown.entries.filter((e) => e.tree === first.tree && e.exit === 0).length, 1);

  // A different LENGTH, not just different bytes: `treeId` seeds a temporary index from
  // the real one, and on a filesystem with one-second timestamps a same-size rewrite in
  // the same second leaves the cached stat equal, so `git add -A` has nothing to hash and
  // the tree id does not move. That is what made this pass on APFS and fail on the CI
  // runner; the property under test is "editing a file invalidates the evidence", and a
  // changed size states exactly that.
  await writeFile(join(root, 'a.txt'), 'bb\n');
  const next = await treeId(root);
  assert.notEqual(next, first.tree);
  const later = await readLedger(root);
  assert.equal(later.entries.filter((e) => e.tree === next).length, 0);
  assert.equal(later.entries.filter((e) => e.tree === first.tree).length, 1);
  await rm(root, { recursive: true, force: true });
});

test('a claim needs a passing run for this tree, and block is the only hard failure', async () => {
  assert.equal(claimsVerification('tests pass'), true);
  assert.equal(claimsVerification('tests passing'), true);
  assert.equal(claimsVerification('npm test passes'), true);
  assert.equal(claimsVerification('the suite is green'), true);
  assert.equal(claimsVerification('Verified the fix.'), true);
  assert.equal(claimsVerification('still unverified'), false);
  assert.equal(claimsVerification('not verified yet'), false);
  // Trailers describe the commit, not the run: claim words inside a trailer line
  // do not count, but a body claim beside trailers still does.
  assert.equal(claimsVerification('fix\n\nSigned-off-by: A <a@x> tests pass'), false);
  assert.equal(claimsVerification('fix\n\ntests pass\nSigned-off-by: A <a@x>'), true);
  assert.equal(claimsVerification('fix\n\nCo-authored-by: nobody'), false);

  const root = await repo();
  const message = join(root, 'COMMIT_EDITMSG');
  await writeFile(message, 'fix the gate\n\ntests pass\n');
  await writeFile(join(root, 'simt.json'), '{ "gates": { "evidence": "warn" } }\n');
  assert.equal(await evidenceCommand(['check', message], { root }), 0);

  await writeFile(join(root, 'simt.json'), '{ "gates": { "evidence": "block" } }\n');
  assert.equal(await evidenceCommand(['check', message], { root }), 1);

  await recordRun(root, { cmd: 'node --test', exit: 0, ms: 4, output: '1 pass\n', gate: 'test', kind: 'test' });
  assert.equal(await evidenceCommand(['check', message], { root }), 0);

  // The commit records the index, not the worktree (review 0003 Q18): an
  // unstaged edit is not committed, so the staged tree is still supported.
  await writeFile(join(root, 'a.txt'), 'changed after the run\n');
  assert.equal(await evidenceCommand(['check', message], { root }), 0);
  // Staging it changes what the commit would carry, so the claim goes unsupported.
  await git(['-C', root, 'add', 'a.txt']);
  assert.equal(await evidenceCommand(['check', message], { root }), 1);
  await rm(root, { recursive: true, force: true });
});

test('a passing builtin is not a passing test, and a later failure re-opens the claim (Q18)', async () => {
  const root = await repo();
  const message = join(root, 'COMMIT_EDITMSG');
  await writeFile(message, 'fix\n\ntests pass\n');
  await writeFile(join(root, 'simt.json'), '{ "gates": { "evidence": "block" } }\n');
  await recordRun(root, { cmd: 'builtin:secret-scan', exit: 0, ms: 1, output: '', gate: 'secret-scan', kind: 'builtin' });
  assert.equal(await evidenceCommand(['check', message], { root }), 1);
  await recordRun(root, { cmd: 'npm test', exit: 0, ms: 4, output: '1 pass\n', gate: 'test', kind: 'test' });
  assert.equal(await evidenceCommand(['check', message], { root }), 0);
  await recordRun(root, { cmd: 'npm test', exit: 1, ms: 4, output: '1 fail\n', gate: 'test', kind: 'test' });
  assert.equal(await evidenceCommand(['check', message], { root }), 1);
  await rm(root, { recursive: true, force: true });
});

test('hooks install writes the claim check only when the repository asks, and removes it when the ask goes', async () => {
  const root = await repo();
  await writeFile(
    join(root, 'simt.json'),
    `${JSON.stringify({ gates: { preCommit: ['test'], commands: { test: 'true' }, evidence: 'block' } })}\n`,
  );
  assert.equal(await hooksCommand('install', [], { root, yes: true }), 0);
  const shim = await readFile(join(root, '.simt/hooks', 'commit-msg'), 'utf8');
  assert.match(shim, /evidence check "\$1"/);
  const staged = (await git(['-C', root, 'diff', '--cached', '--name-only'])).stdout;
  assert.equal(staged, '');

  await writeFile(
    join(root, 'simt.json'),
    `${JSON.stringify({ gates: { preCommit: ['test'], commands: { test: 'true' } } })}\n`,
  );
  assert.equal(await hooksCommand('install', [], { root, yes: true }), 0);
  await assert.rejects(readFile(join(root, '.simt/hooks', 'commit-msg'), 'utf8'));
  await rm(root, { recursive: true, force: true });
});

test('a hand-written commit-msg does not replace the claim check', async () => {
  const root = await repo();
  const hook = join(root, '.git', 'hooks', 'commit-msg');
  await writeFile(hook, '#!/bin/sh\nexit 0\n');
  await chmod(hook, 0o755);
  await writeFile(
    join(root, 'simt.json'),
    `${JSON.stringify({ gates: { preCommit: ['test'], commands: { test: 'true' }, evidence: 'warn' } })}\n`,
  );
  assert.equal(await hooksCommand('install', [], { root, yes: true }), 0);
  const shim = await readFile(join(root, '.simt/hooks', 'commit-msg'), 'utf8');
  assert.match(shim, /evidence check "\$1"/);
  assert.doesNotMatch(shim, /chain-shim/);
  await rm(root, { recursive: true, force: true });
});

test('machine-local writes never change the tree they record (review 0003 Q19)', async () => {
  const root = await repo();
  const before = await treeId(root);
  // Every machine-local path lives under .simt/local/.
  for (const file of [LEDGER_FILE, LESSONS_FILE, LEASE_FILE]) {
    assert.match(file, /^\.simt\/local\//, `${file} is not machine-local state`);
  }
  await recordRun(root, { cmd: 'node --test', exit: 0, ms: 4, output: '1 pass\n', gate: 'test', kind: 'test' });
  const { entries } = await readLedger(root);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].tree, before, 'recording the run changed the tree it records');
  assert.equal(await treeId(root), before);
  // The ignore line covers the whole local area, so a checkout carrying old
  // state still ignores it.
  assert.match(journalIgnoreNext('') ?? '', /\.simt\/local\//);
  assert.equal(journalIgnoreNext('.simt/local/\n'), null);
  await rm(root, { recursive: true, force: true });
});

test('a passing gate entry proves only its own staged tree, until a failure cancels it (Q23)', async () => {
  const { passEntryForGate } = await import('../src/ledger/index.mjs');
  const line = (gate, indexTree, exit) => ({ v: 2, ts: '2026-10-29T00:00:00Z', gate, indexTree, exit });
  const entries = [line('test', 'aaa', 0), line('lint', 'aaa', 0)];
  assert.equal(passEntryForGate(entries, 'test', 'aaa')?.gate, 'test');
  assert.equal(passEntryForGate(entries, 'test', 'bbb'), null, 'a pass on another tree proves nothing here');
  assert.equal(passEntryForGate(entries, 'format', 'aaa'), null, 'a pass for one gate is not a pass for another');
  // Entries that predate the staged-tree record never match.
  assert.equal(passEntryForGate([{ v: 1, gate: 'test', tree: 'aaa', exit: 0 }], 'test', 'aaa'), null);
  // A later failure for the same gate on the same tree re-opens the claim.
  assert.equal(passEntryForGate([...entries, line('test', 'aaa', 1)], 'test', 'aaa'), null);
  // ...but a failure on another tree does not.
  assert.ok(passEntryForGate([...entries, line('test', 'bbb', 1)], 'test', 'aaa'));
});

// Review 0007 CL20 (ADR-324). A script gate runs in the working tree, so a pass is a fact about
// the working tree it ran in. Matching on the staged tree alone let a pass earned with an
// unstaged fix excuse the run after that fix was reverted.
test('a pass recorded for a gate that reads the working tree counts only for that working tree (CL20)', async () => {
  const { passEntryForGate } = await import('../src/ledger/index.mjs');
  const line = (worktreeTree, indexTree, exit = 0, extra = {}) => ({
    v: 2, ts: '2026-12-13T00:00:00Z', gate: 'lint', worktreeTree, tree: worktreeTree, indexTree, exit, ...extra,
  });
  const entries = [line('w1', 'i1')];
  assert.ok(passEntryForGate(entries, 'lint', 'i1', { worktreeTree: 'w1' }), 'both trees equal');
  assert.equal(passEntryForGate(entries, 'lint', 'i1', { worktreeTree: 'w2' }), null, 'same index, another working tree');
  assert.equal(passEntryForGate(entries, 'lint', 'i2', { worktreeTree: 'w1' }), null, 'same working tree, another index');
  // Without a working tree to compare, the index match is what it always was.
  assert.ok(passEntryForGate(entries, 'lint', 'i1'));
  assert.ok(passEntryForGate(entries, 'lint', 'i1', { worktreeTree: undefined }));
  // A line that does not say which working tree it ran in cannot be matched to one.
  assert.equal(passEntryForGate([{ v: 2, gate: 'lint', tree: 'w1', indexTree: 'i1', exit: 0 }], 'lint', 'i1', { worktreeTree: 'w1' }), null);
});

test('a pass on a working tree identical to the staged tree is the pass for that staged tree (CL20)', async () => {
  const { passEntryForGate } = await import('../src/ledger/index.mjs');
  // A watch run before anything was staged: it ran on `t`, and its index was then `old`.
  const prewarm = { v: 2, gate: 'lint', phase: 'watch', worktreeTree: 't', tree: 't', indexTree: 'old', exit: 0 };
  assert.ok(passEntryForGate([prewarm], 'lint', 't', { worktreeTree: 't' }), 'staged tree and working tree are now the tree it ran on');
  assert.equal(passEntryForGate([prewarm], 'lint', 'u', { worktreeTree: 't' }), null, 'the staged tree is some other tree');
  assert.equal(passEntryForGate([prewarm], 'lint', 't', { worktreeTree: 'u' }), null, 'the working tree has moved on');
});

test('the latest run on the same working tree and index decides, and a failure elsewhere does not (CL20)', async () => {
  const { passEntryForGate } = await import('../src/ledger/index.mjs');
  const line = (worktreeTree, indexTree, exit) => ({ v: 2, gate: 'lint', worktreeTree, tree: worktreeTree, indexTree, exit });
  const pass = line('w1', 'i1', 0);
  assert.equal(passEntryForGate([pass, line('w1', 'i1', 1)], 'lint', 'i1', { worktreeTree: 'w1' }), null, 'a later failure here re-opens it');
  assert.ok(passEntryForGate([pass, line('w2', 'i1', 1)], 'lint', 'i1', { worktreeTree: 'w1' }), 'a failure on another working tree says nothing about this one');
});

test('a gate the dispatcher runs is recorded against the tree', async () => {
  const root = await repo();
  const manifest = { gates: { preCommit: ['test'], commands: { test: 'echo 1 pass' } } };
  const result = await runGates('pre-commit', { root, manifest });
  assert.equal(result.failed, false, JSON.stringify(result.gates));
  const tree = await treeId(root);
  const { entries } = await readLedger(root);
  const line = entries.find((e) => e.tree === tree && e.cmd === 'echo 1 pass');
  assert.ok(line, JSON.stringify(entries));
  assert.equal(line.exit, 0);
  assert.equal(line.summary, '1 pass, 0 fail');
  const text = await readFile(join(root, LEDGER_FILE), 'utf8');
  assert.equal(text.includes('echo 1 pass\n'), false, 'the output itself is not the ledger');
  await rm(root, { recursive: true, force: true });
});
