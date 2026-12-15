// LH06 (plan 0024, ADR-336): `hooks run <lifecycle-event>` rebuilds an event's context from
// the repository's records and runs what is declared, and `hooks status` lists the events.

import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { hooksCommand } from '../src/commands/hooks.mjs';
import { sliceCommand } from '../src/commands/slice.mjs';
import { completionsCommand } from '../src/commands/completions.mjs';
import { COMMANDS } from '../src/commands/index.mjs';
import { reindex } from '../src/index/store.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';
import { EXIT } from '../src/output/index.mjs';
import { capture, git, tempDir } from './fixture.mjs';

const HOOK_SCRIPT = `import { readFileSync, writeFileSync } from 'node:fs';
const [label, mode, ...args] = process.argv.slice(2);
const context = JSON.parse(readFileSync(process.env.SIMT_HOOK_CONTEXT, 'utf8'));
writeFileSync(label + '.json', JSON.stringify({ args, cwd: process.cwd(), fields: context.fields }));
process.exit(mode === 'fail' ? 3 : 0);
`;

const PLAN = join('.simt', 'docs', 'plans', '0001-demo.md');

async function repoWith(gates = {}, commands = {}) {
  const root = await tempDir('hooks-lifecycle-cli-');
  const manifest = { id: 'fixture', stack: [], surfaces: ['cursor'], gates: { preCommit: [], prePush: [], commands, ...gates } };
  await writeFile(join(root, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts', 'hook.mjs'), HOOK_SCRIPT);
  await mkdir(join(root, '.simt', 'docs', 'plans'), { recursive: true });
  await writeFile(
    join(root, PLAN),
    [
      '# 0001 Demo Plan',
      '',
      '| ID | Title | Tier | Wave | Lane | Reviewer | Depends | State | Evidence |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| S1 | First feature slice | S | W0 | core | none | — | Queued | — |',
      '',
      '## S1: First feature slice',
      'Deliver the first feature.',
    ].join('\n'),
  );
  await writeFile(join(root, 'a.mjs'), 'export const a = 1;\n');
  await git(['init', '-q', root]);
  await git(['-C', root, 'config', 'user.email', 'tests@simt.invalid']);
  await git(['-C', root, 'config', 'user.name', 'simt lifecycle tests']);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'initial']);
  await reindex(root);
  return root;
}

const hook = (label, mode, arg) => ({ [`hook-${label}`]: `node scripts/hook.mjs ${label} ${mode} ${arg}` });
const worktreeOf = (root) => join(root, '.simt', 'local', 'worktrees', 's1');
const marker = async (dir, label) => JSON.parse(await readFile(join(dir, `${label}.json`), 'utf8'));
const run = (root, args, flags = {}) => capture(() => hooksCommand('run', args, { root, ...flags }));

test('hooks run post-slice-start --slice reruns the hook in the worktree', async () => {
  const root = await repoWith({ postSliceStart: ['hook-start'] }, hook('start', 'mark', '{slice.worktree}'));
  const started = await capture(() => sliceCommand('start', ['S1'], { root, yes: true }));
  assert.equal(started.code, 0, started.stderr);
  const wt = worktreeOf(root);
  await writeFile(join(wt, 'start.json'), '{}');

  const result = await run(root, ['post-slice-start'], { slice: 'S1' });
  assert.equal(result.code, 0, result.stderr);
  const seen = await marker(wt, 'start');
  assert.equal(realpathSync(seen.cwd), realpathSync(wt));
  assert.deepEqual(seen.args, [wt]);
  assert.equal(seen.fields['slice.id'], 'S1');
  assert.equal(seen.fields['slice.branch'], 'slice/s1');
  assert.equal(seen.fields['slice.from'], null);
  assert.equal(seen.fields['slice.doc'], '.simt/docs/plans/0001-demo.md');
});

test('an event with nothing declared says so and exits 0', async () => {
  const root = await repoWith();
  const text = await run(root, ['post-slice-start'], { slice: 'S1' });
  assert.equal(text.code, 0);
  assert.match(text.stdout, /nothing declared for post-slice-start/);

  const json = await run(root, ['post-plan-new'], { plan: PLAN, json: true });
  assert.equal(json.code, 0);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.ran, false);
  assert.equal(payload.event, 'post-plan-new');
});

