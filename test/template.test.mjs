// The tracker template (review 0003 Q92).
//
// `plan/template.mjs` turns the delivered `templates/plan/tracker.json`, or a repository's
// `plans` overlay on it, into the format every plan command parses with. It had no direct
// test: the plan suite reaches it through `simt plan` in a child process, so a rejected
// template and an accepted one looked the same from there - both produced a plan command
// that said something.
//
// What is asserted here is the validation itself: the overlay replaces only the section it
// names, and every key that would silently index the wrong directory is refused with a
// message a reader can act on.

import assert from 'node:assert/strict';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { DEFAULT_DIRECTORIES, loadFormat } from '../src/plan/template.mjs';
import { tempDir } from './fixture.mjs';

const DELIVERED = JSON.parse(await readFile(new URL('../templates/plan/tracker.json', import.meta.url), 'utf8'));

async function rootWith(plans = null) {
  const root = await tempDir('template-');
  if (plans !== null) await writeFile(join(root, 'simt.json'), `${JSON.stringify({ id: 'fixture', plans }, null, 2)}\n`);
  return root;
}

test('a repository with no manifest gets the delivered tracker', async () => {
  const { format, error } = await loadFormat(await rootWith());
  assert.equal(error, undefined);
  assert.equal(format.name, 'tracker');
  assert.deepEqual(format.directories.map((d) => d.path), DEFAULT_DIRECTORIES);
  assert.deepEqual(DEFAULT_DIRECTORIES, ['.simt/docs/plans', '.simt/docs/research', '.simt/docs/reviews']);
  assert.ok(format.known.size > 1, 'the template declares no states');
});

test('the delivered row id takes dots between digits and refuses the malformed edges (ADR-315)', async () => {
  const { format } = await loadFormat(await rootWith());
  // The dot group is zero or more, so the change only adds: every single-segment
  // form the pattern always accepted still matches, and no repository that
  // tracked S01-style rows finds its tracker unreadable on upgrade.
  for (const id of ['S01', '0002', 'S-01', 'S 01', 'A1', '1', 'M1']) {
    assert.ok(format.idRe.test(id), id);
  }
  for (const id of ['X23.234', 'DF23.4.1234', '1.2', 'S01.2.3.4']) {
    assert.ok(format.idRe.test(id), id);
  }
  for (const id of ['.DFR243', 'IJ.234', 'JI234.', 'jih23..4', 'X23.', 'X23..4', '.23', 'X23.Y4', 'S-.2']) {
    assert.equal(format.idRe.test(id), false, id);
  }
});

test('the delivered row id takes dashes between digits and refuses the malformed edges (ADR-316)', async () => {
  const { format } = await loadFormat(await rootWith());
  // The dash group is zero or more and the letter/digit separator is untouched, so the
  // change only adds: every id the pattern accepted before still matches, including the
  // S-01 / S 01 / TASK-12 forms ADR-315 ruling 2 keeps readable on upgrade.
  for (const id of ['S01', '0002', 'S-01', 'S 01', 'TASK-12', 'A1', '1', 'M1']) {
    assert.ok(format.idRe.test(id), id);
  }
  for (const id of ['X23.234', 'DF23.4.1234', 'R17-11', 'R17-25', 'R17-28', '1-2', 'X23.234-5678', 'R17-11.5']) {
    assert.ok(format.idRe.test(id), id);
  }
  for (const id of ['-Y788', 'GH676-', 'R17-', 'R17--11', '-R17', 'R17-Y11', 'X23-']) {
    assert.equal(format.idRe.test(id), false, id);
  }
});

test('a directory without a path defaults to .simt/docs/<kind>, and a declared path wins (ADR-304)', async () => {
  const { format, error } = await loadFormat(await rootWith({
    directories: [
      { kind: 'plans', word: 'plan' },
      { kind: 'research', word: 'research', path: 'docs/research' },
      { kind: 'rfcs', word: 'rfc' },
    ],
  }));
  assert.equal(error, undefined);
  assert.deepEqual(format.directories.map((d) => d.path), ['.simt/docs/plans', 'docs/research', '.simt/docs/rfcs']);
});

test('an omitted path adopts an existing docs/<kind> or doc/<kind> before the default (ADR-304)', async () => {
  const root = await rootWith();
  await mkdir(join(root, 'docs', 'plans'), { recursive: true });
  await mkdir(join(root, 'doc', 'reviews'), { recursive: true });
  const { format, error } = await loadFormat(root);
  assert.equal(error, undefined);
  assert.deepEqual(format.directories.map((d) => d.path), ['docs/plans', '.simt/docs/research', 'doc/reviews']);
});

