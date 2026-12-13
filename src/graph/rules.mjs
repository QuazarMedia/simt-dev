// The structural rules of a skill registry, one row each.
//
// A row is `{code, severity, subject, check}`; the engine is `runRules` in `../report.mjs`.
// Adding a rule is adding a row here and the code's entry in `src/explain.mjs`, and the test
// that reads both fails when either is missing. The rows are in the order the old single
// function ran its checks, because the report lists a skill's findings together and in the
// order a reader would fix them.
//
// Nothing here touches the filesystem: what the registry says about itself is judged here,
// and what it says about the bodies on disk is `./sources.mjs`.

import { KNOWN_TAGS } from '../resolve/fingerprint.mjs';
import { matchesGlob, syntheticPathFor } from '../resolve/resolve.mjs';
import { detailsOf, runRules } from '../report.mjs';
import { tokenize } from '../text/tokens.mjs';
import {
  DEFAULT_DEFERRED_THRESHOLD,
  deferredThresholdOf,
  isRepoName,
  isThreshold,
  staysInside,
  versionError,
} from './shape.mjs';
import { nameProblems } from './spec.mjs';

const VALID_ROLES = new Set(['canonical', 'variant', 'stub', 'duplicate', 'deprecated']);

const list = (value) => (Array.isArray(value) ? value : []);

const duplicates = (items) => {
  const seen = new Set();
  const dupes = new Set();
  for (const item of items) {
    if (seen.has(item)) dupes.add(item);
    seen.add(item);
  }
  return [...dupes];
};

/** How a skill is named in a finding: its name, or its position when it has none. */
const labelOf = (skill, position) =>
  typeof skill.name === 'string' && skill.name !== '' ? skill.name : `skills[${position}]`;

/** The first skill of each name, the way resolution finds one. */
function skillIndex(skills) {
  const index = new Map();
  for (const skill of skills) {
    if (typeof skill.name === 'string' && skill.name !== '' && !index.has(skill.name)) index.set(skill.name, skill);
  }
  return index;
}

/** What every rule reads, built once, and never from a field that was not checked to be a list. */
function registryContext(registry, vocabulary) {
  const skills = list(registry?.skills);
  return {
    registry,
    vocabulary,
    skills,
    capabilities: new Map(list(registry?.capabilities).map((c) => [c.id, c])),
    index: skillIndex(skills),
    threshold: deferredThresholdOf(registry),
  };
}

/** What a rule's subject iterates: once for the registry, once per skill. */
const SCOPES = {
  registry: { each: ({ registry }) => [[registry, 'registry']] },
  skill: { each: ({ skills }) => skills.map((skill, position) => [skill, labelOf(skill, position)]) },
};

// --- shared checks -----------------------------------------------------------

function stackProblems(at, stack, vocabulary) {
  const problems = [];
  for (const tag of stack ?? []) {
    if (!vocabulary.has(tag)) {
      // A tag the detector cannot emit matches nothing, forever, with no error at
      // resolution time. This is the check that turns a silent dead entry into a
      // loud one. The vocabulary is stack tags plus emitted facts (ADR-013).
      problems.push(`${at}: tag "${tag}" is not emitted by fingerprint() (known: ${[...vocabulary].sort().join(', ')})`);
    }
  }
  for (const duplicate of duplicates(stack ?? [])) problems.push(`${at}: duplicate stack tag "${duplicate}"`);
  return problems;
}

/**
 * A declared glob has to match a path built from itself.
 *
 * The other per-skill checks ask whether a value is present and well-formed. This one
 * asks whether it does anything, which is the only question the resolver actually
 * cares about: a glob that matches no path can never select its skill, and it costs
 * nothing to declare, so only a check that compiles it catches one. 13 of 65 registry
 * globs matched nothing until this existed (S02).
 */
function globProblems(at, paths) {
  const problems = [];
  for (const glob of paths ?? []) {
    const candidates = syntheticPathFor(glob);
    if (candidates.length === 0) {
      problems.push(`${at}: path glob "${glob}" expands to no path at all`);
      continue;
    }
    const missed = candidates.filter((p) => !matchesGlob(p, glob));
    if (missed.length > 0) problems.push(`${at}: path glob "${glob}" does not match ${missed.join(', ')}`);
  }
  return problems;
}

/**
 * Whether every source of a skill has the fields the later source checks read. Those checks
 * stay silent for a skill that fails this, so one typo produces one error and not a second,
 * confusing complaint about the canonical count.
 */