test('a pre event refused by hand exits 1 and changes nothing', async () => {
  const root = await repoWith({ preSliceStart: ['hook-pre'] }, hook('pre', 'fail', ''));
  const before = await readFile(join(root, PLAN), 'utf8');
  const result = await run(root, ['pre-slice-start'], { slice: 'S1' });
  assert.equal(result.code, EXIT.FAIL);
  assert.match(result.stderr, /pre-slice-start hook refused the action/);
  assert.equal(await readFile(join(root, PLAN), 'utf8'), before);
  assert.equal((await git(['-C', root, 'worktree', 'list'])).stdout.trim().split('\n').length, 1);

  const json = await run(root, ['pre-slice-start'], { slice: 'S1', json: true });
  assert.equal(json.code, EXIT.FAIL);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.hooks.proceed, false);
  assert.deepEqual(payload.selector, { slice: 'S1' });
});

test('a post event whose hook fails exits 1', async () => {
  const root = await repoWith({ postSliceStart: ['hook-post'] }, hook('post', 'fail', ''));
  const result = await run(root, ['post-slice-start'], { slice: 'S1' });
  assert.equal(result.code, EXIT.FAIL);
  assert.match(result.stderr, /hooks run post-slice-start --slice S1/);
});

test('a missing or wrong selector is a usage error naming the flag', async () => {
  const root = await repoWith({ postSliceStart: ['hook-x'] }, hook('x', 'mark', ''));
  const missing = await run(root, ['post-slice-start']);
  assert.equal(missing.code, EXIT.USAGE);
  assert.match(missing.stderr, /needs --slice/);

  const wrong = await run(root, ['post-slice-start'], { plan: PLAN });
  assert.equal(wrong.code, EXIT.USAGE);
  assert.match(wrong.stderr, /takes --slice, not --plan/);

  const plan = await run(root, ['post-plan-archive'], { slice: 'S1' });
  assert.equal(plan.code, EXIT.USAGE);
  assert.match(plan.stderr, /needs --plan|takes --plan/);
});

test('post-plan-archive --plan <archived path> fills plan.to and the original path', async () => {
  const root = await repoWith({ postPlanArchive: ['hook-arch'] }, hook('arch', 'mark', '{plan.to}'));
  const archived = join('.simt', 'docs', 'plans', 'archive', '0001-demo.md');
  await mkdir(join(root, '.simt', 'docs', 'plans', 'archive'), { recursive: true });
  await rename(join(root, PLAN), join(root, archived));

  const result = await run(root, ['post-plan-archive'], { plan: archived });
  assert.equal(result.code, 0, result.stderr);
  const seen = await marker(root, 'arch');
  assert.deepEqual(seen.args, ['.simt/docs/plans/archive/0001-demo.md']);
  assert.equal(seen.fields['plan.to'], '.simt/docs/plans/archive/0001-demo.md');
  assert.equal(seen.fields['plan.path'], '.simt/docs/plans/0001-demo.md');
  assert.equal(seen.fields['plan.rows'], null);
});

test('hooks status --json lists all 14 lifecycle events and flags a name that does not resolve', async () => {
  const root = await repoWith({ postSliceStart: ['hook-ok', 'nope'] }, hook('ok', 'mark', ''));
  const result = await capture(() => hooksCommand('status', [], { root, json: true }));
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.lifecycle.length, 14);
  const start = payload.lifecycle.find((e) => e.event === 'post-slice-start');
  assert.deepEqual(start.names, ['hook-ok', 'nope']);
  assert.equal(start.key, 'postSliceStart');
  assert.equal(start.problems.length, 1);
  assert.match(start.problems[0], /"nope"/);
  assert.deepEqual(payload.lifecycle.find((e) => e.event === 'pre-plan-new').problems, []);

  const text = await capture(() => hooksCommand('status', [], { root }));
  assert.match(text.stdout, /post-slice-start\s+hook-ok, nope\s+UNRESOLVED/);
  assert.match(text.stdout, /1 of 14 events declared/);
});

test('the completion scripts offer the lifecycle events after hooks run', async () => {
  for (const shell of ['bash', 'zsh', 'fish']) {
    const result = await capture(() => completionsCommand([shell], {}, COMMANDS));
    assert.match(result.stdout, /post-slice-start/, shell);
    assert.match(result.stdout, /pre-push/, shell);
  }
});
