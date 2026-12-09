import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { CLI } from '../src/name.mjs';
import { SCHEMA_VERSION } from '../src/output/index.mjs';
import { planList } from '../src/plan/list.mjs';
import { keepTemp } from './fixture.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = resolve(ROOT, 'bin', 'simt.mjs');

function cli(args) {
  const result = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
  return { code: result.status ?? 1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

async function repo(files) {
  const root = await mkdtemp(join(tmpdir(), 'simt-plan-list-'));
  keepTemp(root);
  for (const [rel, body] of Object.entries(files)) {
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
  return root;
}

const DOCUMENTS = {
  '.simt/docs/plans/0002-active-plan.md': '# Plan 2 — Active\n',
  '.simt/docs/research/0001-untracked-research.md': '# Research 1 — Questions\n\nNo tracker here.\n',
  '.simt/docs/research/evidence/nested.md': '# Evidence\n',
  '.simt/docs/reviews/0003-active-review.md': '# Review 3 — Active\n',
  '.simt/docs/plans/archive/0001-old-plan.md': '# Plan 1 — Old\n',
  '.simt/docs/research/archive/0002-old-research.md': '# Research 2 — Old\n',
  '.simt/docs/reviews/archive/0004-old-review.md': '# Review 4 — Old\n',
  '.simt/docs/reviews/archive/0005-old-review.txt': 'not Markdown\n',
};

test('plan list includes untracked Markdown and counts archives without naming them', async () => {
  const root = await repo(DOCUMENTS);
  const result = cli(['plan', 'list', '--root', root]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /0002-active-plan\.md/);
  assert.match(result.stdout, /0001-untracked-research\.md/);
  assert.match(result.stdout, /evidence\/nested\.md/);
  assert.match(result.stdout, /0003-active-review\.md/);
  assert.match(result.stdout, /archived 3\s+\(plans: 1, research: 1, reviews: 1\)/);
  assert.match(result.stdout, /simt plan list --all/);
  assert.match(result.stdout, /simt plan list --archived/);
  for (const name of ['0001-old-plan.md', '0002-old-research.md', '0004-old-review.md']) {
    assert.equal(result.stdout.includes(name), false, result.stdout);
  }
});

test('plan list json reports selected paths, titles, scope and archive counts', async () => {
  const root = await repo(DOCUMENTS);
  const result = cli(['plan', 'list', '--json', '--root', root]);
  assert.equal(result.code, 0, result.stderr);
  const value = JSON.parse(result.stdout);
  assert.equal(value.ok, true);
  assert.equal(value.command, 'plan list');
  assert.equal(value.schemaVersion, SCHEMA_VERSION);
  assert.equal(value.root, root);
  assert.equal(value.scope, 'active');
  assert.deepEqual(value.documents.map((doc) => doc.path), [
    '.simt/docs/plans/0002-active-plan.md',
    '.simt/docs/research/0001-untracked-research.md',
    '.simt/docs/research/evidence/nested.md',
    '.simt/docs/reviews/0003-active-review.md',
  ]);
  assert.equal(value.documents[0].title, 'Plan 2 — Active');
  assert.deepEqual(value.documents.map((doc) => doc.archived), [false, false, false, false]);
  assert.equal(value.archived, 3);
  assert.deepEqual(value.archivedByKind, { plans: 1, research: 1, reviews: 1 });
  assert.match(value.remedy, /plan list --all/);
  assert.match(value.remedy, /plan list --archived/);
});

test('plan list --all includes archived documents and marks them', async () => {
  const root = await repo(DOCUMENTS);
  const fact = await planList(root, { includeArchived: true });
  assert.equal(fact.scope, 'all');
  assert.equal(fact.documents.length, 7);
  assert.equal(fact.documents.filter((doc) => doc.archived).length, 3);
  assert.equal(fact.remedy, null);
  const result = cli(['plan', 'list', '--all', '--root', root]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /.simt\/docs\/plans\/archive\/0001-old-plan\.md\s+\[archived\]/);
  assert.match(result.stdout, /.simt\/docs\/reviews\/archive\/0004-old-review\.md\s+\[archived\]/);
});

test('plan list --archived selects only archived documents', async () => {
  const root = await repo(DOCUMENTS);
  const fact = await planList(root, { archivedOnly: true });
  assert.equal(fact.scope, 'archived');
  assert.equal(fact.archived, 3);
  assert.deepEqual(fact.documents.map((doc) => doc.path), [
    '.simt/docs/plans/archive/0001-old-plan.md',
    '.simt/docs/research/archive/0002-old-research.md',
    '.simt/docs/reviews/archive/0004-old-review.md',
  ]);
  assert.ok(fact.documents.every((doc) => doc.archived));
  assert.equal(fact.remedy, null);
  const result = cli(['plan', 'list', '--archived', '--root', root]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /0001-old-plan\.md/);
  assert.equal(result.stdout.includes('0002-active-plan.md'), false);
});

test('plan list uses configured kinds and directories instead of default paths', async () => {
  const root = await repo({
    'simt.json': `${JSON.stringify({
      plans: {
        name: 'acme',
        directories: [
          { kind: 'rfcs', word: 'rfc', path: 'notes/rfcs' },
          { kind: 'audits', word: 'audit', path: 'notes/audits' },
          { kind: 'ledger', word: 'ledger', path: 'vault/archive' },
        ],
      },
    })}\n`,
    '.simt/docs/plans/ignored.md': '# Ignored\n',
    'notes/rfcs/0007-open.md': '# RFC 7 — Open\n',
    'notes/audits/archive/0008-done.md': '# Audit 8 — Done\n',
    'vault/archive/0009-old.md': '# Ledger 9 — Old\n',
  });
  const result = await planList(root);
  assert.equal(result.template, 'acme');
  assert.deepEqual(result.directories, [
    { kind: 'rfcs', path: 'notes/rfcs' },
    { kind: 'audits', path: 'notes/audits' },
    { kind: 'ledger', path: 'vault/archive' },
  ]);
  assert.deepEqual(result.documents.map((doc) => doc.path), ['notes/rfcs/0007-open.md']);
  assert.deepEqual(result.archivedByKind, { rfcs: 0, audits: 1, ledger: 1 });
  assert.equal(result.documents.some((doc) => doc.path.includes('ignored')), false);
});

test('plan list answers an empty repository without failing', async () => {
  const root = await repo({});
  const result = cli(['plan', 'list', '--root', root]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /no documents in the active scope/);
  assert.match(result.stdout, /archived 0/);
  assert.doesNotMatch(result.stdout, /remedy/);
  const value = JSON.parse(cli(['plan', 'list', '--json', '--root', root]).stdout);
  assert.deepEqual(value.documents, []);
  assert.equal(value.archived, 0);
});

test('plan list rejects --all with --archived and gives both remedies', async () => {
  const root = await repo({});
  const result = cli(['plan', 'list', '--all', '--archived', '--root', root]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /takes --all or --archived, not both/);
  assert.match(result.stderr, /plan list --all/);
  assert.match(result.stderr, /plan list --archived/);
  const fact = await planList(root, { includeArchived: true, archivedOnly: true });
  assert.equal(fact.error, 'plan list takes --all or --archived, not both');
  assert.match(fact.remedy, new RegExp(`${CLI} plan list --archived`));
});

test('plan list propagates invalid plan configuration with its remedy', async () => {
  const root = await repo({ 'simt.json': '{' });
  const result = cli(['plan', 'list', '--root', root]);
  assert.equal(result.code, 2);
  assert.match(result.stderr, /simt\.json/);
  assert.match(result.stderr, /fix simt\.json so it parses/);
  const fact = await planList(root);
  assert.match(fact.error, /simt\.json/);
  assert.match(fact.remedy, /fix simt\.json so it parses/);
});
