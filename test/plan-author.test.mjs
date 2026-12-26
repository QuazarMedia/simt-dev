import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';

import { planAdd, planLint, planNew } from '../src/plan/index.mjs';
import { parseSliceSection } from '../src/plan/brief.mjs';
import { keepTemp } from './fixture.mjs';

const BIN = resolve('bin/simt.mjs');

async function repo(files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'simt-plan-author-'));
  keepTemp(root);
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
  return root;
}

function cli(args) {
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1' },
    });
    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    return { code: error.status ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('planNew allocates sequential numbers across active and archived dirs, previews before --yes, and round-trips through undo (PS07)', async () => {
  const root = await repo({
    '.simt/docs/plans/0002-active.md': '# Plan 0002\n',
    '.simt/docs/plans/archive/0005-old.md': '# Plan 0005\n',
  });

  const preview = cli(['plan', 'new', 'Cache Layer', '--lanes', 'cache,api', '--diff', '--root', root]);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /dry-run\s+.simt\/docs\/plans\/0006-cache-layer\.md/);
  assert.equal(existsSync(join(root, '.simt/docs/plans/0006-cache-layer.md')), false);

  const created = cli(['plan', 'new', 'Cache Layer', '--lanes', 'cache,api', '--yes', '--root', root]);
  assert.equal(created.code, 0, created.stderr);
  assert.match(created.stdout, /created\s+.simt\/docs\/plans\/0006-cache-layer\.md/);
  const file = join(root, '.simt/docs/plans/0006-cache-layer.md');
  assert.equal(existsSync(file), true);
  const body = await readFile(file, 'utf8');
  assert.match(body, /^# Plan 0006 — Cache Layer/);
  assert.match(body, /Lanes: cache, api/);

  // Passes planLint cleanly.
  const lint = await planLint(root);
  assert.equal(lint.ok, true, JSON.stringify(lint.findings));

  // Round-trips through undo.
  const undone = cli(['undo', '--yes', '--root', root]);
  assert.equal(undone.code, 0, undone.stderr);
  assert.equal(existsSync(file), false);
});

test('planNew respects custom repository templates and kind selection (PS07)', async () => {
  const root = await repo({
    'templates/custom.json': JSON.stringify({
      name: 'custom-tpl',
      directories: [
        { kind: 'rfcs', word: 'rfc', path: 'docs/rfcs' },
      ],
      id: { pattern: '^R[0-9]{2}$', headers: ['id'] },
      columns: {
        state: ['status'],
        depends: ['needs'],
        title: ['deliverable'],
        evidence: ['proof'],
        tier: [],
        lane: [],
        reviewer: [],
        files: [],
        priority: [],
      },
      states: [
        { id: 'queued', write: 'Open', read: ['open'] },
        { id: 'done', write: 'Closed', read: ['closed'], satisfies: true },
      ],
      ready: 'queued',
      dependency: { empty: ['none'], separators: ',', notes: true, group: '^wave\\s+(.+)$' },
      wave: { label: ['wave'], members: ['items'] },
      section: { depth: 3 },
    }),
  });

  const res = await planNew(root, 'Custom Spec', {
    template: 'templates/custom.json',
    kind: 'rfcs',
    dryRun: false,
  });
  assert.equal(res.created, true, res.error);
  assert.equal(res.path, 'docs/rfcs/0001-custom-spec.md');
  const body = await readFile(join(root, res.path), 'utf8');
  assert.match(body, /^# Rfc 0001 — Custom Spec/);
  assert.match(body, /\| ID \| Deliverable \| Needs \| Status \| Proof \|/);
  assert.match(body, /\| R01 \|/);
});

test('a directory named by date files a research document under the day, not a sequence number', async () => {
  const root = await repo();
  const at = Date.parse('2026-12-07T10:00:00Z');
  const first = await planNew(root, 'Retrieval Notes', { kind: 'research', dryRun: false, at });
  assert.equal(first.created, true, first.error);
  assert.equal(first.path, '.simt/docs/research/2026-12-07-retrieval-notes.md');
  assert.equal(first.number, null);
  assert.equal(first.date, '2026-12-07');
  const body = await readFile(join(root, first.path), 'utf8');
  assert.match(body, /^# Research 2026-12-07 — Retrieval Notes/);

  // The date is the identity, so a second document that day takes a suffix.
  const second = await planNew(root, 'Retrieval Notes', { kind: 'research', dryRun: false, at });
  assert.equal(second.path, '.simt/docs/research/2026-12-07-retrieval-notes-2.md');

  // The same repository still numbers a plan document.
  const plan = await planNew(root, 'Cache Layer', { dryRun: false, at });
  assert.equal(plan.path, '.simt/docs/plans/0001-cache-layer.md');
  assert.equal(plan.number, '0001');
});

test('planAdd preserves column order, rejects duplicates/bad IDs/unknown deps, updates waves, and handles concurrent writes (PS07)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-work.md': `# Work

## Waves

| Wave | Slices |
| --- | --- |
| **0: core** | S01 |

## Tracker

| ID | State | Slice | Lane | Tier | Depends on | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| S01 | Queued | init | core | M | — | — |

### S01 — init

**Accept.** passes.
`,
  });

  // Reject bad ID
  const badId = await planAdd(root, '0001', 'bad_id_!!!', 'Bad');
  assert.match(badId.error ?? '', /does not match template pattern/);

  // Reject duplicate ID
  const dup = await planAdd(root, '0001', 'S01', 'Dup');
  assert.match(dup.error ?? '', /duplicate slice id S01/);

  // Reject unknown dependency unless --force
  const badDep = await planAdd(root, '0001', 'S02', 'Follow', { depends: 'NOPE' });
  assert.match(badDep.error ?? '', /unknown dependency "NOPE"/);

  // Preview with --diff does not modify disk
  const preview = cli(['plan', 'add', '0001', 'S02', 'Second', '--depends', 'S01', '--tier', 'L', '--lane', 'core', '--wave', '0', '--diff', '--root', root]);
  assert.equal(preview.code, 0, preview.stderr);
  assert.match(preview.stdout, /dry-run\s+S02\s+0001-work\.md/);
  assert.doesNotMatch(await readFile(join(root, '.simt/docs/plans/0001-work.md'), 'utf8'), /\| S02 \|/);

  // Concurrent writes both land cleanly under withWriteLock
  const [r1, r2] = await Promise.all([
    planAdd(root, '0001', 'S02', 'Second', { depends: 'S01', tier: 'L', lane: 'core', wave: '0', dryRun: false }),
    planAdd(root, '0001', 'S03', 'Third', { depends: 'S01', tier: 'S', lane: 'ui', wave: '1', dryRun: false }),
  ]);
  assert.equal(r1.changed, true, r1.error);
  assert.equal(r2.changed, true, r2.error);

  const finalBody = await readFile(join(root, '.simt/docs/plans/0001-work.md'), 'utf8');
  // Column order preserved: ID | State | Slice | Lane | Tier | Depends on | SHA / evidence
  assert.match(finalBody, /\| S02 \| Queued \| Second \| core \| L \| S01 \| — \|/);
  assert.match(finalBody, /\| S03 \| Queued \| Third \| ui \| S \| S01 \| — \|/);
  assert.match(finalBody, /\*\*0: core\*\* \| S01, S02/);
  assert.match(finalBody, /\*\*1\*\* \| S03/);

  const lint = await planLint(root);
  assert.equal(lint.ok, true, JSON.stringify(lint.findings));
});

