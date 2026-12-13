// Half of the MCP tool list. The tools are read-only and answer through the commands.

import { provenanceDigest } from '../projection/project.mjs';
import { diagnose, serialisedFindings } from '../commands/doctor.mjs';
import { IMPACT_SECTIONS } from '../commands/impact.mjs';
import { rulesCatalogue, rulesWhyFacts } from '../commands/rules.mjs';
import { skillsFindFacts, skillsShowFacts, skillsWhyFacts } from '../commands/skills.mjs';
import { gateTimingReport } from '../commands/hooks-bench.mjs';
import { SPEC } from '../commands/spec.mjs';
import { gateDiagnosticsFacts, watchStatusFacts } from '../watch/status.mjs';
import { briefPayload } from './tools-facts.mjs';
import { output, rootArg } from './schemas.mjs';
import { registry, rootOf } from './schemas.mjs';

export const TOOLS_READ = [
  {
    outputSchema: output.impact,
    name: 'impact',
    description: 'Trace impact for file or symbol targets, Git diff hunks, or named entities in a task. Reports callers, tests, governance and consumers.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string' },
        targets: { type: 'array', items: { type: 'string', minLength: 1 } },
        task: { type: 'string' },
        changed: { type: 'boolean' },
        retrieval: { type: 'string', enum: ['v1', 'v2', 'v3', 'v4', 'v5'] },
        only: { type: 'string', enum: IMPACT_SECTIONS },
        maxHops: { type: 'integer', minimum: 1 },
        all: { type: 'boolean' },
        withKnowledge: { type: 'boolean' },
      },
      required: [],
    },
    async run(args) {
      const { impactFacts } = await import('../commands/impact.mjs');
      return impactFacts(rootOf(args), args.targets ?? [], args, SPEC.map(({ path }) => path));
    },
  },
  {
    outputSchema: output.doctor,
    name: 'doctor',
    description:
      'Classify a repository: stack tags, the facts with the file that proved each, manifest presence, and its findings; severity error is what `check` fails on. Call this first when the repo is unknown. Read-only: `--fix` stays on the command.',
    inputSchema: rootArg,
    async run(args) {
      const root = rootOf(args);
      const { result, ws, shared, decisions, findings, failure } = await diagnose(root, args ?? {});
      return {
        root,
        ...result,
        workspace: { root: ws.root ?? null, source: ws.source, detail: ws.detail, error: ws.error ?? null },
        shared,
        decisions,
        findings: serialisedFindings(findings),
        // Read-only here: the command applies fixes behind `--fix`, the tool only reports.
        fix: { requested: false, applied: false, fixed: [], failed: [] },
        ...(failure ?? {}),
      };
    },
  },

  {
    outputSchema: output.skills_index,
    name: 'skills_index',
    description:
      'Full skill catalogue: every skill with summary, size, stack tags and deferred flag. The fallback when brief returns nothing useful.',
    inputSchema: {
      type: 'object',
      properties: {
        registry: { type: 'string', description: 'path to skills.graph.json; else --registry / SIMT_REGISTRY / default tiers' },
      },
      required: [],
    },
    async run(args) {
      const { registry: reg, verified, workspace } = await registry(args);
      return {
        skills: reg.skills.length,
        totalBytes: reg.skills.reduce((n, s) => n + s.bytes, 0),
        deferred: reg.skills.filter((s) => s.deferred).map((s) => s.name),
        workspace,
        verified,
        entries: [...reg.skills]
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((s) => ({ name: s.name, summary: s.summary, bytes: s.bytes, stack: s.stack, deferred: Boolean(s.deferred) })),
      };
    },
  },

  {
    outputSchema: output.brief,
    name: 'skills_brief',
    description:
      'The skills view of `brief`: the same packet with only its SKILLS section. Skill names and sizes; read a body with skills_show.',
    inputSchema: {
      type: 'object',
      properties: {
        root: { type: 'string' },
        task: { type: 'string', description: 'what you are about to do, in your own words' },
        paths: { type: 'string', description: 'comma-separated paths to scope the packet' },
        budget: { type: 'number', description: 'byte ceiling (default 2048)' },
        retrieval: { type: 'string', enum: ['v1', 'v2', 'v3', 'v4', 'v5'], description: 'retrieval pipeline version (default v3)' },
      },
      required: [],
    },
    async run(args) {
      return briefPayload(args, { only: 'SKILLS' });
    },
  },

  {
    outputSchema: output.skills_show,
    name: 'skills_show',
    description: 'One skill body and the metadata needed to judge it: source path, the location it was read from, and its cited decisions.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        root: { type: 'string' },
        maxBytes: { type: 'number', description: 'hard ceiling on the returned text' },
        registry: { type: 'string', description: 'path to skills.graph.json; else --registry / SIMT_REGISTRY / default tiers' },
      },
      required: ['name'],
    },
    async run(args) {
      const root = rootOf(args);
      const facts = await skillsShowFacts(root, args?.name, args ?? {});
      // The schema promises `body: null` when there is no body, and this used to hand the
      // prose that says so to the field a client tests for null: a caller checking `body`
      // for null read a paragraph as a body . The prose moves to `reason`, which is
      // where a model looks for what to do about it.
      const missing = typeof facts.bodyText === 'string' && facts.bodyText.startsWith('(body unavailable');
      return {
        ...facts.skill,
        workspace: facts.workspace,
        body: missing ? null : facts.body,
        bodyFrom: facts.bodyFrom,
        bodyText: missing ? null : facts.bodyText,
        reason: missing ? facts.bodyText : null,
      };
    },
  },

  {
    outputSchema: output.skills_find,
    name: 'skills_find',
    description: 'Raw search across capability, keyword and summary. Use when the brief names nothing and you suspect a skill exists.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        root: { type: 'string' },
        registry: { type: 'string', description: 'path to skills.graph.json; else --registry / SIMT_REGISTRY / default tiers' },
      },
      required: ['query'],
    },
    async run(args) {
      const root = rootOf(args);
      return skillsFindFacts(root, typeof args?.query === 'string' ? args.query : '', args ?? {});
    },
  },

  {
    outputSchema: output.skills_why,
    name: 'skills_why',
    description:
      'The signal chain for one skill in one repository: its score, the reasons, whether the stack gate admits it, and what would select it.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        root: { type: 'string' },
        task: { type: 'string' },
        registry: { type: 'string', description: 'path to skills.graph.json; else --registry / SIMT_REGISTRY / default tiers' },
      },
      required: ['name'],
    },
    async run(args) {
      const root = rootOf(args);
      return skillsWhyFacts(root, args?.name, args ?? {});
    },
  },

  {
    outputSchema: output.rules_list,
    name: 'rules_list',
    description:
      'The rule catalogue, and which rules a repository actually receives. Pass root for the selection, not just the catalogue.',
    inputSchema: {
      type: 'object',
      properties: { root: { type: 'string' } },
      required: [],
    },
    async run(args) {
      const root = typeof args?.root === 'string' && args.root ? args.root : null;
      const { rules, notes } = await rulesCatalogue(root, { selectFor: root });
      return {
        sha: await provenanceDigest(),
        notes,
        rules,
      };
    },
  },

  {
    outputSchema: output.rules_why,
    name: 'rules_why',
    description:
      'Why a rule exists: a rule id for the decisions that settled it, or an ADR id for the rules that repeat it. An uncited rule is a finding, reported so.',
    inputSchema: {
      type: 'object',
      properties: {
        what: { type: 'string', description: 'a rule id, ADR-NNN, or source:ADR-NNN' },
        root: rootArg.properties.root,
      },
      required: ['what'],
    },
    async run(args) {
      const what = typeof args?.what === 'string' ? args.what : '';
      return rulesWhyFacts(rootOf(args), what, {});
    },
  },

  {
    outputSchema: output.watch_status,
    name: 'watch_status',
    description: 'Read-only background watcher state, PID, Unix socket availability, and cached failing-gate summary.',
    inputSchema: rootArg,
    async run(args) {
      return watchStatusFacts(rootOf(args));
    },
  },

  {
    outputSchema: output.gate_timing,
    name: 'gate_timing',
    description: 'Read-only gate timing analytics from the ledger: p50/p95/max latencies, skip hit rate, parallel speedup estimate, and filter/watch tips.',
    inputSchema: rootArg,
    async run(args) {
      return gateTimingReport(rootOf(args));
    },
  },

  {
    outputSchema: output.gate_diagnostics,
    name: 'gate_diagnostics',
    description: 'Read-only cached per-file diagnostics and gate outcomes from the background watcher (.simt/local/diagnostics.json).',
    inputSchema: rootArg,
    async run(args) {
      return gateDiagnosticsFacts(rootOf(args));
    },
  },

];
