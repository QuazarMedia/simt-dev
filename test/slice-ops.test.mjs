// PS10: hardened `slice abandon` and operational commands (`slice status`, `slice block`, `slice gc`).

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { sliceCommand } from '../src/commands/slice.mjs';
import { reindex } from '../src/index/store.mjs';
import { writeLeases } from '../src/lease.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';
import { EXIT } from '../src/output/index.mjs';
import { readEvents } from '../src/state/events.mjs';
import { capture, git, tempDir } from './fixture.mjs';

async function setupRepo() {
  const root = await tempDir('slice-ops-');
  await writeFile(
    join(root, MANIFEST_FILE),
    JSON.stringify({ id: 'r', stack: [], surfaces: ['cursor'], gates: { preCommit: [], prePush: [] } }),
  );
  await mkdir(join(root, '.simt', 'docs', 'plans'), { recursive: true });
  await writeFile(
    join(root, '.simt', 'docs', 'plans', '0001-ops.md'),
    [
      '# 0001 Ops Plan',
      '',
      '| ID | Title | Tier | Wave | Lane | Reviewer | Depends | State | Evidence |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| S1 | Active slice | S | W0 | core | none | — | Queued | — |',
      '| S2 | Completed slice | S | W0 | core | none | — | Complete | abcdef1 |',
      '| S3 | Third slice | S | W0 | core | none | — | Queued | — |',
      '',
      '## S1: Active slice',
      'First slice.',
      '',
      '## S2: Completed slice',
      'Already complete.',
      '',
      '## S3: Third slice',
      'Third slice.',
    ].join('\n'),
  );
  await writeFile(join(root, 'a.mjs'), 'export const a = 1;\n');
  await git(['init', '-q', root]);
  await git(['-C', root, 'config', 'user.email', 'tests@simt.invalid']);
  await git(['-C', root, 'config', 'user.name', 'simt ops tests']);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'initial']);
  await reindex(root);
  return root;
}

test('PS10: abandon refuses Complete slices without --force, refuses unmerged work without --force, and handles symlinked cwd', async () => {
  const root = await setupRepo();

  // Complete slice S2 refuses abandon without --force.
  const completeRefused = await capture(() => sliceCommand('abandon', ['S2'], { root, yes: true }));
  assert.equal(completeRefused.code, EXIT.USAGE);
  assert.match(completeRefused.stderr, /already complete.*--force/i);

  // Start S1 as session 'crashed-session' and commit unmerged work.
  const started = await capture(() => sliceCommand('start', ['S1'], { root, yes: true, session: 'crashed-session' }));
  assert.equal(started.code, 0, started.stderr);
  const wt = join(root, '.simt', 'local', 'worktrees', 's1');
  await writeFile(join(wt, 'a.mjs'), 'export const a = 2;\n');
  await git(['-C', wt, 'add', 'a.mjs']);
  await git(['-C', wt, 'commit', '-qm', 'unmerged commit']);

  // Symlinked path inside worktree refuses abandon.
  const linkDir = await tempDir('slice-link-');
  const linkPath = join(linkDir, 'wt-link');
  await symlink(wt, linkPath);
  const insideRefused = await capture(() => sliceCommand('abandon', ['S1'], { root: linkPath, yes: true, force: true }));
  assert.equal(insideRefused.code, EXIT.USAGE);
  assert.match(insideRefused.stderr, /cannot abandon S1 from inside its worktree/);

  // Dry-run reports unmerged commit and requiresForce.
  const dry = await capture(() => sliceCommand('abandon', ['S1'], { root, json: true }));
  assert.equal(dry.code, 0, dry.stderr);
  const dryJson = JSON.parse(dry.stdout);
  assert.equal(dryJson.unmergedCommits, 1);
  assert.equal(dryJson.requiresForce, true);

  // Apply without --force refuses.
  const unmergedRefused = await capture(() => sliceCommand('abandon', ['S1'], { root, yes: true }));
  assert.equal(unmergedRefused.code, EXIT.USAGE);
  assert.match(unmergedRefused.stderr, /1 unmerged commit/);

  // Force abandon without --session clears crashed-session lease, removes brief and resets row.
  const forced = await capture(() => sliceCommand('abandon', ['S1'], { root, yes: true, force: true }));
  assert.equal(forced.code, 0, forced.stderr);
  assert.equal(existsSync(join(root, '.simt', 'local', 'briefs', 's1.md')), false, 'brief was not deleted');
  const leases = JSON.parse(await readFile(join(root, '.simt', 'local', 'leases.json'), 'utf8'));
  assert.equal(leases.leases.some((l) => l.slice === 'S1'), false, 'stale lease was not released');
  const planText = await readFile(join(root, '.simt', 'docs', 'plans', '0001-ops.md'), 'utf8');
  assert.match(planText.split('\n').find((l) => l.startsWith('| S1 |')) ?? '', /\| Queued \|/);
});

