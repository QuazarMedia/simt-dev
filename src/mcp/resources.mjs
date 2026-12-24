// Rules, decisions, the kernel region, plan status, slices and slice briefs as MCP resources.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import {
  briefPlace,
  loadSliceConfig,
  mainCheckout,
  places,
  readSliceRecord,
  resolveSlice,
  validateContainment,
  validateSliceId,
} from '../commands/slice-shared.mjs';
import { loadDecisionAuthority } from '../decisions/authority.mjs';
import { redactEstate, redactInternalPaths } from '../decisions/index.mjs';
import { assembleSliceBrief, briefMatchesOptIn } from '../plan/brief.mjs';
import { formatCounts, planNext, planStatus } from '../plan/index.mjs';
import { loadMdcRules } from '../projection/mdc.mjs';
import { desiredRegion, loadRules } from '../projection/rules.mjs';

const RULES_SCHEME = 'simt://rules/';
const DECISIONS_SCHEME = 'simt://decisions/';

/**
 * Fixed resource URIs served when their backing state is present in the repository.
 * Exported alongside `RESOURCE_TEMPLATES` so generated MCP docs and agent references
 * enumerate every fixed and parameterized `simt://` resource from one source of truth.
 */
export const STATIC_RESOURCES = [
  {
    uri: 'simt://kernel',
    name: 'kernel',
    title: 'The kernel region',
    description: 'The rules this repository packs in kernel mode, with the deferrals named by their fetch command',
    mimeType: 'text/markdown',
  },
  {
    uri: 'simt://plan/status',
    name: 'plan/status',
    title: 'Plan status summary',
    description: 'Active and archived plan tracker counts and progress summary',
    mimeType: 'text/markdown',
  },
  {
    uri: 'simt://plan/next',
    name: 'plan/next',
    title: 'Next plan slice',
    description: 'The next queued slice whose dependencies are complete',
    mimeType: 'text/markdown',
  },
];

/**
 * RFC 6570 templates, so a client can discover parameterized resource shapes.
 */
export const RESOURCE_TEMPLATES = [
  {
    uriTemplate: `${RULES_SCHEME}{id}`,
    name: 'rules',
    title: 'Projected rules',
    description: 'One rule as this tool projects it: its frontmatter, its body and its decision citations.',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: `${DECISIONS_SCHEME}{adr}`,
    name: 'decisions',
    title: 'Decision records',
    description: 'One package decision record, including the rulings and the reasons they were given.',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: `${DECISIONS_SCHEME}{source}/{adr}`,
    name: 'decisions-by-source',
    title: 'Source-qualified decision records',
    description: 'One package or repository decision record, addressed by source and ADR ID.',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'simt://plan/slices/{id}',
    name: 'plan-slice',
    title: 'Plan slice section',
    description: 'One tracked slice design section by slice ID.',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'simt://plan/slices/{doc}/{id}',
    name: 'plan-slice-by-doc',
    title: 'Document-qualified plan slice section',
    description: 'One tracked slice design section disambiguated by document name or prefix.',
    mimeType: 'text/markdown',
  },
  {
    uriTemplate: 'simt://slice/{id}/brief',
    name: 'slice-brief',
    title: 'Slice brief',
    description: 'Cached or read-only assembled SLICE CONTRACT brief for a slice.',
    mimeType: 'text/markdown',
  },
];

const SOURCE_ID = /^[a-z][a-z0-9-]{0,63}$/u;
const ENCODED_TRAVERSAL = /%(?:2e|2f|5c)/iu;
const SAFE_SEGMENT = (s) => typeof s === 'string' && s.length > 0 && s !== '.' && s !== '..' && !s.includes('..') && !s.includes('/');

