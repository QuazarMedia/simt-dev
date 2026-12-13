// Registry loader and validator for graph/skills.graph.json.
//
// The registry is hand-authored, so it needs a machine check that it still
// describes reality. Hand-authoring 38 nodes across 6 repos is exactly the kind
// of bookkeeping that rots silently: a skill gets renamed, a reference file is
// deleted, a stack tag is invented that the detector cannot emit. `graph lint`
// is what keeps the registry trustworthy, and therefore what keeps resolution
// trustworthy - an unverified registry would make every selection it produces
// untrustworthy.
//
// Sizing rule: a skill's `bytes` is SKILL.md plus every reference file beneath it.
// Measured, never asserted. `.cursor/skills`, `.claude/skills` and `.agents/skills`
// are frequently symlink pairs, so the same body is reachable by two paths; sources
// are measured once per declared source and never double-counted.

import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { MANIFEST_FILE, PACKAGE_NAME } from '../name.mjs';
import { KNOWN_TAGS, knownTags } from '../resolve/fingerprint.mjs';
import { matchesGlob, syntheticPathFor } from '../resolve/resolve.mjs';
import { tokenize } from '../text/tokens.mjs';
import { PACKAGE_ROOT, resolveWorkspace, WORKSPACE_REMEDY } from '../workspace.mjs';
import { implicitRoot } from '../repo-root.mjs';
import { registryShapeErrors, versionError } from './shape.mjs';

/**
 * The registry is workspace data (ADR-061): it describes which skill bodies a particular
 * workspace holds, where they are, how big they are, and which tags separate the variants.
 * It therefore lives in a MEMBER of the workspace, not in the workspace root - the root is
 * the directory that CONTAINS the member repositories, and it holds no `graph/` of its own.
 * An explicitly named path always wins over everything below.
 */
function defaultRegistryPath() {
  return join(PACKAGE_ROOT, 'graph', 'skills.graph.json');
}

/**
 * A registry the repository being operated on owns.
 *
 * ADR-061 makes the registry workspace data; a single repository with no workspace still
 * needs a way to say which bodies it holds. `.simt/skills.graph.json` is that path -
 * inside the repository, beside the other adopted state, and never in the package's
 * published files. It outranks the source-checkout catalogue because the repository the
 * reader named is more specific than the checkout the binary happens to live in.
 */
function repoRegistryPath(flags) {
  // The REPOSITORY the reader is in, not the directory they typed it from: run
  // `simt graph lint` inside `src/` and the registry at the top level is still the
  // repository's own. `implicitRoot` is the same answer `commandRoot` gives every
  // command, memoised per directory - resolving cwd here made the repo-local tier
  // exist only for callers that passed `--root`, which is not the tier ADR-202
  // ruling 3 names.
  const root = flags?.root ? resolve(process.cwd(), String(flags.root)) : implicitRoot();
  return join(root, '.simt', 'skills.graph.json');
}

/**
 * The registry to read when the reader names none, in order (ADR-061 ruling 3):
 *
 * 1. The package root, when it holds one. In a source checkout that is how the tool
 *    finds its own registry, sitting next to the code that reads it. An installed
 *    package holds no registry (ADR-061 ruling 2): the catalogue is workspace data,
 *    and an install serving another estate's skills to an adopting repository would
 *    be a confident wrong answer. This tier is a source-checkout convenience; when it
 *    is empty, resolution falls through to the workspace member or an honest absence.
 * 2. A member of the resolved workspace, when exactly one holds one: reachable in a checkout
 *    whose package root holds no registry. More than one holding it is ambiguity and the
 *    reader must pick; none is an honest absence, reported with the
 *    workspace that was looked in.
 *
 * Every step is file existence plus the configured workspace, so the answer can be
 * explained to whoever asks (determinism). `errors` empty means a path was found.
 *
 * @returns {Promise<{where: string|null, errors: string[], workspace: {root: string|null, source: string, detail: string}|null}>}
 */
