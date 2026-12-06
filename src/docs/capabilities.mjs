// Declarative capability taxonomy for the entire command surface.
//
// `docs/reference/modules.md` used to carry a hand-maintained list of paths that silently
// missed 20+ commands as the CLI grew, and `skills/simt-commands/SKILL.md` was hand-written
// prose that drifted to withdrawn commands and half the MCP surface. Both now render from
// this single taxonomy + `src/commands/spec.mjs`.
//
// Matching is fail-closed: exact `paths` take precedence over `groups`, every row in SPEC
// must resolve to exactly one domain, and any new command group added to `spec.mjs` fails
// the generator and tests until classified here.

import { SPEC } from '../commands/spec.mjs';

/**
 * Harness-invoked entry points excluded from the agent-facing command skill.
 * Mirrors the reasoned exemption in `test/skill-coverage.test.mjs`: agents never invoke
 * `agent-hook` manually; harnesses invoke it with hook event payloads.
 */
export const SKILL_EXCLUDED_PATHS = new Set(['agent-hook']);

/**
 * Workflow-ordered capability domains covering 100% of `SPEC`.
 *
 * `paths` names exact dispatch keys (highest precedence, also used for intra-domain ordering);
 * `groups` claims every remaining subcommand under those top-level command groups so new
 * subcommands in an existing subsystem land automatically without manual doc edits.
 */
export const CAPABILITY_DOMAINS = [
  {
    id: 'orient',
    name: 'Orient & Task Briefs',
    paths: ['brief', 'work packet'],
    groups: [],
    when: 'First call on every task for task kind, runner commands, ranked files/spans, tests, governing ADRs, skills, and lessons within budget; `work packet` when every kept unit must prove its citation',
  },
  {
    id: 'graph',
    name: 'Code Graph, Retrieval & Impact',
    paths: ['index', 'index overlay', 'map', 'impact', 'tests', 'gate'],
    groups: [],
    when: 'Before editing to build or query the local SQLite FTS5/graph cache (`index`), rank files and symbols (`map`), trace blast radius (`impact`), find covering tests (`tests`), or run only diff-affected tests (`gate --changed`)',
  },
  {
    id: 'governance',
    name: 'Governance, Rules & Decisions',
    paths: ['why', 'explain'],
    groups: ['rules', 'decide', 'conf'],
    when: 'Before changing governed files (`why <subject>|--changed`), reading rule bodies or ADR rulings (`rules`), authoring/linting ADRs (`decide`), configuring typed decision/plan settings (`conf`), or decoding finding codes (`explain`)',
  },
  {
    id: 'plans',
    name: 'Plans, Slices & Work Coordination',
    paths: ['status', 'lease', 'pr-body', 'undo'],
    groups: ['plan', 'slice', 'work'],
    when: 'Sequencing tracked plans and parallel conflict-free batches (`plan`), isolating work in slice worktrees (`slice`), coordinating file leases (`lease`), generating PR evidence (`pr-body`), inspecting work scopes (`work`), or reversing untouched writes (`undo`)',
  },
  {
    id: 'gates',
    name: 'Dual Gates & Evidence',
    paths: ['evidence', 'evidence check', 'evidence validate', 'agent-hook'],
    groups: ['hooks', 'agent-hooks', 'watch'],
    when: 'Installing Git and per-harness agent hooks (`hooks`, `agent-hooks`), explaining hook policy decisions (`agent-hooks explain`), running a background pre-warming watcher (`watch`), running gates manually, or validating tree-bound test receipts and commit claims (`evidence`)',
  },
  {
    id: 'adoption',
    name: 'Adoption, Projection & Drift',
    paths: ['init', 'doctor', 'check', 'sync', 'ignore', 'workspace upgrade'],
    groups: [],
    when: 'Adopting a repository (`init`), diagnosing stack/config health (`doctor`), checking or regenerating rule/baseline/ignore projections (`check`, `sync`, `ignore`), or upgrading the pinned installation (`workspace upgrade`)',
  },
  {
    id: 'skills',
    name: 'Skills & Progressive Disclosure',
    paths: ['graph lint'],
    groups: ['skills'],
    when: 'Discovering, inspecting, installing, compiling, or evaluating domain workflow skills progressively (index -> brief -> show) without blowing the session context budget',
  },
  {
    id: 'memory',
    name: 'Memory & Lessons',
    paths: [],
    groups: ['lessons'],
    when: 'Capturing, deduplicating, listing, and promoting deterministic failure-to-fix lessons so future task briefs warn before repeat failures',
  },
  {
    id: 'knowledge',
    name: 'Knowledge, Verification & Action Doors',
    paths: [],
    groups: ['knowledge', 'verify', 'action', 'adapter'],
    when: 'Querying scoped claims, lineage, derivations, debt, and typed impact (`knowledge`), planning/selecting/running/closing verification obligations (`verify`), or reviewing operation journals and adapter descriptors (`action`, `adapter`)',
  },
  {
    id: 'harnesses',
    name: 'Harnesses, Agents, MCP & Workspaces',
    paths: ['tokens', 'plugin', 'completions', 'docs commands', 'workspace compare', 'workspace share', 'workspace install'],
    groups: ['agents', 'harness', 'mcp'],
    when: 'Installing shipped agents and MCP configs per harness (`agents`, `mcp`), auditing startup token budgets (`tokens`, `harness`), building harness plugins (`plugin`), comparing/sharing workspace rules (`workspace`), or regenerating command docs (`docs commands`)',
  },
  {
    id: 'measure',
    name: 'Studio, Reviews, Benchmarks & Packs',
    paths: ['studio', 'review', 'distill', 'local doctor', 'finetune env', 'finetune train', 'finetune import', 'finetune evaluate'],
    groups: ['bench', 'finetune', 'pack'],
    when: 'Opening the local Studio dashboard (`studio`), drafting ADR-008 staged-diff reviews (`review`), measuring retrieval/rule uplift against Git history (`bench`), probing opt-in local models (`local doctor`), distilling proposals (`distill`), exporting a leak-free temporal-holdout fine-tune dataset from Git history (`finetune export`), provisioning the repo-local trainer environment from the pins the package ships (`finetune env`), driving the external trainer over that dataset and validating the bundle it produced (`finetune train`), landing that bundle in the repository’s own model store and declaring it by name (`finetune import`), measuring it against the bundled baseline on the holdout with the ADR-224 bar as a finding (`finetune evaluate`), or linting/migrating experimental rule packs (`pack`)',
  },
];

