// The tracker's shape is data, because it belongs to the repository being read.
//
// Hardcoding docs/plans, the word "review", or the column State would index
// this package's own documents and misread everyone else's. The file
// templates/plan/tracker.json is the format delivered with the tool. A
// repository replaces any section of it with the `plans` key in its manifest.
// A section it leaves out stays as the delivered file has it. init keeps that
// key, because a key this tool does not write belongs to the repository.

import { readFileSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CLI, DOCUMENTS_DIR } from '../name.mjs';
import { manifestPath, readManifest } from '../projection/manifest.mjs';
import { within } from '../trust/paths.mjs';
import {
  compilePlanConfig,
  DEFAULT_PLAN_TEMPLATE,
  PLAN_COLUMN_KEYS,
  PLAN_DEPENDENCY_KEYS,
  PLAN_DIRECTORY_KEYS,
  PLAN_DIRECTORY_SKELETONS,
  PLAN_DIRECTORY_SHAPES,
  PLAN_ID_KEYS,
  PLAN_SECTION_KEYS,
  PLAN_STATE_KEYS,
  PLAN_TEMPLATE_KEYS,
  PLAN_WAVE_KEYS,
  planConfigProblems,
  planDefaults,
  planTemplateOverlay,
} from './config.mjs';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUILTIN_DIR = join(PACKAGE_ROOT, 'templates', 'plan');
const MAX_PLAN_TEMPLATE_BYTES = 1024 * 1024;

export const DEFAULT_TEMPLATE = DEFAULT_PLAN_TEMPLATE;

// Read once, at load. Help and the parser have to name the same directories,
// and a second copy of this JSON in code would be the one that drifted.
const DEFAULT_BODY = readJson(join(BUILTIN_DIR, `${DEFAULT_TEMPLATE}.json`));

// A directory's home is derived from its kind, not enumerated: a kind the
// template has never heard of still gets a default under the tracked-document
// namespace, and a repository files elsewhere by declaring path (ADR-304).
export const defaultDirectoryPath = (kind) => `${DOCUMENTS_DIR}/${kind}`;

// Before deriving the default, an omitted path adopts the conventional home
// the repository already has: docs/<kind>, then doc/<kind>, per kind. The
// check reads the working tree at load; a declared path skips it (ADR-304).
const ADOPTED_PARENTS = ['docs', 'doc'];
function resolveDirectoryDefault(root, kind) {
  for (const parent of ADOPTED_PARENTS) {
    const rel = `${parent}/${kind}`;
    if (statSync(resolve(root, rel), { throwIfNoEntry: false })?.isDirectory()) return rel;
  }
  return defaultDirectoryPath(kind);
}

export const DEFAULT_DIRECTORIES = Array.isArray(DEFAULT_BODY?.directories)
  ? DEFAULT_BODY.directories.map((dir) => dir.path ?? defaultDirectoryPath(dir.kind))
  : [];


function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`the ${DEFAULT_TEMPLATE} plan template could not be read (${error.message})`);
  }
}

function remedyFor(source) {
  if (source.endsWith(' plans')) {
    const file = source.slice(0, -' plans'.length);
    return `fix the plans key in ${file}, or remove it to use the ${DEFAULT_TEMPLATE} template`;
  }
  if (source.endsWith('.json')) return `fix ${source} so it parses`;
  return `run: ${CLI} --help`;
}

function bad(source, message) {
  return { error: `${source}: ${message}`, remedy: remedyFor(source) };
}

function overlay(base, extra) {
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(extra)) {
    const merged = value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])
      ? overlay(out[key], value)
      : value;
    Object.defineProperty(out, key, { value: merged, enumerable: true, configurable: true, writable: true });
  }
  return out;
}

function unknownKeys(value, allowed) {
  return Object.keys(value).filter((key) => !allowed.has(key) && !key.startsWith('x-'));
}

