// PS12: Agent continuation commands: `slice handoff`, `slice resume`, `slice sync`, and `slice verify`.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { sliceCommand } from '../src/commands/slice.mjs';
import { writeLeases } from '../src/lease.mjs';
import { recordRun, treeId } from '../src/ledger/index.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';
import { capture, git, tempDir } from './fixture.mjs';

async function setupPlanRepo({ rowTitle = 'Implement continuation', sectionBody = '' } = {}) {
  const root = await tempDir('slice-cont-');
  await writeFile(
    join(root, MANIFEST_FILE),
    JSON.stringify({
      id: 'r',
      stack: [],
      surfaces: ['cursor'],
      gates: { preCommit: [], prePush: [] },
    }),
  );
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'test'), { recursive: true });
  await mkdir(join(root, '.simt', 'docs', 'plans'), { recursive: true });
  await writeFile(join(root, 'src', 'app.mjs'), 'export const app = 1;\n');
  await writeFile(join(root, 'test', 'app.test.mjs'), 'import { app } from "../src/app.mjs";\n');
  await writeFile(
    join(root, '.simt', 'docs', 'plans', '0001-cont.md'),
    [
      '# 0001 Continuation Plan',
      '',
      '| ID | Title | Tier | Wave | Lane | Reviewer | Depends | State | Evidence |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      `| C1 | ${rowTitle} | M | W0 | slice | none | — | Queued | — |`,
      '',
      `## C1: ${rowTitle}`,
      sectionBody || 'Update `src/app.mjs`.\n\n**Acceptance.** Run `node --test test/app.test.mjs` and `simt slice verify`.',
    ].join('\n'),
  );
  await git(['init', '-q', root]);
  await git(['-C', root, 'config', 'user.email', 'tests@simt.invalid']);
  await git(['-C', root, 'config', 'user.name', 'simt cont tests']);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'initial']);
  return root;
}

test('PS12: slice handoff refuses secrets rather than redacting or writing', async () => {
  const secretToken = ['ghp', 'abcdefghijklmnopqrstuvwxyz0123456789'].join('_');
  const root = await setupPlanRepo({
    rowTitle: `Leak ${secretToken}`,
    sectionBody: `Contains ${secretToken} in metadata.`,
  });
  const started = await capture(() => sliceCommand('start', ['C1'], { root, yes: true, index: false }));
  assert.equal(started.code, 0, started.stderr);

  const handoff = await capture(() => sliceCommand('handoff', ['C1'], { root, yes: true, json: true }));
  assert.notEqual(handoff.code, 0);
  assert.match(handoff.stderr, /secret/i);
  assert.equal(existsSync(join(root, '.simt', 'local', 'slices', 'c1.handoff.json')), false);
});

