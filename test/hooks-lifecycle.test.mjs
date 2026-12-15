import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

import { commandPlaceholders } from '../src/hooks/argv-template.mjs';
import { EVENT_KEYS } from '../src/hooks/profiles.mjs';
import {
  LIFECYCLE_EVENTS,
  declaredHooks,
  hookContext,
  hookRefusal,
  lifecycleEvent,
  lifecycleEvents,
  lifecycleLines,
  postHookFailure,
  runLifecycle,
} from '../src/hooks/lifecycle.mjs';
import { keepTemp } from './fixture.mjs';

const exec = promisify(execFile);

async function repo(files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'simt-lifecycle-'));
  keepTemp(root);
  await exec('git', ['init', '-q', '.'], { cwd: root });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fx', scripts: {} }));
  for (const [name, body] of Object.entries(files)) {
    await mkdir(join(root, name, '..'), { recursive: true });
    await writeFile(join(root, name), body);
  }
  return root;
}

const mark = (name) => `node -e "require('fs').writeFileSync('${name}','x')"`;
const fail = 'node -e "process.exit(3)"';
const exists = (path) => access(path).then(() => true, () => false);
const SLICE = { root: '/r', repo: 'fx', 'slice.id': 'LH01' };

function manifest(key, names, commands, extra = {}) {
  return { gates: { [key]: names, commands, ...extra } };
}

test('the table has 14 rows with unique events and keys, and EVENT_KEYS carries them', () => {
  assert.equal(LIFECYCLE_EVENTS.length, 14);
  assert.equal(new Set(LIFECYCLE_EVENTS.map((r) => r.event)).size, 14);
  assert.equal(new Set(LIFECYCLE_EVENTS.map((r) => r.key)).size, 14);
  assert.equal(lifecycleEvent('pre-slice-start').key, 'preSliceStart');
  assert.equal(lifecycleEvent('pre-commit'), null);
  assert.equal(EVENT_KEYS['post-plan-archive'], 'postPlanArchive');
  assert.equal(EVENT_KEYS['pre-commit'], 'preCommit');
  assert.equal(lifecycleEvents('slice.finish').post.event, 'post-slice-finish');
  assert.deepEqual(declaredHooks(manifest('preSliceStart', ['a']), 'slice.start').pre, { event: 'pre-slice-start', names: ['a'] });
});

test('hookContext maps fields to placeholders, env and a document, and rejects an unknown field', () => {
  const ctx = hookContext('post-slice-start', { ...SLICE, 'slice.doc': null }, { result: { ok: true } });
  assert.equal(ctx.placeholders['slice.id'], 'LH01');
  assert.equal(ctx.placeholders['slice.doc'], '');
  assert.equal(ctx.env.SIMT_HOOK_SLICE_ID, 'LH01');
  assert.equal('SIMT_HOOK_SLICE_DOC' in ctx.env, false);
  assert.equal(ctx.document.schema, 'simt.hook-context/1');
  assert.equal(ctx.document.phase, 'post');
  assert.deepEqual(ctx.document.result, { ok: true });
  assert.throws(() => hookContext('pre-plan-new', { 'slice.id': 'x' }), /does not define/);
});

test('commandPlaceholders lists named placeholders and ignores {files} and shell braces', () => {
  assert.deepEqual(commandPlaceholders('run {slice.id} --to={slice.to} {slice.id} {files} ${HOME} {print}'), ['slice.id', 'slice.to', 'print']);
});

test('nothing declared means nothing ran and nothing spawned', async () => {
  const root = await repo();
  const out = await runLifecycle('pre-slice-start', { root, base: root, manifest: { gates: {} }, values: SLICE });
  assert.deepEqual(out, { event: 'pre-slice-start', proceed: true, ran: false, run: null, reason: null });
  assert.deepEqual(lifecycleLines(out), []);
});

