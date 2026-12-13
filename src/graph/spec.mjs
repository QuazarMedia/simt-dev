// Agent Skills conformance, checked against the specification.
//
// Every rule here was read from agentskills.io rather than recalled, for the reason
// ADR-067 records: a lint that checks the wrong rule is worse than no lint, because it
// reports a clean file that a client will reject.
//
// The distinction the file draws is the one the specification draws. A "must" is an error
// and stops the exit code; a "should" or a recommendation is a warning and does not. An
// error the reader cannot act on is a papercut that trains people to skip the gate, so
// every message names the rule it broke and the fix.

import { detailsOf, runRules } from '../report.mjs';
import { readFrontmatter } from '../text/frontmatter.mjs';

// The reader lives with the other frontmatter functions, so the projection can use it
// without importing the lint; the name stays exported here for the callers that had it.
export { readFrontmatter };

/** The one specification this knows, and the name `--spec` accepts. */
export const SPEC = 'agentskills';

export const SPEC_SOURCE = 'agentskills.io/specification';

/** Fields the specification defines. Anything else in the frontmatter is unknown. */
const SPEC_FIELDS = ['name', 'description', 'license', 'compatibility', 'metadata', 'allowed-tools'];

/** Tokens, not bytes, because the specification counts tokens and every number here is
 *  the same four-bytes-per-token estimate the context meter uses. */
export const BODY_TOKEN_BUDGET = 5000;
export const BODY_LINE_BUDGET = 500;
export const BYTES_PER_TOKEN = 4;
export const BODY_BYTE_BUDGET = BODY_TOKEN_BUDGET * BYTES_PER_TOKEN;

/** What a reader is told a value is, for the kinds `readFrontmatter` reports. */
const KIND_NAMES = { string: 'a string', number: 'a number', boolean: 'a boolean', null: 'null', mapping: 'a map', collection: 'a list' };

/** The `name` rules, as one predicate with the rule it enforces. */
const NAME_RULES = {
  max: 64,
  // Lowercase alphanumerics and hyphens only. Unicode lowercase is deliberately NOT
  // allowed even though the specification says "unicode lowercase alphanumeric": a
  // skill directory travels between machines and shells, and the subset every client
  // accepts is the ASCII one. Reported as the ASCII rule because that is the one a
  // reader can fix without reading a Unicode table.
  pattern: /^[a-z0-9-]+$/,
};

/**
 * The first naming rule `name` breaks, or null when it breaks none.
 *
 * Exported because two commands need the same answer: the lint, which reports it, and
 * `skills install`, which refuses to create a directory a client could never address by
 * the name inside it. Two copies of these rules would be two sets, and the one nobody
 * linted would be the one that let an unaddressable skill through.
 *
 * @param {string} name
 * @returns {string|null} the rule, phrased as a defect
 */
export function nameProblems(name) {
  if (name.length === 0) return 'is empty; the specification requires 1 to 64 characters';
  if (name.length > NAME_RULES.max) {
    return `is ${name.length} characters; the specification allows at most ${NAME_RULES.max}`;
  }
  if (!NAME_RULES.pattern.test(name)) return `is not lowercase letters, digits and hyphens`;
  if (name.startsWith('-') || name.endsWith('-')) return `starts or ends with a hyphen`;
  if (name.includes('--')) return `contains consecutive hyphens`;
  return null;
}

// --- the rules ----------------------------------------------------------------

/**
 * What every rule reads about one skill file, computed once.
 *
 * A field the specification types as a string is read by a client's YAML parser as whatever
 * the text spells: `name: 123` is an integer and `description: true` a boolean, and neither
 * is the string the specification asks for.
 */
function skillContext({ directoryName, fileName = 'SKILL.md', text, at }) {
  const { meta, body, present, kinds, metadataKinds } = readFrontmatter(text);
  const retyped = (field) => kinds[field] !== undefined && kinds[field] !== 'string' && kinds[field] !== 'null';
  const notString = (field) => `${field} is ${KIND_NAMES[kinds[field]]}, not a string; write it as a quoted string`;
  // Counted in code points, and without the newline a block scalar's layout ends in: the
  // specification counts characters of text, not the units a string is stored in or the
  // line break the file's formatting added.
  const description = (meta.description ?? '').trim();
  return {
    directoryName,
    fileName,
    at,
    meta,
    body,
    present,
    kinds,
    metadataKinds,
    retyped,
    notString,
    descriptionLength: [...description].length,
    compatibilityLength: [...(meta.compatibility ?? '').trim()].length,
  };
}

const SCOPES = { skill: { each: (context) => [[context, context.at]] } };

/**
 * One row per rule the specification states, in the order a reader fixes them. A "must" is
 * `spec-frontmatter` and an error; a recommendation is `spec-recommendation` and a warning.
 * A second specification is a second table passed to `checkSkillFindings`.
 */
