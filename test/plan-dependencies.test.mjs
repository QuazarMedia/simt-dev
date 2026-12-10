// How a Depends-on cell names its rows (ADR-279, ADR-314).
//
// One resolver serves the linker (readiness), `plan lint` (unknown and ambiguous
// dependencies) and `plan add` (refusing a dependency that names nothing). These tests run
// the three against the same fixtures, so a reference one accepts is a reference all accept.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { loadPlanState, planAdd, planLint, planNext } from '../src/plan/index.mjs';
import { keepTemp } from './fixture.mjs';

async function repo(files) {
  const root = await mkdtemp(join(tmpdir(), 'simt-plan-deps-'));
  keepTemp(root);
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
  return root;
}

const table = (rows) =>
  `# Plan\n\n| ID | Slice | Depends on | State |\n| --- | --- | --- | --- |\n${rows
    .map(([id, deps = '—', state = 'Queued']) => `| ${id} | ${id} title | ${deps} | ${state} |`)
    .join('\n')}\n`;

const dependencyFindings = async (root) =>
  (await planLint(root, {})).findings.filter((f) => /dependency/.test(f.code));

const depsOf = (state, id) => state.slices.find((s) => s.id === id).resolvedDeps.map((d) => `${d.doc}:${d.id}`);

/** The estate the reported failures came from: a UI tracker leaning on hardening and platform trackers. */
async function estate(extra = []) {
  const ui = [
    ['U01'], ['U02'], ['U03', '`H03`, `P01`'], ['U04', 'U03, `H04`'], ['U05'], ['U06'], ['U07'], ['U08'], ['U09'],
    ['U10', 'U09, `P03`, `P04`'], ['U11'], ['U12'], ['U13'], ['U14'], ['U15'], ['U16'], ['U22', 'U02–U16'],
    ...extra,
  ];
  return repo({
    '.simt/docs/plans/0001-ui.md': table(ui),
    '.simt/docs/plans/0002-hardening.md': table([['H03', '—', 'Complete'], ['H04', '—', 'Complete']]),
    '.simt/docs/plans/0003-platform.md': table([['P01', '—', 'Complete'], ['P03', '—', 'Complete'], ['P04', '—', 'Complete']]),
  });
}

test('a bare id that names one row in another document resolves to it', async () => {
  const root = await estate();
  assert.deepEqual(await dependencyFindings(root), []);

  const state = await loadPlanState(root);
  assert.deepEqual(depsOf(state, 'U03'), ['0002-hardening.md:H03', '0003-platform.md:P01']);
  assert.deepEqual(depsOf(state, 'U04'), ['0001-ui.md:U03', '0002-hardening.md:H04']);
  assert.deepEqual(depsOf(state, 'U10'), ['0001-ui.md:U09', '0003-platform.md:P03', '0003-platform.md:P04']);
});

test('a cross-document dependency gates readiness on its own state', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-ui.md': table([['U01', 'H01']]),
    '.simt/docs/plans/0002-hardening.md': table([['H01', '—', 'Queued']]),
  });
  const blocked = await loadPlanState(root);
  assert.equal(blocked.slices.find((s) => s.id === 'U01').ready, false);

  const done = await repo({
    '.simt/docs/plans/0001-ui.md': table([['U01', 'H01']]),
    '.simt/docs/plans/0002-hardening.md': table([['H01', '—', 'Complete']]),
  });
  assert.equal((await loadPlanState(done)).slices.find((s) => s.id === 'U01').ready, true);
  assert.equal((await planNext(done, null, {})).next.id, 'U01');
});

test('a bare id held by two documents stays ambiguous and names both', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-ui.md': table([['U01', 'S1']]),
    '.simt/docs/plans/0002-b.md': table([['S1']]),
    '.simt/docs/plans/0003-c.md': table([['S1']]),
  });
  const [finding] = (await dependencyFindings(root)).filter((f) => f.id === 'U01');
  assert.equal(finding.code, 'ambiguous-dependency');
  assert.match(finding.message, /0002-b\.md, 0003-c\.md/);
  assert.deepEqual(depsOf(await loadPlanState(root), 'U01'), []);
});

test('an id in the slice\'s own document wins over the same id elsewhere', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-ui.md': table([['U01', 'S1'], ['S1']]),
    '.simt/docs/plans/0002-b.md': table([['S1']]),
  });
  assert.deepEqual(depsOf(await loadPlanState(root), 'U01'), ['0001-ui.md:S1']);
});

test('an id nobody holds is still an unknown dependency', async () => {
  const root = await repo({ '.simt/docs/plans/0001-ui.md': table([['U01', 'NOPE']]) });
  const [finding] = await dependencyFindings(root);
  assert.equal(finding.code, 'unknown-dependency');
  assert.match(finding.message, /"NOPE"/);
});

test('a clause that names a document keeps to it', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-ui.md': table([['U01', 'plan 2 H01, H02']]),
    '.simt/docs/plans/0002-hardening.md': table([['H01', '—', 'Complete']]),
    '.simt/docs/plans/0003-platform.md': table([['H02', '—', 'Complete']]),
  });
  const state = await loadPlanState(root);
  assert.deepEqual(depsOf(state, 'U01'), ['0002-hardening.md:H01']);
  assert.deepEqual(state.slices.find((s) => s.id === 'U01').unknownDeps, ['H02']);
});

