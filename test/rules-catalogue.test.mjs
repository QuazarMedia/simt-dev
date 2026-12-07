// The rule catalogue and the commands that read it: `rules list`, `rules show`,
// `rules why`, the selection invariant, and the excerpt pointer. The decision corpus
// those commands read is asserted in `test/rules.test.mjs`; this half is the question
// "which rule, from where, citing what".
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { citations, byId, loadDecisions } from '../src/decisions/index.mjs';
import { loadRules, select } from '../src/projection/project.mjs';
import { fingerprint } from '../src/resolve/fingerprint.mjs';
import { cmd, simt as simtCli } from './fixture.mjs';

const run = (args) => simtCli(args, { maxBuffer: 16 << 20 });

async function scratch(files = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'simt-rules-'));
  for (const [name, body] of Object.entries(files)) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
  return dir;
}

test('rules list: is sorted by id and shows every rule exactly once', async () => {
  const { code, stdout } = await run(['rules', 'list']);
  assert.equal(code, 0);
  const rules = await loadRules();
  const ids = [...stdout.matchAll(/^\s?(\S+)\s+\d+\.\dk\s+central/gm)].map((m) => m[1]);
  assert.deepEqual(ids, [...ids].sort((a, b) => a.localeCompare(b)));
  for (const rule of rules) assert.ok(stdout.includes(rule.id), `${rule.id} missing from the catalogue`);
});

test('rules list: the title column starts at the same offset on every row', async () => {
  // `applies` is the reason this matters: its width is set by the longest signal
  // list, so a hardcoded pad pushed the title out of alignment for exactly the
  // profiles a reader most wants to compare against each other.
  const { code, stdout } = await run(['rules', 'list']);
  assert.equal(code, 0);
  const lines = stdout.split('\n');
  // The header names the title column; every row must start its title exactly
  // there. Measuring against the header rather than a hardcoded index keeps the
  // test honest about what it is protecting.
  const titleColumn = lines.find((l) => l.trimStart().startsWith('id'))?.indexOf('title');
  assert.ok(titleColumn > 0, 'header row not found');
  const rows = lines.filter((l) => /^.?\s+\S+\s+\d+\.\dk\s+central\s+\S/.test(l));
  assert.ok(rows.length >= 8, `expected every rule row, got ${rows.length}`);
  for (const rule of await loadRules()) {
    const row = rows.find((l) => l.trimStart().startsWith(rule.id));
    assert.ok(row, `${rule.id} has no row`);
    // The title begins exactly where the header says it does: the byte before the
    // title is padding, and the byte at the column is the title's first character.
    assert.equal(row[titleColumn - 1], ' ', `no padding before the title column: ${row}`);
    assert.equal(row.slice(titleColumn), rule.title, `title is not at column ${titleColumn}: ${row}`);
  }
});

test('rules list: --root marks exactly the rules that repo selects', async () => {
  const dir = await scratch({
    'monkey.jungle': '# nothing\n',
    'src/main.mc': 'class A {}',
  });
  const { code, stdout } = await run(['rules', 'list', '--root', dir]);
  assert.equal(code, 0);
  const marked = [...stdout.matchAll(/^\*(\S+)/gm)].map((m) => m[1]).sort();
  // The three always-on process rules are marked because they apply to every repository,
  // and this expected set was written while they were invisible to the catalogue (S13).
  // It was accurate about `loadRules` and wrong about the answer: these rules were in
  // this repository's region the whole time, it just could not say so.
  assert.deepEqual(marked, ['connectiq', 'core', 'intake-questions', 'slice-commit', 'test-gate', 'work/decisions']);
  // `preview-postflight` is opt-in, so no signal selects it — which is the whole reason
  // `simt-opt-in` exists, and the reason the `applies` column now says so.
  assert.ok(!marked.includes('preview-postflight'), 'an opt-in rule must not be marked on a signal alone');
  assert.match(stdout, /preview-postflight\s+\S+\s+per-surface\s+opt-in \(the repo declares it\)/);
});

