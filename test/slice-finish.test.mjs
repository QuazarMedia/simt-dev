// PS09: hardened `slice finish` (-z status, unstaged guard, committed-diff gates,
// ADR-230 commit messages, landing strategies, review handoff, cleanup).

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

import { sliceCommand } from '../src/commands/slice.mjs';
import { reindex } from '../src/index/store.mjs';
import { BIN_ENV, MANIFEST_FILE } from '../src/name.mjs';
import { EXIT } from '../src/output/index.mjs';
import { capture, git, tempDir } from './fixture.mjs';

async function setupPlanRepo({ docName = '0001-demo.md', manifestExtra = {}, rows = null } = {}) {
  const root = await tempDir('slice-finish-');
  const manifest = {
    id: 'r',
    stack: [],
    surfaces: ['cursor'],
    gates: { preCommit: [], prePush: [] },
    ...manifestExtra,
  };
  await writeFile(join(root, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
  await mkdir(join(root, '.simt', 'docs', 'plans'), { recursive: true });
  const tableRows = rows ?? [
    '| S1 | First feature slice | S | W0 | core | alice | — | Queued | — |',
    '| S2 | Second feature slice | S | W0 | core | none | — | Queued | — |',
  ];
  await writeFile(
    join(root, '.simt', 'docs', 'plans', docName),
    [
      '# 0001 Demo Plan',
      '',
      '| ID | Title | Tier | Wave | Lane | Reviewer | Depends | State | Evidence |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      ...tableRows,
      '',
      '## S1: First feature slice',
      'Why: fix the parser path handling per ADR-230.',
      '',
      '**Acceptance.** parser handles spaces cleanly.',
      '',
      '## S2: Second feature slice',
      'Deliver second feature cleanly.',
    ].join('\n'),
  );
  await writeFile(join(root, 'a.mjs'), 'export const a = 1;\n');
  await writeFile(join(root, 'b.mjs'), 'export const b = 1;\n');
  await git(['init', '-q', root]);
  await git(['-C', root, 'config', 'user.email', 'tests@simt.invalid']);
  await git(['-C', root, 'config', 'user.name', 'simt finish tests']);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'initial']);
  await reindex(root);
  return root;
}

test('PS09: handles space-named tracker docs via -z status and guards unstaged edits on staged commits', async () => {
  const root = await setupPlanRepo({ docName: '0001 space plan.md' });
  const started = await capture(() => sliceCommand('start', ['S1'], { root, yes: true, session: 's1' }));
  assert.equal(started.code, 0, started.stderr);

  const wt = join(root, '.simt', 'local', 'worktrees', 's1');
  await writeFile(join(wt, 'a.mjs'), 'export const a = 2;\n');
  await git(['-C', wt, 'add', 'a.mjs']);
  await writeFile(join(wt, 'b.mjs'), 'export const b = 2;\n');

  const refused = await capture(() => sliceCommand('finish', ['S1'], { root, yes: true, session: 's1' }));
  assert.equal(refused.code, EXIT.USAGE);
  assert.match(refused.stderr, /has unstaged changes \(b\.mjs\)/);

  // Stage b.mjs as well so the tree is consistent; space-named tracker row must NOT trigger mainDirty.
  await git(['-C', wt, 'add', 'b.mjs']);
  const finished = await capture(() => sliceCommand('finish', ['S1'], { root, yes: true, test: 'npm test', session: 's1' }));
  assert.equal(finished.code, 0, finished.stderr);
  assert.equal((await readFile(join(root, 'a.mjs'), 'utf8')).trim(), 'export const a = 2;');
});

test('PS09: committed-diff gates run against branch diff when slice work is already committed', async () => {
  const root = await setupPlanRepo({
    manifestExtra: {
      gates: { preCommit: ['secret-scan'], prePush: [] },
    },
  });
  const started = await capture(() => sliceCommand('start', ['S1'], { root, yes: true }));
  assert.equal(started.code, 0, started.stderr);

  const wt = join(root, '.simt', 'local', 'worktrees', 's1');
  const fakeToken = ['ghp_', '1234567890abcdef', '1234567890abcdef1234'].join('');
  await writeFile(join(wt, 'a.mjs'), `export const secret = "${fakeToken}";\n`);
  await git(['-C', wt, 'add', 'a.mjs']);
  await git(['-C', wt, 'commit', '-qm', 'feat(s1): committed change']);

  const blocked = await capture(() => sliceCommand('finish', ['S1'], { root, yes: true, json: true }));
  assert.equal(blocked.code, EXIT.FAIL);
  const payload = JSON.parse(blocked.stdout);
  assert.equal(payload.ok, false);
  assert.match(payload.error, /secret-scan/);
});