test('PS10: abandon leaves tracker row untouched if worktree removal fails', async () => {
  const root = await setupRepo();
  const started = await capture(() => sliceCommand('start', ['S1'], { root, yes: true }));
  assert.equal(started.code, 0, started.stderr);

  const worktreesDir = join(root, '.simt', 'local', 'worktrees');
  await chmod(worktreesDir, 0o555);
  try {
    const failed = await capture(() => sliceCommand('abandon', ['S1'], { root, yes: true }));
    assert.equal(failed.code, EXIT.FAIL);
    assert.match(failed.stderr, /tracker row left untouched/);
    const planText = await readFile(join(root, '.simt', 'docs', 'plans', '0001-ops.md'), 'utf8');
    assert.match(planText.split('\n').find((l) => l.startsWith('| S1 |')) ?? '', /\| In progress \|/);
  } finally {
    await chmod(worktreesDir, 0o755);
  }
});

test('PS10: slice status detects anomalies, slice block transitions with reason, and slice gc prunes safely', async () => {
  const root = await setupRepo();

  // Start S1, then create an orphaned clean worktree for 'orphan-clean', an orphaned dirty worktree for 'orphan-dirty',
  // a dangling brief, and an expired lease.
  const s1 = await capture(() => sliceCommand('start', ['S1'], { root, yes: true, session: 'active-sess' }));
  assert.equal(s1.code, 0, s1.stderr);

  const wtClean = join(root, '.simt', 'local', 'worktrees', 'orphan-clean');
  await git(['-C', root, 'worktree', 'add', '-b', 'slice/orphan-clean', wtClean]);

  const wtDirty = join(root, '.simt', 'local', 'worktrees', 'orphan-dirty');
  await git(['-C', root, 'worktree', 'add', '-b', 'slice/orphan-dirty', wtDirty]);
  await writeFile(join(wtDirty, 'a.mjs'), 'export const a = 999;\n');

  await writeFile(join(root, '.simt', 'local', 'briefs', 'dangling.md'), '# dangling brief\n');
  await writeFile(
    join(root, '.simt', 'local', 'slices', 'stale-rec.json'),
    JSON.stringify({ id: 'stale-rec', kind: 'prompt', title: 'stale' }),
  );
  await writeLeases(root, [
    {
      resource: { kind: 'dir', id: '.simt/local/worktrees/s1' },
      holder: { session: 'active-sess', harness: null },
      fence: 1,
      acquiredAt: Date.now() - 10_000,
      expiresAt: Date.now() + 60_000,
      kind: 'slice',
      slice: 'S1',
    },
    {
      resource: { kind: 'dir', id: '.simt/local/worktrees/expired-one' },
      holder: { session: 'old-sess', harness: null },
      fence: 1,
      acquiredAt: Date.now() - 100_000,
      expiresAt: Date.now() - 1_000,
      kind: 'slice',
      slice: 'expired-one',
    },
  ]);

  const statusRes = await capture(() => sliceCommand('status', [], { root, json: true }));
  assert.equal(statusRes.code, 0, statusRes.stderr);
  const statusJson = JSON.parse(statusRes.stdout);
  const anomalyKinds = statusJson.anomalies.map((a) => a.kind);
  assert.ok(anomalyKinds.includes('orphaned-worktree'));
  assert.ok(anomalyKinds.includes('dangling-brief'));
  assert.ok(anomalyKinds.includes('expired-lease'));

  // slice block transitions S1 to Blocked with reason, releases lease when --force, and emits event.
  const blockRes = await capture(() =>
    sliceCommand('block', ['S1'], { root, reason: 'waiting on schema fix', force: true, yes: true, json: true }),
  );
  assert.equal(blockRes.code, 0, blockRes.stderr);
  const blockJson = JSON.parse(blockRes.stdout);
  assert.equal(blockJson.state.to, 'Blocked');
  assert.equal(blockJson.leaseReleased, true);
  const { events } = await readEvents(root);
  assert.ok(events.some((e) => e.kind === 'slice.transitioned' && e.data.action === 'slice.block'));

  // slice gc removes clean orphan, dangling brief, stale record, expired lease, and preserves dirty orphan + active S1.
  const gcDry = await capture(() => sliceCommand('gc', [], { root, json: true }));
  assert.equal(gcDry.code, 0, gcDry.stderr);
  const gcDryJson = JSON.parse(gcDry.stdout);
  assert.equal(gcDryJson.orphanedWorktrees.length, 1);
  assert.equal(gcDryJson.skippedWorktrees.length, 1);

  const gcRun = await capture(() => sliceCommand('gc', [], { root, yes: true, json: true }));
  assert.equal(gcRun.code, 0, gcRun.stderr);
  assert.equal(existsSync(wtClean), false, 'clean orphaned worktree was not pruned');
  assert.equal(existsSync(wtDirty), true, 'dirty orphaned worktree was deleted!');
  assert.equal(existsSync(join(root, '.simt', 'local', 'worktrees', 's1')), true, 'blocked slice worktree was deleted');
  assert.equal(existsSync(join(root, '.simt', 'local', 'briefs', 'dangling.md')), false, 'dangling brief survived');
  assert.equal(existsSync(join(root, '.simt', 'local', 'slices', 'stale-rec.json')), false, 'stale record survived');
  const afterLeases = JSON.parse(await readFile(join(root, '.simt', 'local', 'leases.json'), 'utf8'));
  assert.equal(afterLeases.leases.some((l) => l.slice === 'expired-one'), false, 'expired lease survived');
  await rm(wtDirty, { recursive: true, force: true });
});