function sourcesWellFormed(skill) {
  const sources = list(skill.sources);
  return sources.every(
    (source) => VALID_ROLES.has(source.role) && source.repo && source.path && typeof source.bytes === 'number',
  );
}

function requiresProblems(at, skill, index) {
  const problems = [];
  for (const dep of skill.requires ?? []) {
    if (!index.has(dep)) problems.push(`${at}: requires unknown skill "${dep}"`);
    if (dep === skill.name) problems.push(`${at}: requires itself`);
  }
  // Cycle detection over `requires`, depth-first with a recursion stack. The old
  // breadth-first walk shared one `seen` set across branches, so a diamond
  // (a requires b and c; both require d) reported d's second visit as a cycle.
  // Only a dependency already on the current path is a cycle; a node reached
  // through two branches is sharing, not looping.
  const visit = (name, path) => {
    const stack = [...path, name];
    for (const dep of index.get(name)?.requires ?? []) {
      if (stack.includes(dep)) {
        problems.push(`requires cycle: ${[...stack, dep].join(' -> ')}`);
        return;
      }
      visit(dep, stack);
    }
  };
  visit(skill.name, []);
  return problems;
}

function aliasProblems(at, skill, index) {
  if (!skill.aliasOf) return [];
  const target = index.get(skill.aliasOf);
  if (!target) return [`${at}: aliasOf unknown skill "${skill.aliasOf}"`];
  const problems = [];
  if (target.aliasOf) {
    // A retired name aliasing another retired name is a chain nobody resolves.
    problems.push(`${at}: alias-of-alias, ${at} -> ${target.name} -> ${target.aliasOf}; collapse into one hop`);
  }
  if ((target.requires ?? []).includes(skill.name) || (skill.requires ?? []).includes(target.name)) {
    problems.push(`${at}: alias target ${target.name} and the alias require each other`);
  }
  return problems;
}

function variantProblems(at, skill, vocabulary) {
  const variants = skill.variants ?? [];
  const problems = [];
  const ids = new Set();
  const parentStack = new Set(skill.stack ?? []);
  const add = (subject, detail) => problems.push({ subject, detail });
  for (const variant of variants) {
    const here = `${at}#${variant.id}`;
    if (!variant.id) add(at, `${at}: a variant is missing its id`);
    if (ids.has(variant.id)) add(at, `${at}: duplicate variant id "${variant.id}"`);
    ids.add(variant.id);

    for (const detail of stackProblems(here, variant.stack, vocabulary)) add(here, detail);

    // A variant the parent does not admit could still be selected, because the
    // parent stack is what gates the node.
    for (const tag of variant.stack ?? []) {
      if (!parentStack.has(tag)) add(here, `${here}: stack tag "${tag}" is not in the parent node's stack`);
    }
    if (typeof variant.bytes !== 'number') {
      add(here, `${here}: missing bytes`);
    } else if (variant.bytes > (skill.bytes ?? 0)) {
      add(here, `${here}: bytes ${variant.bytes} exceeds the node total ${skill.bytes}`);
    }
  }
  if (variants.length > 1) {
    const signatures = new Set(variants.map((v) => (v.stack ?? []).join(',')));
    if (signatures.size < variants.length) {
      add(at, `${at}: variants are not discriminated by stack (two have an identical stack)`);
    }
  }
  return problems;
}

function sourceShapeProblems(at, skill) {
  const problems = [];
  for (const source of list(skill.sources)) {
    // A source is `repo/path` under the workspace. A repo that is a path, or a path that
    // climbs out of its repository, names a body in another repository's tree, and the
    // measurement would read it without a word.
    if (typeof source.repo === 'string' && source.repo !== '' && !isRepoName(source.repo)) {
      problems.push(`${at}: source repo "${source.repo}" must be one directory name in the workspace, not a path`);
    }
    if (typeof source.path === 'string' && source.path !== '' && !staysInside(source.path)) {
      problems.push(`${at}: source path "${source.path}" must stay inside its repository: relative, with no ".." segment`);
    }
    if (!VALID_ROLES.has(source.role)) {
      problems.push(`${at}: source ${source.repo}/${source.path} has invalid role "${source.role}" (expected one of ${[...VALID_ROLES].join(', ')})`);
    }
    if (!source.repo || !source.path) problems.push(`${at}: a source is missing repo or path`);
    if (typeof source.bytes !== 'number') problems.push(`${at}: source ${source.repo}/${source.path} is missing bytes`);
  }
  return problems;
}