test('a pre event stops at the first failure and does not run the next name', async () => {
  const root = await repo();
  const m = (names) => manifest('preSliceStart', names, { ok: mark('ok.txt'), bad: fail, third: mark('third.txt') });
  const passed = await runLifecycle('pre-slice-start', { root, base: root, manifest: m(['ok']), values: SLICE });
  assert.equal(passed.proceed, true);
  assert.equal(passed.ran, true);
  const out = await runLifecycle('pre-slice-start', { root, base: root, manifest: m(['ok', 'bad', 'third']), values: SLICE });
  assert.equal(out.proceed, false);
  assert.deepEqual(out.run.gates.map((g) => g.status), ['passed', 'failed', 'skipped']);
  assert.match(out.reason, /^bad: /);
  assert.equal(await exists(join(root, 'third.txt')), false);
  assert.match(hookRefusal(out).error, /pre-slice-start hook refused/);
  assert.match(hookRefusal(out).remedy, /gates\.preSliceStart/);
  assert.match(lifecycleLines(out).join('\n'), /BLOCKED/);
});

test('an unknown name and a timeout both refuse, and a missing script is a failure not a skip', async () => {
  const root = await repo();
  const unknown = await runLifecycle('pre-plan-new', { root, base: root, manifest: manifest('prePlanNew', ['nope']), values: {} });
  assert.equal(unknown.proceed, false);
  assert.match(unknown.reason, /unknown gate/);

  const script = await runLifecycle('pre-plan-new', { root, base: root, manifest: manifest('prePlanNew', ['lint']), values: {} });
  assert.equal(script.proceed, false);
  assert.equal(script.run.gates[0].status, 'failed');

  const slow = manifest('prePlanNew', ['slow'], { slow: 'node -e "setTimeout(()=>{},30000)"' }, { timeout: { slow: 1 } });
  const timed = await runLifecycle('pre-plan-new', { root, base: root, manifest: slow, values: {} });
  assert.equal(timed.proceed, false);
  assert.match(timed.reason, /timed out/);
});

test('a name before a failing unknown name still runs, in declared order', async () => {
  const root = await repo();
  const m = manifest('prePlanNew', ['ok', 'nope', 'ok2'], { ok: mark('ok.txt'), ok2: mark('ok2.txt') });
  const out = await runLifecycle('pre-plan-new', { root, base: root, manifest: m, values: {} });
  assert.deepEqual(out.run.gates.map((g) => g.status), ['passed', 'failed', 'skipped']);
  assert.equal(await exists(join(root, 'ok.txt')), true);
  assert.equal(await exists(join(root, 'ok2.txt')), false);
});

test('a post event runs every name even when the first fails, and proceed stays true', async () => {
  const root = await repo();
  const m = manifest('postSliceStart', ['bad', 'ok'], { bad: fail, ok: mark('ok.txt') });
  const out = await runLifecycle('post-slice-start', { root, base: root, manifest: m, values: SLICE });
  assert.equal(out.proceed, true);
  assert.equal(out.run.failed, true);
  assert.deepEqual(out.run.gates.map((g) => g.status), ['failed', 'passed']);
  assert.equal(await exists(join(root, 'ok.txt')), true);
  const failure = postHookFailure(out, { target: '--slice LH01' });
  assert.match(failure.remedy, /hooks run post-slice-start --slice LH01$/);
});

test('placeholders reach argv and the variables reach the env, with no shell', async () => {
  const root = await repo({
    'show.mjs': "import { writeFileSync } from 'node:fs'; writeFileSync('seen.json', JSON.stringify({ argv: process.argv.slice(2), env: process.env.SIMT_HOOK_SLICE_ID, event: process.env.SIMT_HOOK_EVENT }));",
  });
  const m = manifest('preSliceStart', ['show'], { show: 'node show.mjs --id={slice.id} {slice.title}' });
  const title = 'a b; rm -rf x';
  const out = await runLifecycle('pre-slice-start', { root, base: root, manifest: m, values: { ...SLICE, 'slice.title': title } });
  assert.equal(out.proceed, true, JSON.stringify(out.run));
  const seen = JSON.parse(await readFile(join(root, 'seen.json'), 'utf8'));
  assert.deepEqual(seen.argv, ['--id=LH01', title]);
  assert.equal(seen.env, 'LH01');
  assert.equal(seen.event, 'pre-slice-start');
});