test('PS09: writes ADR-230 commit messages and honors --message override', async () => {
  const root = await setupPlanRepo();
  const s1 = await capture(() => sliceCommand('start', ['S1'], { root, yes: true }));
  assert.equal(s1.code, 0, s1.stderr);
  const wt1 = join(root, '.simt', 'local', 'worktrees', 's1');
  await writeFile(join(wt1, 'a.mjs'), 'export const a = 10;\n');
  await git(['-C', wt1, 'add', 'a.mjs']);

  const fin1 = await capture(() =>
    sliceCommand('finish', ['S1'], { root, yes: true, test: 'node --test test/a.test.mjs', strategy: 'ff-only' }),
  );
  assert.equal(fin1.code, 0, fin1.stderr);
  const body1 = String((await git(['-C', root, 'log', '-1', '--format=%B', 'HEAD~1'])).stdout);
  assert.match(body1, /^feat\(s1\): First feature slice/m);
  assert.match(body1, /^What: /m);
  assert.match(body1, /^Why: /m);
  assert.match(body1, /^Evidence: node --test test\/a\.test\.mjs/m);
  assert.match(body1, /^Refs: S1, ADR-230, 0001-demo/m);
  assert.match(body1, /^Co-Authored-By: SIMT Dev <dev@simt\.app>/m);

  // --message override
  const s2 = await capture(() => sliceCommand('start', ['S2'], { root, yes: true }));
  assert.equal(s2.code, 0, s2.stderr);
  const wt2 = join(root, '.simt', 'local', 'worktrees', 's2');
  await writeFile(join(wt2, 'b.mjs'), 'export const b = 20;\n');
  await git(['-C', wt2, 'add', 'b.mjs']);
  const fin2 = await capture(() =>
    sliceCommand('finish', ['S2'], { root, yes: true, message: 'fix(s2): custom override message', strategy: 'ff-only' }),
  );
  assert.equal(fin2.code, 0, fin2.stderr);
  const body2 = String((await git(['-C', root, 'log', '-1', '--format=%B', 'HEAD~1'])).stdout);
  assert.match(body2, /^fix\(s2\): custom override message/);
  assert.match(body2, /Co-Authored-By: SIMT Dev/);
});

