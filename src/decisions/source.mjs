import { realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { remedyFor } from '../kernel/finding-rows.mjs';
import { loadManifest } from '../manifest/schema.mjs';
import { within } from '../trust/paths.mjs';
import {
  compileDecisionConfig,
  DECISION_DIR_CANDIDATES,
  DEFAULT_DECISIONS_DIR,
  DEFAULT_MAX_RECORD_BYTES,
  PACKAGE_SOURCE_ID,
} from './config.mjs';
import { BUILTIN_DECISION_PROFILES, decisionFileId } from './profile.mjs';
import { recordFileNames } from './records.mjs';

const PACKAGE_ROOT = resolve(fileURLToPath(new URL('../../', import.meta.url)));

// Module state, not a parameter: indexing reaches the package decisions through half a dozen
// call chains, and only the qualification harness (a script) ever sets it. No environment
// variable or CLI flag exposes it, so a consumer cannot freeze its own decisions by accident.
let frozenRoot = null;

/** Make the package source read `docs/decisions` and `simt.json` from `root`; `null` restores the default. */
export function freezePackageDecisions(root) {
  frozenRoot = root === null ? null : resolve(String(root));
}

const packageDecisionsRoot = () => frozenRoot ?? PACKAGE_ROOT;

/** The directory the package decisions are read from now. */
export const packageDecisionsPath = () => join(packageDecisionsRoot(), 'docs', 'decisions');

async function canonicalExisting(path) {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The directory of a declaration that names none: the one candidate that holds records, else
 * the first that exists, because `decide` needs somewhere to create in (ADR-340). `ambiguous`
 * lists every candidate that holds records when more than one does.
 */
async function detectDir(root) {
  const found = new Map();
  for (const dir of DECISION_DIR_CANDIDATES) {
    const path = join(root, dir);
    try {
      if (!(await stat(path)).isDirectory()) continue;
      // Two names for one directory are one candidate; a link that leaves the repository is
      // never listed, and is refused by the containment check if it ends up chosen.
      const canonical = await canonicalExisting(path);
      if (found.has(canonical)) continue;
      const holds = within(root, path).ok && (await recordFileNames(path)).length > 0;
      found.set(canonical, { dir, holds });
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      return { dir: null, problem: `decision directory candidate \`${dir}\` could not be read: ${error.message}` };
    }
  }
  const candidates = [...found.values()];
  const holding = candidates.filter((candidate) => candidate.holds).map((candidate) => candidate.dir);
  const dir = holding[0] ?? candidates[0]?.dir ?? DEFAULT_DECISIONS_DIR;
  return {
    dir,
    origin: holding.length > 0 || dir !== DEFAULT_DECISIONS_DIR ? 'detected' : 'default',
    problem: null,
    ambiguous: holding.length > 1 ? holding : null,
  };
}

/**
 * The built-in profile whose filename style a directory's records follow (ADR-340).
 * `ambiguous` lists the profiles when the directory mixes their styles.
 */
async function detectProfile(path) {
  // A directory that cannot be listed is reported by the reader, which names the source.
  const names = await recordFileNames(path).catch(() => []);
  const matched = Object.values(BUILTIN_DECISION_PROFILES)
    .filter((profile) => names.some((name) => decisionFileId(profile, name).ok))
    .map((profile) => profile.id);
  return {
    profile: matched[0] ?? 'simt',
    origin: matched.length > 0 ? 'detected' : 'default',
    ambiguous: matched.length > 1 ? matched : null,
  };
}

async function directoryProblem(root, path, at) {
  const contained = within(root, path);
  if (!contained.ok) return `${at} must stay inside the repository: ${contained.reason}`;
  try {
    if (!(await stat(path)).isDirectory()) return `${at} must name a directory`;
  } catch (error) {
    if (error.code !== 'ENOENT') return `${at} could not be read: ${error.message}`;
  }
  return null;
}

async function fileProblem(root, path, at, required) {
  const contained = within(root, path);
  if (!contained.ok) return `${at} must stay inside the repository: ${contained.reason}`;
  try {
    if (!(await stat(path)).isFile()) return `${at} must name a regular file`;
  } catch (error) {
    if (error.code === 'ENOENT' && !required) return null;
    return `${at} could not be read: ${error.message}`;
  }
  return null;
}

async function packageSource() {
  const root = packageDecisionsRoot();
  const loaded = await loadManifest(root);
  const compiled = compileDecisionConfig(loaded.manifest?.decisions);
  return {
    id: PACKAGE_SOURCE_ID,
    kind: 'package',
    root,
    dir: 'docs/decisions',
    path: join(root, 'docs', 'decisions'),
    profile: 'simt',
    profilePath: null,
    template: null,
    templatePath: null,
    historicalCutoff: compiled.ok ? compiled.sources[0]?.historicalCutoff ?? 0 : 0,
  };
}

const invalid = (detail) => ({ code: 'decision-config-invalid', detail });

function ambiguity(code, source, registry, detail) {
  return { code, source, detail, remedy: remedyFor(code, { source: registry ? source : null }) };
}

function refused(packageBaseline, findings) {
  return {
    ok: false,
    sources: [packageBaseline],
    findings,
    // The sentence a caller that only prints problems shows, so the remedy travels with it.
    problems: findings.map((entry) => (entry.remedy ? `${entry.detail}; ${entry.remedy}` : entry.detail)),
    index: null,
    indexPath: null,
    maxRecordBytes: DEFAULT_MAX_RECORD_BYTES,
  };
}

async function resolveRoot(inputRoot) {
  const root = resolve(String(inputRoot));
  try {
    return { root: await realpath(root), problem: null };
  } catch (error) {
    return { root: null, problem: `repository root could not be resolved: ${error.message}` };
  }
}

/** Resolve the implicit package source and every validated repository source. */
export async function resolveDecisionSources(inputRoot) {
  const packageBaseline = await packageSource();
  const resolved = await resolveRoot(inputRoot);
  if (resolved.problem) return refused(packageBaseline, [invalid(resolved.problem)]);

  const loaded = await loadManifest(resolved.root);
  if (!loaded.exists) return compileAt(resolved.root, packageBaseline, undefined);
  if (loaded.manifest === null) return refused(packageBaseline, loaded.problems.map(invalid));
  if (loaded.problems.some((problem) => problem.startsWith('unsupported manifest version'))) {
    return refused(packageBaseline, loaded.problems.filter((problem) => problem.startsWith('unsupported manifest version')).map(invalid));
  }
  return compileAt(resolved.root, packageBaseline, loaded.manifest.decisions);
}

/** Validate a proposed decision declaration without reading it from the manifest. */
export async function resolveDecisionDeclaration(inputRoot, declaration) {
  const packageBaseline = await packageSource();
  const resolved = await resolveRoot(inputRoot);
  if (resolved.problem) return refused(packageBaseline, [invalid(resolved.problem)]);
  return compileAt(resolved.root, packageBaseline, declaration);
}

async function compileAt(root, packageBaseline, declaration) {
  const isObject = declaration !== null && typeof declaration === 'object' && !Array.isArray(declaration);
  const registry = isObject && Object.hasOwn(declaration, 'sources');
  const detect = declaration === undefined || (isObject && !registry && declaration.dir === undefined);
  const directory = detect ? await detectDir(root) : null;
  if (directory?.problem) return refused(packageBaseline, [invalid(directory.problem)]);
  const compiled = compileDecisionConfig(declaration, { detectedDir: directory?.dir });
  if (!compiled.ok) return refused(packageBaseline, compiled.problems.map(invalid));

  const problems = [];
  const repositories = [];
  const seen = new Map([[await canonicalExisting(packageBaseline.path), PACKAGE_SOURCE_ID]]);
  // Reported only once the declaration itself holds up: an invalid one is the first thing to
  // repair, and `conf set` must be able to tell the two apart to let the remedy be written.
  const ambiguities = [];
  if (directory?.ambiguous) {
    const id = compiled.sources[0].id;
    ambiguities.push(ambiguity('decision-source-ambiguous', id, false,
      `decision records are in ${directory.ambiguous.map((dir) => `\`${dir}\``).join(' and ')}; none is read until one directory is declared`));
  }
  for (const [at, source] of compiled.sources.entries()) {
    const path = resolve(root, source.dir);
    const problem = await directoryProblem(root, path, `decision source \`${source.id}\` directory`);
    if (problem) {
      problems.push(problem);
      continue;
    }
    const canonical = await canonicalExisting(path);
    if (seen.has(canonical)) {
      if (canonical === await canonicalExisting(packageBaseline.path)) continue;
      problems.push(`decision source \`${source.id}\` resolves to a directory already claimed by \`${seen.get(canonical)}\``);
      continue;
    }
    seen.set(canonical, source.id);

    const declared = (registry ? declaration.sources[at] : declaration)?.profile !== undefined;
    let chosen = { profile: source.profile, origin: declared ? 'declared' : 'default' };
    if (!declared && !directory?.ambiguous) {
      chosen = await detectProfile(path);
      if (chosen.ambiguous) {
        ambiguities.push(ambiguity('decision-profile-ambiguous', source.id, registry,
          `\`${source.dir}\` mixes the filename styles of the ${chosen.ambiguous.map((id) => `\`${id}\``).join(' and ')} profiles; source \`${source.id}\` reads nothing until a profile is declared`));
      }
    }

    let profilePath = null;
    if (source.profilePath !== null) {
      profilePath = resolve(root, source.profilePath);
      const bad = await fileProblem(root, profilePath, `decision source \`${source.id}\` profile`, true);
      if (bad) problems.push(bad);
    }
    let templatePath = null;
    if (source.template !== null) {
      templatePath = resolve(root, source.template);
      const bad = await fileProblem(root, templatePath, `decision source \`${source.id}\` template`, true);
      if (bad) problems.push(bad);
    }
    repositories.push({
      id: source.id,
      kind: 'repository',
      root,
      dir: source.dir,
      dirOrigin: directory?.origin ?? 'declared',
      path,
      profile: chosen.profile,
      profileOrigin: chosen.origin,
      registry,
      profilePath,
      template: source.template,
      templatePath,
      historicalCutoff: source.historicalCutoff,
    });
  }

  let indexPath = null;
  if (compiled.index !== null) {
    indexPath = resolve(root, compiled.index);
    const problem = await fileProblem(root, indexPath, 'decisions.index', false);
    if (problem) problems.push(problem);
  }
  if (problems.length > 0) return refused(packageBaseline, problems.map(invalid));
  if (ambiguities.length > 0) return refused(packageBaseline, ambiguities);
  return {
    ok: true,
    sources: [packageBaseline, ...repositories],
    findings: [],
    problems: [],
    index: compiled.index,
    indexPath,
    maxRecordBytes: compiled.maxRecordBytes,
  };
}
