// The Planned state (ADR-337): a research row whose work a plan now carries is complete, and
// its evidence is the plan file itself. The state is scoped to research documents by template
// data, so a plan row cannot claim it, and a Planned row that names no tracked plan is a lint
// error rather than a silent completion.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { loadFormat } from '../src/plan/template.mjs';
import { loadPlanState, planLint } from '../src/plan/index.mjs';
import { keepTemp } from './fixture.mjs';

const BIN = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'simt.mjs');

function cli(args) {
  const result = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } });
  return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

async function repo(files) {
  const root = await mkdtemp(join(tmpdir(), 'simt-planned-'));
  keepTemp(root);
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
  return root;
}

const PLAN = `# Plan 0007 — build the thing

| ID | Slice | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- |
| P1 | first | — | Queued | |
`;

const RESEARCH = `# Research — question

| Milestone | Title | Tier | Plan | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| M1 | outcome | feature | — | — | Queued | — |
| M2 | next | probe | — | M1 | Queued | — |
`;

const RESEARCH_PATH = 'docs/research/2026-12-16-question.md';
const PLAN_PATH = 'docs/plans/0007-build-the-thing.md';

async function estate(research = RESEARCH) {
  return repo({ [PLAN_PATH]: PLAN, [RESEARCH_PATH]: research });
}

test('the delivered template reads Planned as a satisfying research state', async () => {
  const root = await estate(RESEARCH.replace('| M1 | outcome | feature | — | — | Queued | — |', `| M1 | outcome | feature | — | — | Planned | ${PLAN_PATH} |`));
  const { slices, format } = await loadPlanState(root);
  assert.equal(format.readState('Planned'), 'planned');
  assert.ok(format.satisfies.has('planned'));
  assert.equal(format.roleIds.get('planned'), 'planned');
  assert.equal(format.allowsState('planned', 'research'), true);
  assert.equal(format.allowsState('planned', 'plans'), false);
  assert.equal(format.allowsState('complete', 'plans'), true);
  // Planned is complete: what depends on it is ready, and it counts as done.
  assert.equal(slices.find((slice) => slice.id === 'M2').ready, true);
  const { progress } = JSON.parse(cli(['plan', 'status', '--json', '--doc', '2026-12-16-question', '--root', root]).stdout);
  assert.equal(progress.done, 1);
});

test('plan done --state planned records the plan file as the evidence and in a blank Plan cell', async () => {
  const root = await estate();
  const done = cli(['plan', 'done', 'M1', '--state', 'planned', '--plan', 'plan 7', '--root', root, '--yes']);
  assert.equal(done.code, 0, done.stderr);
  assert.match(done.stdout, /state\s+Queued -> Planned/);
  assert.match(done.stdout, new RegExp(`evidence ${PLAN_PATH}`));
  const text = await readFile(join(root, RESEARCH_PATH), 'utf8');
  assert.ok(text.includes(`| M1 | outcome | feature | ${PLAN_PATH} | — | Planned | ${PLAN_PATH} |`), text);
  const lint = await planLint(root);
  assert.deepEqual(lint.findings.filter((f) => f.severity === 'error'), []);

  // The plan may be named the way plan list prints it, too.
  const again = cli(['plan', 'done', 'M2', '--state', 'Planned', '--plan', '0007-build-the-thing.md', '--root', root, '--json', '--yes']);
  assert.equal(again.code, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).plan, PLAN_PATH);
});

test('plan done --state planned refuses without a plan, with an unknown one, and with its own document', async () => {
  const root = await estate();
  const bare = cli(['plan', 'done', 'M1', '--state', 'planned', '--root', root, '--yes']);
  assert.equal(bare.code, 2);
  assert.match(bare.stderr, /only with the plan that carries it/);
  assert.match(bare.stderr, /--plan <document>/);

  const unknown = cli(['plan', 'done', 'M1', '--state', 'planned', '--plan', 'plan 99', '--root', root, '--yes']);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /no single tracked document is plan 99/);

  const own = cli(['plan', 'done', 'M1', '--state', 'planned', '--plan', RESEARCH_PATH, '--root', root, '--yes']);
  assert.equal(own.code, 2);
  assert.match(own.stderr, /cannot be planned by the document it sits in/);

  assert.equal(await readFile(join(root, RESEARCH_PATH), 'utf8'), RESEARCH);
});