test('PS12: slice handoff writes simt.capsule/1 and resume detects stale evidence, base drift, and lease renewal', async () => {
  const root = await setupPlanRepo();
  const started = await capture(() => sliceCommand('start', ['C1'], { root, session: 'sess-a', yes: true, index: false }));
  assert.equal(started.code, 0, started.stderr);

  const worktree = join(root, '.simt', 'local', 'worktrees', 'c1');
  await writeFile(join(worktree, 'src', 'app.mjs'), 'export const app = 2;\n');
  await git(['-C', worktree, 'add', 'src/app.mjs']);
  await git(['-C', worktree, 'commit', '-qm', 'c1 edit']);

  const wtTree1 = await treeId(worktree);
  await recordRun(worktree, {
    cmd: 'node --test test/app.test.mjs',
    exit: 0,
    ms: 12,
    output: '1 pass, 0 fail',
    kind: 'test',
    subject: worktree,
  });

  // Dry-run handoff does not write.
  const dry = await capture(() => sliceCommand('handoff', ['C1'], { root, session: 'sess-a', json: true }));
  assert.equal(dry.code, 0, dry.stderr);
  const dryJson = JSON.parse(dry.stdout);
  assert.equal(dryJson.dryRun, true);
  assert.equal(dryJson.capsule.schema, 'simt.capsule/1');
  assert.equal(existsSync(join(root, '.simt', 'local', 'slices', 'c1.handoff.json')), false);

  // Applied handoff writes the capsule with receipt on current tree.
  const wrote = await capture(() => sliceCommand('handoff', ['C1'], { root, session: 'sess-a', yes: true, json: true }));
  assert.equal(wrote.code, 0, wrote.stderr);
  const wroteJson = JSON.parse(wrote.stdout);
  assert.equal(wroteJson.written, true);
  assert.equal(wroteJson.worktreeTree, wtTree1);
  assert.equal(wroteJson.receipts.length, 1);
  assert.equal(existsSync(join(root, '.simt', 'local', 'slices', 'c1.handoff.json')), true);

  // Resume from clean matching state succeeds.
  const resClean = await capture(() => sliceCommand('resume', ['C1'], { root, session: 'sess-a', json: true }));
  assert.equal(resClean.code, 0, resClean.stderr);
  const cleanJson = JSON.parse(resClean.stdout);
  assert.equal(cleanJson.resumable, true);
  assert.equal(cleanJson.staleEvidence.length, 0);
  assert.equal(cleanJson.baseDrift.drifted, false);
  assert.equal(cleanJson.retained.length, 1);

  // Modify worktree (making prior tree evidence stale) and advance main (base drift).
  await writeFile(join(worktree, 'src', 'app.mjs'), 'export const app = 3;\n');
  await writeFile(join(root, 'README.md'), '# main moved\n');
  await git(['-C', root, 'add', 'README.md']);
  await git(['-C', root, 'commit', '-qm', 'main advance']);

  const resDrifted = await capture(() => sliceCommand('resume', ['C1'], { root, session: 'sess-a', json: true }));
  assert.equal(resDrifted.code, 0, resDrifted.stderr);
  const driftedJson = JSON.parse(resDrifted.stdout);
  assert.equal(driftedJson.resumable, false);
  assert.equal(driftedJson.baseDrift.drifted, true);
  assert.equal(driftedJson.baseDrift.behind, 1);
  assert.ok(driftedJson.staleEvidence.length >= 1, 'expected stale evidence after worktree edit');

  // Expire lease, verify resume reports expired lease, then claim on --yes.
  await writeLeases(root, [{
    resource: { kind: 'dir', id: '.simt/local/worktrees/c1' },
    holder: { session: 'sess-a', harness: null },
    fence: 1,
    acquiredAt: Date.now() - 10_000,
    expiresAt: Date.now() - 1000,
    path: '.simt/local/worktrees/c1',
    session: 'sess-a',
    kind: 'slice',
    slice: 'C1',
  }]);
  const resExpired = await capture(() => sliceCommand('resume', ['C1'], { root, session: 'sess-b', json: true }));
  assert.equal(resExpired.code, 0, resExpired.stderr);
  const expiredJson = JSON.parse(resExpired.stdout);
  assert.equal(expiredJson.resumable, false);
  assert.ok(expiredJson.failures.some((f) => f.check === 'lease'));

  const resClaim = await capture(() => sliceCommand('resume', ['C1'], { root, session: 'sess-b', yes: true, json: true }));
  assert.equal(resClaim.code, 0, resClaim.stderr);
  const claimJson = JSON.parse(resClaim.stdout);
  assert.equal(claimJson.lease.active, true);
  assert.equal(claimJson.lease.session, 'sess-b');
  assert.equal(claimJson.lease.action, 'claimed-expired');
});

