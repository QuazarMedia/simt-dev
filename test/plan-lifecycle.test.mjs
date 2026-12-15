// Plan 0024 LH04: `plan new`, `add`, `done` and `archive` raise their lifecycle events.
// Hooks are `node` scripts in a staged repository, run through the real CLI.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { simt, tempDir } from './fixture.mjs';

const ENV = { NO_COLOR: '1' };
const DOC = '.simt/docs/plans/0001-fixture.md';
const TRACKER = `# Plan 0001 — fixture

Status: open

| ID | Title | Depends | State | Evidence |
| --- | --- | --- | --- | --- |
| A01 | first | — | Queued | — |

### A01 — first

Body.
`;

// Writes the context document a hook received to the marker named in argv.
const RECORD = `import { readFileSync, writeFileSync } from 'node:fs';
const doc = JSON.parse(readFileSync(process.env.SIMT_HOOK_CONTEXT, 'utf8'));
writeFileSync(process.argv[2], JSON.stringify({ doc, env: process.env.SIMT_HOOK_PLAN_PATH ?? null }));
`;

async function fixture(gates = {}, { doc = true } = {}) {
  const root = await tempDir('plan-lifecycle-');
  await writeFile(join(root, 'simt.json'), JSON.stringify({ gates }, null, 2));
  await writeFile(join(root, 'record.mjs'), RECORD);
  await writeFile(join(root, 'refuse.mjs'), 'process.exit(1);\n');
  if (doc) {
    await mkdir(join(root, '.simt/docs/plans'), { recursive: true });
    await writeFile(join(root, DOC), TRACKER);
  }
  return root;
}

const recorder = (marker) => `node record.mjs ${marker}`;
const read = async (root, name) => JSON.parse(await readFile(join(root, name), 'utf8'));
const run = (root, args) => simt([...args, '--root', root], { env: ENV });

test('a refusing pre-plan-new writes nothing, exits 1 and shows the hook report', async () => {
  const root = await fixture({ prePlanNew: ['no'], commands: { no: 'node refuse.mjs' } });
  const out = await run(root, ['plan', 'new', 'Cache', '--yes']);
  assert.equal(out.code, 1, out.stderr);
  assert.match(out.stdout, /BLOCKED|no/);
  assert.match(out.stderr, /pre-plan-new hook refused/);
  assert.equal(existsSync(join(root, '.simt/docs/plans/0002-cache.md')), false);
});

test('post-plan-new sees the path that was written, and SIMT_HOOK_CONTEXT names a schema document', async () => {
  const root = await fixture({ postPlanNew: ['rec'], commands: { rec: recorder('seen.json') } });
  const out = await run(root, ['plan', 'new', 'Cache', '--yes']);
  assert.equal(out.code, 0, out.stderr + out.stdout);
  const seen = await read(root, 'seen.json');
  assert.equal(seen.doc.schema, 'simt.hook-context/1');
  assert.equal(seen.doc.event, 'post-plan-new');
  assert.equal(seen.doc.fields['plan.path'], '.simt/docs/plans/0002-cache.md');
  assert.equal(seen.doc.fields['plan.title'], 'Cache');
  assert.equal(seen.doc.result.created, true);
  assert.equal(seen.env, '.simt/docs/plans/0002-cache.md');
  assert.equal(existsSync(join(root, seen.doc.fields['plan.path'])), true);
});

test('a failing post hook exits 1 after the action is done, and the remedy names hooks run', async () => {
  const root = await fixture({ postPlanNew: ['no'], commands: { no: 'node refuse.mjs' } });
  const out = await run(root, ['plan', 'new', 'Cache', '--yes']);
  assert.equal(out.code, 1);
  assert.match(out.stdout, /created\s+\.simt\/docs\/plans\/0002-cache\.md/);
  assert.match(out.stderr, /the action completed, but the post-plan-new hook failed/);
  assert.match(out.stderr, /hooks run post-plan-new --plan \.simt\/docs\/plans\/0002-cache\.md/);
  assert.equal(existsSync(join(root, '.simt/docs/plans/0002-cache.md')), true);
});