function headers(source, value, field, { allowEmpty = false } = {}) {
  if (!Array.isArray(value)) return bad(source, `${field} must be a list of column headers`);
  const names = [];
  for (const header of value) {
    if (typeof header !== 'string' || header.trim() === '') return bad(source, `${field} has a header that is not text`);
    const name = header.trim().toLowerCase().replace(/\s+/g, ' ');
    if (/[|\n\r]/.test(name)) return bad(source, `${field} has a header containing a pipe or a newline`);
    names.push(name);
  }
  if (!allowEmpty && names.length === 0) return bad(source, `${field} needs at least one header`);
  return { names };
}

function pattern(source, value, field, flags = '') {
  if (typeof value !== 'string' || value.length === 0 || value.length > 200) {
    return bad(source, `${field} must be a pattern of at most 200 characters`);
  }
  try {
    return { re: new RegExp(value, flags) };
  } catch (error) {
    return bad(source, `${field} is not a valid pattern (${error.message})`);
  }
}

function directoryPath(root, value) {
  if (typeof value !== 'string' || value === '' || isAbsolute(value)) return null;
  const rel = value.replaceAll('\\', '/').replace(/^\.\//, '');
  const parts = rel.split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) return null;
  const abs = resolve(root, rel);
  const back = relative(resolve(root), abs);
  if (back === '' || back.startsWith('..') || isAbsolute(back)) return null;
  return back.split(sep).join('/');
}

function singular(kind) {
  return kind.endsWith('s') && kind.length > 1 ? kind.slice(0, -1) : kind;
}