const SPEC_BY_PATH = new Map(SPEC.map((row) => [row.path, row]));

/** Resolve one spec path to its single capability domain; throws on omission or conflict. */
export function domainOf(path) {
  const exact = CAPABILITY_DOMAINS.filter((domain) => domain.paths.includes(path));
  if (exact.length > 1) {
    throw new Error(`capabilities: ${path} is claimed by multiple domains (${exact.map((d) => d.id).join(', ')})`);
  }
  if (exact.length === 1) return exact[0];

  const group = path.split(' ')[0];
  const byGroup = CAPABILITY_DOMAINS.filter((domain) => domain.groups.includes(group));
  if (byGroup.length > 1) {
    throw new Error(`capabilities: group ${group} is claimed by multiple domains (${byGroup.map((d) => d.id).join(', ')})`);
  }
  if (byGroup.length === 1) return byGroup[0];

  throw new Error(`capabilities: no domain classifies command \`${path}\`; add it to CAPABILITY_DOMAINS`);
}

/**
 * Validate that every declared explicit path exists in SPEC and every SPEC row resolves to
 * exactly one domain. Called eagerly on grouping so omissions fail immediately in tests.
 */
export function validateCapabilities() {
  for (const domain of CAPABILITY_DOMAINS) {
    for (const path of domain.paths) {
      if (!SPEC_BY_PATH.has(path)) {
        throw new Error(`capabilities: domain ${domain.id} lists unknown spec path \`${path}\``);
      }
    }
  }
  for (const row of SPEC) domainOf(row.path);
}

/**
 * Group SPEC rows by capability domain in deterministic order: explicit `paths` order first,
 * followed by group-matched commands sorted lexicographically by path.
 */
export function groupedCommands({ includeExcluded = true } = {}) {
  validateCapabilities();
  const buckets = new Map(CAPABILITY_DOMAINS.map((domain) => [domain.id, []]));
  for (const row of SPEC) {
    if (!includeExcluded && SKILL_EXCLUDED_PATHS.has(row.path)) continue;
    buckets.get(domainOf(row.path).id).push(row);
  }
  return CAPABILITY_DOMAINS.map((domain) => {
    const order = new Map(domain.paths.map((path, index) => [path, index]));
    const rows = buckets.get(domain.id).sort((a, b) => {
      const ia = order.get(a.path);
      const ib = order.get(b.path);
      if (ia !== undefined && ib !== undefined) return ia - ib;
      if (ia !== undefined) return -1;
      if (ib !== undefined) return 1;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    });
    return { domain, rows };
  });
}

/**
 * Split SPEC into mutating (`writes` defined) and read-only (`writes` omitted) paths,
 * optionally excluding internal harness entry points.
 */
export function classifyWrites({ includeExcluded = false } = {}) {
  const mutating = [];
  const readOnly = [];
  for (const row of SPEC) {
    if (!includeExcluded && SKILL_EXCLUDED_PATHS.has(row.path)) continue;
    if (row.writes !== undefined) mutating.push(row);
    else readOnly.push(row);
  }
  const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { mutating: mutating.sort(byPath), readOnly: readOnly.sort(byPath) };
}