test('a failing post hook under --json is one document carrying the result and the failure', async () => {
  const root = await fixture({ postPlanNew: ['no'], commands: { no: 'node refuse.mjs' } });
  const out = await run(root, ['plan', 'new', 'Cache', '--yes', '--json']);
  assert.equal(out.code, 1);
  const doc = JSON.parse(out.stdout);
  assert.equal(doc.ok, false);
  assert.equal(doc.created, true);
  assert.equal(doc.hooks.post.failed, true);
  assert.match(doc.remedy, /hooks run post-plan-new --plan /);
});

test('a refusing pre-plan-archive leaves the document in place', async () => {
  const root = await fixture({ prePlanArchive: ['no'], commands: { no: 'node refuse.mjs' } });
  await run(root, ['plan', 'done', 'A01', '--yes']);
  const out = await run(root, ['plan', 'archive', 'A01', '--yes']);
  assert.equal(out.code, 1, out.stderr);
  assert.match(out.stderr, /pre-plan-archive hook refused/);
  assert.equal(existsSync(join(root, DOC)), true);
  assert.equal(existsSync(join(root, '.simt/docs/plans/archive/0001-fixture.md')), false);
});

test('post-plan-archive sees the destination', async () => {
  const root = await fixture({ postPlanArchive: ['rec'], commands: { rec: recorder('seen.json') } });
  await run(root, ['plan', 'done', 'A01', '--yes']);
  const out = await run(root, ['plan', 'archive', 'A01', '--yes']);
  assert.equal(out.code, 0, out.stderr + out.stdout);
  const { doc } = await read(root, 'seen.json');
  assert.equal(doc.fields['plan.path'], DOC);
  assert.equal(doc.fields['plan.to'], '.simt/docs/plans/archive/0001-fixture.md');
  assert.equal(doc.fields['plan.rows'], 1);
});

test('a refusing pre-plan-add leaves the tracker byte-identical', async () => {
  const root = await fixture({ prePlanAdd: ['no'], commands: { no: 'node refuse.mjs' } });
  const out = await run(root, ['plan', 'add', '0001', 'A02', 'second', '--yes']);
  assert.equal(out.code, 1, out.stderr);
  assert.equal(await readFile(join(root, DOC), 'utf8'), TRACKER);
});

test('post-plan-add sees the slice id and the plan path', async () => {
  const root = await fixture({ postPlanAdd: ['rec'], commands: { rec: recorder('seen.json') } });
  const out = await run(root, ['plan', 'add', '0001', 'A02', 'second', '--lane', 'core', '--yes']);
  assert.equal(out.code, 0, out.stderr + out.stdout);
  const { doc } = await read(root, 'seen.json');
  assert.equal(doc.fields['slice.id'], 'A02');
  assert.equal(doc.fields['slice.title'], 'second');
  assert.equal(doc.fields['slice.lane'], 'core');
  assert.equal(doc.fields['plan.path'], DOC);
  assert.match(await readFile(join(root, DOC), 'utf8'), /A02/);
});

test('a refusing pre-plan-done leaves the row state', async () => {
  const root = await fixture({ prePlanDone: ['no'], commands: { no: 'node refuse.mjs' } });
  const out = await run(root, ['plan', 'done', 'A01', 'abcdef1', '--yes']);
  assert.equal(out.code, 1, out.stderr);
  assert.equal(await readFile(join(root, DOC), 'utf8'), TRACKER);
});