async function defaultRegistry(flags) {
  const local = repoRegistryPath(flags);
  if (existsSync(local)) return { where: local, errors: [], workspace: null };
  const own = defaultRegistryPath();
  if (existsSync(own)) return { where: own, errors: [], workspace: null };

  const ws = await workspace(flags);
  const info = { root: ws.root, source: ws.source, detail: ws.detail };
  const absent = `no skill registry at ${own}; create one there, or name it explicitly`;
  if (ws.error) {
    return { where: own, errors: [`${ws.detail}: ${ws.error}`, absent], workspace: info };
  }
  if (ws.root === null) {
    return { where: own, errors: [absent], workspace: info };
  }
  if (!existsSync(ws.root)) {
    return {
      where: own,
      errors: [`no skill registry: the configured workspace ${ws.root} (${ws.detail}) does not exist`],
      workspace: info,
    };
  }

  const members = [];
  let entries;
  try {
    entries = await readdir(ws.root, { withFileTypes: true });
  } catch {
    entries = null;
  }
  for (const entry of entries ?? []) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    if (existsSync(join(ws.root, entry.name, 'graph', 'skills.graph.json'))) members.push(entry.name);
  }

  if (members.length === 1) {
    return { where: join(ws.root, members[0], 'graph', 'skills.graph.json'), errors: [], workspace: info };
  }
  if (members.length > 1) {
    return {
      where: null,
      errors: [
        `ambiguous registry: ${members.length} members of workspace ${ws.root} each hold ` +
          `graph/skills.graph.json (${members.join(', ')}); name one explicitly`,
      ],
      workspace: info,
    };
  }
  return {
    where: own,
    errors: [
      `no skill registry in workspace ${ws.root} (${ws.detail}); create one in a member, or name it explicitly`,
    ],
    workspace: info,
  };
}

/**
 * Where sibling repos live. Sources are declared as `repo/path`, so resolving one
 * needs a directory that CONTAINS repositories.
 *
 * This used to be `resolve(HERE, '..', '..', '..')`, which is correct in the checkout
 * and wrong in `node_modules`, where it lands inside the scope directory and every
 * source resolves to a path that cannot exist. It is now configuration - flag,
 * environment, user config file, then a sibling heuristic that must verify - and a
 * failure to resolve is a WARNING, not 38 `ENOENT` lines (ADR-014).
 *
 * Memoised per the inputs that decide the answer: the `--workspace` flag, the
 * `SIMT_DEV_WORKSPACE` environment, the user-config location, and the current
 * directory, whose manifest declares the workspace the variable may point into
 * (ADR-119). A single
 * first-call-wins promise served one caller's workspace to every later caller with
 * different flags  — `skills_index({workspace: ws})` followed by
 * `skills_index({})` answered `ws` twice. Callers with the same inputs still share
 * the one resolution, which is where the cost was.
 */
const workspacePromises = new Map();
const MAX_WORKSPACE_CACHE = 16;

/**
 * The revision of a file that decides a workspace answer, or `absent`.
 *
 * Content, not mtime: a config edited twice within a filesystem timestamp tick is
 * exactly the case a cache keyed on time would keep serving, and these files are a few
 * hundred bytes. Reading one absent path costs a failed `open`, not a parse.
 */
async function revisionOf(path) {
  try {
    return createHash('sha1').update(await readFile(path)).digest('hex');
  } catch {
    return 'absent';
  }
}

/** The first user config a reader would actually load, by the same precedence. */
async function userConfigRevision() {
  const { configPaths } = await import('../workspace.mjs');
  for (const path of configPaths()) {
    const revision = await revisionOf(path);
    if (revision !== 'absent') return `${path}:${revision}`;
  }
  return 'absent';
}

/**
 * The workspace for these inputs, cached by the inputs that decide it - including the
 * current revision of the files it reads.
 *
 * The cache used to be keyed by the cwd and environment alone, so a `simt.json` or user
 * config edited between two calls in one process kept answering the first value. The key
 * now carries a digest of both files, and the map is bounded so a long-lived process that
 * walks many directories does not retain every answer.
 */
export async function workspace(flags = {}) {
  const key = JSON.stringify([
    flags?.workspace ?? null,
    process.env.SIMT_DEV_WORKSPACE ?? null,
    process.env.XDG_CONFIG_HOME ?? null,
    process.cwd(),
    await revisionOf(join(process.cwd(), MANIFEST_FILE)),
    await userConfigRevision(),
  ]);
  if (!workspacePromises.has(key)) {
    if (workspacePromises.size >= MAX_WORKSPACE_CACHE) {
      workspacePromises.delete(workspacePromises.keys().next().value);
    }
    workspacePromises.set(key, resolveWorkspace(flags));
  }
  return workspacePromises.get(key);
}

