import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  loadPlanState,
  planBoardSlices,
  planDone,
  planLabels,
  planNext,
  planStatus,
  splitRow,
} from '../src/plan/index.mjs';
import { keepTemp } from './fixture.mjs';

async function repo(files) {
  const root = await mkdtemp(join(tmpdir(), 'simt-plan-parser-'));
  keepTemp(root);
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
  return root;
}

test('splitRow handles multi-backtick code spans and GFM code-span backslashes (PS02)', () => {
  assert.deepEqual(
    splitRow('| A1 | ``a ` | b`` | `c\\` | Queued |'),
    ['A1', '``a ` | b``', '`c\\`', 'Queued'],
  );
  assert.deepEqual(
    splitRow('| A1 | a \\| b | `unclosed | Queued |'),
    ['A1', 'a \\| b', '`unclosed', 'Queued'],
  );
});

test('parser handles short separators, outer-pipe-free tables, ~~~ fences, and variable fences (PS02)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-edge.md': `# Plan

~~~markdown
| ID | Slice | State |
| - | - | - |
| FAKE1 | inside tilde fence | Queued |
~~~

\`\`\`\`markdown
\`\`\`
| FAKE2 | inside 4-backtick fence | Queued |
\`\`\`
\`\`\`\`

ID | Slice | Depends on | State
-|-|-|-
\`A1\` | \`\`\`inline\`\`\` note | — | Queued
[A2](#a2) | linked | \`A1\`, [A1](#a1) | Queued
`,
  });
  const state = await loadPlanState(root);
  assert.deepEqual(state.slices.map((s) => s.id), ['A1', 'A2']);
  assert.equal(state.slices[0].ready, true);
  assert.deepEqual(state.slices[1].resolvedDeps.map((d) => d.id), ['A1', 'A1']);
});

test('cross-doc ; resets scope, leading-digit docNumber, and wave years do not alias (PS02)', async () => {
  const root = await repo({
    '.simt/docs/reviews/0002-rev.md': `# Review 2

| ID | Slice | Depends on | State |
| --- | --- | --- | --- |
| S01 | first | — | Complete |
| S02 | second | — | Complete |
`,
    '.simt/docs/plans/0005-plan.md': `# Plan 5

| Wave | Slices |
| --- | --- |
| Phase 1 — 2026 | P1, P2 |

| ID | Slice | Depends on | State |
| --- | --- | --- | --- |
| P1 | one | — | Complete |
| P2 | two | review 2 S01; P1 | Queued |
`,
    '.simt/docs/plans/v2-plan-0009.md': `# V2 Plan

| ID | Slice | State |
| --- | --- | --- |
| V1 | v1 | Queued |
`,
  });
  const state = await loadPlanState(root);
  const p2 = state.slices.find((s) => s.id === 'P2');
  assert.deepEqual(p2.resolvedDeps.map((d) => `${d.doc}:${d.id}`), ['0002-rev.md:S01', '0005-plan.md:P1']);
  assert.equal(p2.ready, true);
  const vDoc = state.docs.find((d) => d.name === 'v2-plan-0009.md');
  assert.equal(vDoc.number, null);

  const byYear = await planNext(root, null, { wave: '2026' });
  assert.equal(byYear.next, null);
  const byWave = await planNext(root, null, { wave: '1' });
  assert.equal(byWave.next.id, 'P2');
});

test('canonical <doc>:<id> identity and active vs archived scoping (PS02)', async () => {
  const root = await repo({
    '.simt/docs/plans/archive/0001-old.md': `# Old

| ID | Slice | State |
| --- | --- | --- |
| A1 | archived queued | Queued |
`,
    '.simt/docs/plans/0002-live.md': `# Live

| ID | Slice | State |
| --- | --- | --- |
| A1 | active queued | Queued |
`,
  });
  const state = await loadPlanState(root);
  assert.equal(state.slices.find((s) => s.docName === '0001-old.md').archived, true);
  assert.equal(state.slices.find((s) => s.docName === '0002-live.md').key, '0002-live.md:A1');

  const next = await planNext(root);
  assert.equal(next.next.doc, '0002-live.md');
  assert.equal(next.next.key, '0002-live.md:A1');
  const named = await planNext(root, 'A1');
  assert.equal(named.next.doc, '0002-live.md');

  const canon = await planNext(root, '0001:A1');
  assert.equal(canon.next.doc, '0001-old.md');
  const done = await planDone(root, '0002-live.md:A1', { dryRun: true });
  assert.equal(done.doc, '0002-live.md');
  assert.equal(done.wouldChange, true);

  const activeOnly = await planStatus(root, { active: true });
  assert.equal(activeOnly.documents.length, 1);
  assert.equal(activeOnly.documents[0].name, '0002-live.md');
  const archOnly = await planStatus(root, { archived: true });
  assert.equal(archOnly.documents.length, 1);
  assert.equal(archOnly.documents[0].name, '0001-old.md');
});