test('rules list: a repo with no stack still gets core, and says so', async () => {
  const dir = await scratch({ 'notes.txt': 'x' });
  const { stdout } = await run(['rules', 'list', '--root', dir]);
  assert.ok(stdout.includes('*core'));
  assert.ok(stdout.includes('note no profile matched'), 'the note is the honest answer when nothing matched');
});

// --- show ---------------------------------------------------------------------

test('rules show: prints the body and the ADRs it cites', async () => {
  const { code, stdout } = await run(['rules', 'show', 'core']);
  assert.equal(code, 0);
  assert.ok(stdout.includes('## Git'), 'the body must be emitted, not just metadata');
  assert.match(stdout, /adrs\s+simt:ADR-001/);
});

test('rules show: an unknown id exits USAGE and suggests a near match', async () => {
  const { code, stderr } = await run(['rules', 'show', 'pyth']);
  assert.equal(code, 2);
  assert.match(stderr, /did you mean python/);
});

test('rules show: a rule citing no decision says so instead of printing an empty field', async () => {
  const { stdout } = await run(['rules', 'show', 'react-web']);
  assert.match(stdout, /NONE - no decision is cited by this rule/);
});

// --- why: rule direction ------------------------------------------------------

test('rules why: resolves a rule to the decisions that settled it', async () => {
  const { code, stdout } = await run(['rules', 'why', 'python']);
  assert.equal(code, 0);
  assert.match(stdout, /settled by 1 decision/);
  assert.match(stdout, /simt:ADR-006\s+\[package\]\s+Evidence discipline is central/);
});

test('rules why: a rule with no citation reports the absence as a finding', async () => {
  const { code, stdout } = await run(['rules', 'why', 'container']);
  assert.equal(code, 0);
  assert.match(stdout, /provenance\s+NONE/);
  assert.ok(!stdout.includes('settled by'), 'an uncited rule must not claim provenance');
});

test('rules why: names the rules that share a decision, for blast-radius thinking', async () => {
  const { stdout } = await run(['rules', 'why', 'node']);
  const share = /shares a decision with (.+)/.exec(stdout);
  assert.ok(share, 'expected a shared-decision line');
  assert.ok(share[1].includes('core'), 'core cites ADR-003 and ADR-010 too');
});

test('rules why: a citation with no record is reported, never silently dropped', async () => {
  // The rule list is real content, so the finding is asserted through the pure
  // function rather than by editing a shipped rule file.
  const rule = {
    id: 'probe',
    source: 'rules/probe.md',
    origin: 'central',
    body: 'a rule citing (ADR-999) and ADR-001',
  };
  assert.deepEqual(citations(rule.body), ['ADR-001', 'ADR-999']);
  const { decisions } = await loadDecisions();
  const index = byId(decisions);
  assert.equal(index.get('ADR-999'), undefined, 'the probe citation must be genuinely missing');
});

// --- why: ADR direction --------------------------------------------------------