test('planAdd takes a dotted row id under the delivered pattern, and refuses the malformed edges (ADR-315)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-work.md': `# Work

## Waves

| Wave | Slices |
| --- | --- |
| **0: core** | X23 |

## Tracker

| ID | State | Slice | Lane | Tier | Depends on | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| X23 | Queued | init | core | M | — | — |

### X23 — init

**Accept.** passes.
`,
  });

  // The malformed edges the pattern refuses never reach the writer.
  for (const bad of ['.DFR243', 'IJ.234', 'JI234.', 'jih23..4']) {
    const refused = await planAdd(root, '0001', bad, 'Bad');
    assert.match(refused.error ?? '', /does not match template pattern/, bad);
  }

  // A dotted id is accepted, written as a row, and its dependency on the
  // undotted row resolves through the same linker the lint reads.
  const added = await planAdd(root, '0001', 'X23.234', 'Dotted', { depends: 'X23', tier: 'L', lane: 'core', dryRun: false });
  assert.equal(added.error, undefined, added.error);
  assert.equal(added.changed, true);
  const body = await readFile(join(root, '.simt/docs/plans/0001-work.md'), 'utf8');
  assert.match(body, /\| X23\.234 \| Queued \| Dotted \| core \| L \| X23 \| — \|/);

  const lint = await planLint(root);
  assert.equal(lint.ok, true, JSON.stringify(lint.findings));
});

