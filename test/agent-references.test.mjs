// Automated integrity checks for agent instructions, generated command skill, MCP & module
// references, capability taxonomy, machine self-discovery (`help --json`), and consumer
// cleanliness across rendered harness files (ADR-284).

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { SPEC, SPEC_PATHS } from '../src/commands/spec.mjs';
import {
  CAPABILITY_DOMAINS,
  SKILL_EXCLUDED_PATHS,
  domainOf,
  validateCapabilities,
} from '../src/docs/capabilities.mjs';
import { renderCommandsSkill } from '../scripts/docs/skill.mjs';
import { checkSkill } from '../src/graph/spec.mjs';
import { PROMPTS, getPrompt } from '../src/mcp/prompts.mjs';
import { RESOURCE_TEMPLATES, STATIC_RESOURCES } from '../src/mcp/resources.mjs';
import { TOOLS } from '../src/mcp/tools.mjs';
import { EXIT } from '../src/output/index.mjs';
import { assertClean } from './leaks.mjs';

const exec = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT, 'bin', 'simt.mjs');
const GROUPS = new Set([...SPEC.map((row) => row.path.split(' ')[0]), 'help']);

/** Extract every `simt <cmd> [<subcmd>]` token cited in backticks inside markdown prose. */
function citedCommands(markdown) {
  const found = [];
  for (const match of markdown.matchAll(/`simt\s+([a-z][a-z-]*(?:\s+[a-z][a-z-]*)?)(?=[\s`|]|$)/g)) {
    found.push(match[1].trim());
  }
  return found;
}

/** Verify a cited `simt ...` phrase resolves to a real path or group in SPEC (or `help`). */
function isRealCitation(phrase) {
  const parts = phrase.split(/\s+/);
  if (SPEC_PATHS.includes(phrase)) return true;
  if (SPEC_PATHS.includes(parts[0])) return true;
  if (GROUPS.has(parts[0])) {
    // Allow `simt <group> <arg>` when second word is not a bogus subcommand, or check multi-verb groups.
    const subs = SPEC.filter((row) => row.path.startsWith(`${parts[0]} `)).map((row) => row.path.split(' ')[1]);
    if (subs.length === 0) return true;
    return parts.length === 1 || subs.includes(parts[1]);
  }
  return false;
}

test('capabilities: every spec path belongs to exactly one domain and modules.md covers 100%', async () => {
  validateCapabilities();
  for (const row of SPEC) {
    assert.ok(domainOf(row.path).id.length > 0, `${row.path} has no capability domain`);
  }
  const modulesMd = await readFile(join(ROOT, 'docs', 'reference', 'modules.md'), 'utf8');
  for (const row of SPEC) {
    assert.ok(modulesMd.includes(`\`simt ${row.path}`), `docs/reference/modules.md omits \`simt ${row.path}\``);
  }
  assert.ok(modulesMd.includes('[../commands/README.md](../commands/README.md)'), 'modules.md must link to commands/README.md');
  assert.doesNotMatch(modulesMd, /\.\.\/commands\/index\.md/, 'modules.md must not link to the index command page');
  assert.ok(CAPABILITY_DOMAINS.length >= 8);
});

test('mcp reference: enumerates every tool, prompt, fixed resource, and resource template', async () => {
  const mcpMd = await readFile(join(ROOT, 'docs', 'reference', 'mcp.md'), 'utf8');
  for (const tool of TOOLS) {
    assert.ok(mcpMd.includes(`\`${tool.name}\``), `docs/reference/mcp.md omits tool ${tool.name}`);
  }
  for (const prompt of PROMPTS) {
    assert.ok(mcpMd.includes(`\`${prompt.name}\``), `docs/reference/mcp.md omits prompt ${prompt.name}`);
  }
  for (const resource of STATIC_RESOURCES) {
    assert.ok(mcpMd.includes(`\`${resource.uri}\``), `docs/reference/mcp.md omits resource ${resource.uri}`);
  }
  for (const template of RESOURCE_TEMPLATES) {
    assert.ok(mcpMd.includes(`\`${template.uriTemplate}\``), `docs/reference/mcp.md omits template ${template.uriTemplate}`);
  }
});

