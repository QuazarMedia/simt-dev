import { resolve } from 'node:path';

import { within } from '../trust/paths.mjs';
import { readBoundedFile, rawDecisionDigest } from './bytes.mjs';

export const MAX_DECISION_PROFILE_BYTES = 64 * 1024;

const FILE_STYLES = Object.freeze({
  'adr-dashed': Object.freeze({ pattern: /^ADR-(\d{3,})-(.+)\.md$/i, form: 'ADR-NNN-title.md' }),
  'numbered-dashed': Object.freeze({ pattern: /^(\d{3,})-(.+)\.md$/i, form: 'NNN-title.md' }),
});
// What joins the prefix to the number in each heading style; the title separator is shared.
const HEADING_STYLES = Object.freeze({ 'adr-dash': '-', 'adr-space-colon': '\\s+' });
const TITLE_SEPARATOR = '\\s*[:—–-]\\s*';
const SECTION_KINDS = ['rulings', 'rejected', 'consequences'];
const PROFILE_KEYS = new Set(['version', 'file', 'heading', 'status', 'sections']);
const CONTROL = /[\u0000-\u001f\u007f]/u;
/** A record id from the digits a filename or heading writes: adr-tools' `0001` is ADR-001. */
const recordId = (digits) => `ADR-${String(Number(digits)).padStart(3, '0')}`;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export const BUILTIN_DECISION_PROFILES = Object.freeze({
  simt: Object.freeze({
    version: 1,
    id: 'simt',
    file: Object.freeze({ style: 'adr-dashed' }),
    heading: Object.freeze({ style: 'adr-dash', prefix: 'ADR' }),
    status: Object.freeze({ label: 'Status' }),
    sections: Object.freeze({
      rulings: Object.freeze(['Ruling', 'Rulings']),
      rejected: Object.freeze(['Rejected']),
      consequences: Object.freeze(['Consequences']),
    }),
  }),
  numbered: Object.freeze({
    version: 1,
    id: 'numbered',
    file: Object.freeze({ style: 'numbered-dashed' }),
    heading: Object.freeze({ style: 'adr-space-colon', prefix: 'ADR' }),
    status: Object.freeze({ label: 'Status' }),
    sections: Object.freeze({
      rulings: Object.freeze(['Decision', 'Rulings', 'Decision Outcome']),
      rejected: Object.freeze(['Rejected']),
      consequences: Object.freeze(['Consequences']),
    }),
  }),
});

export function builtinDecisionProfile(id) {
  const found = BUILTIN_DECISION_PROFILES[id];
  return found ? structuredClone(found) : null;
}

function unknownKeys(value, allowed, at, problems) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) problems.push(`${at}.${key} is not a known key`);
  }
}

function sectionList(value, at, problems, required) {
  if (!Array.isArray(value)) {
    problems.push(`${at} must be a list of section names`);
    return [];
  }
  if (required && value.length === 0) problems.push(`${at} must not be empty`);
  if (value.length > 16) problems.push(`${at} must contain at most 16 names`);
  const names = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || item !== item.trim() || CONTROL.test(item)) {
      problems.push(`${at} entries must be trimmed, non-empty section names`);
    } else {
      names.push(item);
    }
  }
  return names;
}