test('docs wins over doc, a file is not adopted, and a declared path beats adoption (ADR-304)', async () => {
  const root = await rootWith({
    directories: [
      { kind: 'plans', word: 'plan' },
      { kind: 'research', word: 'research' },
      { kind: 'reviews', word: 'review', path: 'elsewhere/reviews' },
    ],
  });
  await mkdir(join(root, 'docs', 'plans'), { recursive: true });
  await mkdir(join(root, 'doc', 'plans'), { recursive: true });
  await mkdir(join(root, 'docs', 'reviews'), { recursive: true });
  await mkdir(join(root, 'doc'), { recursive: true });
  await writeFile(join(root, 'doc', 'research'), 'not a directory\n');
  const { format, error } = await loadFormat(root);
  assert.equal(error, undefined);
  assert.deepEqual(format.directories.map((d) => d.path), ['docs/plans', '.simt/docs/research', 'elsewhere/reviews']);
});

test('a plans key replaces the section it names and leaves the rest delivered', async () => {
  const { format } = await loadFormat(await rootWith({ columns: { state: ['Status'], depends: [] } }));
  // The overlay wins where it speaks...
  assert.deepEqual(format.stateHeaders, ['status']);
  assert.deepEqual(format.dependsHeaders, []);
  // ...and says nothing about the directories, which stay as delivered.
  assert.deepEqual(format.directories.map((d) => d.path), DEFAULT_DIRECTORIES);
});

test('an unknown key is refused rather than ignored', async () => {
  // A key this file does not know is a key that would index nothing while looking applied.
  const { error, remedy } = await loadFormat(await rootWith({ colours: { done: 'green' } }));
  assert.match(error, /unknown colours/);
  assert.match(remedy, /fix the plans key in simt\.json/);
});

test('a template that cannot be ready, parsed or read is refused with its own reason', async () => {
  const cases = [
    [{ states: [] }, /states must list at least one state/],
    [{ ready: 'nowhere' }, /ready must name a state/],
    [{ dependency: { separators: 'abc' } }, /dependency.separators must be punctuation/],
    [{ dependency: { separators: '' } }, /dependency.separators must be one to eight characters/],
    [{ section: { depth: 9 } }, /section.depth must be from 1 to 6/],
    [{ columns: { state: ['bad|header'] } }, /a header containing a pipe or a newline/],
    [{ id: { pattern: '(' } }, /id.pattern is not a valid pattern/],
    [{ directories: [{ kind: 'plans', path: 'docs/plans', naming: 'weekly' }] }, /naming must be/],
  ];
  for (const [plans, expected] of cases) {
    const { error } = await loadFormat(await rootWith(plans));
    assert.match(error ?? '', expected, JSON.stringify(plans));
  }
});

test('two directories cannot share a kind, a word or a path', async () => {
  const dupes = [
    [{ kind: 'plan', path: 'docs/plans' }, { kind: 'plan', path: 'docs/other' }],
    [{ kind: 'plan', path: 'docs/plans' }, { kind: 'review', word: 'plan', path: 'docs/reviews' }],
    [{ kind: 'plan', path: 'docs/plans' }, { kind: 'review', path: 'docs/plans' }],
  ];
  for (const directories of dupes) {
    const { error } = await loadFormat(await rootWith({ directories }));
    assert.match(error ?? '', /is listed twice/, JSON.stringify(directories));
  }
});

test('a directory outside the repository is not a directory this tracker can have', async () => {
  for (const path of ['/etc', '../elsewhere', 'docs/../../out', './']) {
    const { error } = await loadFormat(await rootWith({ directories: [{ kind: 'plan', path }] }));
    assert.match(error ?? '', /path must be a directory inside the repository/, path);
  }
});

test('a state cell is read by its longest matching word, and anything else is unknown', async () => {
  const { format } = await loadFormat(await rootWith());
  const [first] = format.order;
  assert.equal(format.readState(`**${format.canonical(first)}**`), first);
  // A note after the state does not make the state unknown.
  assert.equal(format.readState(`${format.canonical(first)} (since Monday)`), first);
  assert.equal(format.readState('a word no state claims'), 'unknown');
  assert.equal(format.readState(''), 'unknown');
  assert.equal(format.canonical('a word no state claims'), null);
});