test('a placeholder the event does not define, or a shell operator, is a failure', async () => {
  const root = await repo();
  const bad = manifest('preSliceStart', ['x'], { x: 'node -e 0 {plan.title}' });
  const unknown = await runLifecycle('pre-slice-start', { root, base: root, manifest: bad, values: SLICE });
  assert.equal(unknown.proceed, false);
  assert.match(unknown.reason, /\{plan\.title\}/);
  const shell = manifest('preSliceStart', ['x'], { x: 'echo {slice.id} > out.txt' });
  const refused = await runLifecycle('pre-slice-start', { root, base: root, manifest: shell, values: SLICE });
  assert.equal(refused.proceed, false);
  assert.match(refused.reason, /shell operators/);
  assert.equal(await exists(join(root, 'out.txt')), false);
});

test('the context file exists during the run, holds the schema, and is gone after', async () => {
  const root = await repo({
    'ctx.mjs': "import { readFileSync, writeFileSync } from 'node:fs'; const p = process.env.SIMT_HOOK_CONTEXT; writeFileSync('ctx.out', JSON.stringify({ p, doc: JSON.parse(readFileSync(p, 'utf8')) }));",
  });
  const m = manifest('postPlanDone', ['ctx'], { ctx: 'node ctx.mjs' });
  const out = await runLifecycle('post-plan-done', { root, base: root, manifest: m, values: { 'slice.id': 'LH02' }, result: { state: 'Complete' } });
  assert.equal(out.proceed, true, JSON.stringify(out.run));
  const seen = JSON.parse(await readFile(join(root, 'ctx.out'), 'utf8'));
  assert.equal(seen.doc.schema, 'simt.hook-context/1');
  assert.equal(seen.doc.fields['slice.id'], 'LH02');
  assert.deepEqual(seen.doc.result, { state: 'Complete' });
  assert.equal(await exists(seen.p), false);
  assert.equal(await exists(join(seen.p, '..')), false);
});

test('an event already on SIMT_HOOK_STACK is refused without running anything', async () => {
  const root = await repo();
  const m = manifest('prePlanNew', ['ok'], { ok: mark('ok.txt') });
  const before = process.env.SIMT_HOOK_STACK;
  process.env.SIMT_HOOK_STACK = 'post-slice-start,pre-plan-new';
  try {
    const out = await runLifecycle('pre-plan-new', { root, base: root, manifest: m, values: {} });
    assert.equal(out.proceed, false);
    assert.equal(out.ran, false);
    assert.match(out.reason, /post-slice-start,pre-plan-new/);
    assert.equal(await exists(join(root, 'ok.txt')), false);
    assert.match(lifecycleLines(out).join('\n'), /BLOCKED/);
  } finally {
    if (before === undefined) delete process.env.SIMT_HOOK_STACK;
    else process.env.SIMT_HOOK_STACK = before;
  }
});

test('a hook sees the stack extended with its own event', async () => {
  const root = await repo({ 'stack.mjs': "import { writeFileSync } from 'node:fs'; writeFileSync('stack.out', process.env.SIMT_HOOK_STACK);" });
  const m = manifest('prePlanNew', ['s'], { s: 'node stack.mjs' });
  await runLifecycle('pre-plan-new', { root, base: root, manifest: m, values: {} });
  assert.equal(await readFile(join(root, 'stack.out'), 'utf8'), 'pre-plan-new');
});

test('the hook runs in base, evidence lands in root, and gates.cwd resolves against base', async () => {
  const root = await repo();
  const base = await repo();
  await mkdir(join(base, 'sub'));
  const m = manifest('postSliceStart', ['here', 'there'], { here: mark('here.txt'), there: { cmd: mark('there.txt'), cwd: 'sub' } });
  const out = await runLifecycle('post-slice-start', { root, base, manifest: m, values: SLICE });
  assert.equal(out.proceed, true, JSON.stringify(out.run));
  assert.equal(await exists(join(base, 'here.txt')), true);
  assert.equal(await exists(join(base, 'sub', 'there.txt')), true);
  assert.equal(await exists(join(root, 'here.txt')), false);
  const all = await readdir(root, { recursive: true });
  assert.ok(all.some((f) => String(f).includes('ledger') || String(f).includes('.simt')), `no ledger under root: ${all.join(', ')}`);
});

test('a staged-file placeholder has no files on a lifecycle event and fails', async () => {
  const root = await repo();
  const m = manifest('prePlanNew', ['f'], { f: 'node -e 0 {files}' });
  const out = await runLifecycle('pre-plan-new', { root, base: root, manifest: m, values: {} });
  assert.equal(out.proceed, false);
  assert.equal(out.run.gates[0].status, 'failed');
});
