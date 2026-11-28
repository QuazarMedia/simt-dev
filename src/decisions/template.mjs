import { resolve } from 'node:path';

import { within } from '../trust/paths.mjs';
import { parseFrontmatter } from '../text/frontmatter.mjs';
import { parseDecisionFrontmatter } from '../memory/decision-frontmatter.mjs';
import { readBoundedFile, rawDecisionDigest } from './bytes.mjs';
import { decisionFileId, decisionHeading } from './profile.mjs';

export const MAX_DECISION_TEMPLATE_BYTES = 64 * 1024;

const PLACEHOLDERS = new Set(['frontmatter', 'id', 'title', 'status', 'date', 'source']);
const CONTROL = /[\u0000-\u001f\u007f]/u;
const TEMPLATE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const TOKEN = /\{\{([^{}]*)\}\}/g;

function templateProblems(template) {
  if (typeof template !== 'string') return ['decision template must be Markdown text'];
  if (Buffer.byteLength(template) > MAX_DECISION_TEMPLATE_BYTES) {
    return [`decision template exceeds ${MAX_DECISION_TEMPLATE_BYTES} bytes`];
  }
  if (TEMPLATE_CONTROL.test(template)) return ['decision template must not contain control characters'];
  if (parseFrontmatter(template).block !== null) {
    return ['decision template frontmatter must be replaced by {{frontmatter}}'];
  }
  const tokens = [...template.matchAll(TOKEN)];
  const names = new Set(tokens.map((match) => match[1]));
  const problems = [];
  for (const name of names) {
    if (!PLACEHOLDERS.has(name)) problems.push(`unknown decision template placeholder {{${name}}}`);
  }
  if (!names.has('id')) problems.push('decision template must contain {{id}}');
  if (!names.has('title')) problems.push('decision template must contain {{title}}');
  if (tokens.filter((match) => match[1] === 'frontmatter').length > 1) {
    problems.push('decision template must contain at most one {{frontmatter}}');
  }
  if (/\{\{|\}\}/u.test(template.replace(TOKEN, ''))) {
    problems.push('decision template contains a malformed placeholder');
  }
  return problems;
}

function markdownValue(value, label) {
  const text = String(value ?? '');
  if (CONTROL.test(text)) throw new Error(`${label} must not contain control characters or line breaks`);
  return text;
}

function templateId(profile, id) {
  const number = String(id).replace(/^ADR-/i, '');
  return profile.heading.style === 'adr-space-colon'
    ? number
    : `${profile.heading.prefix}-${number}`;
}

export function decisionFilename(profile, id, slug) {
  const number = String(id).replace(/^ADR-/i, '');
  return profile.file.style === 'numbered-dashed'
    ? `${number}-${slug}.md`
    : `${id}-${slug}.md`;
}

export function formatDecisionSupersedes(supersedes = []) {
  if (!Array.isArray(supersedes) || supersedes.length === 0) return '[]';
  const items = supersedes.map((entry) => {
    const parts = [`adr: ${JSON.stringify(entry.adr)}`, `ruling: ${entry.ruling == null ? 'null' : entry.ruling}`];
    if (entry.kind && entry.kind !== 'superseded') parts.push(`kind: ${JSON.stringify(entry.kind)}`);
    if (entry.source) parts.push(`source: ${JSON.stringify(entry.source)}`);
    if (entry.digest) parts.push(`digest: ${JSON.stringify(entry.digest)}`);
    return `{ ${parts.join(', ')} }`;
  });
  return `[${items.join(', ')}]`;
}

export function formatDecisionFrontmatter({ affects = [], supersedes = [] } = {}) {
  const paths = Array.isArray(affects) ? affects.map((path) => JSON.stringify(String(path))) : [];
  return [
    '---',
    `simt-affects: [${paths.join(', ')}]`,
    `simt-supersedes: ${formatDecisionSupersedes(supersedes)}`,
    '---',
  ].join('\n');
}

function authorityVerb(kind) {
  if (kind === 'narrowed') return 'narrows';
  if (kind === 'withdrawn') return 'withdraws';
  return 'supersedes';
}

export function decisionStatus({ status = 'accepted', date = null, supersedes = [], includeDate = true } = {}) {
  const clauses = [String(status)];
  if (includeDate && date) clauses.push(String(date));
  for (const entry of supersedes) {
    const target = entry.source ? `${entry.source}:${entry.adr}` : entry.adr;
    clauses.push(entry.ruling == null
      ? `${authorityVerb(entry.kind)} ${target}`
      : `${authorityVerb(entry.kind)} ${target} ruling ${entry.ruling}`);
  }
  return clauses.join(' · ');
}

