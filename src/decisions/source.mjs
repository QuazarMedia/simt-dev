import { realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadManifest } from '../manifest/schema.mjs';
import { within } from '../trust/paths.mjs';
import {
  compileDecisionConfig,
  DECISION_DIR_CANDIDATES,
  DEFAULT_MAX_RECORD_BYTES,
  PACKAGE_SOURCE_ID,
} from './config.mjs';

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

async function detectedDir(root) {
  for (const candidate of DECISION_DIR_CANDIDATES) {
    try {
      if ((await stat(join(root, candidate))).isDirectory()) return { dir: candidate, problem: null };
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      return { dir: null, problem: `decision directory candidate \`${candidate}\` could not be read: ${error.message}` };
    }
  }
  return { dir: DECISION_DIR_CANDIDATES[0], problem: null };
}

async function canonicalExisting(path) {
  try {
    return await realpath(path);
  } catch {
    return resolve(path);
  }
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

function refused(packageBaseline, problems) {
  return {
    ok: false,
    sources: [packageBaseline],
    problems,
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
  if (resolved.problem) return refused(packageBaseline, [resolved.problem]);

  const loaded = await loadManifest(resolved.root);
  if (!loaded.exists) return compileAt(resolved.root, packageBaseline, undefined);
  if (loaded.manifest === null) return refused(packageBaseline, loaded.problems);
  if (loaded.problems.some((problem) => problem.startsWith('unsupported manifest version'))) {
    return refused(packageBaseline, loaded.problems.filter((problem) => problem.startsWith('unsupported manifest version')));
  }
  return compileAt(resolved.root, packageBaseline, loaded.manifest.decisions);
}

/** Validate a proposed decision declaration without reading it from the manifest. */
export async function resolveDecisionDeclaration(inputRoot, declaration) {
  const packageBaseline = await packageSource();
  const resolved = await resolveRoot(inputRoot);
  if (resolved.problem) return refused(packageBaseline, [resolved.problem]);
  return compileAt(resolved.root, packageBaseline, declaration);
}

async function compileAt(root, packageBaseline, declaration) {
  const isObject = declaration !== null && typeof declaration === 'object' && !Array.isArray(declaration);
  const detect = declaration === undefined || (isObject && !Object.hasOwn(declaration, 'sources') && declaration.dir === undefined);
  const detection = detect ? await detectedDir(root) : null;
  if (detection?.problem) return refused(packageBaseline, [detection.problem]);
  const compiled = compileDecisionConfig(declaration, { detectedDir: detection?.dir });
  if (!compiled.ok) return refused(packageBaseline, compiled.problems);

  const problems = [];
  const repositories = [];
  const seen = new Map([[await canonicalExisting(packageBaseline.path), PACKAGE_SOURCE_ID]]);
  for (const source of compiled.sources) {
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
      path,
      profile: source.profile,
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
  if (problems.length > 0) return refused(packageBaseline, problems);
  return {
    ok: true,
    sources: [packageBaseline, ...repositories],
    problems: [],
    index: compiled.index,
    indexPath,
    maxRecordBytes: compiled.maxRecordBytes,
  };
}