test('planAdd takes a dashed row id under the delivered pattern, and refuses the malformed edges (ADR-316)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-work.md': `# Work

## Waves

| Wave | Slices |
| --- | --- |
| **0: core** | R17 |

## Tracker

| ID | State | Slice | Lane | Tier | Depends on | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| R17 | Queued | init | core | M | — | — |

### R17 — init

**Accept.** passes.
`,
  });

  // The malformed edges the pattern refuses never reach the writer.
  for (const bad of ['-Y788', 'GH676-', 'R17-', 'R17--11', 'R17-Y11']) {
    const refused = await planAdd(root, '0001', bad, 'Bad');
    assert.match(refused.error ?? '', /does not match template pattern/, bad);
  }

  // A dashed id is accepted, written as a row, and its dependency on the
  // undashed row resolves through the same linker the lint reads. The
  // letter/digit separator form R-67 stays valid beside it (ADR-316 ruling 2).
  const added = await planAdd(root, '0001', 'R17-11', 'Dashed', { depends: 'R17', tier: 'L', lane: 'core', dryRun: false });
  assert.equal(added.error, undefined, added.error);
  assert.equal(added.changed, true);
  const body = await readFile(join(root, '.simt/docs/plans/0001-work.md'), 'utf8');
  assert.match(body, /\| R17-11 \| Queued \| Dashed \| core \| L \| R17 \| — \|/);

  const lint = await planLint(root);
  assert.equal(lint.ok, true, JSON.stringify(lint.findings));
});