export const SPEC_RULES = [
  {
    // The layout is part of the specification, not a naming preference: a client looks
    // for that file by name. ADR-009's flat `skills/<name>.md` form is the case here,
    // and it is reported rather than accepted.
    code: 'spec-frontmatter',
    severity: 'error',
    subject: 'skill',
    check: ({ at, fileName }) =>
      fileName === 'SKILL.md'
        ? []
        : [`${at}: the specification requires the file to be named SKILL.md; this skill is a single ${fileName}`],
  },
  {
    code: 'spec-frontmatter',
    severity: 'error',
    subject: 'skill',
    check: ({ at, meta, directoryName, retyped, notString }) => {
      const name = meta.name ?? '';
      if (retyped('name')) return [`${at}: ${notString('name')}`];
      if (name.length === 0) return [`${at}: frontmatter has no \`name\`, which the specification requires`];
      const problems = [];
      const broken = nameProblems(name);
      if (broken !== null) problems.push(`${at}: name "${name}" ${broken}`);
      // The rule the review did not list and the one that breaks installs: a directory
      // and a name that disagree cannot both be addressed, and the client that resolves
      // by name never finds the directory it was given.
      if (directoryName !== undefined && name !== directoryName) {
        problems.push(`${at}: name "${name}" does not match its directory "${directoryName}"; the specification requires them to be equal`);
      }
      return problems;
    },
  },
  {
    code: 'spec-frontmatter',
    severity: 'error',
    subject: 'skill',
    check: ({ at, retyped, notString, descriptionLength }) => {
      if (retyped('description')) return [`${at}: ${notString('description')}`];
      if (descriptionLength === 0) return [`${at}: frontmatter has no \`description\`, which the specification requires`];
      if (descriptionLength > 1024) return [`${at}: description is ${descriptionLength} characters; the specification allows at most 1024`];
      return [];
    },
  },
  {
    // A recommendation, not a rule: the specification asks for what the skill does and
    // when to use it, and a client matching on keywords finds nothing in three words.
    code: 'spec-recommendation',
    severity: 'warning',
    subject: 'skill',
    check: ({ at, retyped, descriptionLength }) =>
      !retyped('description') && descriptionLength > 0 && descriptionLength < 30
        ? [`${at}: description is ${descriptionLength} characters; it should say what the skill does AND when to use it`]
        : [],
  },
  {
    code: 'spec-frontmatter',
    severity: 'error',
    subject: 'skill',
    check: ({ at, present, retyped, notString, compatibilityLength }) => {
      if (retyped('compatibility')) return [`${at}: ${notString('compatibility')}`];
      if (present.includes('compatibility') && compatibilityLength === 0) {
        return [`${at}: compatibility is empty; the specification requires 1 to 500 characters when the field is present, so write it or remove it`];
      }
      if (compatibilityLength > 500) return [`${at}: compatibility is ${compatibilityLength} characters; the specification allows at most 500`];
      return [];
    },
  },
  {
    // Stated as a map from string keys to string values, but not as a hard requirement,
    // so a value of another type is a warning. A client that reads it strictly will drop
    // the field, and the reader deserves to know before a client does.
    code: 'spec-recommendation',
    severity: 'warning',
    subject: 'skill',
    check: ({ at, kinds, metadataKinds }) => [
      ...(kinds.metadata !== undefined && kinds.metadata !== 'mapping' && kinds.metadata !== 'null'
        ? [`${at}: metadata is ${KIND_NAMES[kinds.metadata]}, not a map of string keys to string values`]
        : []),
      ...Object.entries(metadataKinds)
        .filter(([, kind]) => kind !== 'string')
        .map(([key, kind]) => `${at}: metadata.${key} is ${KIND_NAMES[kind]}, not a string; the specification describes a map of string keys to string values`),
    ],
  },
  {
    code: 'spec-recommendation',
    severity: 'warning',
    subject: 'skill',
    check: ({ at, present }) =>
      present.filter((key) => !SPEC_FIELDS.includes(key)).map((key) => `${at}: frontmatter carries "${key}", which the specification does not define`),
  },
  {
    // The body alone: the specification budgets what loads when the skill activates, and the
    // frontmatter is what loads before it does.
    code: 'spec-recommendation',
    severity: 'warning',
    subject: 'skill',
    check: ({ at, body }) => {
      const bytes = Buffer.byteLength(body);
      const tokens = Math.ceil(bytes / BYTES_PER_TOKEN);
      const lines = body.split('\n').length;
      const problems = [];
      if (tokens > BODY_TOKEN_BUDGET) {
        problems.push(`${at}: body is ~${tokens} tokens (${bytes} bytes); the specification recommends under ${BODY_TOKEN_BUDGET}, with detail in reference files`);
      }
      if (lines > BODY_LINE_BUDGET) {
        problems.push(`${at}: body is ${lines} lines; the specification recommends keeping SKILL.md under ${BODY_LINE_BUDGET}`);
      }
      // The three progressive-disclosure numbers, reported as one line so a reader sees
      // the cost before the fix rather than one warning at a time.
      if (tokens > BODY_TOKEN_BUDGET) {
        const perHundred = Math.round(tokens / (lines / 100));
        problems.push(`${at}: ~${perHundred} tokens per 100 lines: the agent loads all of this once the skill activates, and reference files load only when asked`);
      }
      return problems;
    },
  },
];

/**
 * Check one skill against the specification.
 *
 * @param {object} input
 * @param {string} input.directoryName the directory the skill lives in
 * @param {string} [input.fileName] the file the frontmatter came from
 * @param {string} input.text the whole SKILL.md
 * @param {string} input.at how the reader names this skill in a finding
 * @param {{rules?: object[]}} [options] the table to run; the Agent Skills one by default
 * @returns {{code: string, severity: string, subject: string, detail: string, remedy: string|null}[]}
 */
export function checkSkillFindings(input, { rules = SPEC_RULES } = {}) {
  return runRules(rules, skillContext(input), SCOPES);
}

/**
 * The same check as sentences: `errors` stop the exit code, `warnings` do not.
 *
 * @returns {{errors: string[], warnings: string[]}}
 */
export function checkSkill(input, options) {
  const findings = checkSkillFindings(input, options);
  return { errors: detailsOf(findings, 'error'), warnings: detailsOf(findings, 'warning') };
}