test('readState enforces word boundaries so prefixes never match unrelated words', async () => {
  const root = await rootWith({
    states: [
      { id: 'open', write: 'Open', read: ['open'] },
      { id: 'in', write: 'In', read: ['in'] },
      { id: 'done', write: 'Done', read: ['done'], satisfies: true },
    ],
    ready: 'open',
  });
  const { format } = await loadFormat(root);
  assert.equal(format.readState('donkey'), 'unknown');
  assert.equal(format.readState('incomplete'), 'unknown');
  assert.equal(format.readState('opened'), 'unknown');
  assert.equal(format.readState('done (verified)'), 'done');
  assert.equal(format.readState('done — verified'), 'done');
  assert.equal(format.readState('in: progress'), 'in');
  assert.equal(format.readState('`done`'), 'done');
});

test('the delivered tracker carries files and priority columns and a blocked role', async () => {
  const { format } = await loadFormat(await rootWith());
  const research = format.directories.find((dir) => dir.kind === 'research');
  assert.equal(research.naming, 'date');
  assert.equal(format.directories.find((dir) => dir.kind === 'plans').naming, 'number');
  assert.ok(format.filesHeaders.includes('files'));
  assert.ok(format.priorityHeaders.includes('priority'));
  assert.equal(format.blockedWrite, 'Blocked');
  assert.equal(format.readState('blocked'), 'blocked');
});

test('an external template replaces the delivered body and stays inside the repository', async () => {
  const root = await rootWith({ template: 'templates/custom.json' });
  await mkdir(join(root, 'templates'), { recursive: true });
  await writeFile(join(root, 'templates', 'custom.json'), JSON.stringify({ ...structuredClone(DELIVERED), name: 'custom' }));
  const { format, error, template, config } = await loadFormat(root);
  assert.equal(error, undefined);
  assert.equal(format.name, 'custom');
  assert.equal(template.path, join(root, 'templates', 'custom.json'));
  assert.equal(config.slice.landStrategy, 'merge');
});

test('a template path that escapes the repository is refused before it is read', async () => {
  for (const value of ['../outside.json', '/tmp/outside.json', 'docs/../../out.json']) {
    const { error } = await loadFormat(await rootWith({ template: value }));
    assert.ok(error, value);
  }
  // A symlink inside the repository is still a read outside it once resolved.
  const root = await rootWith({ template: 'link.json' });
  const outside = await tempDir('template-outside-');
  await writeFile(join(outside, 't.json'), JSON.stringify(DELIVERED));
  await symlink(join(outside, 't.json'), join(root, 'link.json'));
  const { error } = await loadFormat(root);
  assert.match(error, /must stay inside the repository/);
});

test('a template file that cannot be read or parsed is refused with its own reason', async () => {
  const missing = await loadFormat(await rootWith({ template: 'templates/missing.json' }));
  assert.match(missing.error, /could not be read/);
  const root = await rootWith({ template: 'bad.json' });
  await writeFile(join(root, 'bad.json'), '{ nope');
  assert.match((await loadFormat(root)).error, /is not valid JSON/);
  const unknownPreset = await loadFormat(await rootWith({ template: 'no-such-preset' }));
  assert.match(unknownPreset.error, /built-in template no-such-preset could not be read/);
});

test('configuration-only keys compile to policies and never enter the template', async () => {
  const { format, config, error } = await loadFormat(await rootWith({
    slice: { landStrategy: 'squash', reviewGate: true },
    selection: { strategy: 'unblock' },
    limits: { maxFiles: 10 },
    archivableKinds: ['plans'],
  }));
  assert.equal(error, undefined);
  assert.equal(format.name, 'tracker');
  assert.equal(config.slice.landStrategy, 'squash');
  assert.equal(config.slice.reviewGate, true);
  assert.equal(config.selection.strategy, 'unblock');
  assert.equal(config.limits.maxFiles, 10);
  assert.deepEqual(config.archivableKinds, ['plans']);
  assert.match((await loadFormat(await rootWith({ slice: { nope: 1 } }))).error, /slice has unknown nope/);
  assert.match((await loadFormat(await rootWith({ selection: { strategy: 'random' } }))).error, /selection.strategy must be one of/);
});