test('PS09: supports squash, ff-only (including divergence refusal), branch strategy, review handoff, and cleanup', async () => {
  const root = await setupPlanRepo({
    manifestExtra: {
      plans: {
        slice: {
          reviewGate: true,
          cleanupBrief: true,
        },
      },
    },
  });

  // 1. Dry-run preserves flags in apply hint.
  const dry = await capture(() =>
    sliceCommand('finish', ['S1'], {
      root,
      doc: '0001-demo.md',
      strategy: 'squash',
      type: 'fix',
      review: true,
      test: 'npm test',
    }),
  );
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /--doc "0001-demo\.md"/);
  assert.match(dry.stdout, /--strategy squash/);
  assert.match(dry.stdout, /--type fix/);
  assert.match(dry.stdout, /--review/);

  // 2. Branch strategy with reviewGate auto-handoff (S1 has reviewer 'alice') keeps branch/worktree and sets To review.
  const s1 = await capture(() => sliceCommand('start', ['S1'], { root, yes: true, session: 's1' }));
  assert.equal(s1.code, 0, s1.stderr);
  const wt1 = join(root, '.simt', 'local', 'worktrees', 's1');
  await writeFile(join(wt1, 'a.mjs'), 'export const a = 30;\n');
  await git(['-C', wt1, 'add', 'a.mjs']);
  const branchRes = await capture(() =>
    sliceCommand('finish', ['S1'], { root, yes: true, strategy: 'branch', json: true, session: 's1' }),
  );
  assert.equal(branchRes.code, 0, branchRes.stderr);
  const branchJson = JSON.parse(branchRes.stdout);
  assert.equal(branchJson.land.strategy, 'branch');
  assert.equal(branchJson.land.merge, null);
  assert.equal(branchJson.land.worktree, 'kept');
  assert.equal(branchJson.row.to, 'To review');
  assert.equal(branchJson.review.reviewer, 'alice');
  assert.match(branchJson.review.acceptance ?? '', /parser handles spaces cleanly/);
  assert.equal(existsSync(wt1), true);
  // Commit the row edit on main before proceeding to squash test.
  await git(['-C', root, 'add', '.simt/docs/plans/0001-demo.md']);
  await git(['-C', root, 'commit', '-qm', 'chore: record S1 To review']);

  // 3. Squash strategy on S2 (multiple commits squashed into 1) + cleanupBrief removes brief.
  const s2 = await capture(() => sliceCommand('start', ['S2'], { root, yes: true }));
  assert.equal(s2.code, 0, s2.stderr);
  const wt2 = join(root, '.simt', 'local', 'worktrees', 's2');
  await writeFile(join(wt2, 'b.mjs'), 'export const b = 2;\n');
  await git(['-C', wt2, 'add', 'b.mjs']);
  await git(['-C', wt2, 'commit', '-qm', 'feat(s2): step 1']);
  await writeFile(join(wt2, 'b.mjs'), 'export const b = 3;\n');
  await git(['-C', wt2, 'add', 'b.mjs']);
  await git(['-C', wt2, 'commit', '-qm', 'feat(s2): step 2']);

  const squashRes = await capture(() =>
    sliceCommand('finish', ['S2'], { root, yes: true, strategy: 'squash', json: true }),
  );
  assert.equal(squashRes.code, 0, squashRes.stderr);
  const squashJson = JSON.parse(squashRes.stdout);
  assert.equal(squashJson.land.strategy, 'squash');
  assert.equal(squashJson.land.worktree, 'removed');
  assert.equal(squashJson.land.branch, 'deleted');
  assert.equal((await readFile(join(root, 'b.mjs'), 'utf8')).trim(), 'export const b = 3;');
  assert.equal(existsSync(join(root, '.simt', 'local', 'briefs', 's2.md')), false, 'cleanupBrief did not remove brief');
  const parents = String((await git(['-C', root, 'log', '-1', '--format=%P'])).stdout).trim().split(' ');
  assert.equal(parents.length, 1, 'squash commit should have 1 parent');

  // 4. Prompt slice finish removes its record file and brief when cleanupBrief is true.
  const ps = await capture(() => sliceCommand('start', ['quick fix'], { root, dashdash: true, yes: true }));
  assert.equal(ps.code, 0, ps.stderr);
  const pWt = join(root, '.simt', 'local', 'worktrees', 'quick-fix');
  await writeFile(join(pWt, 'a.mjs'), 'export const a = 99;\n');
  await git(['-C', pWt, 'add', 'a.mjs']);
  const pFin = await capture(() => sliceCommand('finish', ['quick-fix'], { root, yes: true }));
  assert.equal(pFin.code, 0, pFin.stderr);
  assert.equal(existsSync(join(root, '.simt', 'local', 'slices', 'quick-fix.json')), false, 'prompt record was not cleaned up');
  assert.equal(existsSync(join(root, '.simt', 'local', 'briefs', 'quick-fix.md')), false, 'prompt brief was not cleaned up');

  // 5. ff-only refuses cleanly when main has diverged.
  const div = await capture(() => sliceCommand('start', ['diverge check'], { root, dashdash: true, yes: true }));
  assert.equal(div.code, 0, div.stderr);
  const dWt = join(root, '.simt', 'local', 'worktrees', 'diverge-check');
  await writeFile(join(dWt, 'a.mjs'), 'export const a = 100;\n');
  await git(['-C', dWt, 'add', 'a.mjs']);
  await writeFile(join(root, 'main-only.txt'), 'diverged\n');
  await git(['-C', root, 'add', 'main-only.txt']);
  await git(['-C', root, 'commit', '-qm', 'diverge main']);
  const ffRefused = await capture(() =>
    sliceCommand('finish', ['diverge-check'], { root, yes: true, strategy: 'ff-only' }),
  );
  assert.equal(ffRefused.code, EXIT.FAIL);
  assert.match(ffRefused.stderr, /landing into .* \(ff-only\) failed/);
});