test('simt-commands skill: generated, synced, complete, undeferred, Agent Skills compliant, and consumer-clean', async () => {
  const shipped = await readFile(join(ROOT, 'skills', 'simt-commands', 'SKILL.md'), 'utf8');
  const adopted = await readFile(join(ROOT, '.agents', 'skills', 'simt-commands', 'SKILL.md'), 'utf8');
  const rendered = renderCommandsSkill();

  assert.equal(shipped, rendered, 'skills/simt-commands/SKILL.md is stale: run node scripts/docs-commands.mjs --yes');
  assert.equal(adopted, shipped, '.agents/skills/simt-commands/SKILL.md differs from skills/simt-commands/SKILL.md');

  // Must stay below the 20 KB deferral ceiling in graph/skills.graph.json.
  assert.ok(Buffer.byteLength(shipped) < 20000, `simt-commands skill is ${Buffer.byteLength(shipped)} bytes (>= 20000)`);
  assert.deepEqual(
    checkSkill({ directoryName: 'simt-commands', text: shipped, at: 'skills/simt-commands' }),
    { errors: [], warnings: [] },
  );
  assertClean('skills/simt-commands/SKILL.md', shipped);

  for (const row of SPEC) {
    if (SKILL_EXCLUDED_PATHS.has(row.path)) continue;
    assert.ok(shipped.includes(`\`simt ${row.path}`), `simt-commands skill omits \`simt ${row.path}\``);
  }
  for (const tool of TOOLS) {
    assert.ok(shipped.includes(`\`${tool.name}\``), `simt-commands skill omits MCP tool ${tool.name}`);
  }
  for (const prompt of PROMPTS) {
    assert.ok(shipped.includes(`\`${prompt.name}\``), `simt-commands skill omits MCP prompt ${prompt.name}`);
  }
  for (const res of STATIC_RESOURCES) {
    assert.ok(shipped.includes(`\`${res.uri}\``), `simt-commands skill omits resource ${res.uri}`);
  }
  for (const tpl of RESOURCE_TEMPLATES) {
    assert.ok(shipped.includes(`\`${tpl.uriTemplate}\``), `simt-commands skill omits resource template ${tpl.uriTemplate}`);
  }
  for (const [name, code] of Object.entries(EXIT)) {
    assert.ok(shipped.includes(`\`${code}\` ${name}`), `simt-commands skill omits exit code ${code} ${name}`);
  }
  assert.doesNotMatch(shipped, /\bdocs readme\b/, 'withdrawn docs readme command must not reappear');
  assert.doesNotMatch(shipped, /\bshared (?:install|plan)\b/, 'legacy shared aliases must not replace workspace commands');
});