function compileDirectories(source, value, root) {
  if (!Array.isArray(value) || value.length === 0) return bad(source, 'directories must list at least one directory');
  const directories = [];
  const kinds = new Set();
  const words = new Set();
  const paths = new Set();
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    const where = `directories[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return bad(source, `${where} must be an object`);
    const extra = unknownKeys(entry, PLAN_DIRECTORY_KEYS);
    if (extra.length > 0) return bad(source, `${where} has unknown ${extra.join(', ')}`);
    if (typeof entry.kind !== 'string' || !/^[a-z][a-z0-9-]*$/.test(entry.kind)) {
      return bad(source, `${where}.kind must be a lower-case word`);
    }
    const path = directoryPath(root, entry.path ?? resolveDirectoryDefault(root, entry.kind));
    if (!path) return bad(source, `${where}.path must be a directory inside the repository`);
    const word = entry.word == null ? singular(entry.kind) : String(entry.word).toLowerCase();
    if (!/^[a-z][a-z0-9-]*$/.test(word)) return bad(source, `${where}.word must be a lower-case word`);
    // How a new document in this directory is named: a sequence number, or the day
    // it was written. It is the directory's own choice because it belongs to the
    // repository's filing habit, not to a word the engine knows.
    const naming = entry.naming == null ? 'number' : String(entry.naming);
    if (naming !== 'number' && naming !== 'date') return bad(source, `${where}.naming must be number or date`);
    // The document shape a directory scaffolds. Like naming, it is the directory's
    // own choice: a research directory may name milestones that each own a plan,
    // while any directory left silent keeps the slice tracker it always had.
    const shape = entry.shape == null ? 'slices' : String(entry.shape);
    if (!PLAN_DIRECTORY_SHAPES.includes(shape)) return bad(source, `${where}.shape must be one of ${PLAN_DIRECTORY_SHAPES.join(', ')}`);
    // The scaffold a directory writes: a review directory carries verdict front
    // matter and finding sections; a directory left silent keeps the plan scaffold.
    const skeleton = entry.skeleton == null ? 'plan' : String(entry.skeleton);
    if (!PLAN_DIRECTORY_SKELETONS.includes(skeleton)) return bad(source, `${where}.skeleton must be one of ${PLAN_DIRECTORY_SKELETONS.join(', ')}`);
    if (kinds.has(entry.kind)) return bad(source, `kind ${entry.kind} is listed twice`);
    if (words.has(word)) return bad(source, `word ${word} is listed twice`);
    if (paths.has(path)) return bad(source, `path ${path} is listed twice`);
    kinds.add(entry.kind);
    words.add(word);
    paths.add(path);
    directories.push({ kind: entry.kind, word, path, naming, shape, skeleton });
  }
  return { directories };
}

function compileStates(source, value) {
  if (!Array.isArray(value) || value.length === 0) return bad(source, 'states must list at least one state');
  const read = new Map();
  const write = new Map();
  const known = new Set();
  const satisfies = new Set();
  const roles = new Map();
  // The role a state plays, mapped to the state's id as well as its display: a command that
  // asks "which slices await review" needs the id it compares against, not the words.
  const roleIds = new Map();
  const order = [];
  const stateNames = [];
  // The directory kinds a state may be written in. A kind no directory declares is not an
  // error: a repository that replaces the directories keeps the delivered states, and a
  // state scoped to a kind it dropped is simply one it never uses.
  const kinds = new Map();
  for (let i = 0; i < value.length; i += 1) {
    const entry = value[i];
    const where = `states[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return bad(source, `${where} must be an object`);
    const extra = unknownKeys(entry, PLAN_STATE_KEYS);
    if (extra.length > 0) return bad(source, `${where} has unknown ${extra.join(', ')}`);
    if (typeof entry.id !== 'string' || !/^[a-z][a-z0-9-]*$/.test(entry.id)) return bad(source, `${where}.id must be a lower-case word`);
    if (typeof entry.write !== 'string' || entry.write.trim() === '' || /[|\n\r]/.test(entry.write)) {
      return bad(source, `${where}.write must be text without a pipe or a newline`);
    }
    if (!Array.isArray(entry.read) || entry.read.length === 0) return bad(source, `${where}.read must list the words that mean this state`);
    if (known.has(entry.id)) return bad(source, `state ${entry.id} is listed twice`);
    if (entry.role !== undefined && (typeof entry.role !== 'string' || !/^[a-z][a-z0-9-]*$/.test(entry.role))) {
      return bad(source, `${where}.role must be a lower-case word`);
    }
    if (typeof entry.role === 'string') {
      if (roles.has(entry.role)) return bad(source, `role ${entry.role} is claimed twice`);
      roles.set(entry.role, entry.write.trim());
      roleIds.set(entry.role, entry.id);
    }
    const display = entry.write.trim();
    const aliases = new Set([entry.id, display.toLowerCase()]);
    for (const alias of entry.read) {
      if (typeof alias !== 'string' || alias.trim() === '') return bad(source, `${where}.read has a word that is not text`);
      aliases.add(alias.trim().toLowerCase());
    }
    for (const alias of aliases) {
      if (read.has(alias) || write.has(alias)) return bad(source, `the word ${alias} is already a state`);
    }
    for (const alias of aliases) {
      read.set(alias, entry.id);
      write.set(alias, display);
    }
    known.add(entry.id);
    order.push(entry.id);
    stateNames.push(display);
    if (entry.satisfies === true) satisfies.add(entry.id);
    else if (entry.satisfies != null && entry.satisfies !== false) return bad(source, `${where}.satisfies must be true or false`);
    if (entry.kinds !== undefined) {
      if (!Array.isArray(entry.kinds) || entry.kinds.length === 0 || !entry.kinds.every((kind) => typeof kind === 'string' && /^[a-z][a-z0-9-]*$/.test(kind))) {
        return bad(source, `${where}.kinds must list directory kinds as lower-case words`);
      }
      kinds.set(entry.id, new Set(entry.kinds));
    }
  }
  if (satisfies.size === 0) return bad(source, 'one state must have satisfies true, or nothing can ever be ready');
  return { read, write, known, satisfies, roles, roleIds, order, stateNames, kinds };
}

