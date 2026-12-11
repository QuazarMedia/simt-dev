// Reference pages derived from the live command, MCP, and surface registries.
//
// Hand-maintained reference tables drifted silently: `mcp.md` lagged behind tools, prompts,
// and `simt://` resources, and `modules.md` missed 20+ commands. Everything here renders
// directly from `src/docs/capabilities.mjs`, `src/mcp/*.mjs`, and `src/surface.mjs` so
// `node scripts/docs-commands.mjs --yes` and `test/docs.test.mjs` keep the whole surface in lockstep.

import { PROMPTS } from '../../src/mcp/prompts.mjs';
import { RESOURCE_TEMPLATES, STATIC_RESOURCES } from '../../src/mcp/resources.mjs';
import { TOOLS } from '../../src/mcp/tools.mjs';
import {
  API_EXPORTS,
  DEPRECATIONS,
  DISPOSITIONS,
  NAMED_SURFACES,
  PACKAGE_EXPORTS,
  STABILITY,
  aliasInventory,
  commandInventory,
} from '../../src/surface.mjs';
import { groupedCommands } from '../../src/docs/capabilities.mjs';

const cell = (text) => String(text ?? '').replace(/\|/g, '\\|');
const commandText = (row) => '`simt ' + row.path + (row.usage === undefined ? '' : ' ' + row.usage) + '`';
const toolText = (row) => (row.mcp === undefined ? null : '`' + row.mcp.name + '`');