function canonicalProblems(at, skill) {
  const sources = list(skill.sources);
  if (sources.length === 0 || !sourcesWellFormed(skill)) return [];
  const canonical = sources.filter((s) => s.role === 'canonical');
  const problems = [];
  if (canonical.length > 1) problems.push(`${at}: expected at most 1 canonical source, found ${canonical.length}`);
  // A retired alias has no canonical source of its own: it delegates to its
  // target. Requiring one would force a fake canonical entry onto a node whose
  // whole purpose is to point elsewhere. What it must have instead is at least
  // one source, so the alias is traceable to the file it was retired from.
  if (canonical.length === 0 && !skill.aliasOf) {
    problems.push(`${at}: no canonical source; exactly one is required unless the node is an aliasOf another skill`);
  }
  return problems;
}

/**
 * The node's size is what resolution budgets with, and without variants it is the one
 * body's size. A node that says 5 bytes over a 126-byte body budgets a context window
 * with a number nobody measured.
 */
function nodeBytesProblems(at, skill) {
  const sources = list(skill.sources);
  if (sources.length === 0 || !sourcesWellFormed(skill)) return [];
  const canonical = sources.filter((s) => s.role === 'canonical');
  if (canonical.length === 1 && (skill.variants ?? []).length === 0 && skill.bytes !== canonical[0].bytes) {
    return [`${at}: bytes ${skill.bytes} is not its canonical source's ${canonical[0].bytes} bytes; a node without variants is that one body`];
  }
  return [];
}

function siblingGroupProblems({ registry, capabilities, index }) {
  const groups = registry.siblingGroups ?? [];
  const groupNames = new Set();
  const problems = [];
  for (const group of groups) {
    if (groupNames.has(group.name)) problems.push(`duplicate siblingGroup "${group.name}"`);
    groupNames.add(group.name);
    if (!capabilities.has(group.capability)) {
      problems.push(`siblingGroup "${group.name}": unknown capability "${group.capability}"`);
    }
    if (group.discriminator !== 'stack') {
      problems.push(`siblingGroup "${group.name}": discriminator must be "stack" (only stack is deterministic)`);
    }
    const memberStacks = new Set();
    for (const member of group.members ?? []) {
      const skill = index.get(member);
      if (!skill) {
        problems.push(`siblingGroup "${group.name}": unknown member "${member}"`);
        continue;
      }
      if (skill.variantOf !== group.name) {
        problems.push(`siblingGroup "${group.name}": member "${member}" does not declare variantOf "${group.name}"`);
      }
      memberStacks.add((skill.stack ?? []).join(','));
    }
    // Siblings that resolve identically defeat the purpose of having siblings.
    if (memberStacks.size < (group.members ?? []).length && (group.members ?? []).length > 1) {
      problems.push(`siblingGroup "${group.name}": members must be discriminated by stack, but two share an identical stack`);
    }
  }
  return problems;
}

// --- the rows ----------------------------------------------------------------