test('post-plan-done sees the new state and the sha', async () => {
  const root = await fixture({ postPlanDone: ['rec'], commands: { rec: recorder('seen.json') } });
  const out = await run(root, ['plan', 'done', 'A01', 'abcdef1', '--test', 'npm test', '--yes']);
  assert.equal(out.code, 0, out.stderr + out.stdout);
  const { doc } = await read(root, 'seen.json');
  assert.equal(doc.fields['slice.id'], 'A01');
  assert.equal(doc.fields['slice.from'], 'Queued');
  assert.equal(doc.fields['slice.to'], 'Complete');
  assert.equal(doc.fields['slice.sha'], 'abcdef1');
  assert.equal(doc.fields['slice.test'], 'npm test');
  assert.equal(doc.result.changed, true);
});

test('a failing post-plan-done keeps the row done and names --slice in the remedy', async () => {
  const root = await fixture({ postPlanDone: ['no'], commands: { no: 'node refuse.mjs' } });
  const out = await run(root, ['plan', 'done', 'A01', '--yes']);
  assert.equal(out.code, 1);
  assert.match(out.stderr, /hooks run post-plan-done --slice A01/);
  assert.match(await readFile(join(root, DOC), 'utf8'), /\| Complete \|/);
});

test('a preview and a dry run spawn nothing and list the declared hooks', async () => {
  const root = await fixture({
    prePlanNew: ['rec', 'rec'],
    postPlanNew: ['rec'],
    commands: { rec: recorder('seen.json') },
  });
  const preview = await run(root, ['plan', 'new', 'Cache']);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /hooks {4}pre-plan-new: rec, rec/);
  assert.match(preview.stdout, /hooks {4}post-plan-new: rec/);
  const dry = await run(root, ['plan', 'new', 'Cache', '--yes', '--dry-run', '--json']);
  assert.equal(dry.code, 0, dry.stderr);
  assert.deepEqual(JSON.parse(dry.stdout).hooks.declared.pre, { event: 'pre-plan-new', names: ['rec', 'rec'] });
  assert.equal(existsSync(join(root, 'seen.json')), false);
  assert.equal(existsSync(join(root, '.simt/docs/plans/0002-cache.md')), false);
});

test('with nothing declared the output carries no hook lines and no hooks key', async () => {
  const root = await fixture();
  const text = await run(root, ['plan', 'add', '0001', 'A02', 'second']);
  assert.equal(text.code, 0, text.stderr);
  assert.doesNotMatch(text.stdout, /hooks/);
  const json = await run(root, ['plan', 'done', 'A01', '--yes', '--json']);
  assert.equal(json.code, 0, json.stderr);
  assert.equal('hooks' in JSON.parse(json.stdout), false);
});

test('the path a pre hook saw is the path written: a number taken since is refused, not renumbered', async () => {
  // The hook itself takes 0002, which is exactly what a concurrent `plan new` would do.
  const root = await fixture({ prePlanNew: ['take'], commands: { take: 'node take.mjs' } });
  await writeFile(
    join(root, 'take.mjs'),
    "import { writeFileSync } from 'node:fs'; writeFileSync('.simt/docs/plans/0002-other.md', '# Plan 0002\\n');\n",
  );
  const out = await run(root, ['plan', 'new', 'Cache', '--yes']);
  assert.equal(out.code, 2, out.stderr + out.stdout);
  assert.match(out.stderr, /refusing to renumber/);
  assert.equal(existsSync(join(root, '.simt/docs/plans/0003-cache.md')), false);
});

test('a row edited between prepare and apply is refused by plan done', async () => {
  const root = await fixture({ prePlanDone: ['edit'], commands: { edit: 'node edit.mjs' } });
  await writeFile(
    join(root, 'edit.mjs'),
    `import { readFileSync, writeFileSync } from 'node:fs'; const p = '${DOC}'; writeFileSync(p, readFileSync(p, 'utf8').replace('| first |', '| first, edited |'));\n`,
  );
  const out = await run(root, ['plan', 'done', 'A01', '--yes']);
  assert.notEqual(out.code, 0);
  assert.match(out.stderr, /changed in .* since the preview/);
  assert.doesNotMatch(await readFile(join(root, DOC), 'utf8'), /Complete/);
});
