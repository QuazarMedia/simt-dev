// What a record says its status is, in any of the forms real corpora write it (ADR-340
// ruling 4). Currency is read from this, so two forms that disagree are refused rather
// than resolved by order.

import { readFrontmatter } from '../text/frontmatter.mjs';

/**
 * A line that begins one of the record's other front-matter fields.
 *
 * The status is a paragraph, and its continuation lines are prose that happens to
 * start with a lower-case word or a `[` - the link that carries the ADR it names. A
 * sibling field starts with a capitalised label and a colon, which no continuation
 * line in the corpus does. Getting this wrong is not cosmetic in either direction:
 * stopping early truncates the sentence that says which ruling was overturned (the
 * defect this module was filed for), and reading on swallows `Affects:`, whose value
 * is a list of paths - and `rules why` output is read inside a repository that owns
 * none of them.
 */
const SIBLING_FIELD = /^\*{0,2}[A-Z][\w]*(?:[ \t]+[\w]+){0,3}:\*{0,2}(?:[ \t]|$)/;

const FENCE = /^\s*(`{3,}(?=[^`]*$)|~{3,})/;

/** The lines of a body with fenced code blanked: an example states no status. */
function unfenced(body) {
  let fence = null;
  return body.split('\n').map((line) => {
    const marker = FENCE.exec(line)?.[1];
    if (fence !== null) {
      if (marker?.startsWith(fence)) fence = null;
      return '';
    }
    fence = marker ?? null;
    return fence === null ? line : '';
  });
}

/** Where a status is stated: the lines above the first section, and the section named for it. */
function statusScope(lines, label) {
  const end = (from) => {
    const next = lines.findIndex((line, index) => index >= from && line.startsWith('## '));
    return next === -1 ? lines.length : next;
  };
  const heading = lines.findIndex((line) => line.trimEnd() === `## ${label}`);
  return {
    header: lines.slice(0, end(0)),
    section: heading === -1 ? [] : lines.slice(heading + 1, end(heading + 1)),
  };
}

/** The paragraph that starts on `lines[start]`, flattened; null when `start` is -1. */
function paragraph(lines, start) {
  if (start === -1) return null;
  const parts = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '' || SIBLING_FIELD.test(lines[i])) break;
    parts.push(lines[i]);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** The field a line opens with, `open` being the emphasis it may or must carry. */
function fieldPattern(label, open) {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${open}${escaped}:\\*{0,2}(?:[ \\t]+|\\s*$)`);
}

function labelled(lines, label, open) {
  const field = fieldPattern(label, open);
  const start = lines.findIndex((line) => field.test(line));
  return paragraph(lines, start)?.replace(field, '') ?? null;
}

// In the ruled order: the first form present gives the status.
const FORMS = [
  {
    name: (label) => `\`${label}:\` line`,
    read: ({ label, stated }) => labelled(stated, label, ''),
  },
  {
    name: (label) => `\`**${label}:**\` line`,
    read: ({ label, stated }) => labelled(stated, label, '\\*{1,2}'),
  },
  {
    name: (label) => `\`## ${label}\` section`,
    read: ({ label, section }) =>
      paragraph(section, section.findIndex((line) => line.trim() !== ''))?.replace(fieldPattern(label, '\\*{0,2}'), '') ?? null,
  },
  {
    name: (label) => `frontmatter \`${label.toLowerCase()}:\``,
    read: ({ label, frontmatter }) => {
      const key = label.toLowerCase();
      return ['mapping', 'collection', 'null', undefined].includes(frontmatter.kinds[key]) ? null : frontmatter.meta[key];
    },
  },
];

// Links are flattened to their label and emphasis markers are dropped: this output is
// read by agents, and `[ADR-012](ADR-012-windows-support.md)` is a fact an agent cannot
// use without re-parsing markdown.
function stripMarkdown(text) {
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

const statusWord = (status) => /\p{L}[\p{L}-]*/u.exec(status)?.[0].toLowerCase() ?? null;

function statedForms(context) {
  return FORMS.flatMap(({ name, read }) => {
    const value = read(context);
    return value === null ? [] : [{ name: name(context.label), status: stripMarkdown(value) }];
  });
}

/**
 * The status of a record.
 *
 * @param {string} text the whole record, for its frontmatter
 * @param {string} body the record without its frontmatter
 * @param {string} label the field name the profile declares
 * @returns {{ok: true, status: string} | {ok: false, error: string}}
 */
export function readStatus(text, body, label) {
  const lines = unfenced(body);
  const { header, section } = statusScope(lines, label);
  const context = { label, section, stated: [...header, '', ...section], frontmatter: readFrontmatter(text) };
  let forms = statedForms(context);
  // A label line further down is often prose, so it counts only when nothing else states a status.
  if (forms.length === 0) forms = statedForms({ ...context, stated: lines });
  if (forms.length === 0) {
    return { ok: false, error: `no ${label}: line, ## ${label} section or frontmatter ${label.toLowerCase()}:, so currency cannot be reported` };
  }
  const worded = forms.filter((form) => statusWord(form.status) !== null);
  const other = worded.find((form) => statusWord(form.status) !== statusWord(worded[0].status));
  if (other) {
    const said = (form) => `the ${form.name} says "${statusWord(form.status)}"`;
    return { ok: false, error: `status forms disagree: ${said(worded[0])}, ${said(other)}` };
  }
  return { ok: true, status: forms[0].status };
}
