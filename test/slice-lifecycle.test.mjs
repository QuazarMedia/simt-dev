// LH05 (plan 0024, ADR-336): `slice start`, `slice finish` and `slice abandon` raise their
// lifecycle events. The hooks here are real `node` processes in a staged repository, because
// what is under test is where they run, what they receive and what a refusal leaves behind.

import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { sliceCommand } from '../src/commands/slice.mjs';
import { reindex } from '../src/index/store.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';
import { EXIT } from '../src/output/index.mjs';
import { capture, git, tempDir } from './fixture.mjs';

const HOOK_SCRIPT = `import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const [label, mode, ...args] = process.argv.slice(2);
const context = JSON.parse(readFileSync(process.env.SIMT_HOOK_CONTEXT, 'utf8'));
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith('SIMT_HOOK_')));
writeFileSync(label + '.json', JSON.stringify({
  args,
  cwd: process.cwd(),
  fields: context.fields,
  env,
  worktreeExists: existsSync(context.fields['slice.worktree']),
}));
if (mode === 'stage') {
  writeFileSync('hooked.txt', 'hooked\\n');
  execFileSync('git', ['add', 'hooked.txt']);
}
process.exit(mode === 'fail' ? 3 : 0);
`;

const EVENT_KEYS = {
  'pre-start': 'preSliceStart',
  'post-start': 'postSliceStart',
  'pre-finish': 'preSliceFinish',
  'post-finish': 'postSliceFinish',
  'pre-abandon': 'preSliceAbandon',
  'post-abandon': 'postSliceAbandon',
};