const VALID_ROLES = new Set(['canonical', 'variant', 'stub', 'duplicate', 'deprecated']);

/**
 * Load and verify the registry.
 *
 * `verified: false` means the structural checks passed but disk verification was SKIPPED
 * because no workspace was available. That is a warning, not an error: the catalogue is
 * still perfectly readable, and its byte counts simply could not be checked against
 * files. Treating an absent workspace as a registry failure is the same mistake as
 * printing 38 `ENOENT` lines - it converts "not configured" into "broken" (ADR-014).
 *
 * @returns {Promise<{ok: boolean, registry: object|null, errors: string[], warnings: string[],
 *                    verified: boolean, workspace: {root: string|null, source: string, detail: string}>}
 */

/**
 * Which registry the tiers select for this root, without reading or verifying it.
 *
 * `loadRegistry` answers with the document and its disk checks; a caller that only needs
 * the file the order lands on (why maps skill names to paths) would otherwise copy the
 * order here and drift from it.
 */
export async function registryLocation(flags = {}) {
  return defaultRegistry(flags);
}

export async function loadRegistry(path = null, flags = {}) {
  // An explicitly named path wins over the default (ADR-061). When none is given,
  // `defaultRegistry` looks in the package root and then in the workspace's members; its
  // errors are facts about ABSENCE - no registry here, or more than one and the reader must
  // pick - and are reported as such. A named path that is missing is a different fact: the
  // reader pointed at a file that is not there, and it names that path.
  //
  // Resolution order for the registry itself: positional path,
  // then `--registry`, then `SIMT_REGISTRY`, then the default tiers above.
  const explicit =
    path ?? flags?.registry ?? process.env.SIMT_REGISTRY ?? process.env.SIMT_DEV_REGISTRY ?? null;
  let where = explicit;
  let resolveErrors = null;
  let resolvedWorkspace = null;
  if (explicit === null) {
    const found = await defaultRegistry(flags);
    where = found.where;
    resolveErrors = found.errors;
    resolvedWorkspace = found.workspace;
  }

  if (resolveErrors !== null && resolveErrors.length > 0) {
    return {
      ok: false,
      registry: null,
      path: where,
      errors: resolveErrors,
      warnings: [],
      verified: false,
      workspace: resolvedWorkspace ?? { root: null, source: 'none', detail: 'not resolved' },
    };
  }

  let registry;
  try {
    registry = JSON.parse(await readFile(where, 'utf8'));
  } catch (error) {
    const message =
      explicit === null && error.code === 'ENOENT'
        ? `no skill registry at ${where}; create one there, or name it explicitly`
        : `${where}: unreadable or invalid JSON (${error.message})`;
    return {
      ok: false,
      registry: null,
      path: where,
      errors: [message],
      warnings: [],
      verified: false,
      workspace: { root: null, source: 'none', detail: 'not resolved' },
    };
  }

  // Before anything reads a field: a registry that is not shaped like one has no skills
  // to count, so the loader returns none, and the caller's report has nothing to dereference.
  const shape = registryShapeErrors(registry);
  if (shape.length > 0) {
    return {
      ok: false,
      registry: null,
      path: where,
      errors: shape.map((message) => `${where}: ${message}`),
      warnings: [],
      verified: false,
      workspace: { root: null, source: 'none', detail: 'not resolved' },
    };
  }

  const errors = [];
  const warnings = [];
  const root = flags?.root ? resolve(process.cwd(), String(flags.root)) : implicitRoot();
  const lint = lintRegistry(registry, knownTags(root));

  for (const error of lint.sync) errors.push(error);
  for (const warning of lint.warnings) warnings.push(warning);

  // The migration path for a byte-only registry: the old check still runs, but the
  // reader learns that a same-size body can satisfy a declaration whose whole identity
  // is a count (ADR-202). One warning for the file, not one per source.
  const declared = (registry.skills ?? []).flatMap((skill) => skill.sources ?? []);
  const byteOnly = declared.filter((source) => source.sha256 === undefined).length;
  if (byteOnly > 0) {
    warnings.push(
      `${byteOnly} of ${declared.length} declared sources carry no sha256; their identity is a byte count, so a same-size body can satisfy them`,
    );
  }

  const ws = await workspace(flags);

  // A body that ships with the package is measured from the package root on every
  // machine, so its declared bytes are verifiable whether or not a workspace
  // resolves. Workspace-member bodies are verifiable only where a workspace that
  // holds them resolves. Coupling the two is how the packaged-body check went
  // silent in exactly the environment that needs it most: the pre-push gate runs
  // in a disposable worktree under tmpdir, whose "workspace: .." points at a
  // tmpdir that holds none of the repositories the registry names.
  const members =
    ws.error === null && ws.root !== null && existsSync(ws.root) && holdsAnyRepo(registry, ws.root);

  if (ws.error) {
    // A config file that exists and does not parse is a real mistake, and it is the
    // author's to fix - so this one IS an error. An absent config is not.
    errors.push(`${ws.detail}: ${ws.error}`);
  } else {
    if (ws.root === null) {
      warnings.push(
        `skill sources are not available: no workspace configured, so workspace-member byte counts were not verified`,
      );
      warnings.push(WORKSPACE_REMEDY);
    } else if (!existsSync(ws.root)) {
      // A workspace that was CONFIGURED but is not there is a different fact from one
      // that was never configured: the reader named a directory that has moved. Naming
      // it is useful; turning it into 38 ENOENT lines is not, and it is the same
      // mistake as above with an extra cause (ADR-014).
      warnings.push(
        `workspace-member sources were not verified: the configured workspace ${ws.root} (from ${ws.detail}) does not exist`,
      );
    } else if (!holdsAnyRepo(registry, ws.root)) {
      // Exists, but holds none of the directories the registry names. Either the
      // reader pointed at the wrong directory or the repos are not cloned there. Both
      // are one fact with one remedy, and neither is 38 ENOENT lines.
      const named = [...new Set((registry.skills ?? []).flatMap((s) => (s.sources ?? []).map((x) => x.repo)))].sort();
      warnings.push(
        `workspace-member sources were not verified: ${ws.root} (from ${ws.detail}) contains none of the ` +
          `repositories the registry names (${named.slice(0, 4).join(', ')}${named.length > 4 ? ', …' : ''})`,
      );
    }
    // Disk verification is async: a registry that no longer matches the repos is
    // worse than one that is merely malformed, because it still resolves. Packaged
    // bodies are checked in every branch; member bodies only where `members` holds.
    const disk = await lintSourcesOnDisk(registry, ws.root, { members });
    errors.push(...disk.errors);
    warnings.push(...disk.warnings);
  }

  const verified = members;

  return {
    ok: errors.length === 0,
    registry,
    path: where,
    errors,
    warnings,
    verified,
    workspace: { root: ws.root, source: ws.source, detail: ws.detail },
  };
}