function parseResourceUri(uri) {
  if (typeof uri !== 'string' || ENCODED_TRAVERSAL.test(uri) || uri.includes('\\')) return null;
  if (uri === 'simt://kernel') return { collection: 'kernel' };
  const [collection, ...rest] = uri.split('://');
  if (collection !== 'simt') return null;
  const [name, ...handle] = rest.join('://').split('/');
  const id = handle.join('/');
  if (!id || id === '.' || id === '..' || id.includes('..')) return null;
  if (name === 'rules') return id.includes('/') ? null : { collection: 'rules', id };
  if (name === 'plan') {
    if (id === 'next') return { collection: 'plan', kind: 'next' };
    if (id === 'status') return { collection: 'plan', kind: 'status' };
    if (handle[0] === 'slices') {
      if (handle.length === 2 && SAFE_SEGMENT(handle[1])) {
        return { collection: 'plan-slice', doc: null, id: handle[1] };
      }
      if (handle.length === 3 && SAFE_SEGMENT(handle[1]) && SAFE_SEGMENT(handle[2])) {
        return { collection: 'plan-slice', doc: handle[1], id: handle[2] };
      }
    }
    return null;
  }
  if (name === 'slice') {
    if (handle.length === 2 && handle[1] === 'brief' && SAFE_SEGMENT(handle[0])) {
      if (validateSliceId(handle[0]).error) return null;
      return { collection: 'slice-brief', id: handle[0] };
    }
    return null;
  }
  if (name === 'decisions') {
    if (handle.length === 1) return { collection: 'decisions', source: null, id: handle[0] };
    if (handle.length === 2 && SOURCE_ID.test(handle[0]) && handle[1] && handle[1] !== '.' && handle[1] !== '..') {
      return { collection: 'decisions', source: handle[0], id: handle[1] };
    }
    return null;
  }
  return null;
}

function resource(collection, id, title, bytes) {
  return {
    uri: `simt://${collection}/${id}`,
    name: id,
    title,
    description: `${title}, as this tool projects it`,
    mimeType: 'text/markdown',
    size: bytes,
  };
}

function kernelRegion(root) {
  return desiredRegion(root, { mode: 'kernel' });
}