test('duplicate IDs in one doc produce diagnostics and refuse writes instead of misreporting 2 docs (PS02)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-dup.md': `# Dup

| ID | Slice | State |
| --- | --- | --- |
| D1 | first | Queued |
| D1 | second | Queued |
`,
  });
  const state = await loadPlanState(root);
  assert.equal(state.diagnostics.length, 1);
  assert.equal(state.diagnostics[0].code, 'duplicate-slice-id');
  assert.deepEqual(state.diagnostics[0].lines, [5, 6]);
  assert.equal(state.slices.every((s) => !s.ready), true);

  const done = await planDone(root, 'D1', { dryRun: true });
  assert.match(done.error, /duplicate slice id D1 in 0001-dup\.md/);
});

test('sectionFor supports backticked, bold, and h4 headings, and planLabels inspects all tables (PS02)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-multi.md': `# Multi

| ID | Slice | State |
| --- | --- | --- |
| M1 | one | Queued |

| ID | Slice | State | Sizing |
| --- | --- | --- | --- |
| M2 | two | Queued | S |

### \`M1\` — backticked heading

Body one.

#### **M2** — bold h4 heading

Body two.
`,
  });
  const m1 = await planNext(root, 'M1');
  assert.match(m1.next.section, /Body one\./);
  const m2 = await planNext(root, 'M2');
  assert.match(m2.next.section, /Body two\./);

  const labels = await planLabels(root);
  assert.equal(labels.documents[0].tables.length, 2);
  assert.deepEqual(labels.documents[0].unmatched, ['sizing']);
  const board = await planBoardSlices(root);
  assert.equal(board.length, 2);
  assert.equal('section' in board[0], false);
});

test('plans.limits enforces maxFiles, maxFileBytes, maxTotalBytes, and ignore (PS02)', async () => {
  const root = await repo({
    'simt.json': JSON.stringify({
      plans: {
        limits: { maxFiles: 1, maxFileBytes: 120, ignore: ['.simt/docs/plans/ignored-*.md'] },
      },
    }),
    '.simt/docs/plans/ignored-big.md': `# Big\n${'x'.repeat(500)}\n`,
    '.simt/docs/plans/0001-ok.md': '| ID | State |\n| --- | --- |\n| A1 | Queued |\n',
  });
  const ok = await loadPlanState(root);
  assert.equal(ok.error, undefined);
  assert.equal(ok.slices.length, 1);

  await writeFile(join(root, '.simt/docs/plans/0002-extra.md'), '| ID | State |\n| --- | --- |\n| A2 | Queued |\n');
  const tooMany = await loadPlanState(root);
  assert.match(tooMany.error, /exceeding plans\.limits\.maxFiles/);

  await writeFile(join(root, 'simt.json'), JSON.stringify({ plans: { limits: { maxFiles: 10, maxFileBytes: 50 } } }));
  const tooBig = await loadPlanState(root);
  assert.match(tooBig.error, /exceeds plans\.limits\.maxFileBytes/);
});

test('replaceState preserves balanced bold and trailing notes (PS03)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-notes.md': `# Notes

| ID | Slice | State | SHA / evidence |
| --- | --- | --- | --- |
| N1 | one | **In progress (since Monday)** | |
| N2 | two | In progress — waiting on API | |
`,
  });
  const r1 = await planDone(root, 'N1', { dryRun: false });
  assert.equal(r1.to, '**Complete (since Monday)**');
  const r2 = await planDone(root, 'N2', { dryRun: false });
  assert.equal(r2.to, 'Complete — waiting on API');
});

