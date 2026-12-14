// `simt plan archive` (plan 0004 W04's neighbour, review 0003 Q99's close-out tool).
//
// Archiving is two claims in one move: the document leaves the live directory, and its
// status says every row is finished. The refusal cases are what keep the second claim
// true — an unfinished plan, a research note, and a document already archived are each
// refused by name rather than moved anyway.

import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { planArchive } from '../src/plan/archive.mjs';
import { planDone, planStatus } from '../src/plan/index.mjs';
import { planList } from '../src/plan/list.mjs';
import { git, simt, tempDir } from './fixture.mjs';

const TRACKER = (rows, title = '# Review 0009 — a fixture') => `${title}

Status: open · 2026-11-01

| # | Slice | State |
| --- | --- | --- |
${rows.join('\n')}
`;

async function fixture(rows = ['| Q01 | first | Complete |', '| Q02 | second | Complete |'], title) {
  const root = await tempDir('archive-');
  const dir = join(root, '.simt', 'docs', 'reviews');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(dir, { recursive: true }));
  await import('node:fs/promises').then(({ writeFile }) => writeFile(join(dir, '0009-fixture-review.md'), TRACKER(rows, title)));
  return root;
}

test('a finished review moves to archive/ and its status says so', async () => {
  const root = await fixture();
  const before = await readFile(join(root, '.simt/docs/reviews/0009-fixture-review.md'), 'utf8');
  const result = await planArchive(root, 'Q01', { dryRun: false, at: Date.UTC(2026, 10, 2) });
  assert.equal(result.error, undefined);
  assert.equal(result.from, '.simt/docs/reviews/0009-fixture-review.md');
  assert.equal(result.to, '.simt/docs/reviews/archive/0009-fixture-review.md');
  assert.equal(result.changed, true);

  assert.equal(existsSync(join(root, '.simt/docs/reviews/0009-fixture-review.md')), false, 'the live copy is gone');
  const moved = await readFile(join(root, '.simt/docs/reviews/archive/0009-fixture-review.md'), 'utf8');
  assert.match(moved, /^Status: \*\*closed\*\* — 2 row\(s\): 2 Complete · 2026-11-02$/m);
  assert.equal(moved.includes('Status: open'), false, 'the open status must not survive');
  assert.equal(moved.split('\n').length, before.split('\n').length, 'no line added or lost');

  // The tracker reads the archive recursively, so a finished document is still counted.
  const status = await planStatus(root);
  assert.equal(status.totals.complete, 2);
});

test('an unfinished plan is refused unless the caller forces it', async () => {
  const root = await fixture(['| Q01 | first | Complete |', '| Q02 | second | Queued |']);
  const refused = await planArchive(root, 'Q01', { dryRun: false });
  assert.match(refused.error, /1 unfinished row\(s\): Q02/);
  assert.match(refused.remedy, /--force --yes/);
  assert.equal(existsSync(join(root, '.simt/docs/reviews/archive/0009-fixture-review.md')), false);

  const forced = await planArchive(root, 'Q01', { dryRun: false, force: true });
  assert.equal(forced.error, undefined);
  assert.equal(forced.unfinished, 1);
  const moved = await readFile(join(root, '.simt/docs/reviews/archive/0009-fixture-review.md'), 'utf8');
  // The counts are the record, so a forced archive still says what was left open.
  assert.match(moved, /2 row\(s\): 1 Queued, 1 Complete/);
});

test('a research note is refused: it is not tracked work', async () => {
  const root = await tempDir('archive-');
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(join(root, '.simt/docs/research'), { recursive: true });
  await writeFile(join(root, '.simt/docs/research/0009-notes.md'), TRACKER(['| Q01 | a | Complete |', '| Q02 | b | Complete |'], '# Notes on a fixture'));
  const result = await planArchive(root, 'Q01', { dryRun: false });
  assert.match(result.error, /neither a plan nor a review/);
  assert.equal(existsSync(join(root, '.simt/docs/research/archive')), false);
});

test('a dry run reports the destination and the status without writing either', async () => {
  const root = await fixture();
  const before = await readFile(join(root, '.simt/docs/reviews/0009-fixture-review.md'), 'utf8');
  const result = await planArchive(root, 'Q01');
  assert.equal(result.dryRun, true);
  assert.equal(result.changed, false);
  assert.equal(result.to, '.simt/docs/reviews/archive/0009-fixture-review.md');
  assert.match(result.status, /^Status: \*\*closed\*\* — 2 row\(s\): 2 Complete/);
  assert.match(result.remedy, /plan archive Q01 --yes/);
  assert.equal(await readFile(join(root, '.simt/docs/reviews/0009-fixture-review.md'), 'utf8'), before);
  assert.equal(existsSync(join(root, '.simt/docs/reviews/archive')), false);
});