function renderPlanStatusMarkdown(status) {
  const lines = [
    '# Plan Status',
    '',
    `- **template:** ${status.template}`,
    `- **directories:** ${status.directories.join(', ')}`,
    `- **ready:** ${status.ready}`,
  ];
  if (status.progress.percent !== null) {
    lines.push(`- **progress:** ${status.progress.percent}% (${status.progress.done} done, ${status.progress.remaining} remaining)`);
  }
  const activeDocs = status.documents.filter((d) => !d.archived);
  const archivedDocs = status.documents.filter((d) => d.archived);
  if (activeDocs.length > 0) {
    lines.push('', '## Active', '');
    for (const doc of activeDocs) {
      const pct = doc.progress.percent === null ? '' : ` (${doc.progress.percent}%)`;
      lines.push(`- \`${doc.name}\`: ${doc.slices} slice(s) — ${formatCounts(doc.counts, status.stateOrder)}${pct}`);
    }
  }
  if (archivedDocs.length > 0) {
    const archCounts = formatCounts(status.archived.totals, status.stateOrder) || '-';
    const archPct = status.archived.progress.percent === null ? '' : ` (${status.archived.progress.percent}%)`;
    lines.push('', '## Archived', '', `- ${archivedDocs.length} document(s): ${archCounts}${archPct}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function listResources(root = process.cwd()) {
  const [rules, mdc, authority, region, plan, status] = await Promise.all([
    loadRules(null),
    loadMdcRules(),
    loadDecisionAuthority(root).catch(() => ({ records: [] })),
    kernelRegion(root),
    planNext(root, null),
    planStatus(root, {}).catch(() => ({ error: 'unavailable' })),
  ]);
  const decisionEntries = (authority.records ?? []).map((record) => {
    const id = record.sourceKind === 'package'
      ? record.localId
      : `${record.source}/${record.localId}`;
    return resource('decisions', id, record.title ?? record.key, record.bytes ?? 0);
  });
  const statusMd = status && !status.error ? renderPlanStatusMarkdown(status) : null;
  const [kernelSpec, planStatusSpec, planNextSpec] = STATIC_RESOURCES;
  return [
    {
      ...kernelSpec,
      size: Buffer.byteLength(region.body),
    },
    ...(statusMd === null
      ? []
      : [
          {
            ...planStatusSpec,
            size: Buffer.byteLength(statusMd),
          },
        ]),
    ...(plan.error || !plan.next
      ? []
      : [
          {
            ...planNextSpec,
            description: plan.next.title ?? 'the next slice whose dependencies are complete',
            size: plan.next.sectionBytes,
          },
        ]),
    ...[...rules, ...mdc]
      .filter((rule) => rule.id !== null)
      .map((rule) => resource('rules', rule.id, rule.title ?? rule.id, rule.bytes)),
    ...decisionEntries,
  ].sort((a, b) => a.uri.localeCompare(b.uri));
}

export async function readResource(uri, root = process.cwd()) {
  const parsed = parseResourceUri(uri);
  if (parsed === null) return null;

  if (parsed.collection === 'kernel') {
    const region = await kernelRegion(root);
    return {
      uri,
      mimeType: 'text/markdown',
      text: region.body,
      bytes: Buffer.byteLength(region.body),
    };
  }

  if (parsed.collection === 'plan') {
    if (parsed.kind === 'status') {
      const status = await planStatus(root, {}).catch(() => ({ error: 'unavailable' }));
      if (status.error) return null;
      const text = renderPlanStatusMarkdown(status);
      return { uri, mimeType: 'text/markdown', text };
    }
    const plan = await planNext(root, null);
    if (plan.error || !plan.next) return null;
    return {
      uri,
      mimeType: 'text/markdown',
      text: plan.next.section,
      bytes: plan.next.sectionBytes,
    };
  }

  if (parsed.collection === 'plan-slice') {
    const plan = await planNext(root, parsed.id, { doc: parsed.doc, includeArchived: true });
    if (plan.error || !plan.next) return null;
    return {
      uri,
      mimeType: 'text/markdown',
      text: plan.next.section || `${plan.next.id}: ${plan.next.title}`,
    };
  }

  if (parsed.collection === 'slice-brief') {
    const main = await mainCheckout(root);
    const sliceConfig = await loadSliceConfig(main);
    if (validateContainment(main, parsed.id, sliceConfig).error) return null;
    const { briefPath } = briefPlace(main, parsed.id);
    if (existsSync(briefPath) && await briefMatchesOptIn(main, briefPath)) {
      const text = await readFile(briefPath, 'utf8');
      return { uri, mimeType: 'text/markdown', text };
    }
    const resolved = await resolveSlice(main, parsed.id, null);
    const record = resolved.error ? await readSliceRecord(main, parsed.id) : null;
    const promptMode = record !== null && record.kind !== 'tracked';
    if (resolved.error && !promptMode) return null;
    const { branch, worktree } = places(main, parsed.id, sliceConfig);
    const assembled = await assembleSliceBrief({
      main,
      id: promptMode ? record.id : resolved.slice.id,
      title: promptMode ? record.title : resolved.slice.title,
      doc: promptMode ? null : resolved.slice.doc,
      slice: promptMode ? null : resolved.slice,
      worktree,
      branch,
      budget: sliceConfig.briefBudget ?? 4096,
      build: false,
    });
    return { uri, mimeType: 'text/markdown', text: assembled.text };
  }

  if (parsed.collection === 'rules') {
    const [rules, mdc] = await Promise.all([loadRules(null), loadMdcRules()]);
    const rule = [...rules, ...mdc].find((candidate) => candidate.id === parsed.id);
    if (rule === undefined) return null;
    return { uri, mimeType: 'text/markdown', text: `${frontmatterOf(rule)}\n${rule.body ?? ''}`.trim() };
  }

  const authority = await loadDecisionAuthority(root).catch(() => ({ records: [] }));
  const targetSource = parsed.source ?? 'simt';
  const decision = (authority.records ?? []).find((candidate) => (
    candidate.source === targetSource && candidate.localId === parsed.id
  ));
  if (decision === undefined || !decision.absolutePath) return null;
  const raw = decision.text ?? await readFile(decision.absolutePath, 'utf8');
  const body = decision.sourceKind === 'package'
    ? redactInternalPaths(redactEstate(raw)).trim()
    : raw.trim();
  const meta = [
    '---',
    `key: ${decision.key}`,
    `source: ${decision.source}`,
    `authority: ${decision.sourceKind === 'package' ? 'baseline' : 'repository'}`,
    `status: ${decision.status}`,
    `effective: ${Boolean(decision.effective)}`,
    `digest: ${decision.digest}`,
    `conflicts: [${(decision.conflicts ?? []).join(', ')}]`,
    '---',
  ].join('\n');
  return { uri, mimeType: 'text/markdown', text: `${meta}\n${body}` };
}

function frontmatterOf(rule) {
  const keys = ['id', 'title', 'applies', 'priority'];
  const present = keys.filter((key) => rule[key] !== undefined && rule[key] !== null);
  if (present.length === 0) return '';
  return ['---', ...present.map((key) => `${key}: ${formatValue(rule[key])}`), '---'].join('\n');
}

function formatValue(value) {
  return Array.isArray(value) ? `[${value.join(', ')}]` : String(value);
}