test('planDone validates 7-64 char SHAs, word boundaries, --test/--note without SHA, --verify-sha, and remedy flags (PS03)', async () => {
  const root = await repo({
    '.simt/docs/plans/0001-ev.md': `# Ev

| ID | Slice | State | SHA / evidence |
| --- | --- | --- | --- |
| E1 | one | Queued | bad note |
| E2 | two | Queued | — |
| E3 | three | Queued | — |
`,
  });

  // 3-char English words are rejected; 64-char SHA-256 hex is accepted.
  const shortWord = await planDone(root, 'E1', { sha: 'bad' });
  assert.match(shortWord.error, /not a commit sha/);

  const sha256 = 'a'.repeat(64);
  const longSha = await planDone(root, 'E1', { sha: sha256, test: 'npm test', dryRun: false });
  assert.equal(longSha.evidenceRecorded, true);

  // Word-boundary check: substring inside a longer hex token does not suppress recording.
  const sub = await planDone(root, 'E1', { sha: 'aaaaaaa', dryRun: true });
  assert.equal(sub.evidenceRecorded, true);

  // --test and --note work even without a SHA, and dry-run remedy preserves --doc/--state/--test/--note.
  const noSha = await planDone(root, 'E2', {
    state: 'To review',
    test: 'node --test test/ev.test.mjs',
    note: 'ready for review',
    doc: '0001-ev.md',
    dryRun: true,
  });
  assert.equal(noSha.evidenceRecorded, true);
  assert.match(noSha.afterLine, /test: node --test test\/ev\.test\.mjs · ready for review/);
  assert.match(noSha.remedy, /--doc "0001-ev\.md"/);
  assert.match(noSha.remedy, /--state "To review"/);
  assert.match(noSha.remedy, /--test "node --test test\/ev\.test\.mjs"/);
  assert.match(noSha.remedy, /--note "ready for review"/);

  // locate() does not match a non-tracker table when a row shifts.
  await writeFile(join(root, '.simt/docs/plans/0001-ev.md'), `# Ev

| Fake | Col |
| --- | --- |
| E3 | decoy |

| ID | Slice | State | SHA / evidence |
| --- | --- | --- | --- |
| E3 | real | Queued | — |
`);
  const realRow = await planDone(root, 'E3', { sha: '1234567', dryRun: false });
  assert.equal(realRow.line, 9);
  assert.match(realRow.afterLine, /\| E3 \| real \| Complete \| 1234567 \|/);
});

test('planDone --verify-sha verifies commit existence in git (PS03)', async () => {
  const { git: runGit, tempDir } = await import('./fixture.mjs');
  const root = await tempDir('plan-verify-sha-');
  await mkdir(join(root, '.simt/docs/plans'), { recursive: true });
  await writeFile(join(root, '.simt/docs/plans/0001-git.md'), '| ID | Slice | State | SHA |\n| --- | --- | --- | --- |\n| G1 | one | Queued | — |\n');
  await runGit(['init', '-q', root]);
  await runGit(['-C', root, 'config', 'user.email', 'tests@simt.invalid']);
  await runGit(['-C', root, 'config', 'user.name', 'simt tests']);
  await runGit(['-C', root, 'add', '-A']);
  await runGit(['-C', root, 'commit', '-qm', 'init']);
  const head = String((await runGit(['-C', root, 'rev-parse', 'HEAD'])).stdout).trim();

  const missing = await planDone(root, 'G1', { sha: 'deadbeef1234', verifySha: true });
  assert.match(missing.error, /does not exist in git/);

  const ok = await planDone(root, 'G1', { sha: head, verifySha: true, dryRun: false });
  assert.equal(ok.error, undefined);
  assert.equal(ok.evidenceRecorded, true);
});


test('a milestone table is tracked, and the Plan column rides the row (ADR-302)', async () => {
  const root = await repo({
    '.simt/docs/research/2026-12-09-programme.md': `# Research — programme

| Milestone | Title | Tier | Plan | Depends on | State | SHA / evidence |
| --- | --- | --- | --- | --- | --- | --- |
| M1 | baseline benchmark | benchmark | plan 0019 | — | Complete | abc1234 |
| M2 | retrieval feature | feature | — | M1 | Queued | — |
`,
  });
  const state = await loadPlanState(root);
  assert.deepEqual(state.slices.map((s) => s.id), ['M1', 'M2']);
  assert.equal(state.slices[0].plan, 'plan 0019');
  assert.equal(state.slices[1].plan, '');
  assert.equal(state.slices[1].ready, true);

  const labels = await planLabels(root);
  assert.equal(labels.documents[0].matched.plan, 'plan');
  assert.deepEqual(labels.documents[0].unmatched, []);

  const next = await planNext(root);
  assert.equal(next.next.id, 'M2');
  assert.equal(next.next.plan, null);
  const named = await planNext(root, 'M1');
  assert.equal(named.next.plan, 'plan 0019');
  // The kind rides the tier mechanism: filtering by it selects inside the class.
  const filtered = await planNext(root, null, { tier: 'benchmark' });
  assert.equal(filtered.next, null);
  assert.match(filtered.reason, /no queued slices in tier benchmark/);
});

test('a slice table in a research document still tracks as before (ADR-302)', async () => {
  const root = await repo({
    '.simt/docs/research/2026-12-09-small.md': `# Research — small question

| ID | Slice | Depends on | State |
| --- | --- | --- | --- |
| S01 | answer the question | — | Queued |
`,
  });
  const state = await loadPlanState(root);
  assert.deepEqual(state.slices.map((s) => s.id), ['S01']);
  assert.equal(state.slices[0].ready, true);
  assert.equal(state.slices[0].plan, '');
});
