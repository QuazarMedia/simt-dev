import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { SPEC_PATHS } from '../src/commands/spec.mjs';
import { impactFacts } from '../src/commands/impact.mjs';
import { TOOLS } from '../src/mcp/tools.mjs';
import { ensureGit, git, simt as simtCli, tempDir } from './fixture.mjs';

const briefTool = TOOLS.find((t) => t.name === 'brief');

const run = (root, args) => simtCli([...args, '--root', root], { maxBuffer: 8 << 20 });

async function initIndexedRepo(t) {
  const root = await tempDir('simt-ra09-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'test'), { recursive: true });
  await mkdir(join(root, 'docs', 'decisions'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'ra09-fixture', version: '0.1.0', scripts: { test: 'node --test' } }, null, 2));
  await writeFile(join(root, 'src', 'keep.mjs'), 'export function keep(value) {\n  return value + 1;\n}\n');
  await writeFile(
    join(root, 'test', 'keep.test.mjs'),
    "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { keep } from '../src/keep.mjs';\ntest('keep', () => assert.equal(keep(1), 2));\n",
  );
  await ensureGit(root);
  return root;
}

test('brief returns effective decisions, separates proposals/history, and matches MCP', async (t) => {
  const root = await initIndexedRepo(t);
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-001-old.md'),
    [
      '---',
      'simt-affects: ["src/keep.mjs"]',
      '---',
      '# ADR-001 — Old keep policy',
      '',
      'Status: accepted · 2026-11-01',
    ].join('\n'),
  );
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-002-new.md'),
    [
      '---',
      'simt-affects: ["src/keep.mjs"]',
      'simt-supersedes:',
      '  - { adr: "ADR-001", kind: "superseded" }',
      '---',
      '# ADR-002 — New keep policy',
      '',
      'Status: accepted · 2026-11-02',
    ].join('\n'),
  );
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-003-draft.md'),
    [
      '---',
      'simt-affects: ["src/keep.mjs"]',
      '---',
      '# ADR-003 — Experimental keep draft',
      '',
      'Status: draft · 2026-11-03',
    ].join('\n'),
  );
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'add decisions']);

  const idx = await run(root, ['index']);
  assert.equal(idx.code, 0, idx.stderr);

  const cliRes = await run(root, ['brief', 'update src/keep.mjs', '--json']);
  assert.equal(cliRes.code, 0, cliRes.stderr);
  const cli = JSON.parse(cliRes.stdout);

  assert.ok(Array.isArray(cli.decisions), 'brief --json exposes decisions array');
  const active = cli.decisions.find((d) => d.key === 'repo:ADR-002');
  const old = cli.decisions.find((d) => d.key === 'repo:ADR-001');
  const draft = cli.decisions.find((d) => d.key === 'repo:ADR-003');

  assert.equal(active?.effective, true);
  assert.equal(active?.source, 'repo');
  assert.equal(active?.relevance, 'direct');
  assert.equal(active?.witness, 'src/keep.mjs');

  assert.equal(old?.effective, false);
  assert.equal(old?.authority, 'historical');
  assert.deepEqual(old?.supersededBy, ['repo:ADR-002']);

  assert.equal(draft?.effective, false);
  assert.equal(draft?.authority, 'proposal');

  assert.ok(cli.sections.DECISIONS.some((line) => line.includes('repo:ADR-002')));
  assert.ok(!cli.sections.DECISIONS.some((line) => line.includes('repo:ADR-001')));
  assert.ok(!cli.sections.DECISIONS.some((line) => line.includes('repo:ADR-003')));
  assert.ok(cli.sections.CAUTIONS.some((line) => line.includes('proposal repo:ADR-003')));
  assert.ok(cli.bytes <= cli.budget, 'packet budget holds');

  const mcp = await briefTool.run({ root, task: 'update src/keep.mjs' });
  assert.deepEqual(mcp.decisions, cli.decisions);
  assert.deepEqual(mcp.sections, cli.sections);
});

test('task-only brief selects effective decisions via FTS without promoting drafts or history', async (t) => {
  const root = await initIndexedRepo(t);
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-001-effective.md'),
    [
      '# ADR-001 — Quazar telemetry retention',
      '',
      'Status: accepted · 2026-11-01',
      '',
      'Quazar telemetry retention must stay bounded to thirty days.',
    ].join('\n'),
  );
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-002-draft.md'),
    [
      '# ADR-002 — Quazar telemetry draft',
      '',
      'Status: draft · 2026-11-02',
      '',
      'Quazar telemetry draft proposal should never be promoted by FTS.',
    ].join('\n'),
  );
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'add telemetry decisions']);

  const idx = await run(root, ['index']);
  assert.equal(idx.code, 0, idx.stderr);

  const cliRes = await run(root, ['brief', 'quazar telemetry', '--json']);
  assert.equal(cliRes.code, 0, cliRes.stderr);
  const cli = JSON.parse(cliRes.stdout);

  assert.ok(cli.decisions.some((d) => d.key === 'repo:ADR-001' && d.effective === true && d.relevance === 'fts'));
  assert.ok(!cli.decisions.some((d) => d.key === 'repo:ADR-002'));
  assert.ok(cli.sections.DECISIONS.some((line) => line.includes('repo:ADR-001')));
});

test('brief and impact report decision authority conflicts explicitly and match MCP', async (t) => {
  const root = await initIndexedRepo(t);
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-001-base.md'),
    [
      '---',
      'simt-affects: ["src/keep.mjs"]',
      '---',
      '# ADR-001 — Base keep policy',
      '',
      'Status: accepted · 2026-11-01',
    ].join('\n'),
  );
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-002-alt-a.md'),
    [
      '---',
      'simt-affects: ["src/keep.mjs"]',
      'simt-supersedes:',
      '  - { adr: "ADR-001", kind: "superseded" }',
      '---',
      '# ADR-002 — Alternative A',
      '',
      'Status: accepted · 2026-11-02',
    ].join('\n'),
  );
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-003-alt-b.md'),
    [
      '---',
      'simt-affects: ["src/keep.mjs"]',
      'simt-supersedes:',
      '  - { adr: "ADR-001", kind: "superseded" }',
      '---',
      '# ADR-003 — Alternative B',
      '',
      'Status: accepted · 2026-11-03',
    ].join('\n'),
  );
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'add conflicting decisions']);

  const idx = await run(root, ['index']);
  assert.equal(idx.code, 0, idx.stderr);

  const briefRes = await run(root, ['brief', 'fix src/keep.mjs', '--json']);
  assert.equal(briefRes.code, 0, briefRes.stderr);
  const briefDoc = JSON.parse(briefRes.stdout);
  assert.ok(briefDoc.sections.CAUTIONS.some((line) => line.includes('decision conflict')));
  assert.ok(briefDoc.decisions.some((d) => d.conflicts.includes('decision-incomparable-replacements')));

  const impactRes = await run(root, ['impact', 'src/keep.mjs', '--json']);
  assert.equal(impactRes.code, 0, impactRes.stderr);
  const impactDoc = JSON.parse(impactRes.stdout);
  assert.ok(Array.isArray(impactDoc.conflicts) && impactDoc.conflicts.length > 0);
  assert.equal(impactDoc.conflicts[0].code, 'decision-incomparable-replacements');
  assert.ok(Array.isArray(impactDoc.governs));

  const mcpImpact = await impactFacts(root, ['src/keep.mjs'], {}, SPEC_PATHS);
  assert.deepEqual(mcpImpact.governs, impactDoc.governs);
  assert.deepEqual(mcpImpact.conflicts, impactDoc.conflicts);
});