/**
 * Does this directory hold any of the repositories the registry names?
 *
 * Existence is not enough. Pointing `--workspace` at the wrong directory - a home
 * folder, an empty tmpdir, the wrong checkout - produces 38 ENOENTs that read as a
 * broken registry rather than a wrong pointer, which is exactly backwards.
 */
function holdsAnyRepo(registry, root) {
  // Every repo the registry names, vendored or not: the question is whether this
  // directory is a workspace at all. Filtering out vendored sources made the check
  // unsatisfiable the moment the last non-vendored skill left the registry - an
  // all-vendored registry names repos just the same, and a home folder holds none
  // of them.
  const named = new Set(
    (registry.skills ?? []).flatMap((s) => (s.sources ?? []).map((x) => x.repo)).filter(Boolean),
  );
  for (const repo of named) {
    if (existsSync(join(root, repo))) return true;
  }
  return false;
}

/** Pure structural checks. No filesystem access. */
export function lintRegistry(registry, vocabulary = KNOWN_TAGS) {
  const errors = [];
  const warnings = [];
  const err = (message) => errors.push(message);
  const warn = (message) => warnings.push(message);

  const unsupported = versionError(registry);
  if (unsupported !== null) {
    err(unsupported);
    return { sync: errors, warnings, index: new Map() };
  }

  const capabilities = new Map((registry.capabilities ?? []).map((c) => [c.id, c]));
  const skills = registry.skills ?? [];
  const index = new Map();
  const threshold = registry.deferredThreshold ?? 20000;

  // --- shape -----------------------------------------------------------------
  // Every check below assumes arrays of objects. A registry that fails the shape
  // is already fully described by the shape error; continuing past it only
  // trades one true error for a crash (`for..of` over `undefined`) or a pile of
  // secondary noise, so the lint stops here.
  if (!Array.isArray(registry.capabilities) || capabilities.size === 0) {
    err('capabilities: missing or empty');
  }
  if (!Array.isArray(registry.skills) || skills.length === 0) {
    err('skills: missing or empty');
  }
  if (errors.length > 0) {
    return { sync: errors, warnings, index };
  }
  for (const c of registry.capabilities ?? []) {
    if (!c.id || !c.summary) err(`capability ${c.id ?? '<no id>'}: needs id and summary`);
  }

  // --- duplicate names -------------------------------------------------------
  for (const skill of skills) {
    if (index.has(skill.name)) {
      err(`duplicate skill name: ${skill.name}`);
    } else {
      index.set(skill.name, skill);
    }
  }

  // --- per-skill checks ------------------------------------------------------
  for (const skill of skills) {
    const at = skill.name ?? '<unnamed>';

    if (!skill.summary) err(`${at}: missing summary`);
    for (const source of skill.sources ?? []) {
      if (source.sha256 === undefined) continue;
      if (typeof source.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(source.sha256)) {
        err(`${at}: source ${source.repo}/${source.path} sha256 must be 64 lowercase hex characters`);
      }
    }
    if (!Array.isArray(skill.capabilities) || skill.capabilities.length === 0) {
      err(`${at}: needs at least one capability`);
    }
    for (const cap of skill.capabilities ?? []) {
      if (!capabilities.has(cap)) err(`${at}: unknown capability "${cap}"`);
    }
    if (!Array.isArray(skill.stack) || skill.stack.length === 0) {
      err(`${at}: needs a stack array (an empty one can never be selected)`);
    }
    if (!Array.isArray(skill.paths)) warn(`${at}: no paths, so it can only be found by keyword or capability`);
    if (!Array.isArray(skill.keywords) || skill.keywords.length === 0) {
      err(`${at}: needs keywords, otherwise it is unreachable from a task description`);
    }

    checkStack(at, skill.stack, err, vocabulary);
    checkGlobs(at, skill.paths, err);
    checkKeywords(at, skill.keywords, err);

    // `deferred` is derived. A hand-edited `deferred: false` on a 384 KB skill
    // would let the whole Cloudflare reference land in a context window, which is
    // the exact failure this tool exists to prevent.
    const shouldDefer = skill.bytes > threshold;
    if (shouldDefer && skill.deferred !== true) {
      err(`${at}: ${skill.bytes} bytes exceeds deferredThreshold ${threshold} but deferred is not true`);
    }
    if (!shouldDefer && skill.deferred === true) {
      warn(`${at}: deferred is true but ${skill.bytes} bytes is under the threshold ${threshold}`);
    }

    checkRequires(at, skill, index, err);
    checkAlias(at, skill, index, err);
    checkVariants(at, skill, index, err, vocabulary);
    checkSources(at, skill, err, warn);
  }

  // --- capability coverage ---------------------------------------------------
  const covered = new Set(skills.flatMap((s) => s.capabilities ?? []));
  for (const cap of capabilities.keys()) {
    if (!covered.has(cap)) err(`capability "${cap}" has no covering skill (orphan)`);
  }
  for (const cap of covered) {
    if (!capabilities.has(cap)) err(`capability "${cap}" is referenced but not declared`);
  }

  // --- sibling groups --------------------------------------------------------
  const groups = registry.siblingGroups ?? [];
  const groupNames = new Set();
  for (const group of groups) {
    if (groupNames.has(group.name)) err(`duplicate siblingGroup "${group.name}"`);
    groupNames.add(group.name);
    if (!capabilities.has(group.capability)) {
      err(`siblingGroup "${group.name}": unknown capability "${group.capability}"`);
    }
    if (group.discriminator !== 'stack') {
      err(`siblingGroup "${group.name}": discriminator must be "stack" (only stack is deterministic)`);
    }
    const memberStacks = new Set();
    for (const member of group.members ?? []) {
      const skill = index.get(member);
      if (!skill) {
        err(`siblingGroup "${group.name}": unknown member "${member}"`);
        continue;
      }
      if (skill.variantOf !== group.name) {
        err(`siblingGroup "${group.name}": member "${member}" does not declare variantOf "${group.name}"`);
      }
      memberStacks.add(skill.stack.join(','));
    }
    // Siblings that resolve identically defeat the purpose of having siblings.
    if (memberStacks.size < (group.members ?? []).length && (group.members ?? []).length > 1) {
      err(`siblingGroup "${group.name}": members must be discriminated by stack, but two share an identical stack`);
    }
  }
  for (const skill of skills) {
    if (skill.variantOf && !groupNames.has(skill.variantOf)) {
      err(`${skill.name}: variantOf "${skill.variantOf}" has no siblingGroup entry`);
    }
  }

  return { sync: errors, warnings, index };
}

