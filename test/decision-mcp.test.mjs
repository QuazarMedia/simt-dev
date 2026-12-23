import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';

import { listResources, readResource } from '../src/mcp/resources.mjs';
import { TOOLS } from '../src/mcp/tools.mjs';
import { ensureGit, simt as simtCli, tempDir } from './fixture.mjs';

const rulesWhyTool = TOOLS.find((t) => t.name === 'rules_why');

test('MCP resources resolve legacy and source-qualified URIs and refuse traversal/extra/unknown', async (t) => {
  const root = await tempDir('simt-ra11-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs', 'decisions'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'ra11-fixture', version: '0.1.0' }));
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-001-local.md'),
    [
      '---',
      'simt-affects: ["src/local.mjs"]',
      '---',
      '# ADR-001 — Local policy',
      '',
      'Status: accepted · 2026-11-01',
      '',
      'Affects `src/local.mjs` in this repository.',
    ].join('\n'),
  );
  await ensureGit(root);

  // ADR-002, because a legacy URI resolves against the records the package ships today;
  // a number that lives only in a repository source lists no `simt://decisions/ADR-NNN`.
  const listed = await listResources(root);
  assert.ok(listed.some((entry) => entry.uri === 'simt://decisions/ADR-002'));
  assert.ok(listed.some((entry) => entry.uri === 'simt://decisions/repo/ADR-001'));

  const legacyPkg = await readResource('simt://decisions/ADR-002', root);
  const qualifiedPkg = await readResource('simt://decisions/simt/ADR-002', root);
  assert.ok(legacyPkg && qualifiedPkg);
  assert.match(legacyPkg.text, /^---\nkey: simt:ADR-002\nsource: simt\nauthority: baseline/m);
  assert.match(qualifiedPkg.text, /^---\nkey: simt:ADR-002\nsource: simt\nauthority: baseline/m);

  const localRes = await readResource('simt://decisions/repo/ADR-001', root);
  assert.ok(localRes);
  assert.match(localRes.text, /^---\nkey: repo:ADR-001\nsource: repo\nauthority: repository/m);
  assert.match(localRes.text, /src\/local\.mjs/);

  assert.equal(await readResource('simt://decisions/unknown/ADR-001', root), null);
  assert.equal(await readResource('simt://decisions/repo/ADR-001/extra', root), null);
  assert.equal(await readResource('simt://decisions/%2e%2e/ADR-001', root), null);
  assert.equal(await readResource('simt://decisions/repo/..', root), null);
  assert.equal(existsSync(join(root, '.simt', 'index.sqlite')), false, 'MCP resource reads never write a cache');
});

test('MCP rules_why is repository-aware, supports source:ADR-NNN, and matches CLI', async (t) => {
  const root = await tempDir('simt-ra11-why-');
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'docs', 'decisions'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'ra11-why', version: '0.1.0' }));
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-001-repo.md'),
    '# ADR-001 — Repo first rule\n\nStatus: accepted · 2026-11-01\n',
  );
  await ensureGit(root);

  const mcpLocal = await rulesWhyTool.run({ root, what: 'repo:ADR-001' });
  const cliLocal = await simtCli(['rules', 'why', 'repo:ADR-001', '--root', root, '--json']);
  assert.equal(cliLocal.code, 0, cliLocal.stderr);
  const cliDoc = JSON.parse(cliLocal.stdout);

  assert.equal(mcpLocal.key, 'repo:ADR-001');
  assert.equal(mcpLocal.key, cliDoc.key);
  assert.equal(mcpLocal.effective, cliDoc.effective);

  const before = process.cwd();
  t.after(() => process.chdir(before));
  process.chdir(root);
  const mcpImplicit = await rulesWhyTool.run({ what: 'repo:ADR-001' });
  const cliImplicit = await simtCli(['rules', 'why', 'repo:ADR-001', '--json'], { cwd: root });
  assert.equal(cliImplicit.code, 0, cliImplicit.stderr);
  const implicitDoc = JSON.parse(cliImplicit.stdout);
  assert.equal(mcpImplicit.key, implicitDoc.key);
  assert.equal(mcpImplicit.adr.effective, implicitDoc.adr.effective);
  assert.deepEqual(mcpImplicit.matches, implicitDoc.matches);

  const mcpPkg = await rulesWhyTool.run({ root, what: 'simt:ADR-001' });
  assert.equal(mcpPkg.key, 'simt:ADR-001');
  assert.equal(existsSync(join(root, '.simt', 'index.sqlite')), false, 'MCP rules_why never writes a cache');
});