test('archiving twice is refused, and an unknown name says what was looked for', async () => {
  const root = await fixture();
  await planArchive(root, 'Q01', { dryRun: false });
  const again = await planArchive(root, 'Q01', { dryRun: false });
  assert.match(again.error, /no tracked document or slice named Q01|already in an archive directory/);

  const unknown = await planArchive(root, 'nothing-like-this', { dryRun: false });
  assert.match(unknown.error, /no tracked document or slice named nothing-like-this/);
});

test('a document can be named directly, so a closed review with no rows left still archives', async () => {
  const root = await fixture();
  const result = await planArchive(root, '0009-fixture-review.md', { dryRun: false });
  assert.equal(result.error, undefined);
  assert.equal(result.to, '.simt/docs/reviews/archive/0009-fixture-review.md');
});

test('a document is named with or without .md, bare, as a prefix, or as the path plan list prints', async () => {
  const root = await fixture();
  const dir = '.simt/docs/reviews/0009-fixture-review';
  for (const name of ['0009-fixture-review', '0009-fixture-review.md', '0009', '0009.md', `${dir}`, `${dir}.md`, `./${dir}.md`, join(root, `${dir}.md`)]) {
    const result = await planArchive(root, name);
    assert.equal(result.error, undefined, name);
    assert.equal(result.from, `${dir}.md`, name);
  }
  const wrongDir = await planArchive(root, '.simt/docs/plans/0009-fixture-review.md');
  assert.match(wrongDir.error, /no tracked document or slice named/, 'a path into another directory is not this document');
  const byRow = await planArchive(root, 'Q01', { doc: `${dir}.md` });
  assert.equal(byRow.error, undefined, '--doc takes the path form too');
});

test('a document with no status line gains one under its title', async () => {
  const root = await tempDir('archive-');
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(join(root, '.simt/docs/plans'), { recursive: true });
  await writeFile(join(root, '.simt/docs/plans/0009-a-plan.md'), `# Plan 0009 — a fixture\n\n| # | Slice | State |\n| --- | --- | --- |\n| Q01 | a | Complete |\n| Q02 | b | Complete |\n`);
  const result = await planArchive(root, 'Q01', { dryRun: false });
  assert.equal(result.statusInserted, true);
  const moved = await readFile(join(root, '.simt/docs/plans/archive/0009-a-plan.md'), 'utf8');
  assert.match(moved, /^# Plan 0009 — a fixture\n\nStatus: \*\*closed\*\* — 2 row\(s\): 2 Complete/m);
});

test('planArchive supports custom archivableKinds, CRLF preservation, --force remedy, --doc, and write lock concurrency (PS03)', async () => {
  const root = await tempDir('archive-ps03-');
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(join(root, 'notes/rfcs'), { recursive: true });
  await mkdir(join(root, 'docs/plans/archive'), { recursive: true });
  await writeFile(join(root, 'simt.json'), JSON.stringify({
    id: 'custom-arch',
    plans: {
      directories: [
        { kind: 'plans', word: 'plan', path: 'docs/plans' },
        { kind: 'rfcs', word: 'rfc', path: 'notes/rfcs' },
      ],
      archivableKinds: ['plans', 'rfcs'],
    },
  }));
  await writeFile(
    join(root, 'notes/rfcs/0001-rfc.md'),
    '# Custom RFC Title\r\n\r\nStatus: open\r\n\r\n| ID | Slice | State |\r\n| --- | --- | --- |\r\n| R01 | one | Complete |\r\n| R02 | two | Queued |\r\n',
  );
  // Already-archived collision on R01 must not block archiving the active doc.
  await writeFile(
    join(root, 'docs/plans/archive/0000-old.md'),
    '# Old Plan\n\n| ID | Slice | State |\n| --- | --- | --- |\n| R01 | old | Complete |\n',
  );

  // Forced dry-run includes --force in remedy.
  const dryForce = await planArchive(root, 'R01', { dryRun: true, force: true });
  assert.equal(dryForce.error, undefined);
  assert.match(dryForce.remedy, /--force --yes/);

  // Concurrent planDone + planArchive under write lock never loses the row update.
  const [doneRes, archRes] = await Promise.all([
    planDone(root, 'R02', { dryRun: false }),
    planArchive(root, '0001-rfc.md', { dryRun: false, force: true }),
  ]);
  if (doneRes.error) {
    // Archive ran first and moved the file; done failed cleanly without resurrecting it.
    assert.match(doneRes.error, /cannot re-read/);
    assert.equal(archRes.error, undefined);
  } else {
    // Done ran first; archive re-read under the lock and recorded 2 Complete!
    assert.equal(archRes.error, undefined);
    const archivedText = await readFile(join(root, 'notes/rfcs/archive/0001-rfc.md'), 'utf8');
    assert.match(archivedText, /2 Complete/);
    assert.equal(archivedText.includes('\r\n'), true, 'CRLF preserved');
  }
});


// plans.archiveDirectory (ADR-332): the folder `plan archive` files closed work in, and the
// folder the tracker reads as closed, are one setting. These cases use `docs/plans`, which
// the default template adopts because it exists, and a finished plan beside a folder the
// repository already keeps its closed plans in.

const ENV = { SIMT_DEV_WORKSPACE: 'off' };

async function put(root, path, body) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), body);
}