export function renderMcpPage() {
  // From the registry rather than the spec rows: `federation_query` is a stated transport-only
  // exemption with no command, and a page built from rows alone would silently omit it.
  const tools = [...TOOLS]
    .map((tool) => ({ name: tool.name, summary: tool.description }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const promptRows = PROMPTS.map((prompt) => {
    const args = (prompt.arguments ?? [])
      .map((arg) => (arg.required ? `\`${arg.name}\` (required)` : `\`${arg.name}\` (optional)`))
      .join(', ');
    return `| \`${prompt.name}\` | ${args || '—'} | ${cell(prompt.description)} |`;
  });

  const resourceRows = [
    ...STATIC_RESOURCES.map((res) => `| \`${res.uri}\` | fixed | ${cell(res.description)} |`),
    ...RESOURCE_TEMPLATES.map((tpl) => `| \`${tpl.uriTemplate}\` | template | ${cell(tpl.description)} |`),
  ];

  return [
    '# MCP surface',
    '',
    'Rendered from the command spec and MCP registries by `node scripts/docs-commands.mjs --yes`; do not edit by hand.',
    '',
    '`simt mcp` serves JSON-RPC over stdio. The surface is read-only: a tool answers from the same',
    "functions the commands call, and a flag absent from a tool's allowlist is not reachable",
    'through it. `simt mcp --list` prints the surface without reading stdin.',
    '',
    '## Tools',
    '',
    '| Tool | Answers |',
    '| --- | --- |',
    ...tools.map((tool) => `| \`${tool.name}\` | ${cell(tool.summary)} |`),
    '',
    '## Prompts',
    '',
    'A prompt is a read-only template the client renders into an agent workflow.',
    '',
    '| Prompt | Arguments | Description |',
    '| --- | --- | --- |',
    ...promptRows,
    '',
    '## Resources and templates',
    '',
    'A resource is a read-only markdown document the client can attach directly.',
    '',
    '| URI / template | Kind | Description |',
    '| --- | --- | --- |',
    ...resourceRows,
    '',
    'The tool list is declared on the command spec (`mcp: { name, flags }` on a row), so a tool and',
    'its command cannot disagree about which flags exist. `test/mcp*.test.mjs` holds the list',
    'against the spec, and `test/docs.test.mjs` holds this page against tools, prompts, and resources.',
    '',
  ].join('\n');
}

/** `docs/reference/surface.md`: what is promised, per command, export and tool. */
export function renderSurfacePage() {
  const commands = commandInventory();
  const rows = DISPOSITIONS.map(
    (entry) =>
      `| \`${entry.id}\` | ${entry.stability} | ${entry.owner} | ${cell(entry.consumer)} | ${cell(entry.note)} | ${entry.qualification ?? '—'} |`,
  );
  const aliases = aliasInventory()
    .sort((a, b) => (a.alias < b.alias ? -1 : a.alias > b.alias ? 1 : 0))
    .map((entry) => `| \`${entry.alias}\` | \`${entry.target}\` |`);
  return [
    '# Supported surface and deprecations',
    '',
    'Rendered from `src/surface.mjs` by `node scripts/docs-commands.mjs --yes`; do not edit by hand.',
    'Every dispatchable path resolves to exactly one disposition, and the test that holds this',
    'page to the module fails when a new group, export or tool is left unclassified.',
    '',
    `The vocabulary is exactly ${STABILITY.map((word) => `\`${word}\``).join(', ')}: a stability`,
    'promise, a shipping decision, a prototype without one, and a frozen experimental surface.',
    '',
    '## Dispositions',
    '',
    '| Surface | Stability | Owner | Consumer | What the word means here | Qualification SHA |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
    '',
    '## The surfaces this review named',
    '',
    '| Surface | Settled by |',
    '| --- | --- |',
    ...NAMED_SURFACES.map(([name, id]) => `| ${name} | \`${id}\` |`),
    '',
    '## Command inventory',
    '',
    `${commands.length} dispatchable paths, one row each in \`src/commands/spec.mjs\`. The generated`,
    'command pages carry the flags; this table carries the promise.',
    '',
    '| Command | Stability | Owner | Writes | MCP tool | Aliases |',
    '| --- | --- | --- | --- | --- | --- |',
    ...commands.map(
      (row) =>
        `| \`simt ${row.path}\` | ${row.stability} | ${row.owner} | ${row.writes} | ${row.mcp === null ? '—' : `\`${row.mcp}\``} | ${row.aliases.length === 0 ? '—' : row.aliases.map((alias) => `\`${alias}\``).join(', ')} |`,
    ),
    '',
    '## Compatibility aliases',
    '',
    'An alias is a second spelling of a dispatch key: it resolves before the registry is',
    'consulted, it never appears in help, and it adds no capability. One is kept until the',
    'next major, and removing one is a deprecation with a window like any other name.',
    '',
    '| Alias | Path |',
    '| --- | --- |',
    ...aliases,
    '',
    '## Library exports',
    '',
    '| Export | Module | Stability |',
    '| --- | --- | --- |',
    ...API_EXPORTS.map((entry) => `| \`${entry.name}\` | \`src/${entry.module}\` | stable |`),
    '',
    '## Package exports',
    '',
    '| Entry | Stability | What it is for |',
    '| --- | --- | --- |',
    ...PACKAGE_EXPORTS.map((entry) => `| \`${entry.key}\` | ${entry.stability} | ${cell(entry.note)} |`),
    '',
    '## Deprecations',
    '',
    '| Working today | Use instead | Window |',
    '| --- | --- | --- |',
    ...DEPRECATIONS.map((entry) => `| ${cell(entry.what)} | ${cell(entry.replacedBy)} | ${cell(entry.window)} |`),
    '',
    'A removal is a separate, later decision: it needs the replacement to be the documented',
    'route for a release, and the deprecation to have been printed by the surface it names.',
    '',
  ].join('\n');
}

export function renderModulesPage() {
  const rows = groupedCommands({ includeExcluded: true }).map(({ domain, rows: entries }) => {
    const commands = entries.map(commandText).join(', ');
    const tools = entries.map(toolText).filter((text) => text !== null).join(', ');
    return `| **${domain.name}** | ${commands} | ${tools === '' ? '—' : tools} | ${cell(domain.when)} |`;
  });

  return [
    '# Module and MCP reference',
    '',
    'Rendered from the command spec and capability taxonomy by `node scripts/docs-commands.mjs --yes`; do not edit by hand.',
    '',
    '| Module | CLI commands | Read-only MCP tools | When an agent should use it |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
    'The command names and their flags are generated in [../commands/README.md](../commands/README.md);',
    'this table maps every command to its workflow domain and MCP twin.',
    '',
  ].join('\n');
}
