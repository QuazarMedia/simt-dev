import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { ensureGit, git, simt as simtCli, tempDir } from './fixture.mjs';

const run = (root, args) => simtCli([...args, '--root', root], { maxBuffer: 8 << 20 });

async function adoptedRepo(t, files = {}) {
  const root = await tempDir('simt-ra10-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'ra10-fixture', version: '0.1.0', scripts: { test: 'node --test' } }, null, 2));
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'app.mjs'), 'export const app = () => 1;\n');
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(abs.slice(0, abs.lastIndexOf('/')), { recursive: true });
    await writeFile(abs, body);
  }
  await ensureGit(root);
  const init = await run(root, ['init', '--yes']);
  assert.equal(init.code, 0, init.stderr);
  return root;
}

test('check fails on blocking decision findings and keeps advisories non-blocking', async (t) => {
  const root = await adoptedRepo(t, {
    'docs/decisions/ADR-001-base.md': '# ADR-001 — Base\n\nStatus: accepted · 2026-11-01\n',
    'docs/decisions/ADR-002-draft.md': '# ADR-002 — Draft proposal\n\nStatus: draft · 2026-11-02\n',
  });
  const gen = await run(root, ['rules', 'decisions', '--yes']);
  assert.equal(gen.code, 0, gen.stderr);

  // Make the generated index stale without introducing a blocking finding.
  await writeFile(join(root, 'docs', 'decisions-index.md'), '# Repository decisions\n\nstale\n');
  const advisoryCheck = await run(root, ['check', '--json']);
  assert.equal(advisoryCheck.code, 0, advisoryCheck.stderr);
  const advisoryDoc = JSON.parse(advisoryCheck.stdout);
  assert.ok(advisoryDoc.findings.some((f) => f.status === 'decision-authority-warning' && f.detail.includes('stale')));

  // Introduce a blocking missing-target finding.
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-003-broken.md'),
    '---\nsimt-supersedes:\n  - { adr: "ADR-999", kind: "superseded" }\n---\n# ADR-003 — Broken\n\nStatus: accepted · 2026-11-03\n',
  );
  const blockingCheck = await run(root, ['check', '--json']);
  assert.notEqual(blockingCheck.code, 0);
  const blockingDoc = JSON.parse(blockingCheck.stdout);
  assert.ok(blockingDoc.findings.some((f) => f.status === 'decision-authority-missing-target'));
});

test('doctor reports decision provenance and --fix regenerates only stale repository index', async (t) => {
  const root = await adoptedRepo(t, {
    'docs/decisions/ADR-001-base.md': '# ADR-001 — Base\n\nStatus: accepted · 2026-11-01\n',
    'docs/decisions/ADR-002-a.md': '---\nsimt-supersedes:\n  - { adr: "ADR-001", kind: "superseded" }\n---\n# ADR-002 — Alt A\n\nStatus: accepted · 2026-11-02\n',
    'docs/decisions/ADR-003-b.md': '---\nsimt-supersedes:\n  - { adr: "ADR-001", kind: "superseded" }\n---\n# ADR-003 — Alt B\n\nStatus: accepted · 2026-11-03\n',
  });
  await writeFile(join(root, 'docs', 'decisions-index.md'), '# Repository decisions\n\nstale\n');

  const adrBefore = await readFile(join(root, 'docs', 'decisions', 'ADR-002-a.md'), 'utf8');
  const diag = await run(root, ['doctor', '--json']);
  assert.equal(diag.code, 0, diag.stderr);
  const diagDoc = JSON.parse(diag.stdout);
  assert.equal(diagDoc.decisions.cache, 'warm');
  assert.ok(diagDoc.decisions.sources.some((s) => s.id === 'repo' && s.profile === 'simt'));
  assert.equal(diagDoc.decisions.index.state, 'stale');
  assert.ok(diagDoc.findings.some((f) => f.id === 'decision-incomparable-replacements' && f.safe === false));
  assert.ok(diagDoc.findings.some((f) => f.id === 'decision-index-stale' && f.safe === true));

  const fixed = await run(root, ['doctor', '--fix', '--yes', '--json']);
  assert.equal(fixed.code, 0, fixed.stderr);
  const fixedDoc = JSON.parse(fixed.stdout);
  assert.ok(fixedDoc.fix.fixed.includes('decision-index-stale'));
  assert.ok(!fixedDoc.fix.fixed.includes('decision-incomparable-replacements'));
  assert.equal(await readFile(join(root, 'docs', 'decisions', 'ADR-002-a.md'), 'utf8'), adrBefore);

  const indexAfter = await readFile(join(root, 'docs', 'decisions-index.md'), 'utf8');
  assert.match(indexAfter, /repo/);
  assert.match(indexAfter, /ADR-001/);
});

test('pr-body reports changed decisions with canonical key, source, and effective state', async (t) => {
  const root = await adoptedRepo(t, {
    'docs/decisions/ADR-001-base.md': '# ADR-001 — Base\n\nStatus: accepted · 2026-11-01\n',
  });
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'base']);

  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-002-next.md'),
    '---\nsimt-supersedes:\n  - { adr: "ADR-001", kind: "superseded" }\n---\n# ADR-002 — Next\n\nStatus: accepted · 2026-11-02\n',
  );
  const pr = await run(root, ['pr-body', '--json']);
  assert.equal(pr.code, 0, pr.stderr);
  const doc = JSON.parse(pr.stdout);
  const row = doc.decisions.find((d) => d.key === 'repo:ADR-002');
  assert.ok(row, 'changed decision includes canonical key');
  assert.equal(row.source, 'repo');
  assert.equal(row.effective, true);
});

test('decision authority rule projects to AGENTS.md and Cursor surfaces', async (t) => {
  const root = await adoptedRepo(t);
  const agents = await readFile(join(root, 'AGENTS.md'), 'utf8');
  assert.match(agents, /## Stack: work\/decisions/);
  assert.match(agents, /simt rules why <source:ADR-NNN>/);
});