const FINISHED = (id, title) => TRACKER([`| ${id}1 | first | Complete |`, `| ${id}2 | second | Complete |`], title);

/** A repository with one live finished plan, `Q`, and plans already closed under `completed/` and `archive/`. */
async function closedFolders(plans) {
  const root = await tempDir('archive-dir-');
  await put(root, 'simt.json', `${JSON.stringify({ id: 'archive-dir', ...(plans === undefined ? {} : { plans }) })}\n`);
  await put(root, 'docs/plans/0002-done-plan.md', FINISHED('Q', '# Plan 0002 — done'));
  await put(root, 'docs/plans/completed/0001-closed-plan.md', FINISHED('P', '# Plan 0001 — closed'));
  await put(root, 'docs/plans/archive/0000-legacy-plan.md', FINISHED('L', '# Plan 0000 — legacy'));
  return root;
}

const planPaths = async (root, options) => (await planList(root, options)).documents.map((doc) => doc.path);

test('with archiveDirectory unset the move still goes to archive/ and completed/ is live work', async () => {
  const root = await closedFolders();
  assert.deepEqual(await planPaths(root, { archivedOnly: true }), ['docs/plans/archive/0000-legacy-plan.md']);
  const result = await planArchive(root, 'Q1', { dryRun: false });
  assert.equal(result.error, undefined);
  assert.equal(result.to, 'docs/plans/archive/0002-done-plan.md');
  assert.equal(existsSync(join(root, 'docs/plans/archive/0002-done-plan.md')), true);
});

test('a configured archiveDirectory moves a finished plan into the existing folder and reports it archived', async () => {
  const root = await closedFolders({ archiveDirectory: 'completed' });
  assert.deepEqual(await planPaths(root, { archivedOnly: true }), ['docs/plans/completed/0001-closed-plan.md']);
  assert.equal((await planStatus(root)).archived.documents, 1);

  const dry = await planArchive(root, 'Q1', { at: Date.UTC(2026, 11, 13) });
  assert.equal(dry.error, undefined);
  assert.equal(dry.dryRun, true);
  assert.equal(dry.from, 'docs/plans/0002-done-plan.md');
  assert.equal(dry.to, 'docs/plans/completed/0002-done-plan.md');
  assert.equal(existsSync(join(root, 'docs/plans/0002-done-plan.md')), true, 'a dry run moves nothing');

  const applied = await planArchive(root, 'Q1', { dryRun: false, at: Date.UTC(2026, 11, 13) });
  assert.equal(applied.error, undefined);
  assert.equal(applied.to, 'docs/plans/completed/0002-done-plan.md');
  assert.equal(existsSync(join(root, 'docs/plans/0002-done-plan.md')), false, 'the live copy is gone');
  const moved = await readFile(join(root, 'docs/plans/completed/0002-done-plan.md'), 'utf8');
  assert.match(moved, /^Status: \*\*closed\*\* — 2 row\(s\): 2 Complete · 2026-12-13$/m);

  // The move created no second folder: the plan went where the repository already files closed work.
  assert.deepEqual((await readdir(join(root, 'docs/plans'))).sort(), ['archive', 'completed']);
  const status = await planStatus(root);
  assert.equal(status.archived.documents, 2);
  assert.equal((await planList(root, { archivedOnly: true })).documents.every((doc) => doc.archived), true);
  assert.deepEqual(await planPaths(root, { archivedOnly: true }), [
    'docs/plans/completed/0001-closed-plan.md',
    'docs/plans/completed/0002-done-plan.md',
  ]);
});