test('rules why <ADR>: lists the rules that restate a decision', async () => {
  const { code, stdout } = await run(['rules', 'why', 'ADR-010']);
  assert.equal(code, 0);
  assert.match(stdout, /Invoke tools through the repo's own runner/);
  const restates = /restates\s+(.+)/.exec(stdout);
  assert.ok(restates[1].includes('core'), 'core cites ADR-010');
});

test('rules why <ADR>: a superseded record warns rather than handing back a dead ruling', async () => {
  const { code, stdout } = await run(['rules', 'why', 'ADR-011']);
  assert.equal(code, 0, 'a superseded record is not a failure; the supersession rule is working');
  assert.match(stdout, /SUPERSEDED by simt:ADR-012/);
  assert.match(stdout, /retained as evidence, not as policy/);
});

test('rules why <ADR>: an unknown record exits USAGE', async () => {
  const { code, stderr } = await run(['rules', 'why', 'ADR-999']);
  assert.equal(code, 2);
  assert.match(stderr, /no decision record ADR-999/);
  assert.match(stderr, cmd('list the known decisions with: {cli} rules decisions'));
});

test('rules why: without an argument it fails rather than guessing a rule', async () => {
  const { code, stderr } = await run(['rules', 'why']);
  assert.equal(code, 2);
  assert.match(stderr, cmd('usage: {cli} rules why'));
});

// --- the invariant that matters: selection and provenance agree ---------------

test('every rule that selection can pick names its ADR citations in the catalogue', async () => {
  // A rule with no decision is allowed, but the catalogue must show it as such
  // rather than implying provenance it does not have.
  const { stdout } = await run(['rules', 'list', '--json']);
  const payload = JSON.parse(stdout);
  for (const rule of payload.rules) {
    assert.ok(Array.isArray(rule.adrs), `${rule.id} has no adrs array in --json`);
  }
  const uncited = payload.rules.filter((r) => r.adrs.length === 0).map((r) => r.id);
  assert.ok(uncited.length > 0, 'the corpus is known to contain uncited profiles; this test would be vacuous otherwise');
});

test('select: the rules a repo receives are exactly those its own signals name', async () => {
  const dir = await scratch({ 'pyproject.toml': '[project]\nname="x"\n', Dockerfile: 'FROM node\n' });
  const rules = await loadRules(dir);
  const { stack, facts } = await fingerprint(dir);
  const { selected } = select(rules, stack, facts);
  const ids = selected.map((r) => r.id).sort();
  // container keys on has-dockerfile, python on python: a fact and a tag both select;
  // work/decisions is always-applied.
  assert.deepEqual(ids, ['container', 'core', 'python', 'work/decisions']);
});

test('select: a repo that carries .simt/knowledge receives the knowledge rule, and no other does', async () => {
  // Directory presence is the declaration, so the rule selects
  // exactly the repositories that authored inputs — and a repository without
  // them keeps the selection it always had (ADR-146's no-declaration-no-change).
  const dir = await scratch({ 'pyproject.toml': '[project]\nname="x"\n' });
  await mkdir(join(dir, '.simt', 'knowledge'), { recursive: true });
  const rules = await loadRules(dir);
  const { stack, facts } = await fingerprint(dir);
  const { selected } = select(rules, stack, facts);
  assert.ok(selected.some((r) => r.id === 'knowledge'), 'the knowledge rule was not selected for a repo that carries inputs');
  const bare = await scratch({ 'pyproject.toml': '[project]\nname="x"\n' });
  const bareSignals = await fingerprint(bare);
  const { selected: bareSelected } = select(await loadRules(bare), bareSignals.stack, bareSignals.facts);
  assert.ok(!bareSelected.some((r) => r.id === 'knowledge'), 'the knowledge rule selected a repo without inputs');
});
test('the catalogue sees the per-surface rules, and says where each came from', async () => {
  // The defect: `loadRules` reads `rules/*.md` and `rules/stacks/*.md`, which is every
  // rule that is a *stack profile*. The four per-surface rules are projected by a
  // different call inside `desiredRegion`, so they were in every repository's AGENTS.md
  // and invisible to `rules list`, `rules show` and `rules why` — an agent told to run
  // `simt rules why test-gate` got "no rule with that id" for a rule it was reading.
  const { stdout: list, code } = await run(['rules', 'list']);
  assert.equal(code, 0);
  for (const id of ['intake-questions', 'slice-commit', 'test-gate', 'preview-postflight']) {
    assert.match(list, new RegExp(`^[ *]${id}\\s`, 'm'), `${id} is missing from the catalogue`);
  }

  // `why` on one, end to end, through the shipped binary.
  const { code: whyCode, stdout: why } = await run(['rules', 'why', 'test-gate']);
  assert.equal(whyCode, 0, 'a rule the repository is reading must be resolvable by name');
  assert.match(why, /^test-gate/m);
  assert.match(why, /rules\/mdc\/test-gate\.mdc \(per-surface\)/, 'the source names the file and the kind');

  // And `show` prints a body rather than refusing.
  const { code: showCode, stdout: show } = await run(['rules', 'show', 'intake-questions']);
  assert.equal(showCode, 0);
  assert.ok(show.length > 500, 'a rule body was not printed');

  // The `origin` column distinguishes them from stack profiles. It exists so a reader
  // can tell where a rule came from, and "central" is true of every rule in the package
  // and so says nothing about this distinction.
  assert.match(list, /^[ *]intake-questions\s+\S+\s+per-surface\s/m);
});

test('a per-surface rule is not projected twice by being in the catalogue', async () => {
  // The reason this is fixed in the catalogue and not in `loadRules`: `loadRules` feeds
  // `select`, whose output `desiredRegion` renders into the region, and the per-surface
  // bodies are added separately by `ruleBodies`. Adding them to `loadRules` would put
  // every one of them in the region twice — once as a profile section, once as
  // `## Process:` — which is the duplication ADR-046 exists to prevent.
  //
  // So the assertion is on the rendered region, not on the loader: each body appears
  // exactly once, under the heading the projector gives it.
  const dir = await scratch({ 'package.json': '{"name":"x","scripts":{"test":"true"}}' });
  await run(['sync', '--root', dir, '--yes']);

  const agents = await readFile(join(dir, 'AGENTS.md'), 'utf8');
  const headings = [...agents.matchAll(/^## Process: (.+)$/gm)].map((m) => m[1].trim());
  assert.deepEqual(headings.filter((h) => h === 'test-gate' || h === 'slice-commit' || h === 'intake-questions'), ['intake-questions', 'slice-commit', 'test-gate']);

  // Each heading once, and no second copy as a profile section.
  for (const id of ['test-gate', 'slice-commit', 'intake-questions']) {
    assert.equal(
      [...agents.matchAll(new RegExp(`^## Process: ${id}$`, 'gm'))].length,
      1,
      `${id} appears more than once in the region`,
    );
  }
});

test('rules why says when it is printing an excerpt rather than the whole record', async () => {
  // Fifty-five of the sixty records carry more than two rulings, and every one of them
  // printed exactly two — under a header reading "the ruling above is the part that
  // generalises", which is a claim about the two shown and reads as a claim about all of
  // them. A reader looking for a ruling that was never printed concludes it does not
  // exist, which is the failure this whole command exists to prevent.
  //
  // The cap itself is fine; it is a budget, and `--max-bytes` exists. What was wrong is
  // that it did not say so, so "2 of 8" now travels with the answer and names the
  // command carrying the rest.
  const { loadDecisions } = await import('../src/decisions/index.mjs');
  const { decisions } = await loadDecisions();
  const excerpted = decisions.filter((d) => (d.summary.rulingCount ?? d.summary.ruled.length) > d.summary.ruled.length);
  assert.ok(excerpted.length > 20, `expected most records to be excerpted, got ${excerpted.length}`);

  // One of them, end to end through the shipped binary.
  const { code, stdout } = await run(['rules', 'why', excerpted[0].id]);
  assert.equal(code, 0);
  assert.match(stdout, /of \d+ rulings shown/, 'an excerpted record does not say it is one');

  // The pointer names a command that exists, because a remedy that does not run is the
  // defect this file's own corpus checks for in shipped text.
  const pointer = /the rest: (\S+) rules why (\S+) --all\)/;
  const m = pointer.exec(stdout);
  assert.ok(m, 'the excerpt does not name where the rest is');
  assert.equal(m[1], 'simt');
  const shown = await run(['rules', 'why', m[2], '--all']);
  assert.equal(shown.code, 0, 'the command the excerpt points at does not run');
  // And it really does contain the rest, which is the whole reason the pointer exists.
  const total = Number(/of (\d+) rulings shown/.exec(stdout)[1]);
  // Counted inside the `ruled` block only, and not by its numbering: five records
  // number their rulings `**One.**`, `**1. prose**` or leave them unnumbered, so a
  // pattern over the ordinal matches a subset and passes for all.
  const ruledBlock = (shown.stdout.match(/^ruled$\n([\s\S]*?)\n\n/m) ?? [])[1] ?? '';
  assert.equal(
    (ruledBlock.match(/^  - /gm) ?? []).length,
    total,
    'the command the excerpt points at does not print the rulings it promised',
  );

  // A record with exactly two rulings must NOT claim it is an excerpt.
  const whole = decisions.find((d) => (d.summary.rulingCount ?? 0) === d.summary.ruled.length && d.summary.ruled.length >= 2);
  if (whole) {
    const out = await run(['rules', 'why', whole.id]);
    assert.doesNotMatch(out.stdout, /rulings shown/, 'a complete record must not claim to be an excerpt');
  }
});