function compile(body, source, root) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad(source, 'the template must be a JSON object');
  const extra = unknownKeys(body, PLAN_TEMPLATE_KEYS);
  if (extra.length > 0) return bad(source, `unknown ${extra.join(', ')}`);
  for (const [key, allowed] of [
    ['id', PLAN_ID_KEYS],
    ['columns', PLAN_COLUMN_KEYS],
    ['dependency', PLAN_DEPENDENCY_KEYS],
    ['wave', PLAN_WAVE_KEYS],
    ['section', PLAN_SECTION_KEYS],
  ]) {
    const value = body[key];
    if (value == null) return bad(source, `${key} is missing`);
    if (typeof value !== 'object' || Array.isArray(value)) return bad(source, `${key} must be an object`);
    const unexpected = unknownKeys(value, allowed);
    if (unexpected.length > 0) return bad(source, `${key} has unknown ${unexpected.join(', ')}`);
  }

  const directories = compileDirectories(source, body.directories, root);
  if (directories.error) return directories;
  const states = compileStates(source, body.states);
  if (states.error) return states;

  const idHeaders = headers(source, body.id.headers, 'id.headers');
  if (idHeaders.error) return idHeaders;
  const stateHeaders = headers(source, body.columns.state, 'columns.state');
  if (stateHeaders.error) return stateHeaders;
  const dependsHeaders = headers(source, body.columns.depends, 'columns.depends', { allowEmpty: true });
  if (dependsHeaders.error) return dependsHeaders;
  const titleHeaders = headers(source, body.columns.title, 'columns.title', { allowEmpty: true });
  if (titleHeaders.error) return titleHeaders;
  const evidenceHeaders = headers(source, body.columns.evidence, 'columns.evidence', { allowEmpty: true });
  if (evidenceHeaders.error) return evidenceHeaders;
  const tierHeaders = headers(source, body.columns.tier, 'columns.tier', { allowEmpty: true });
  if (tierHeaders.error) return tierHeaders;
  const laneHeaders = headers(source, body.columns.lane, 'columns.lane', { allowEmpty: true });
  if (laneHeaders.error) return laneHeaders;
  const reviewerHeaders = headers(source, body.columns.reviewer, 'columns.reviewer', { allowEmpty: true });
  if (reviewerHeaders.error) return reviewerHeaders;
  const filesHeaders = headers(source, body.columns.files, 'columns.files', { allowEmpty: true });
  if (filesHeaders.error) return filesHeaders;
  const priorityHeaders = headers(source, body.columns.priority, 'columns.priority', { allowEmpty: true });
  if (priorityHeaders.error) return priorityHeaders;
  // Templates written before the Plan column existed do not carry the key;
  // refusing them would break every external template on upgrade.
  const planHeaders = body.columns.plan === undefined
    ? { names: [] }
    : headers(source, body.columns.plan, 'columns.plan', { allowEmpty: true });
  if (planHeaders.error) return planHeaders;
  const waveLabel = headers(source, body.wave.label, 'wave.label');
  if (waveLabel.error) return waveLabel;
  const waveMembers = headers(source, body.wave.members, 'wave.members');
  if (waveMembers.error) return waveMembers;

  const idRe = pattern(source, body.id.pattern, 'id.pattern');
  if (idRe.error) return idRe;
  const groupRe = pattern(source, body.dependency.group, 'dependency.group', 'i');
  if (groupRe.error) return groupRe;

  if (!Array.isArray(body.dependency.empty)) return bad(source, 'dependency.empty must be a list of words');
  const empty = new Set();
  for (const token of body.dependency.empty) {
    if (typeof token !== 'string' || token.trim() === '') return bad(source, 'dependency.empty has a word that is not text');
    empty.add(token.trim().toLowerCase());
  }
  if (typeof body.dependency.separators !== 'string' || body.dependency.separators.length === 0 || body.dependency.separators.length > 8) {
    return bad(source, 'dependency.separators must be one to eight characters');
  }
  if (/[A-Za-z0-9\s\\]/.test(body.dependency.separators)) {
    return bad(source, 'dependency.separators must be punctuation');
  }
  if (typeof body.dependency.notes !== 'boolean') return bad(source, 'dependency.notes must be true or false');

  const depth = body.section.depth;
  if (!Number.isInteger(depth) || depth < 1 || depth > 6) return bad(source, 'section.depth must be from 1 to 6');
  const ready = body.ready;
  if (typeof ready !== 'string' || !states.known.has(ready)) return bad(source, 'ready must name a state');

  const name = typeof body.name === 'string' && body.name.trim() !== '' ? body.name.trim() : source;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,40}$/.test(name)) return bad(source, 'name must be a short word');

  // Longer words first, so a word that starts another (`plan` and `planning`)
  // is not cut off at the shorter one.
  const words = [...directories.directories].sort((a, b) => b.word.length - a.word.length).map((dir) => dir.word);
  let crossRe;
  try {
    crossRe = new RegExp(`^(${words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})s?\\s+(\\d+)\\s+(.+)$`, 'i');
  } catch (error) {
    return bad(source, `the directory words are not a valid reference (${error.message})`);
  }

  const byWord = new Map(directories.directories.map((dir) => [dir.word, dir.kind]));
  const doneWrite = body.states.find((entry) => entry.satisfies === true).write.trim();
  const { read, write, roles, roleIds } = states;
  const releases = new Set(states.satisfies);
  if (roleIds.has('postponed')) releases.add(roleIds.get('postponed'));

  return {
    format: {
      name,
      source,
      directories: directories.directories,
      byWord,
      order: states.order,
      ready,
      doneWrite,
      // The display a command moves a row to when work on it starts: the state
      // carrying the `started` role, or null when no state claims it (review
      // A null here is not an error — the caller falls back to the
      // in-progress spelling it can read, and `plan done` fails closed on a
      // word the template never defined.
      startedWrite: roles.get('started') ?? null,
      blockedWrite: roles.get('blocked') ?? null,
      roleIds,
      stateKinds: states.kinds,
      // Whether a state may be written in a directory of this kind (ADR-337).
      allowsState(id, kind) {
        const only = states.kinds.get(id);
        return !only || only.has(kind);
      },
      stateNames: states.stateNames,
      satisfies: states.satisfies,
      // A dependency on a state in `releases` holds nothing back. It is wider than
      // `satisfies` by the postponed role, whose work is still owed (ADR-338).
      releases,
      // Whether a row counts as finished: at or past the first satisfying state in the
      // template's order, and never postponed, wherever a template lists it.
      isDone(id) {
        const from = states.order.findIndex((state) => states.satisfies.has(state));
        return from >= 0 && states.order.indexOf(id) >= from && id !== roleIds.get('postponed');
      },
      known: states.known,
      empty,
      separators: body.dependency.separators,
      notes: body.dependency.notes,
      idRe: idRe.re,
      idHeaders: idHeaders.names,
      stateHeaders: stateHeaders.names,
      dependsHeaders: dependsHeaders.names,
      titleHeaders: titleHeaders.names,
      evidenceHeaders: evidenceHeaders.names,
      tierHeaders: tierHeaders.names,
      laneHeaders: laneHeaders.names,
      reviewerHeaders: reviewerHeaders.names,
      filesHeaders: filesHeaders.names,
      priorityHeaders: priorityHeaders.names,
      planHeaders: planHeaders.names,
      waveLabel: waveLabel.names,
      waveMembers: waveMembers.names,
      crossRe,
      groupRe: groupRe.re,
      sectionDepth: depth,
      headingRe: new RegExp(`^(#{1,${depth}})\\s+(.*\\S)\\s*$`),
      readState(raw) {
        const plain = String(raw ?? '').replace(/\*\*|__|`/g, '').trim().toLowerCase();
        if (plain === '') return 'unknown';
        if (read.has(plain)) return read.get(plain);
        // A cell may carry a note after the state — "In progress (since Monday)".
        // The state is the longest alias that prefixes the text at a word/punctuation
        // boundary (`^<alias>(?:\s|\(|:|—|–|-|$)`), so "done" never matches "donkey"
        // and "in" never matches "incomplete".
        let best = '';
        for (const alias of read.keys()) {
          if (alias.length <= best.length || !plain.startsWith(alias)) continue;
          if (plain.length === alias.length || /^[\s(:—–-]/.test(plain[alias.length])) best = alias;
        }
        return best !== '' ? read.get(best) : 'unknown';
      },
      canonical(input) {
        return write.get(String(input ?? '').trim().toLowerCase()) ?? null;
      },
    },
  };
}

async function readTemplateFile(root, value, manifest) {
  const path = resolve(root, value);
  const contained = within(root, path);
  if (!contained.ok) return bad(`${manifest} plans`, `template must stay inside the repository: ${contained.reason}`);
  let handle;
  try {
    handle = await open(path, 'r');
  } catch (error) {
    return bad(`${manifest} plans`, `template ${value} could not be read (${error.message})`);
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return bad(`${manifest} plans`, `template ${value} must name a regular file`);
    if (info.size > MAX_PLAN_TEMPLATE_BYTES) return bad(`${manifest} plans`, `template ${value} exceeds ${MAX_PLAN_TEMPLATE_BYTES} bytes`);
    const chunks = [];
    const buffer = Buffer.alloc(64 * 1024);
    let total = 0;
    while (total <= MAX_PLAN_TEMPLATE_BYTES) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > MAX_PLAN_TEMPLATE_BYTES) return bad(`${manifest} plans`, `template ${value} exceeds ${MAX_PLAN_TEMPLATE_BYTES} bytes`);
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    try {
      return { body: JSON.parse(Buffer.concat(chunks, total).toString('utf8')) };
    } catch (error) {
      return bad(value, `is not valid JSON (${error.message})`);
    }
  } catch (error) {
    return bad(`${manifest} plans`, `template ${value} could not be read (${error.message})`);
  } finally {
    await handle.close();
  }
}

function defaultFormat(root) {
  return {
    ...compile(DEFAULT_BODY, `the ${DEFAULT_TEMPLATE} plan template`, root),
    config: planDefaults(),
    template: { name: DEFAULT_TEMPLATE, path: null, source: `the ${DEFAULT_TEMPLATE} plan template` },
    templateBody: structuredClone(DEFAULT_BODY),
  };
}

/**
 * The format for this repository.
 *
 * The delivered template applies when the manifest has no `plans` key, and
 * when there is no manifest. A selected template replaces the delivered body;
 * inline template sections overlay it. Configuration-only keys never enter the
 * compiler. A key that cannot be read is an error rather than a silent fallback.
 *
 * @returns {Promise<{format: object, config: object, template: object, templateBody: object}|{error: string, remedy: string}>}
 */
export async function loadFormat(root, options = {}) {
  if (!DEFAULT_BODY || typeof DEFAULT_BODY !== 'object') {
    return bad(`the ${DEFAULT_TEMPLATE} plan template`, 'is not a JSON object');
  }
  // An explicit declaration (even undefined) means the caller already read the
  // manifest; only an absent options key lets this function read it again.
  const override = Object.hasOwn(options, 'declaration');
  let declaration = options.declaration;
  const file = basename(await manifestPath(root));
  if (!override) {
    const { manifest, exists, error } = await readManifest(root);
    if (error) return bad(file, error);
    if (!exists || manifest === null) return defaultFormat(root);
    if (!Object.hasOwn(manifest, 'plans') || manifest.plans === undefined) return defaultFormat(root);
    declaration = manifest.plans;
  }
  if (declaration === undefined) return defaultFormat(root);
  const problems = planConfigProblems(declaration);
  if (problems.length > 0) return bad(`${file} plans`, problems[0]);

  let body = DEFAULT_BODY;
  let template = { name: DEFAULT_TEMPLATE, path: null, source: `the ${DEFAULT_TEMPLATE} plan template` };
  if (declaration.template !== undefined) {
    if (/^[a-z][a-z0-9-]*$/.test(declaration.template)) {
      try {
        body = readJson(join(BUILTIN_DIR, `${declaration.template}.json`));
      } catch (error) {
        return bad(`${file} plans`, `built-in template ${declaration.template} could not be read (${error.message})`);
      }
      template = { name: declaration.template, path: null, source: declaration.template };
    } else {
      const loaded = await readTemplateFile(root, declaration.template, file);
      if (loaded.error) return loaded;
      const templateProblems = planConfigProblems(loaded.body, { templateOnly: true });
      if (templateProblems.length > 0) return bad(declaration.template, templateProblems[0]);
      body = loaded.body;
      template = { name: basename(declaration.template, '.json'), path: resolve(root, declaration.template), source: declaration.template };
    }
  }

  const templateBody = overlay(body, planTemplateOverlay(declaration));
  const compiled = compile(templateBody, `${file} plans`, root);
  if (compiled.error) return compiled;
  return {
    ...compiled,
    config: compilePlanConfig(declaration),
    template,
    templateBody,
  };
}