/**
 * A declared keyword has to be sayable.
 *
 * The existing check on this field is `needs keywords`, which is satisfied by a list of
 * words no task can produce. A keyword is only reachable if the tokenizer keeps at least
 * one of its words, so that is what this asks - the same question `checkGlobs` asks of a
 * path, and for the same reason: 13 of 232 unique keywords were unreachable and nothing
 * said so. Multi-word keywords are reachable as phrases, so only a keyword whose words
 * are ALL dropped fails here.
 */
function checkKeywords(at, keywords, err) {
  for (const keyword of keywords ?? []) {
    if (tokenize(keyword).length === 0) {
      err(`${at}: keyword "${keyword}" cannot be reached: the tokenizer keeps no word in it`);
    }
  }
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
function checkGlobs(at, paths, err) {
  for (const glob of paths ?? []) {
    const candidates = syntheticPathFor(glob);
    if (candidates.length === 0) {
      err(`${at}: path glob "${glob}" expands to no path at all`);
      continue;
    }
    const missed = candidates.filter((p) => !matchesGlob(p, glob));
    if (missed.length > 0) {
      err(`${at}: path glob "${glob}" does not match ${missed.join(', ')}`);
    }
  }
}

function checkStack(at, stack, err, vocabulary) {
  for (const tag of stack ?? []) {
    if (!vocabulary.has(tag)) {
      // A tag the detector cannot emit matches nothing, forever, with no error at
      // resolution time. This is the check that turns a silent dead entry into a
      // loud one. The vocabulary is stack tags plus emitted facts (ADR-013).
      err(`${at}: tag "${tag}" is not emitted by fingerprint() (known: ${[...vocabulary].sort().join(', ')})`);
    }
  }
  for (const duplicate of duplicates(stack)) {
    err(`${at}: duplicate stack tag "${duplicate}"`);
  }
}

function checkRequires(at, skill, index, err) {
  for (const dep of skill.requires ?? []) {
    if (!index.has(dep)) err(`${at}: requires unknown skill "${dep}"`);
    if (dep === skill.name) err(`${at}: requires itself`);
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
        err(`requires cycle: ${[...stack, dep].join(' -> ')}`);
        return;
      }
      visit(dep, stack);
    }
  };
  visit(skill.name, []);
}