test('Planned is refused outside research, and --plan is refused for any other state', async () => {
  const root = await estate();
  const inPlan = cli(['plan', 'done', 'P1', '--state', 'planned', '--plan', RESEARCH_PATH, '--root', root, '--yes']);
  assert.equal(inPlan.code, 2);
  assert.match(inPlan.stderr, /Planned is a state of research documents, and 0007-build-the-thing\.md is in plans/);
  assert.doesNotMatch(inPlan.stderr, /REMEDY.*Planned/);

  const wrongState = cli(['plan', 'done', 'M1', '--plan', 'plan 7', '--root', root, '--yes']);
  assert.equal(wrongState.code, 2);
  assert.match(wrongState.stderr, /--plan records the plan behind the Planned state, and the target state is Complete/);
  assert.equal(await readFile(join(root, PLAN_PATH), 'utf8'), PLAN);
});

test('plan lint: a Planned row must name a tracked plan, and a scoped state stays in its kind', async () => {
  const unproven = await estate(RESEARCH.replace('| M1 | outcome | feature | — | — | Queued | — |', '| M1 | outcome | feature | — | — | Planned | — |'));
  const codes = (await planLint(unproven)).findings.map((f) => [f.code, f.severity, f.id]);
  assert.deepEqual(codes.filter(([code]) => code === 'planned-without-plan'), [['planned-without-plan', 'error', 'M1']]);
  assert.equal(codes.some(([code]) => code === 'missing-evidence'), false);

  // A relative Markdown link names the plan as well as its path does.
  const linked = await estate(RESEARCH.replace('| M1 | outcome | feature | — | — | Queued | — |', '| M1 | outcome | feature | [plan 0007](../plans/0007-build-the-thing.md) | — | Planned | — |'));
  assert.equal((await planLint(linked)).findings.some((f) => f.code === 'planned-without-plan'), false);

  // A file whose name only contains the plan's name is another file.
  const lookalike = await estate(RESEARCH.replace('| M1 | outcome | feature | — | — | Queued | — |', '| M1 | outcome | feature | — | — | Planned | old-0007-build-the-thing.md |'));
  assert.equal((await planLint(lookalike)).findings.some((f) => f.code === 'planned-without-plan'), true);

  const misplaced = await repo({ [PLAN_PATH]: PLAN.replace('| P1 | first | — | Queued | |', `| P1 | first | — | Planned | ${RESEARCH_PATH} |`), [RESEARCH_PATH]: RESEARCH });
  const found = (await planLint(misplaced)).findings.filter((f) => f.code === 'state-outside-kind');
  assert.equal(found.length, 1);
  assert.equal(found[0].severity, 'error');
  assert.equal(found[0].id, 'P1');
});

test('a state kinds list is validated, and a kind the repository does not declare is not an error', async () => {
  const bad = await repo({
    'simt.json': JSON.stringify({ plans: { states: [{ id: 'complete', write: 'Complete', read: ['complete'], satisfies: true, kinds: ['Research'] }] } }),
  });
  const refused = await loadFormat(bad);
  assert.match(refused.error ?? '', /kinds must list directory kinds as lower-case words/);

  // A repository that drops the research directory keeps the delivered states compiling.
  const dropped = await repo({
    'simt.json': JSON.stringify({ plans: { directories: [{ kind: 'plans', word: 'plan' }] } }),
  });
  const loaded = await loadFormat(dropped);
  assert.equal(loaded.error, undefined, loaded.error);
  assert.equal(loaded.format.allowsState('planned', 'plans'), false);
});

test('a research milestone scaffold says how to mark a milestone Planned; a plan scaffold does not', async () => {
  const root = await repo({ [PLAN_PATH]: PLAN });
  const made = cli(['plan', 'new', 'A question', '--kind', 'research', '--root', root, '--json', '--yes']);
  assert.equal(made.code, 0, made.stderr);
  const text = await readFile(JSON.parse(made.stdout).file ?? JSON.parse(made.stdout).path, 'utf8');
  assert.match(text, /plan done M1 --state planned --plan <document> --yes/);

  const forced = cli(['plan', 'new', 'Big plan', '--kind', 'plans', '--milestones', '--root', root, '--json', '--yes']);
  assert.equal(forced.code, 0, forced.stderr);
  const plan = await readFile(JSON.parse(forced.stdout).file ?? JSON.parse(forced.stdout).path, 'utf8');
  assert.doesNotMatch(plan, /--state planned/);
});