export function builtinDecisionTemplate(profile) {
  const rulings = profile.sections.rulings[0];
  const lines = [
    '{{frontmatter}}',
    profile.heading.style === 'adr-space-colon'
      ? `# ${profile.heading.prefix} {{id}}: {{title}}`
      : '# {{id}} — {{title}}',
    '',
    `${profile.status.label}: {{status}}`,
    '',
    '## Context',
    '',
    'State the context and the measurement that prompted this decision.',
    '',
    `## ${rulings}`,
    '',
    '1. **First ruling.** State the first constraint or invariant clearly so it can be cited by number.',
    '',
    '2. **Second ruling.** State the second constraint or invariant clearly so it can be cited by number.',
    '',
  ];
  if (profile.sections.consequences.length > 0) {
    lines.push(
      `## ${profile.sections.consequences[0]}`,
      '',
      '- State what changes in the repository or projection as a result of these rulings.',
      '',
    );
  }
  if (profile.sections.rejected.length > 0) {
    lines.push(
      `## ${profile.sections.rejected[0]}`,
      '',
      '- **Alternative considered.** Rejected: state why this option was refused.',
      '',
    );
  }
  return lines.join('\n');
}

export async function loadDecisionTemplate(source, profile) {
  if (source.template === null) {
    return { ok: true, template: builtinDecisionTemplate(profile), path: null, digest: null, problems: [] };
  }
  if (typeof source.templatePath !== 'string') {
    return { ok: false, template: null, path: null, digest: null, problems: [`unknown decision template "${source.template}"`] };
  }
  const path = resolve(source.templatePath);
  const contained = within(source.root, path);
  if (!contained.ok) {
    return { ok: false, template: null, path, digest: null, problems: [`decision template must stay inside the repository: ${contained.reason}`] };
  }
  const read = await readBoundedFile(path, MAX_DECISION_TEMPLATE_BYTES);
  if (!read.ok) {
    return {
      ok: false,
      template: null,
      path,
      digest: null,
      problems: [`decision template could not be read within ${MAX_DECISION_TEMPLATE_BYTES} bytes (${read.reason})`],
    };
  }
  const problems = templateProblems(read.text);
  return {
    ok: problems.length === 0,
    template: problems.length === 0 ? read.text : null,
    path,
    digest: rawDecisionDigest(read.bytes),
    problems,
  };
}

export function renderDecisionTemplate({
  template,
  profile,
  file = null,
  id,
  title,
  status = 'accepted',
  date = new Date().toISOString().slice(0, 10),
  source = 'repo',
  affects = [],
  supersedes = [],
}) {
  const problems = templateProblems(template);
  if (problems.length > 0) return { ok: false, text: null, problems };
  let values;
  try {
    values = {
      frontmatter: formatDecisionFrontmatter({ affects, supersedes }),
      id: markdownValue(templateId(profile, id), 'decision id'),
      title: markdownValue(title, 'decision title'),
      status: markdownValue(decisionStatus({ status, date, supersedes }), 'decision status'),
      date: markdownValue(date, 'decision date'),
      source: markdownValue(source, 'decision source'),
    };
  } catch (error) {
    return { ok: false, text: null, problems: [error.message] };
  }
  const hasFrontmatter = template.includes('{{frontmatter}}');
  let text = template.replace(TOKEN, (match, name) => values[name] ?? match);
  if (!hasFrontmatter) text = `${values.frontmatter}\n\n${text}`;

  if (file !== null) {
    const identity = decisionFileId(profile, file);
    if (!identity.ok || identity.localId !== id) {
      problems.push(`decision filename ${file} does not match profile identity ${id}`);
    }
  }
  const heading = decisionHeading(profile, text);
  if (!heading.ok || heading.localId !== id) {
    problems.push(`decision template heading does not match profile identity ${id}`);
  }
  const frontmatter = parseDecisionFrontmatter(text);
  if (!frontmatter.hasFrontmatter) problems.push('rendered decision must begin with generated frontmatter');
  problems.push(...frontmatter.errors.map((error) => `invalid rendered decision frontmatter: ${error}`));
  if (problems.length === 0) {
    const label = profile.status.label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const statusLine = new RegExp(`^\\*{0,2}${label}:\\*{0,2}(?:[ \\t]|$)`, 'm');
    if (!statusLine.test(parseFrontmatter(text).body)) {
      problems.push(`rendered decision is not parseable: no ${profile.status.label}: line`);
    }
  }
  return { ok: problems.length === 0, text: problems.length === 0 ? text : null, problems };
}

export function renderDecisionDraft({ draftId, category, title, affects = [], supersedes = [], context, rulings = [], consequences = [] }) {
  const status = decisionStatus({ status: 'draft', supersedes, includeDate: false });
  const paths = Array.isArray(affects) ? [...new Set(affects.map(String).filter(Boolean))].sort() : [];
  return [
    formatDecisionFrontmatter({ affects: paths, supersedes }),
    `# ${draftId} — ${title}`,
    '',
    `Status: ${status}`,
    `Category: ${category}`,
    '',
    '## Context',
    '',
    context,
    '',
    '## Rulings',
    '',
    ...rulings.flatMap((ruling, index) => [`${index + 1}. ${ruling}`, '']),
    '## Consequences',
    '',
    ...consequences.map((consequence) => `- ${consequence}`),
    '',
  ].join('\n');
}