function checkAlias(at, skill, index, err) {
  if (!skill.aliasOf) return;
  const target = index.get(skill.aliasOf);
  if (!target) {
    err(`${at}: aliasOf unknown skill "${skill.aliasOf}"`);
    return;
  }
  if (target.aliasOf) {
    // A retired name aliasing another retired name is a chain nobody resolves.
    err(`${at}: alias-of-alias, ${at} -> ${target.name} -> ${target.aliasOf}; collapse into one hop`);
  }
  if ((target.requires ?? []).includes(skill.name) || (skill.requires ?? []).includes(target.name)) {
    err(`${at}: alias target ${target.name} and the alias require each other`);
  }
}

function checkVariants(at, skill, index, err, vocabulary) {
  const variants = skill.variants ?? [];
  if (variants.length === 0) return;

  const ids = new Set();
  const parentStack = new Set(skill.stack ?? []);
  for (const variant of variants) {
    if (!variant.id) err(`${at}: a variant is missing its id`);
    if (ids.has(variant.id)) err(`${at}: duplicate variant id "${variant.id}"`);
    ids.add(variant.id);

    checkStack(`${at}#${variant.id}`, variant.stack, err, vocabulary);

    // A variant the parent does not admit could still be selected, because the
    // parent stack is what gates the node.
    for (const tag of variant.stack ?? []) {
      if (!parentStack.has(tag)) {
        err(`${at}#${variant.id}: stack tag "${tag}" is not in the parent node's stack`);
      }
    }
    if (typeof variant.bytes !== 'number') {
      err(`${at}#${variant.id}: missing bytes`);
    } else if (variant.bytes > (skill.bytes ?? 0)) {
      err(`${at}#${variant.id}: bytes ${variant.bytes} exceeds the node total ${skill.bytes}`);
    }
  }
  if (variants.length > 1) {
    const signatures = new Set(variants.map((v) => (v.stack ?? []).join(',')));
    if (signatures.size < variants.length) {
      err(`${at}: variants are not discriminated by stack (two have an identical stack)`);
    }
  }
}