test('GH05: slice finish with installed pre-commit hook runs each gate once instead of twice', async () => {
  const { hooksCommand } = await import('../src/commands/hooks.mjs');
  const root = await setupPlanRepo({
    manifestExtra: {
      gates: {
        preCommit: ['lint'],
        prePush: [],
        commands: { lint: 'node count.mjs' },
      },
    },
  });
  const outsideLog = join(root, '.simt', 'local', 'gh05-count.log');
  await writeFile(
    join(root, 'count.mjs'),
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(outsideLog)}, process.cwd() + '\\n');\n`,
  );
  await git(['-C', root, 'add', 'count.mjs']);
  await git(['-C', root, 'commit', '-qm', 'chore: add count helper']);
  assert.equal(await hooksCommand('install', [], { root, yes: true }), 0);

  const started = await capture(() => sliceCommand('start', ['S1'], { root, yes: true }));
  assert.equal(started.code, 0, started.stderr);

  const wt = join(root, '.simt', 'local', 'worktrees', 's1');
  await writeFile(join(wt, 'a.mjs'), 'export const a = 42;\n');
  await git(['-C', wt, 'add', 'a.mjs']);

  const prevBin = process.env[BIN_ENV];
  process.env[BIN_ENV] = resolve('bin/simt.mjs');
  try {
    const finished = await capture(() => sliceCommand('finish', ['S1'], { root, yes: true }));
    assert.equal(finished.code, 0, finished.stderr);
  } finally {
    if (prevBin === undefined) delete process.env[BIN_ENV];
    else process.env[BIN_ENV] = prevBin;
  }
  const lines = (await readFile(outsideLog, 'utf8')).trim().split('\n');
  const worktreeRuns = lines.filter((l) => l.endsWith('/s1') || l.endsWith('\\s1'));
  assert.equal(worktreeRuns.length, 1, `expected lint to run once in worktree across slice finish + git commit, got ${lines.join(', ')}`);
});

test('slice finish surfaces synthetic gate failures instead of crashing when cachedResult has no match', async () => {
  // 1. Version pin mismatch: prepareDeclaration returns { name: 'version', status: 'failed' }
  //    instead of running declared gates; slice finish must report the mismatch, not throw TypeError.
  const mismatchRoot = await setupPlanRepo({
    manifestExtra: {
      gates: {
        preCommit: ['custom'],
        prePush: [],
        commands: { custom: 'node -e "process.exit(0)"' },
      },
      projection: { version: '99.99.99' },
    },
  });
  const s1 = await capture(() => sliceCommand('start', ['S1'], { root: mismatchRoot, yes: true }));
  assert.equal(s1.code, 0, s1.stderr);
  const wt1 = join(mismatchRoot, '.simt', 'local', 'worktrees', 's1');
  await writeFile(join(wt1, 'a.mjs'), 'export const a = 7;\n');
  await git(['-C', wt1, 'add', 'a.mjs']);

  const mismatchRes = await capture(() => sliceCommand('finish', ['S1'], { root: mismatchRoot, yes: true, json: true }));
  assert.equal(mismatchRes.code, EXIT.FAIL);
  const mismatchPayload = JSON.parse(mismatchRes.stdout);
  assert.equal(mismatchPayload.ok, false);
  assert.match(mismatchPayload.error, /pre-commit gates failed: version/);
  assert.match(mismatchPayload.gates[0].detail, /version mismatch/);

  // 2. Unknown SIMT_GATE_PROFILE: prepareDeclaration returns { name: 'profile', status: 'failed' }.
  const profileRoot = await setupPlanRepo({
    manifestExtra: {
      gates: {
        preCommit: ['custom'],
        prePush: [],
        commands: { custom: 'node -e "process.exit(0)"' },
      },
    },
  });
  const s2 = await capture(() => sliceCommand('start', ['S1'], { root: profileRoot, yes: true }));
  assert.equal(s2.code, 0, s2.stderr);
  const wt2 = join(profileRoot, '.simt', 'local', 'worktrees', 's1');
  await writeFile(join(wt2, 'a.mjs'), 'export const a = 8;\n');
  await git(['-C', wt2, 'add', 'a.mjs']);

  const prevProfile = process.env.SIMT_GATE_PROFILE;
  process.env.SIMT_GATE_PROFILE = 'missing-profile';
  try {
    const profileRes = await capture(() => sliceCommand('finish', ['S1'], { root: profileRoot, yes: true, json: true }));
    assert.equal(profileRes.code, EXIT.FAIL);
    const profilePayload = JSON.parse(profileRes.stdout);
    assert.equal(profilePayload.ok, false);
    assert.match(profilePayload.error, /pre-commit gates failed: profile/);
    assert.match(profilePayload.gates[0].detail, /unknown gate profile "missing-profile"/);
  } finally {
    if (prevProfile === undefined) delete process.env.SIMT_GATE_PROFILE;
    else process.env.SIMT_GATE_PROFILE = prevProfile;
  }
});