test('PS12: slice sync handles clean rebase and aborts cleanly on conflict', async () => {
  const root = await setupPlanRepo();
  const started = await capture(() => sliceCommand('start', ['C1'], { root, yes: true, index: false }));
  assert.equal(started.code, 0, started.stderr);

  const worktree = join(root, '.simt', 'local', 'worktrees', 'c1');
  await writeFile(join(worktree, 'src', 'feature.mjs'), 'export const feature = 1;\n');
  await git(['-C', worktree, 'add', 'src/feature.mjs']);
  await git(['-C', worktree, 'commit', '-qm', 'c1 feature']);

  // Non-conflicting advance on main.
  await writeFile(join(root, 'CHANGELOG.md'), '# changes\n');
  await git(['-C', root, 'add', 'CHANGELOG.md']);
  await git(['-C', root, 'commit', '-qm', 'main changelog']);

  const preview = await capture(() => sliceCommand('sync', ['C1'], { root, json: true }));
  assert.equal(preview.code, 0, preview.stderr);
  const previewJson = JSON.parse(preview.stdout);
  assert.equal(previewJson.dryRun, true);
  assert.equal(previewJson.behind, 1);

  const synced = await capture(() => sliceCommand('sync', ['C1'], { root, yes: true, json: true }));
  assert.equal(synced.code, 0, synced.stderr);
  const syncedJson = JSON.parse(synced.stdout);
  assert.equal(syncedJson.synced, true);
  assert.equal(syncedJson.behind, 0);
  assert.equal(syncedJson.ahead, 1);
  assert.equal(existsSync(join(worktree, 'CHANGELOG.md')), true);

  // Conflicting edits to src/app.mjs in both worktree and main.
  await writeFile(join(worktree, 'src', 'app.mjs'), 'export const app = "slice";\n');
  await git(['-C', worktree, 'add', 'src/app.mjs']);
  await git(['-C', worktree, 'commit', '-qm', 'slice conflict edit']);

  await writeFile(join(root, 'src', 'app.mjs'), 'export const app = "main";\n');
  await git(['-C', root, 'add', 'src/app.mjs']);
  await git(['-C', root, 'commit', '-qm', 'main conflict edit']);

  const conflict = await capture(() => sliceCommand('sync', ['C1'], { root, strategy: 'rebase', yes: true, json: true }));
  assert.notEqual(conflict.code, 0);
  assert.match(conflict.stderr, /src\/app\.mjs/);
  assert.match(conflict.stderr, /aborted/i);

  // Worktree must be left completely clean (no rebase-merge state or conflict markers).
  const status = await git(['-C', worktree, 'status', '--porcelain']);
  assert.equal(status.stdout.trim(), '');
  assert.equal(await readFile(join(worktree, 'src', 'app.mjs'), 'utf8'), 'export const app = "slice";\n');
});

test('PS12: slice verify detects missing test evidence and non-dispatchable commands, then passes when proved', async () => {
  // 1. Non-dispatchable CLI command + missing ledger evidence.
  const badRoot = await setupPlanRepo({
    sectionBody: 'Uses `simt slice bogus`.\n\n**Acceptance.** Run `node --test test/app.test.mjs` and `simt slice bogus`.',
  });
  await capture(() => sliceCommand('start', ['C1'], { root: badRoot, yes: true, index: false }));

  const vBad = await capture(() => sliceCommand('verify', ['C1'], { root: badRoot, json: true }));
  assert.notEqual(vBad.code, 0);
  const badJson = JSON.parse(vBad.stdout);
  assert.equal(badJson.verified, false);
  assert.ok(badJson.unverified.some((u) => u.kind === 'cli-command' && u.item.includes('slice bogus')));
  assert.ok(badJson.unverified.some((u) => u.kind === 'test-command' && u.item.includes('test/app.test.mjs')));

  // 2. Valid CLI command, missing test evidence initially, then proved after ledger run.
  const goodRoot = await setupPlanRepo({
    sectionBody: 'Uses `simt slice verify`.\n\n**Acceptance.** Run `node --test test/app.test.mjs` and `simt slice verify`.',
  });
  await capture(() => sliceCommand('start', ['C1'], { root: goodRoot, yes: true, index: false }));

  const vMissing = await capture(() => sliceCommand('verify', ['C1'], { root: goodRoot, json: true }));
  assert.notEqual(vMissing.code, 0);
  const missingJson = JSON.parse(vMissing.stdout);
  assert.equal(missingJson.verified, false);
  assert.ok(missingJson.proved.some((p) => p.kind === 'cli-command'));
  assert.ok(missingJson.unverified.some((u) => u.kind === 'test-command'));

  const worktree = join(goodRoot, '.simt', 'local', 'worktrees', 'c1');
  await recordRun(worktree, {
    cmd: 'node --test test/app.test.mjs',
    exit: 0,
    ms: 15,
    output: '1 pass, 0 fail',
    kind: 'test',
    subject: worktree,
  });

  const vGood = await capture(() => sliceCommand('verify', ['C1'], { root: goodRoot, json: true }));
  assert.equal(vGood.code, 0, vGood.stderr);
  const goodJson = JSON.parse(vGood.stdout);
  assert.equal(goodJson.verified, true);
  assert.equal(goodJson.unverified.length, 0);
  assert.ok(goodJson.proved.some((p) => p.kind === 'test-command'));
  assert.ok(goodJson.proved.some((p) => p.kind === 'cli-command'));
});