/** @type {{code: string, severity: 'error'|'warning', subject: 'registry'|'skill', check: Function, halts?: boolean}[]} */
export const REGISTRY_RULES = [
  {
    code: 'registry-version',
    severity: 'error',
    subject: 'registry',
    halts: true,
    check: (registry) => versionError(registry),
  },
  {
    // Every check below assumes arrays of objects. A registry that fails this is already
    // fully described by it; continuing past it only trades one true error for a crash
    // (`for..of` over `undefined`) or a pile of secondary noise, so the lint stops here.
    code: 'registry-empty',
    severity: 'error',
    subject: 'registry',
    halts: true,
    check: (registry, { capabilities, skills }) => [
      ...(!Array.isArray(registry.capabilities) || capabilities.size === 0 ? ['capabilities: missing or empty'] : []),
      ...(!Array.isArray(registry.skills) || skills.length === 0 ? ['skills: missing or empty'] : []),
    ],
  },
  {
    code: 'registry-threshold',
    severity: 'error',
    subject: 'registry',
    check: (registry) =>
      registry.deferredThreshold !== undefined && !isThreshold(registry.deferredThreshold)
        ? [`deferredThreshold ${JSON.stringify(registry.deferredThreshold)} is not a number of bytes; set the size above which a skill is deferred, or remove it to use ${DEFAULT_DEFERRED_THRESHOLD}`]
        : [],
  },
  {
    code: 'capability-invalid',
    severity: 'error',
    subject: 'registry',
    check: (registry) =>
      list(registry.capabilities)
        .filter((c) => !c.id || !c.summary)
        .map((c) => `capability ${c.id ?? '<no id>'}: needs id and summary`),
  },
  {
    code: 'capability-invalid',
    severity: 'error',
    subject: 'registry',
    check: (registry) =>
      duplicates(list(registry.capabilities).map((c) => c.id).filter(Boolean)).map(
        (id) => `capability "${id}" is declared twice; merge the two entries or rename one`,
      ),
  },
  {
    // A skill is addressed by the name its SKILL.md declares, and a client resolves it by
    // that name and no other, so a registry name no client could ever match is a skill
    // nobody can reach. The rules are the ones `skills install` and `--spec` apply.
    code: 'skill-name-invalid',
    severity: 'error',
    subject: 'registry',
    check: (_registry, { skills }) => {
      const seen = new Set();
      return skills.flatMap((skill, position) => {
        if (typeof skill.name !== 'string' || skill.name === '') {
          const at = `skills[${position}]`;
          return [{ subject: at, detail: `${at}: has no name; every skill is addressed by the name its SKILL.md declares` }];
        }
        const problems = [];
        const broken = nameProblems(skill.name);
        if (broken !== null) {
          problems.push({ subject: skill.name, detail: `skills[${position}]: name "${skill.name}" ${broken}; rename the skill and its directory` });
        }
        if (seen.has(skill.name)) problems.push({ subject: skill.name, detail: `duplicate skill name: ${skill.name}` });
        seen.add(skill.name);
        return problems;
      });
    },
  },

  { code: 'skill-field-missing', severity: 'error', subject: 'skill', check: (skill, _c, at) => (skill.summary ? [] : [`${at}: missing summary`]) },
  {
    code: 'source-invalid',
    severity: 'error',
    subject: 'skill',
    check: (skill, _c, at) =>
      list(skill.sources)
        .filter((source) => source.sha256 !== undefined && (typeof source.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(source.sha256)))
        .map((source) => `${at}: source ${source.repo}/${source.path} sha256 must be 64 lowercase hex characters`),
  },
  {
    code: 'skill-field-missing',
    severity: 'error',
    subject: 'skill',
    check: (skill, _c, at) =>
      !Array.isArray(skill.capabilities) || skill.capabilities.length === 0 ? [`${at}: needs at least one capability`] : [],
  },
  {
    code: 'capability-undeclared',
    severity: 'error',
    subject: 'skill',
    check: (skill, { capabilities }, at) =>
      (skill.capabilities ?? []).filter((cap) => !capabilities.has(cap)).map((cap) => `${at}: unknown capability "${cap}"`),
  },
  {
    code: 'skill-field-missing',
    severity: 'error',
    subject: 'skill',
    check: (skill, _c, at) =>
      !Array.isArray(skill.stack) || skill.stack.length === 0 ? [`${at}: needs a stack array (an empty one can never be selected)`] : [],
  },
  {
    code: 'skill-paths-missing',
    severity: 'warning',
    subject: 'skill',
    check: (skill, _c, at) => (Array.isArray(skill.paths) ? [] : [`${at}: no paths, so it can only be found by keyword or capability`]),
  },
  {
    code: 'skill-field-missing',
    severity: 'error',
    subject: 'skill',
    check: (skill, _c, at) =>
      !Array.isArray(skill.keywords) || skill.keywords.length === 0 ? [`${at}: needs keywords, otherwise it is unreachable from a task description`] : [],
  },
  {
    code: 'stack-tag-invalid',
    severity: 'error',
    subject: 'skill',
    check: (skill, { vocabulary }, at) => stackProblems(at, skill.stack, vocabulary),
  },
  { code: 'path-glob-dead', severity: 'error', subject: 'skill', check: (skill, _c, at) => globProblems(at, skill.paths) },
  {
    // The existing check on this field is `needs keywords`, which is satisfied by a list of
    // words no task can produce. A keyword is only reachable if the tokenizer keeps at least
    // one of its words, so that is what this asks - the same question the glob rule asks of a
    // path, and for the same reason: 13 of 232 unique keywords were unreachable and nothing
    // said so. Multi-word keywords are reachable as phrases, so only a keyword whose words
    // are ALL dropped fails here.
    code: 'keyword-unreachable',
    severity: 'error',
    subject: 'skill',
    check: (skill, _c, at) =>
      (skill.keywords ?? [])
        .filter((keyword) => tokenize(keyword).length === 0)
        .map((keyword) => `${at}: keyword "${keyword}" cannot be reached: the tokenizer keeps no word in it`),
  },
  {
    // `deferred` is derived. A hand-edited `deferred: false` on a 384 KB skill
    // would let the whole Cloudflare reference land in a context window, which is
    // the exact failure this tool exists to prevent.
    code: 'skill-deferred-missing',
    severity: 'error',
    subject: 'skill',
    check: (skill, { threshold }, at) =>
      skill.bytes > threshold && skill.deferred !== true
        ? [`${at}: ${skill.bytes} bytes exceeds deferredThreshold ${threshold} but deferred is not true`]
        : [],
  },
  {
    code: 'skill-deferred-surplus',
    severity: 'warning',
    subject: 'skill',
    check: (skill, { threshold }, at) =>
      !(skill.bytes > threshold) && skill.deferred === true
        ? [`${at}: deferred is true but ${skill.bytes} bytes is under the threshold ${threshold}`]
        : [],
  },
  { code: 'requires-invalid', severity: 'error', subject: 'skill', check: (skill, { index }, at) => requiresProblems(at, skill, index) },
  { code: 'alias-invalid', severity: 'error', subject: 'skill', check: (skill, { index }, at) => aliasProblems(at, skill, index) },
  { code: 'variant-invalid', severity: 'error', subject: 'skill', check: (skill, { vocabulary }, at) => variantProblems(at, skill, vocabulary) },
  {
    // The registry is a description of reality; a skill with no source is a claim with
    // nothing behind it.
    code: 'skill-field-missing',
    severity: 'error',
    subject: 'skill',
    check: (skill, _c, at) =>
      list(skill.sources).length === 0 ? [`${at}: no sources; every skill must point at the file it came from`] : [],
  },
  { code: 'source-invalid', severity: 'error', subject: 'skill', check: (skill, _c, at) => sourceShapeProblems(at, skill) },
  { code: 'source-invalid', severity: 'error', subject: 'skill', check: (skill, _c, at) => canonicalProblems(at, skill) },
  { code: 'skill-bytes-mismatch', severity: 'error', subject: 'skill', check: (skill, _c, at) => nodeBytesProblems(at, skill) },
  {
    code: 'source-duplicate',
    severity: 'warning',
    subject: 'skill',
    check: (skill, _c, at) =>
      sourcesWellFormed(skill)
        ? duplicates(list(skill.sources).map((s) => `${s.repo}/${s.path}`)).map(
            (duplicate) => `${at}: declares the same source path twice (${duplicate})`,
          )
        : [],
  },

  {
    code: 'capability-orphan',
    severity: 'error',
    subject: 'registry',
    check: (_registry, { skills, capabilities }) => {
      const covered = new Set(skills.flatMap((s) => s.capabilities ?? []));
      return [...capabilities.keys()].filter((cap) => !covered.has(cap)).map((cap) => `capability "${cap}" has no covering skill (orphan)`);
    },
  },
  {
    code: 'capability-undeclared',
    severity: 'error',
    subject: 'registry',
    check: (_registry, { skills, capabilities }) =>
      [...new Set(skills.flatMap((s) => s.capabilities ?? []))]
        .filter((cap) => !capabilities.has(cap))
        .map((cap) => `capability "${cap}" is referenced but not declared`),
  },
  { code: 'sibling-group-invalid', severity: 'error', subject: 'registry', check: (_registry, context) => siblingGroupProblems(context) },
  {
    code: 'sibling-group-invalid',
    severity: 'error',
    subject: 'registry',
    check: ({ siblingGroups }, { skills }) => {
      const names = new Set((siblingGroups ?? []).map((group) => group.name));
      return skills
        .filter((skill) => skill.variantOf && !names.has(skill.variantOf))
        .map((skill) => `${skill.name}: variantOf "${skill.variantOf}" has no siblingGroup entry`);
    },
  },
];

/**
 * Pure structural checks. No filesystem access.
 *
 * `rules` is the table to run, so a caller (a test, a second registry dialect) states its
 * own rows without editing this module; it defaults to `REGISTRY_RULES`.
 *
 * `sync` is the list of error sentences, named for the loader that used to be its only reader.
 */
export function lintRegistry(registry, vocabulary = KNOWN_TAGS, { rules = REGISTRY_RULES } = {}) {
  const context = registryContext(registry, vocabulary);
  const findings = runRules(rules, context, SCOPES);
  return {
    sync: detailsOf(findings, 'error'),
    warnings: detailsOf(findings, 'warning'),
    findings,
    index: context.index,
  };
}