function checkSources(at, skill, err, warn) {
  const sources = skill.sources ?? [];
  if (sources.length === 0) {
    // The registry is a description of reality; a skill with no source is a
    // claim with nothing behind it.
    err(`${at}: no sources; every skill must point at the file it came from`);
    return;
  }
  // Validate the shape of every source before interpreting any of them, so a
  // typo produces one actionable error instead of a second confusing complaint.
  let shapeOk = true;
  for (const source of sources) {
    if (!VALID_ROLES.has(source.role)) {
      err(`${at}: source ${source.repo}/${source.path} has invalid role "${source.role}" (expected one of ${[...VALID_ROLES].join(', ')})`);
      shapeOk = false;
    }
    if (!source.repo || !source.path) {
      err(`${at}: a source is missing repo or path`);
      shapeOk = false;
    }
    if (typeof source.bytes !== 'number') {
      err(`${at}: source ${source.repo}/${source.path} is missing bytes`);
      shapeOk = false;
    }
  }
  if (!shapeOk) return;
  // Reject unknown roles before counting them, so a typo produces one actionable
  // error instead of a second confusing complaint about the canonical count.
  const roleNames = sources.map((s) => s.role).filter((r) => VALID_ROLES.has(r));
  if (roleNames.length !== sources.length) return;

  const canonical = sources.filter((s) => s.role === 'canonical');
  if (canonical.length > 1) {
    err(`${at}: expected at most 1 canonical source, found ${canonical.length}`);
  }
  // A retired alias has no canonical source of its own: it delegates to its
  // target. Requiring one would force a fake canonical entry onto a node whose
  // whole purpose is to point elsewhere. What it must have instead is at least
  // one source, so the alias is traceable to the file it was retired from.
  if (canonical.length === 0 && !skill.aliasOf) {
    err(`${at}: no canonical source; exactly one is required unless the node is an aliasOf another skill`);
  }
for (const duplicate of duplicates(sources.map((s) => `${s.repo}/${s.path}`))) {
    warn(`${at}: declares the same source path twice (${duplicate})`);
  }
}

/**
 * Compare declared sizes against the filesystem.
 *
 * `members` says whether workspace-member sources may be measured: a member body
 * exists only where the workspace holds it, so measuring one from a directory
 * that does not is an ENOENT that reads as a broken registry. Packaged bodies
 * are measured from the package root in every case.
 */
