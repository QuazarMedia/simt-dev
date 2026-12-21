// Automated generator for `skills/simt-commands/SKILL.md`.
//
// Hand-maintaining the shipped agent command skill caused real drift: withdrawn commands
// stayed listed, new plan/slice/conf/work commands went unmentioned, and half the MCP tools
// and resources were invisible to agents. Rendering the skill directly from `SPEC`, `TOOLS`,
// `PROMPTS`, `STATIC_RESOURCES`, `RESOURCE_TEMPLATES`, `EXIT`, and `CAPABILITY_DOMAINS` keeps
// every consumer repository's agent reference accurate on every release without manual sync.
//
// Format choice: compact bullet lines instead of wide Markdown tables save ~4 KB of token
// overhead so `simt-commands` stays comfortably below the 20 KB deferral ceiling in
// `graph/skills.graph.json` even as new commands land, and parse cleanly across every LLM.
//
// Consumer cleanliness rule (AGENTS.md): every byte rendered here ships into consumer repos,
// so the output must contain zero internal repo paths, zero estate names, and zero
// author-addressed prose.

import { MCP_ONLY } from '../../src/commands/spec.mjs';
import { PROMPTS } from '../../src/mcp/prompts.mjs';
import { RESOURCE_TEMPLATES, STATIC_RESOURCES } from '../../src/mcp/resources.mjs';
import { TOOLS } from '../../src/mcp/tools.mjs';
import { CLI } from '../../src/name.mjs';
import { EXIT } from '../../src/output/index.mjs';
import { classifyWrites, groupedCommands } from '../../src/docs/capabilities.mjs';

export const SKILL_PATH = 'skills/simt-commands/SKILL.md';

const EXIT_NOTES = {
  OK: 'success (or preview printed without writing)',
  FAIL: 'gate, drift, or policy failure',
  USAGE: 'unknown command, missing argument, or invalid flag',
  CONFIG: 'missing or invalid repository manifest / configuration',
  REGISTRY: 'invalid skill registry or manifest check failure',
  UNSUPPORTED: 'unsupported on this repository, platform, or mode',
};

/**
 * Collapse multi-verb groups (`plan add`, `plan archive`, `plan done`) into one compact token
 * (`plan add|archive|done`) so LLMs scan read-only vs mutating permissions at a glance.
 */