test('Simt-Agent & MCP prompts: consumer-clean, harness-agnostic, and free of unknown commands', async () => {
  const agentMd = await readFile(join(ROOT, 'agents', 'simt-agent.md'), 'utf8');
  assertClean('agents/simt-agent.md', agentMd);
  assert.doesNotMatch(agentMd, /docs\/commands\//, 'Simt-Agent must not leak package-internal docs/commands/ path');
  assert.doesNotMatch(agentMd, /\b(?:todowrite|TodoWrite|updateTodos|todo_write|write_todos|update_plan)\b/, 'Simt-Agent must remain harness-agnostic about task tools');
  assert.match(agentMd, /main checkout/i, 'Simt-Agent must explain that slice finish runs from the main checkout');
  assert.match(agentMd, /simt help --json/, 'Simt-Agent must teach live machine self-discovery');
  assert.match(agentMd, /simt mcp --list/, 'Simt-Agent must teach live MCP discovery');

  const promptTexts = [
    getPrompt('simt-brief', { task: 'demo' }).messages[0].content.text,
    getPrompt('simt-slice').messages[0].content.text,
    getPrompt('simt-slice', { id: 'S1' }).messages[0].content.text,
  ];
  for (const [where, body] of [['agents/simt-agent.md', agentMd], ...promptTexts.map((t, i) => [`mcp-prompt-${i}`, t])]) {
    assertClean(where, body);
    const bad = citedCommands(body).filter((cmd) => !isRealCitation(cmd));
    assert.deepEqual(bad, [], `${where} cites commands absent from SPEC: ${bad.join(', ')}`);
  }
});

test('help --json: exposes structured discovery metadata for every command', async () => {
  const { stdout } = await exec(process.execPath, [BIN, 'help', '--json'], { maxBuffer: 8 << 20 });
  const rows = JSON.parse(stdout);
  const byPath = new Map(rows.map((r) => [r.path, r]));
  assert.equal(rows.length, SPEC.length);
  for (const spec of SPEC) {
    const row = byPath.get(spec.path);
    assert.ok(row, `help --json missing ${spec.path}`);
    assert.equal(row.domain, domainOf(spec.path).id);
    assert.ok(row.tier === 'core' || row.tier === 'advanced');
    assert.equal(row.writes, spec.writes ?? 'none');
    assert.deepEqual(row.flags, spec.flags ?? []);
    assert.equal(row.mcp, spec.mcp?.name);
  }
});

test('the renderer syncs the skill registry digest and the self-adopted skill in one write when present', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'simt-docs-sync-'));
  try {
    await mkdir(join(dir, 'graph'), { recursive: true });
    await mkdir(join(dir, '.agents', 'skills', 'simt-commands'), { recursive: true });
    const registry = JSON.parse(await readFile(join(ROOT, 'graph', 'skills.graph.json'), 'utf8'));
    const entry = registry.skills.find((s) => s.name === 'simt-commands');
    entry.bytes = 1;
    entry.sources[0].bytes = 1;
    entry.sources[0].sha256 = '0'.repeat(64);
    await writeFile(join(dir, 'graph', 'skills.graph.json'), `${JSON.stringify(registry, null, 2)}\n`);
    await writeFile(join(dir, '.agents', 'skills', 'simt-commands', 'SKILL.md'), 'stale\n');

    await exec(process.execPath, [join(ROOT, 'scripts', 'docs-commands.mjs'), '--root', dir, '--yes']);
    const syncedSkill = await readFile(join(dir, 'skills', 'simt-commands', 'SKILL.md'), 'utf8');
    const syncedAdopted = await readFile(join(dir, '.agents', 'skills', 'simt-commands', 'SKILL.md'), 'utf8');
    const syncedRegistry = JSON.parse(await readFile(join(dir, 'graph', 'skills.graph.json'), 'utf8'));
    const updated = syncedRegistry.skills.find((s) => s.name === 'simt-commands');

    assert.equal(syncedAdopted, syncedSkill);
    assert.equal(updated.bytes, Buffer.byteLength(syncedSkill));
    assert.equal(updated.sources[0].bytes, Buffer.byteLength(syncedSkill));
    assert.match(updated.sources[0].sha256, /^[0-9a-f]{64}$/);
    assert.notEqual(updated.sources[0].sha256, '0'.repeat(64));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('consumer projection: rendered AGENTS.md, Simt-Agent, and simt-commands skill are clean in an isolated repo', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'simt-consumer-'));
  try {
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'acme-app', scripts: { test: 'node --test' } }, null, 2));
    await exec(process.execPath, [BIN, 'init', '--yes', '--harness', 'cursor', '--root', dir], { cwd: dir });
    await exec(process.execPath, [BIN, 'agents', 'install', '--yes', '--harness', 'codex', '--root', dir], { cwd: dir });

    for (const rel of [
      'AGENTS.md',
      '.cursor/agents/simt-agent.md',
      '.codex/agents/simt-agent.toml',
      '.agents/skills/simt-commands/SKILL.md',
    ]) {
      const content = await readFile(join(dir, rel), 'utf8');
      assert.ok(content.length > 0, `${rel} is empty`);
      assertClean(`consumer:${rel}`, content);
      assert.doesNotMatch(content, /docs\/commands\//, `consumer:${rel} leaked docs/commands/`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