test('a plan already under the configured directory is archived: the tracker counts it and archive refuses it', async () => {
  const root = await closedFolders({ archiveDirectory: 'completed' });
  const refused = await planArchive(root, 'P1', { dryRun: false });
  assert.match(refused.error, /0001-closed-plan\.md is already in an archive directory \(completed\/\)/);
  const listed = await planList(root);
  assert.equal(listed.archived, 1);
  assert.deepEqual(listed.archivedByKind.plans, 1);
  assert.equal(listed.documents.some((doc) => doc.path.includes('/completed/')), false, 'active listings leave it out');
  const status = await planStatus(root, { archived: true });
  assert.deepEqual(status.documents.map((doc) => [doc.name, doc.archived]), [['0001-closed-plan.md', true]]);
  assert.equal(status.ready, 0, 'a closed document offers no ready work');
});

test('the archive/ convention is not archived once another directory is configured, and the reverse', async () => {
  const configured = await closedFolders({ archiveDirectory: 'completed' });
  // The default name carries no special meaning any more: archive/ holds live documents here.
  assert.deepEqual(await planPaths(configured), [
    'docs/plans/0002-done-plan.md',
    'docs/plans/archive/0000-legacy-plan.md',
  ]);
  // So archiving the document that sits in archive/ moves it into completed/ beside it.
  const nested = await planArchive(configured, 'L1');
  assert.equal(nested.error, undefined);
  assert.equal(nested.to, 'docs/plans/archive/completed/0000-legacy-plan.md');

  const unset = await closedFolders();
  assert.deepEqual(await planPaths(unset), [
    'docs/plans/0002-done-plan.md',
    'docs/plans/completed/0001-closed-plan.md',
  ]);
  assert.deepEqual(await planPaths(unset, { archivedOnly: true }), ['docs/plans/archive/0000-legacy-plan.md']);
});

test('the dry-run text, the applied text and the rewritten references all name the configured folder', async () => {
  const root = await closedFolders({ archiveDirectory: 'completed' });
  await put(root, 'README.md', 'The plan lives at docs/plans/0002-done-plan.md for now.\n');
  await git(['-C', root, 'init', '-q']);
  await git(['-C', root, 'add', '-A']);

  const dry = await simt(['plan', 'archive', 'Q1', '--root', root], { env: ENV });
  assert.equal(dry.code, 0, dry.stderr);
  assert.match(dry.stdout, /dry-run\s+docs\/plans\/0002-done-plan\.md -> docs\/plans\/completed\/0002-done-plan\.md/);
  assert.equal(dry.stdout.includes('archive/'), false, dry.stdout);
  assert.match(dry.stdout, /README\.md\n\s+line 1\s+path\s+docs\/plans\/0002-done-plan\.md -> docs\/plans\/completed\/0002-done-plan\.md/);
  assert.match(dry.stdout, /plan archive Q1 --yes/);

  const applied = await simt(['plan', 'archive', 'Q1', '--root', root, '--yes'], { env: ENV });
  assert.equal(applied.code, 0, applied.stderr);
  assert.match(applied.stdout, /archived\s+docs\/plans\/0002-done-plan\.md -> docs\/plans\/completed\/0002-done-plan\.md/);
  assert.match(applied.stdout, /1 updated in 1 file/);
  assert.equal(await readFile(join(root, 'README.md'), 'utf8'), 'The plan lives at docs/plans/completed/0002-done-plan.md for now.\n');

  const again = await simt(['plan', 'archive', 'Q1', '--root', root, '--yes'], { env: ENV });
  assert.notEqual(again.code, 0);
  assert.match(again.stderr, /already in an archive directory \(completed\/\)/);
});

test('a configured directory that is a link out of the repository is refused before anything is created', async () => {
  const root = await closedFolders({ archiveDirectory: 'shelf' });
  const outside = await tempDir('archive-outside-');
  await symlink(outside, join(root, 'docs/plans/shelf'));

  for (const dryRun of [true, false]) {
    const result = await planArchive(root, 'Q1', { dryRun });
    assert.match(result.error, /cannot archive into docs\/plans\/shelf: it resolves outside the repository/, `dryRun ${dryRun}`);
    assert.match(result.remedy, /conf set plans\.archiveDirectory/);
  }
  assert.deepEqual(await readdir(outside), [], 'nothing was written through the link');
  assert.equal(existsSync(join(root, 'docs/plans/0002-done-plan.md')), true, 'the live document stayed');
});