function compactCommandList(rows) {
  const grouped = new Map();
  for (const row of rows) {
    const space = row.path.indexOf(' ');
    if (space === -1) {
      grouped.set(row.path, { bare: true, subs: [] });
      continue;
    }
    const group = row.path.slice(0, space);
    const sub = row.path.slice(space + 1);
    if (!grouped.has(group)) grouped.set(group, { bare: false, subs: [] });
    grouped.get(group).subs.push(sub);
  }
  const items = [];
  for (const [group, entry] of [...grouped.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (entry.bare && entry.subs.length === 0) {
      items.push(`\`${group}\``);
    } else if (entry.bare) {
      items.push(`\`${group}\``, `\`${group} ${entry.subs.sort().join('|')}\``);
    } else {
      items.push(`\`${group} ${entry.subs.sort().join('|')}\``);
    }
  }
  return items.join(', ');
}

function commandBullet(row) {
  const cmd = `\`${CLI} ${row.path}${row.writes !== undefined ? ' --yes' : ''}\``;
  const meta = [];
  if (row.mcp) meta.push(`mcp: \`${row.mcp.name}\``);
  if (row.writes === 'registry') meta.push('writes registry');
  if (row.stability === 'experimental') meta.push('experimental');
  const tag = meta.length === 0 ? '' : ` [${meta.join('; ')}]`;
  return `- ${cmd}${tag}: ${row.summary}`;
}

/**
 * Render `skills/simt-commands/SKILL.md` deterministically from the live command and MCP specs.
 */
export function renderCommandsSkill() {
  const { mutating } = classifyWrites({ includeExcluded: false });
  const domains = groupedCommands({ includeExcluded: false });
  const toolByName = new Map(TOOLS.map((tool) => [tool.name, tool]));
  const mcpOnlyRows = MCP_ONLY.map((entry) => ({
    name: entry.tool,
    summary: toolByName.get(entry.tool)?.description ?? entry.why,
  }));

  const domainBlocks = [];
  for (const { domain, rows } of domains) {
    if (rows.length === 0) continue;
    const bullets = rows.map(commandBullet);
    if (domain.id === 'harnesses') {
      for (const extra of mcpOnlyRows) {
        bullets.push(`- mcp \`${extra.name}\` _(MCP only)_: ${extra.summary}`);
      }
    }
    domainBlocks.push(`### ${domain.name}`, '', ...bullets, '');
  }

  const promptBullets = PROMPTS.map((prompt) => {
    const args = (prompt.arguments ?? [])
      .map((arg) => (arg.required ? `\`${arg.name}\` (required)` : `\`${arg.name}\` (optional)`))
      .join(', ');
    return `- \`${prompt.name}\` (${args || 'no args'}): ${prompt.description}`;
  });

  const resourceBullets = [
    ...STATIC_RESOURCES.map((res) => `- \`${res.uri}\`: ${res.description}`),
    ...RESOURCE_TEMPLATES.map((tpl) => `- \`${tpl.uriTemplate}\`: ${tpl.description}`),
  ];

  const exitLine = Object.entries(EXIT)
    .map(([name, code]) => `\`${code}\` ${name} (${EXIT_NOTES[name] ?? name.toLowerCase()})`)
    .join('; ');

  return [
    '---',
    'name: simt-commands',
    'description: "Complete command, MCP tool, prompt, and resource reference for simt-dev: read-only vs mutating permissions, workflow mapping, and live self-discovery for any agent."',
    '---',
    '',
    '<!-- Generated from the live command and MCP registries. Do not edit by hand. -->',
    '',
    '## Operating rules & self-discovery',
    '',
    '- **Dry-run by default:** Every mutating command prints its plan and writes nothing until you pass `--yes`. Add `--diff` to inspect unified diffs first, and `simt undo --yes` to reverse untouched writes.',
    '- **CLI and MCP parity:** Every read-only CLI command accepts `--json` and `--max-bytes <n>`. Where the `simt` MCP server is configured, its read-only tools and `simt://` resources call the same deterministic functions — use whichever surface your harness exposes.',
    '- **Live self-discovery:** Never guess flags or assume a feature is missing. Run `simt help <group>`, `simt help <command>`, `simt help --all`, `simt help --json`, or `simt mcp --list` for exact live usage and allowed values. Run `simt explain <CODE>` for any check finding.',
    '',
    '### Mutating commands (require `--yes` to write)',
    '',
    compactCommandList(mutating),
    '',
    'Every other command below is read-only and safe to run without `--yes`.',
    '',
    '## Capabilities by workflow phase',
    '',
    'Commands marked `--yes` preview without it and write only with `--yes`. Paired read-only MCP tools appear in brackets.',
    '',
    ...domainBlocks,
    '## MCP prompts & `simt://` resources',
    '',
    'Prompts (read-only templates):',
    ...promptBullets,
    '',
    'Resources and RFC 6570 templates (read-only markdown):',
    ...resourceBullets,
    '',
    '## Trackers, slices & exit codes',
    '',
    '- **Canonical slice identity:** Address a slice across documents as `<doc>:<id>` or pass `--doc <name>`. Filter queues with `--tier <name>`, `--wave <name>`, `--lane <name>`, and `--strategy order|critical-path|unblock|tier-first`. A filter matching nothing says so instead of falling back.',
    '- **Parallel lanes & lifecycle:** Lanes own disjoint file sets; use `simt plan batch [--capacity <n>]` to select conflict-free parallel slices. `To review`, `Blocked` and `Postponed` slices are excluded from ready work, and nothing waits on a `Postponed` one; run `simt slice finish <id> --yes` from the main checkout (never inside the worktree).',
    '- **Doors (`--input <file>` or `--scope <id>`):** `knowledge`, `verify`, `work`, `action`, `adapter`, `lessons discover`, `index overlay`, and `evidence validate` accept JSON (`-` for stdin) or declared scopes and return deterministic facts.',
    `- **Exit codes:** ${exitLine}.`,
    '',
  ].join('\n');
}