/** `hooks` maps a label (`pre-start`, ...) to the mode its script runs in: mark, stage or fail. */
async function repoWith(hooks = {}) {
  const root = await tempDir('slice-lifecycle-');
  const gates = { preCommit: [], prePush: [], commands: {} };
  for (const [label, mode] of Object.entries(hooks)) {
    gates[EVENT_KEYS[label]] = [`hook-${label}`];
    gates.commands[`hook-${label}`] = `node scripts/hook.mjs ${label} ${mode} {slice.worktree}`;
  }
  await writeFile(join(root, MANIFEST_FILE), JSON.stringify({ id: 'fixture', stack: [], surfaces: ['cursor'], gates }, null, 2));
  await mkdir(join(root, 'scripts'), { recursive: true });
  await writeFile(join(root, 'scripts', 'hook.mjs'), HOOK_SCRIPT);
  await mkdir(join(root, '.simt', 'docs', 'plans'), { recursive: true });
  await writeFile(
    join(root, '.simt', 'docs', 'plans', '0001-demo.md'),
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

const worktreeOf = (root, id = 's1') => join(root, '.simt', 'local', 'worktrees', id);
const tracker = (root) => readFile(join(root, '.simt', 'docs', 'plans', '0001-demo.md'), 'utf8');
const marker = async (dir, label) => JSON.parse(await readFile(join(dir, `${label}.json`), 'utf8'));
const out = async (args) => String((await git(args)).stdout).trim();

async function startS1(root) {
  const started = await capture(() => sliceCommand('start', ['S1'], { root, yes: true }));
  assert.equal(started.code, 0, started.stderr);
  return worktreeOf(root);
}

test('post-slice-start runs in the new worktree and receives its path', async () => {
  const root = await repoWith({ 'post-start': 'mark' });
  const result = await capture(() => sliceCommand('start', ['S1'], { root, yes: true, json: true }));
  assert.equal(result.code, 0, result.stderr);

  const wt = worktreeOf(root);
  const seen = await marker(wt, 'post-start');
  assert.equal(realpathSync(seen.cwd), realpathSync(wt));
  assert.deepEqual(seen.args, [wt]);
  assert.equal(seen.fields['slice.worktree'], wt);
  assert.equal(seen.fields['slice.kind'], 'tracked');
  assert.equal(seen.fields['slice.doc'], '.simt/docs/plans/0001-demo.md');
  assert.equal(seen.fields['slice.lane'], 'core');
  assert.equal(seen.fields.repo, 'fixture');
  assert.equal(seen.env.SIMT_HOOK_SLICE_ID, 'S1');
  assert.equal(existsSync(join(root, 'post-start.json')), false, 'the hook must not run in the main checkout');

  const payload = JSON.parse(result.stdout);
  assert.equal(payload.hooks.post.event, 'post-slice-start');
  assert.equal(payload.hooks.post.ran, true);
  assert.equal(payload.hooks.pre.ran, false);
});

test('a refusing pre-slice-start leaves no worktree, branch, brief, record or row change', async () => {
  const root = await repoWith({ 'pre-start': 'fail' });
  const before = await tracker(root);
  const worktrees = await out(['-C', root, 'worktree', 'list']);

  const result = await capture(() => sliceCommand('start', ['S1'], { root, yes: true }));
  assert.equal(result.code, EXIT.FAIL);
  assert.match(result.stderr, /pre-slice-start hook refused the action/);
  assert.match(result.stderr, /preSliceStart/);

  assert.equal(await out(['-C', root, 'worktree', 'list']), worktrees);
  assert.equal(await out(['-C', root, 'branch', '--list', 'slice/s1']), '');
  assert.equal(existsSync(worktreeOf(root)), false);
  assert.equal(existsSync(join(root, '.simt', 'local', 'slices', 's1.json')), false);
  assert.equal(existsSync(join(root, '.simt', 'local', 'briefs', 's1.md')), false);
  assert.equal(await tracker(root), before);
  assert.match(before, /\| Queued \|/);
  const seen = await marker(root, 'pre-start');
  assert.equal(realpathSync(seen.cwd), realpathSync(root), 'pre-slice-start runs in the main checkout');
});

test('a refusing pre-slice-finish leaves no commit and the row unchanged', async () => {
  const root = await repoWith({ 'pre-finish': 'fail' });
  const wt = await startS1(root);
  await writeFile(join(wt, 'a.mjs'), 'export const a = 2;\n');
  await git(['-C', wt, 'add', 'a.mjs']);
  const before = await tracker(root);
  const head = await out(['-C', wt, 'rev-parse', 'HEAD']);
  const mainHead = await out(['-C', root, 'rev-parse', 'HEAD']);

  const result = await capture(() => sliceCommand('finish', ['S1'], { root, yes: true, json: true }));
  assert.equal(result.code, EXIT.FAIL);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ok, false);
  assert.match(payload.error, /pre-slice-finish hook refused/);
  assert.equal(payload.hooks.pre.proceed, false);

  assert.equal(await out(['-C', wt, 'rev-parse', 'HEAD']), head);
  assert.equal(await out(['-C', root, 'rev-parse', 'HEAD']), mainHead);
  assert.equal(await tracker(root), before);
  assert.equal(existsSync(wt), true);
});

test('a file a pre-slice-finish hook stages is committed, and post-slice-finish receives the landed sha', async () => {
  const root = await repoWith({ 'pre-finish': 'stage', 'post-finish': 'mark' });
  const wt = await startS1(root);

  const result = await capture(() => sliceCommand('finish', ['S1'], { root, yes: true, json: true }));
  assert.equal(result.code, 0, result.stderr);
  const payload = JSON.parse(result.stdout);

  const files = await out(['-C', root, 'show', '--name-only', '--format=', payload.commit.sha]);
  assert.match(files, /^hooked\.txt$/m);
  assert.equal(await readFile(join(root, 'hooked.txt'), 'utf8'), 'hooked\n');

  const pre = await marker(wt, 'pre-finish');
  assert.equal(realpathSync(pre.cwd), realpathSync(wt), 'pre-slice-finish runs in the worktree');

  const post = await marker(root, 'post-finish');
  assert.equal(realpathSync(post.cwd), realpathSync(root), 'post-slice-finish runs in the main checkout');
  assert.equal(post.fields['slice.sha'], payload.commit.sha);
  assert.equal(post.fields['slice.merge'], payload.land.merge);
  assert.equal(post.fields['slice.strategy'], 'merge');
  assert.equal(post.fields['slice.type'], 'feat');
  assert.equal(payload.hooks.pre.ran, true);
  assert.equal(payload.hooks.post.ran, true);
});

test('post-slice-finish also runs under the branch strategy', async () => {
  const root = await repoWith({ 'post-finish': 'mark' });
  const wt = await startS1(root);
  await writeFile(join(wt, 'a.mjs'), 'export const a = 3;\n');
  await git(['-C', wt, 'add', 'a.mjs']);

  const result = await capture(() => sliceCommand('finish', ['S1'], { root, yes: true, json: true, strategy: 'branch' }));
  assert.equal(result.code, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  const post = await marker(root, 'post-finish');
  assert.equal(post.fields['slice.sha'], payload.commit.sha);
  assert.equal(post.fields['slice.merge'], null);
});

test('a prompt slice gets an empty slice.doc and the prompt kind', async () => {
  const root = await repoWith({ 'post-start': 'mark' });
  const result = await capture(() =>
    sliceCommand('start', ['tidy the parser'], { root, dashdash: true, id: 'x', yes: true }),
  );
  assert.equal(result.code, 0, result.stderr);

  const seen = await marker(worktreeOf(root, 'x'), 'post-start');
  assert.equal(seen.fields['slice.kind'], 'prompt');
  assert.equal(seen.fields['slice.doc'], null);
  assert.equal(seen.fields['slice.lane'], null);
  assert.equal(seen.fields['slice.id'], 'x');
  assert.equal(seen.fields['slice.title'], 'tidy the parser');
  assert.equal('SIMT_HOOK_SLICE_DOC' in seen.env, false);
});

test('a refusing pre-slice-abandon keeps the worktree and branch; post-slice-abandon runs after they are gone', async () => {
  const refusing = await repoWith({ 'pre-abandon': 'fail' });
  const wt = await startS1(refusing);
  const refused = await capture(() => sliceCommand('abandon', ['S1'], { root: refusing, yes: true }));
  assert.equal(refused.code, EXIT.FAIL);
  assert.match(refused.stderr, /pre-slice-abandon hook refused/);
  assert.equal(existsSync(wt), true);
  assert.match(await out(['-C', refusing, 'branch', '--list', 'slice/s1']), /slice\/s1/);
  assert.equal(existsSync(join(refusing, '.simt', 'local', 'slices', 's1.json')), true);
  const preSeen = await marker(wt, 'pre-abandon');
  assert.equal(realpathSync(preSeen.cwd), realpathSync(wt), 'pre-slice-abandon runs in the worktree');

  const root = await repoWith({ 'post-abandon': 'mark' });
  const wt2 = await startS1(root);
  const result = await capture(() => sliceCommand('abandon', ['S1'], { root, yes: true }));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(existsSync(wt2), false);
  const post = await marker(root, 'post-abandon');
  assert.equal(post.worktreeExists, false, 'the hook ran after the worktree was removed');
  assert.equal(post.fields['slice.force'], false);
  assert.equal(realpathSync(post.cwd), realpathSync(root));
});

test('a failing post hook exits 1 with the action done and the rerun command as the remedy', async () => {
  const root = await repoWith({ 'post-start': 'fail' });
  const result = await capture(() => sliceCommand('start', ['S1'], { root, yes: true }));
  assert.equal(result.code, EXIT.FAIL);
  assert.match(result.stdout, /worktree .*s1/);
  assert.match(result.stderr, /the action completed, but the post-slice-start hook failed/);
  assert.match(result.stderr, /hooks run post-slice-start --slice S1/);
  assert.equal(existsSync(worktreeOf(root)), true, 'the started slice is kept');
  assert.doesNotMatch(await tracker(root), /\| Queued \|/);

  const json = await repoWith({ 'post-start': 'fail' });
  const payload = await capture(() => sliceCommand('start', ['S1'], { root: json, yes: true, json: true }));
  assert.equal(payload.code, EXIT.FAIL);
  const body = JSON.parse(payload.stdout);
  assert.equal(body.ok, true);
  assert.match(body.hooks.post.remedy, /hooks run post-slice-start --slice S1/);
});

test('a dry run spawns no hook and previews the declared events', async () => {
  const root = await repoWith({ 'pre-start': 'mark', 'post-start': 'mark' });
  const text = await capture(() => sliceCommand('start', ['S1'], { root, yes: true, dryRun: true }));
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /^hooks {4}pre-slice-start: hook-pre-start$/m);
  assert.match(text.stdout, /^hooks {4}post-slice-start: hook-post-start$/m);

  const json = await capture(() => sliceCommand('start', ['S1'], { root, json: true }));
  const payload = JSON.parse(json.stdout);
  assert.deepEqual(payload.hooks.declared.pre, { event: 'pre-slice-start', names: ['hook-pre-start'] });

  assert.equal(existsSync(join(root, 'pre-start.json')), false);
  assert.equal(existsSync(join(root, 'post-start.json')), false);
  assert.equal(existsSync(worktreeOf(root)), false);
});

test('without a declaration the preview text is unchanged', async () => {
  const root = await repoWith();
  const text = await capture(() => sliceCommand('start', ['S1'], { root }));
  assert.doesNotMatch(text.stdout, /^hooks /m);
});