async function lintSourcesOnDisk(registry, workspaceRoot, { members }) {
  const errors = [];
  const warnings = [];
  const skippedRepos = new Set();

  for (const skill of registry.skills ?? []) {
    for (const source of skill.sources ?? []) {
      const at = `${skill.name}: ${source.repo}/${source.path}`;
      if (!source.repo || !source.path) continue;
      // A vendored skill's source lives in a workspace member - a path that will not
      // exist in a lone clone of this package, so verifying it against the workspace
      // filesystem is the wrong check there. The exception is a source whose repo is
      // this package itself: that body ships with the package root, which is on disk
      // on every machine, so its declared bytes are verifiable everywhere. Skipping
      // every vendored node was how a 4161-byte declaration outlived a 6689-byte body
      // (simt-commands, 2026-11) and `skills install` refused every consumer.
      let full;
      if (skill.vendored && source.repo === PACKAGE_NAME) {
        full = join(PACKAGE_ROOT, source.path);
      } else {
        if (!members) continue;
        // A repository the workspace does not hold cannot be measured: its
        // absence is absence, not drift - the lone-clone rule, per repository.
        // Naming it once keeps the skip visible without one ENOENT per source.
        if (!existsSync(join(workspaceRoot, source.repo))) {
          skippedRepos.add(source.repo);
          continue;
        }
        full = join(workspaceRoot, source.repo, source.path);
      }

      let measured;
      try {
        measured = await measureSkill(full);
      } catch (error) {
        errors.push(`${at}: ${error.code ?? error.message} (registry points at a path that does not exist)`);
        continue;
      }
      if (typeof source.bytes === 'number' && source.bytes !== measured.bytes) {
        // The delta is computed here, not in `measureSkill`: that function measures
        // one path and knows nothing about the declaration it is being compared with.
        const delta = measured.bytes - source.bytes;
        errors.push(
          `${at}: declared ${source.bytes} bytes, on disk ${measured.bytes} (${delta > 0 ? '+' : ''}${delta})`,
        );
      }
      // A digest is the identity when one is declared: two bodies of the same size are
      // the case a byte count cannot separate, and this is the check that does.
      if (typeof source.sha256 === 'string' && source.sha256 !== measured.sha256) {
        errors.push(
          `${at}: declared sha256 ${source.sha256.slice(0, 12)}…, on disk ${measured.sha256.slice(0, 12)}…`,
        );
      }
      if (!source.bytes) warnings.push(`${at}: no declared bytes to compare against`);
    }
  }
  for (const repo of [...skippedRepos].sort()) {
    warnings.push(`${repo} is not in the workspace; its sources were not verified`);
  }
  return { errors, warnings };
}

/**
 * SKILL.md plus every file beneath the skill directory.
 * Handles both layouts: a directory containing SKILL.md, and the flat
 * `skills/<name>.md` form one repository still uses (ADR-009 says that will be
 * wrapped, so lint reports it rather than accepting it silently).
 */
export async function measureSkill(full) {
  const info = await stat(full);

  if (info.isFile()) {
    const data = await readFile(full);
    return { bytes: data.byteLength, files: 1, flat: true, sha256: digestOfFiles([['', data]]) };
  }
  if (!info.isDirectory()) {
    throw Object.assign(new Error(`${full} is neither a file nor a directory`), { code: 'NOT_A_SKILL' });
  }

  const contents = [];
  const walk = async (dir, prefix) => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const child = join(dir, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(child, rel);
        continue;
      }
      contents.push([rel, await readFile(child)]);
    }
  };
  await walk(full, '');
  const bytes = contents.reduce((sum, [, data]) => sum + data.byteLength, 0);
  const files = contents.length;
  const sha256 = digestOfFiles(contents);

  // Confirm the entry point exists, because a directory of reference files
  // without SKILL.md is not a skill.
  //
  // `flat` means one thing only: this entry has no SKILL.md to read. It is NOT
  // "has a .md file sitting beside SKILL.md" - a `checklist.md` reference in the
  // same directory is a reference, and treating it as a flat layout made install
  // try to readFile() a directory.
  let hasEntry = false;
  try {
    await stat(join(full, 'SKILL.md'));
    hasEntry = true;
  } catch {
    hasEntry = false;
  }
  if (!hasEntry) {
    throw Object.assign(new Error(`${full} has no SKILL.md entry point`), { code: 'NO_SKILL_MD' });
  }

  return { bytes, files, flat: false, sha256 };
}

/**
 * One digest over a skill body: every file's relative path, length and bytes, in sorted
 * order. Path and length are in the hash so moving a byte between two files or renaming
 * one changes it; the content is in the hash so two same-size bodies do not collide.
 */
export function digestOfFiles(files) {
  const hash = createHash('sha256');
  for (const [rel, data] of [...files].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    hash.update(`${rel}\0${data.byteLength}\0`, 'utf8');
    hash.update(data);
  }
  return hash.digest('hex');
}

function duplicates(list) {
  const seen = new Set();
  const dupes = new Set();
  for (const item of list) {
    if (seen.has(item)) dupes.add(item);
    seen.add(item);
  }
  return [...dupes];
}