export function validateDecisionProfile(value) {
  const problems = [];
  if (!isObject(value)) return { ok: false, profile: null, problems: ['decision profile must be a JSON object'] };
  unknownKeys(value, PROFILE_KEYS, 'profile', problems);
  if (value.version !== 1) problems.push('profile.version must be 1');

  if (!isObject(value.file)) problems.push('profile.file must be an object');
  else {
    unknownKeys(value.file, new Set(['style']), 'profile.file', problems);
    if (!Object.hasOwn(FILE_STYLES, value.file.style)) problems.push(`unknown profile.file.style "${value.file.style}"`);
  }

  let prefix = 'ADR';
  if (!isObject(value.heading)) problems.push('profile.heading must be an object');
  else {
    unknownKeys(value.heading, new Set(['style', 'prefix']), 'profile.heading', problems);
    if (!Object.hasOwn(HEADING_STYLES, value.heading.style)) problems.push(`unknown profile.heading.style "${value.heading.style}"`);
    if (value.heading.prefix !== undefined) {
      if (typeof value.heading.prefix !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value.heading.prefix)) {
        problems.push('profile.heading.prefix must be a short identifier');
      } else prefix = value.heading.prefix;
    }
  }

  let label = 'Status';
  if (!isObject(value.status)) problems.push('profile.status must be an object');
  else {
    unknownKeys(value.status, new Set(['label']), 'profile.status', problems);
    if (typeof value.status.label !== 'string' || !/^[A-Za-z][A-Za-z0-9 _-]{0,63}$/.test(value.status.label)) {
      problems.push('profile.status.label must be a short text label');
    } else label = value.status.label;
  }

  const sections = {};
  if (!isObject(value.sections)) problems.push('profile.sections must be an object');
  else {
    unknownKeys(value.sections, new Set(SECTION_KINDS), 'profile.sections', problems);
    for (const kind of SECTION_KINDS) {
      sections[kind] = sectionList(value.sections[kind], `profile.sections.${kind}`, problems, kind === 'rulings');
    }
    const names = SECTION_KINDS.flatMap((kind) => sections[kind]);
    if (new Set(names).size !== names.length) problems.push('profile section names must be unique across kinds');
  }

  if (problems.length > 0) return { ok: false, profile: null, problems };
  return {
    ok: true,
    problems: [],
    profile: {
      version: 1,
      file: { style: value.file.style },
      heading: { style: value.heading.style, prefix },
      status: { label },
      sections,
    },
  };
}

export async function loadDecisionProfile(source) {
  const builtin = builtinDecisionProfile(source.profile);
  if (builtin) return { ok: true, profile: builtin, problems: [] };
  if (typeof source.profilePath !== 'string') {
    return { ok: false, profile: null, problems: [`unknown decision profile "${source.profile}"`] };
  }
  const path = resolve(source.profilePath);
  const contained = within(source.root, path);
  if (!contained.ok) return { ok: false, profile: null, problems: [`decision profile must stay inside the repository: ${contained.reason}`] };
  const read = await readBoundedFile(path, MAX_DECISION_PROFILE_BYTES);
  if (!read.ok) {
    return { ok: false, profile: null, problems: [`decision profile could not be read within ${MAX_DECISION_PROFILE_BYTES} bytes (${read.reason})`] };
  }
  let value;
  try {
    value = JSON.parse(read.text);
  } catch (error) {
    return { ok: false, profile: null, problems: [`decision profile is not valid JSON: ${error.message}`] };
  }
  const validated = validateDecisionProfile(value);
  if (!validated.ok) return validated;
  return {
    ok: true,
    problems: [],
    profile: {
      ...validated.profile,
      id: source.profile,
      digest: rawDecisionDigest(read.bytes),
    },
  };
}

export function decisionFileId(profile, file) {
  const name = String(file).split('/').pop();
  const match = FILE_STYLES[profile.file.style].pattern.exec(name);
  return match ? { ok: true, localId: recordId(match[1]), slug: match[2] } : { ok: false, localId: null };
}

/** The filename a profile reads, as a reader would write it. */
export function decisionFileForm(profile) {
  return FILE_STYLES[profile.file.style].form;
}

export function decisionHeading(profile, body, fileId = null) {
  const heading = /^#\s+(.+?)\s*$/m.exec(String(body ?? ''))?.[1] ?? null;
  if (heading === null) return { ok: false, localId: null, title: null, error: 'no level-1 heading' };
  const prefix = profile.heading.prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${prefix}${HEADING_STYLES[profile.heading.style]}(\\d{3,})${TITLE_SEPARATOR}(.+)$`, 'i');
  const match = pattern.exec(heading);
  if (!match) {
    // Shipped records predate the heading convention and carry only their title.
    if (['simt', 'numbered'].includes(profile.id) && !new RegExp(`^${prefix}[-\\s]\\d`, 'i').test(heading)) {
      const counted = /^(\d+)\.\s+(.+)$/.exec(heading);
      const isFileNumber = counted !== null && Number(counted[1]) === Number(fileId?.replace(/^ADR-/, ''));
      return { ok: true, localId: null, title: (isFileNumber ? counted[2] : heading).trim(), error: null };
    }
    return { ok: false, localId: null, title: null, error: 'heading does not match the decision profile' };
  }
  const title = match[2].trim();
  if (title === '') return { ok: false, localId: null, title: null, error: 'heading has no title' };
  return { ok: true, localId: recordId(match[1]), title, error: null };
}