// Review 0007 CL14: a lease file that is not JSON read as "no leases", so `slice status` said
// `(none active)` and a leased slice looked unleased. The error is carried out of
// `collectSliceStatus`, printed, and named in the JSON document with the command that repairs it.
test('CL14: slice status names a lease file it cannot read instead of reporting none active', async () => {
  const root = await setupRepo();

  const healthy = await capture(() => sliceCommand('status', [], { root }));
  assert.equal(healthy.code, 0, healthy.stderr);
  assert.match(healthy.stdout, /slices {3}\(none active\)/);
  const healthyJson = JSON.parse((await capture(() => sliceCommand('status', [], { root, json: true }))).stdout);
  assert.equal('leaseError' in healthyJson, false, 'a readable lease file adds nothing to the document');

  await mkdir(join(root, '.simt', 'local'), { recursive: true });
  await writeFile(join(root, '.simt', 'local', 'leases.json'), '{ not json');

  const text = await capture(() => sliceCommand('status', [], { root }));
  assert.equal(text.code, 0, text.stderr);
  assert.doesNotMatch(text.stdout, /\(none active\)/);
  assert.match(text.stdout, /leases {3}\.simt\/local\/leases\.json is not valid JSON/);
  assert.match(text.stdout, /run: mv \.simt\/local\/leases\.json \.simt\/local\/leases\.json\.bad/);

  const json = JSON.parse((await capture(() => sliceCommand('status', [], { root, json: true }))).stdout);
  assert.equal(json.leaseError.file, '.simt/local/leases.json');
  assert.match(json.leaseError.detail, /^\.simt\/local\/leases\.json is not valid JSON/);
  assert.equal(json.remedy, 'run: mv .simt/local/leases.json .simt/local/leases.json.bad');
  assert.equal(json.ok, true, 'a report about a damaged file is still a report');
});