test('archiveDirectory defaults to archive, compiles when declared, and accepts one directory name only (ADR-332)', async () => {
  assert.equal((await loadFormat(await rootWith())).config.archiveDirectory, 'archive');
  assert.equal((await loadFormat(await rootWith({ archivableKinds: ['plans'] }))).config.archiveDirectory, 'archive');
  for (const name of ['completed', 'archive', 'done-2026', 'terminé', '_old', '.closed', 'a b', 'x'.repeat(64)]) {
    const { config, error } = await loadFormat(await rootWith({ archiveDirectory: name }));
    assert.equal(error, undefined, name);
    assert.equal(config.archiveDirectory, name);
  }

  const refused = {
    '': /must be a non-empty directory name/,
    '.': /must not be "\." or "\.\." or made only of dots/,
    '..': /made only of dots/,
    '...': /made only of dots/,
    '../x': /must be one directory name/,
    'a/b': /must be one directory name/,
    'a\\b': /must be one directory name/,
    '/etc': /must be one directory name/,
    'completed/': /must be one directory name/,
    ' completed': /leading or trailing whitespace/,
    'completed ': /leading or trailing whitespace/,
    'a\u0000b': /control characters/,
    'a\nb': /control characters/,
    'a\u202eb': /control characters/,
    ['x'.repeat(65)]: /at most 64 characters/,
  };
  for (const [name, match] of Object.entries(refused)) {
    const { error } = await loadFormat(await rootWith({ archiveDirectory: name }));
    assert.match(error ?? '', match, JSON.stringify(name));
  }
  for (const value of [5, null, ['completed'], { name: 'completed' }, true]) {
    const { error } = await loadFormat(await rootWith({ archiveDirectory: value }));
    assert.match(error ?? '', /archiveDirectory must be a non-empty directory name/, JSON.stringify(value));
  }
});

test('an x- key belongs to the repository and is carried, not compiled', async () => {
  const { error, format } = await loadFormat(await rootWith({ 'x-mine': { anything: true } }));
  assert.equal(error, undefined);
  assert.equal(format.name, 'tracker');
});

test('the delivered tracker scaffolds milestones for research and slices elsewhere (ADR-302)', async () => {
  const { format } = await loadFormat(await rootWith());
  assert.equal(format.directories.find((dir) => dir.kind === 'research').shape, 'milestones');
  assert.equal(format.directories.find((dir) => dir.kind === 'plans').shape, 'slices');
  assert.equal(format.directories.find((dir) => dir.kind === 'reviews').shape, 'slices');
  assert.ok(format.idHeaders.includes('milestone'));
  assert.deepEqual(format.planHeaders, ['plan']);
  assert.equal(format.directories.find((dir) => dir.kind === 'reviews').skeleton, 'review');
  assert.equal(format.directories.find((dir) => dir.kind === 'plans').skeleton, 'plan');
});

test('shape is validated, and a directory that omits it keeps the slice tracker', async () => {
  const bad = await loadFormat(await rootWith({ directories: [{ kind: 'plans', path: 'docs/plans', shape: 'weekly' }] }));
  assert.match(bad.error, /shape must be one of slices, milestones/);
  const { format, error } = await loadFormat(await rootWith({ directories: [{ kind: 'plans', path: 'docs/plans' }] }));
  assert.equal(error, undefined);
  assert.equal(format.directories[0].shape, 'slices');
});

test('skeleton is validated, and a directory that omits it keeps the plan scaffold (ADR-303)', async () => {
  const bad = await loadFormat(await rootWith({ directories: [{ kind: 'reviews', word: 'review', path: 'docs/reviews', skeleton: 'audit' }] }));
  assert.match(bad.error, /skeleton must be one of plan, review/);
  const { format, error } = await loadFormat(await rootWith({ directories: [{ kind: 'plans', path: 'docs/plans' }] }));
  assert.equal(error, undefined);
  assert.equal(format.directories[0].skeleton, 'plan');
});

test('a template written before the Plan column existed still compiles (ADR-302)', async () => {
  const root = await rootWith({ template: 'templates/legacy.json' });
  await mkdir(join(root, 'templates'), { recursive: true });
  const legacy = structuredClone(DELIVERED);
  delete legacy.columns.plan;
  await writeFile(join(root, 'templates', 'legacy.json'), JSON.stringify(legacy));
  const { format, error } = await loadFormat(root);
  assert.equal(error, undefined);
  assert.deepEqual(format.planHeaders, []);
});