test('a range names every row between its ends', async () => {
  const root = await estate();
  const state = await loadPlanState(root);
  const ids = depsOf(state, 'U22').map((dep) => dep.split(':')[1]);
  assert.deepEqual(ids, ['U02', 'U03', 'U04', 'U05', 'U06', 'U07', 'U08', 'U09', 'U10', 'U11', 'U12', 'U13', 'U14', 'U15', 'U16']);
  assert.deepEqual(state.slices.find((s) => s.id === 'U22').unknownDeps, []);
});

test('a range is written with an en dash, hyphen, dots or "to"', async () => {
  for (const spelling of ['S2–S4', 'S2—S4', 'S2-S4', 'S2..S4', 'S2...S4', 'S2 to S4', 'S2 – S4', 'S2 - S4', '`S2`–`S4`']) {
    const root = await repo({ '.simt/docs/plans/0001-a.md': table([['S1', spelling], ['S2'], ['S3'], ['S4'], ['S5']]) });
    assert.deepEqual(depsOf(await loadPlanState(root), 'S1').map((d) => d.split(':')[1]), ['S2', 'S3', 'S4'], spelling);
  }
});

test('a range skips the gaps between its ends and mixes with other ids', async () => {
  const root = await repo({ '.simt/docs/plans/0001-a.md': table([['Z1', 'S1–S9, S20'], ['S1'], ['S4'], ['S9'], ['S20'], ['T5']]) });
  assert.deepEqual(depsOf(await loadPlanState(root), 'Z1').map((d) => d.split(':')[1]), ['S1', 'S4', 'S9', 'S20']);
});

test('a range keeps to its prefix and to numeric order', async () => {
  const root = await repo({ '.simt/docs/plans/0001-a.md': table([['Z1', 'S2–S10'], ['S2'], ['S3'], ['S10'], ['T4'], ['S11']]) });
  assert.deepEqual(depsOf(await loadPlanState(root), 'Z1').map((d) => d.split(':')[1]), ['S2', 'S3', 'S10']);
});

test('a range in a hyphenated id scheme splits at the dash between ids', async () => {
  const root = await repo({ '.simt/docs/plans/0001-a.md': table([['Z-9', 'A-1–A-3'], ['A-1'], ['A-2'], ['A-3'], ['A-4']]) });
  assert.deepEqual(depsOf(await loadPlanState(root), 'Z-9').map((d) => d.split(':')[1]), ['A-1', 'A-2', 'A-3']);
});

test('a range may run across a document that is not the slice\'s own', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-ui.md': table([['U01', 'H01–H03']]),
    '.simt/docs/plans/0002-hardening.md': table([['H01'], ['H02'], ['H03'], ['H04']]),
  });
  assert.deepEqual(depsOf(await loadPlanState(root), 'U01').map((d) => d.split(':')[1]), ['H01', 'H02', 'H03']);
});

test('a range with a missing end names that end, and a malformed range names itself', async () => {
  const missing = await repo({ '.simt/docs/plans/0001-a.md': table([['Z1', 'S1–S9'], ['S1'], ['S2']]) });
  assert.deepEqual((await loadPlanState(missing)).slices.find((s) => s.id === 'Z1').unknownDeps, ['S9']);

  const absent = await repo({ '.simt/docs/plans/0001-a.md': table([['Z1', 'S1–S9'], ['S5']]) });
  assert.deepEqual((await loadPlanState(absent)).slices.find((s) => s.id === 'Z1').unknownDeps, ['S1']);

  const reversed = await repo({ '.simt/docs/plans/0001-a.md': table([['Z1', 'S4–S2'], ['S2'], ['S4']]) });
  assert.deepEqual((await loadPlanState(reversed)).slices.find((s) => s.id === 'Z1').unknownDeps, ['S4–S2']);

  const mixed = await repo({ '.simt/docs/plans/0001-a.md': table([['Z1', 'S2–T4'], ['S2'], ['T4']]) });
  assert.deepEqual((await loadPlanState(mixed)).slices.find((s) => s.id === 'Z1').unknownDeps, ['S2–T4']);
  const [finding] = await dependencyFindings(mixed);
  assert.equal(finding.code, 'unknown-dependency');
});

test('a range that includes the slice itself is a cycle, not a silent pass', async () => {
  const root = await repo({ '.simt/docs/plans/0001-a.md': table([['S1'], ['S2', 'S1–S3'], ['S3']]) });
  const codes = (await planLint(root, {})).findings.map((f) => f.code);
  assert.ok(codes.includes('dependency-cycle'), codes.join(', '));
});

test('plan add accepts what the linker accepts and refuses what it does not', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-ui.md': table([['U01'], ['U02'], ['U03']]),
    '.simt/docs/plans/0002-hardening.md': table([['H01'], ['H02']]),
    '.simt/docs/plans/0003-b.md': table([['S1']]),
    '.simt/docs/plans/0004-c.md': table([['S1']]),
  });
  for (const depends of ['H01', 'U01–U03', 'H01–H02, U01', '`H02`']) {
    const added = await planAdd(root, '0001', 'U09', 'Follow', { depends, dryRun: true });
    assert.equal(added.error, undefined, `${depends}: ${added.error}`);
  }
  const unknown = await planAdd(root, '0001', 'U09', 'Follow', { depends: 'NOPE', dryRun: true });
  assert.match(unknown.error, /unknown dependency "NOPE"/);
  const ambiguous = await planAdd(root, '0001', 'U09', 'Follow', { depends: 'S1', dryRun: true });
  assert.match(ambiguous.error, /ambiguous dependency "S1" matches 0003-b\.md, 0004-c\.md/);
  const brokenRange = await planAdd(root, '0001', 'U09', 'Follow', { depends: 'U01–U99', dryRun: true });
  assert.match(brokenRange.error, /unknown dependency "U99"/);
});