test('research scaffolds milestones by default; --slices keeps the slice tracker (ADR-302)', async () => {
  const root = await repo();
  const created = cli(['plan', 'new', 'Retrieval Programme', '--kind', 'research', '--yes', '--root', root]);
  assert.equal(created.code, 0, created.stderr);
  assert.match(created.stdout, /shape=milestones/);
  const path = created.stdout.match(/created\s+(\S+)/)[1];
  const body = await readFile(join(root, path), 'utf8');
  assert.match(body, /## 3\. Milestones/);
  assert.match(body, /\| Milestone \| Title \| Tier \| Plan \| Depends on \| State \| SHA \/ evidence \|/);
  assert.match(body, /\| M1 \| Retrieval Programme \(first milestone\) \| feature \| — \| — \| Queued \| — \|/);
  assert.match(body, /### M1 — Retrieval Programme \(first milestone\)/);
  assert.match(body, /\*\*Kind\.\*\*/);
  assert.match(body, /\*\*Condition\.\*\*/);
  assert.match(body, /\*\*Accept\.\*\*/);

  const lint = await planLint(root);
  assert.equal(lint.ok, true, JSON.stringify(lint.findings));

  // The milestone is a tracked row: add appends M2, and next selects the ready M1.
  const docRef = path.split('/').pop().replace(/\.md$/, '');
  const added = cli(['plan', 'add', docRef, 'M2', 'Conditional probe', '--depends', 'M1', '--tier', 'probe', '--yes', '--root', root]);
  assert.equal(added.code, 0, added.stderr);
  const next = cli(['plan', 'next', '--root', root]);
  assert.equal(next.code, 0, next.stderr);
  assert.match(next.stdout, /M1/);

  // Small research keeps direct slices.
  const small = cli(['plan', 'new', 'Small Question', '--kind', 'research', '--slices', '--yes', '--root', root]);
  assert.equal(small.code, 0, small.stderr);
  assert.match(small.stdout, /shape=slices/);
  const smallPath = small.stdout.match(/created\s+(\S+)/)[1];
  const smallBody = await readFile(join(root, smallPath), 'utf8');
  assert.match(smallBody, /## 4\. Tracker/);
  assert.match(smallBody, /\| S01 \|/);

  const preview = await planNew(root, 'Preview', { kind: 'research', shape: 'slices' });
  assert.equal(preview.shape, 'slices');
  assert.match(preview.text, /## 4\. Tracker/);
});

test('--milestones forces the shape in any directory, and the two shape flags conflict (ADR-302)', async () => {
  const root = await repo();
  const forced = cli(['plan', 'new', 'Programme Plan', '--milestones', '--yes', '--root', root]);
  assert.equal(forced.code, 0, forced.stderr);
  assert.match(forced.stdout, /.simt\/docs\/plans\/0001-programme-plan\.md.*shape=milestones/);
  const body = await readFile(join(root, '.simt/docs/plans/0001-programme-plan.md'), 'utf8');
  assert.match(body, /\| Milestone \|/);
  const lint = await planLint(root);
  assert.equal(lint.ok, true, JSON.stringify(lint.findings));

  const both = cli(['plan', 'new', 'Conflict', '--milestones', '--slices', '--root', root]);
  assert.notEqual(both.code, 0);
  assert.match(both.stderr + both.stdout, /not both/);
});

test('slice scaffolds carry the data the engine reads: Files column, Files/Verify prompts, Reviewer under reviewGate (ADR-303)', async () => {
  const root = await repo();
  const created = await planNew(root, 'Cache Layer', { dryRun: false });
  assert.equal(created.created, true, created.error);
  const body = await readFile(join(root, created.path), 'utf8');
  assert.match(body, /\| ID \| Slice \| Lane \| Tier \| Files \| Depends on \| State \| SHA \/ evidence \|/);
  assert.match(body, /\*\*Accept\.\*\*/);
  assert.match(body, /\*\*Files\.\*\*/);
  assert.match(body, /\*\*Verify\.\*\*/);
  assert.doesNotMatch(body, /\| Reviewer \|/);

  // Placeholders are prose: extraction finds acceptance but no scope or commands.
  const section = body.slice(body.indexOf('### S01'));
  const parsed = parseSliceSection(section);
  assert.ok(parsed.acceptance.length > 0);
  assert.deepEqual(parsed.paths, []);
  assert.deepEqual(parsed.commands, []);

  const lint = await planLint(root);
  assert.equal(lint.ok, true, JSON.stringify(lint.findings));

  // plan add extends a slice table with the same three prompts.
  const docRef = created.path.split('/').pop().replace(/\.md$/, '');
  const added = await planAdd(root, docRef, 'S02', 'Second slice', { dryRun: false });
  assert.equal(added.changed, true, added.error);
  const after = await readFile(join(root, created.path), 'utf8');
  const s02 = after.slice(after.indexOf('### S02'));
  assert.match(s02, /\*\*Accept\.\*\*/);
  assert.match(s02, /\*\*Files\.\*\*/);
  assert.match(s02, /\*\*Verify\.\*\*/);

  // reviewGate adds the Reviewer column the review role needs.
  const gated = await repo({ 'simt.json': JSON.stringify({ plans: { slice: { reviewGate: true } } }) });
  const gatedDoc = await planNew(gated, 'Gated Work', { dryRun: false });
  assert.equal(gatedDoc.created, true, gatedDoc.error);
  const gatedBody = await readFile(join(gated, gatedDoc.path), 'utf8');
  assert.match(gatedBody, /\| Reviewer \|/);
});

test('plan add keeps the milestone vocabulary when it extends a milestone table (ADR-303)', async () => {
  const root = await repo();
  const created = await planNew(root, 'Probe Programme', { kind: 'research', dryRun: false });
  assert.equal(created.created, true, created.error);
  const docRef = created.path.split('/').pop().replace(/\.md$/, '');
  const added = await planAdd(root, docRef, 'M2', 'Conditional probe', { depends: 'M1', tier: 'probe', dryRun: false });
  assert.equal(added.changed, true, added.error);
  const body = await readFile(join(root, created.path), 'utf8');
  const m2 = body.slice(body.indexOf('### M2'));
  assert.match(m2, /\*\*Kind\.\*\*/);
  assert.match(m2, /\*\*Condition\.\*\*/);
  assert.match(m2, /\*\*Accept\.\*\*/);
  assert.doesNotMatch(m2, /\*\*Files\.\*\*/);
  assert.doesNotMatch(m2, /\*\*Verify\.\*\*/);
  const lint = await planLint(root);
  assert.equal(lint.ok, true, JSON.stringify(lint.findings));
});

test('review directories scaffold verdict front matter and finding sections (ADR-303)', async () => {
  const root = await repo();
  const created = cli(['plan', 'new', 'Release Audit', '--kind', 'review', '--yes', '--root', root]);
  assert.equal(created.code, 0, created.stderr);
  const path = created.stdout.match(/created\s+(\S+)/)[1];
  const body = await readFile(join(root, path), 'utf8');
  assert.match(body, /^# Review 0001 — Release Audit/);
  assert.match(body, /Verdict: \*\*pending\*\*/);
  assert.match(body, /Reviewed baseline:/);
  assert.match(body, /## 3\. Waves\n\n\| Wave \| Slices \|\n\| --- \| --- \|\n\| \*\*0: foundation\*\* \| S01 \|/);
  assert.match(body, /## 4\. Tracker/);
  assert.match(body, /\| ID \| Slice \| Priority \| Lane \| Tier \| Files \| Depends on \| State \| SHA \/ evidence \|/);
  assert.match(body, /\| S01 \| Release Audit \(initial finding\) \| P1 \|/);
  assert.match(body, /\*\*Observed\.\*\*/);
  assert.match(body, /\*\*Change\.\*\*/);
  assert.match(body, /\*\*Accept\.\*\*/);
  assert.match(body, /\*\*Verify\.\*\*/);
  const lint = await planLint(root);
  assert.equal(lint.ok, true, JSON.stringify(lint.findings));

  // plan add extends a review with the finding vocabulary.
  const docRef = path.split('/').pop().replace(/\.md$/, '');
  const added = cli(['plan', 'add', docRef, 'S02', 'Second finding', '--wave', '0', '--yes', '--root', root]);
  assert.equal(added.code, 0, added.stderr);
  const after = await readFile(join(root, path), 'utf8');
  assert.match(after, /\| \*\*0: foundation\*\* \| S01, S02 \|/);
  const s02 = after.slice(after.indexOf('### S02'));
  assert.match(s02, /\*\*Observed\.\*\*/);
  assert.match(s02, /\*\*Change\.\*\*/);
  assert.match(s02, /\*\*Accept\.\*\*/);

  // A repository template without skeleton keeps the plan scaffold.
  const delivered = JSON.parse(await readFile(resolve('templates/plan/tracker.json'), 'utf8'));
  for (const dir of delivered.directories) delete dir.skeleton;
  const plain = await repo({ 'templates/plain.json': JSON.stringify(delivered) });
  const legacy = await planNew(plain, 'Legacy Review', { template: 'templates/plain.json', kind: 'review', dryRun: false });
  assert.equal(legacy.created, true, legacy.error);
  const legacyBody = await readFile(join(plain, legacy.path), 'utf8');
  assert.doesNotMatch(legacyBody, /Verdict:/);
  assert.match(legacyBody, /## 3\. Waves/);
});
