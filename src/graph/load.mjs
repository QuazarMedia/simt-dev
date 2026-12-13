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
// Measuring the bodies the registry declares is `./sources.mjs`; this file is the registry
// itself, where it is found, and whether it is well formed.

import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { CLI, MANIFEST_FILE } from '../name.mjs';
import { knownTags } from '../resolve/fingerprint.mjs';
import { detailsOf, finding } from '../report.mjs';
import { configPaths, PACKAGE_ROOT, resolveWorkspace } from '../workspace.mjs';
import { implicitRoot } from '../repo-root.mjs';
import { registryShapeErrors, versionError } from './shape.mjs';
import { lintRegistry } from './rules.mjs';
import { lintSourcesOnDisk } from './sources.mjs';

// Re-exported because they were this module's, and `package.json` exports it by that name.
export { digestOfFiles, measureSkill } from './sources.mjs';
export { lintRegistry };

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
  return join(repositoryRoot(flags), '.simt', 'skills.graph.json');
}

/**
 * The repository the reader is in, not the directory they typed the command from: run
 * `simt graph lint` inside `src/` and the registry at the top level is still the
 * repository's own, and so is the workspace its manifest declares. `implicitRoot` is the
 * same answer `commandRoot` gives every command, memoised per directory - resolving cwd
 * here made the repo-local tier exist only for callers that passed `--root`, which is not
 * the tier ADR-202 ruling 3 names, and made the manifest's `workspace` invisible from any
 * subdirectory.
 */
function repositoryRoot(flags) {
  return flags?.root ? resolve(process.cwd(), String(flags.root)) : implicitRoot();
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
 * explained to whoever asks (determinism). `findings` empty means a path was found.
 *
 * @returns {Promise<{where: string|null, errors: string[], findings: object[],
 *   workspace: {root: string|null, source: string, detail: string}|null}>}
 */
async function defaultRegistry(flags) {
  const local = repoRegistryPath(flags);
  if (existsSync(local)) return { where: local, errors: [], findings: [], workspace: null };
  const own = defaultRegistryPath();
  if (existsSync(own)) return { where: own, errors: [], findings: [], workspace: null };

  const ws = await workspace(flags);
  const info = { root: ws.root, source: ws.source, detail: ws.detail };
  const refusal = (where, entries) => ({
    where,
    errors: detailsOf(entries, 'error'),
    findings: entries,
    workspace: info,
  });
  const missing = (detail) => finding({ code: 'registry-not-found', subject: own, detail });
  const absent = `no skill registry at ${own}; create one there, or name it explicitly`;
  if (ws.error) {
    return refusal(own, [
      finding({ code: 'workspace-config-invalid', subject: ws.detail, detail: `${ws.detail}: ${ws.error}` }),
      missing(absent),
    ]);
  }
  if (ws.root === null) return refusal(own, [missing(absent)]);
  if (!existsSync(ws.root)) {
    return refusal(own, [missing(`no skill registry: the configured workspace ${ws.root} (${ws.detail}) does not exist`)]);
  }

  const members = await registryMembers(ws.root);

  if (members.length === 1) {
    return { where: join(ws.root, members[0], 'graph', 'skills.graph.json'), errors: [], findings: [], workspace: info };
  }
  if (members.length > 1) {
    return refusal(null, [
      finding({
        code: 'registry-ambiguous',
        subject: ws.root,
        detail:
          `ambiguous registry: ${members.length} members of workspace ${ws.root} each hold ` +
          `graph/skills.graph.json (${members.join(', ')}); name one explicitly`,
      }),
    ]);
  }
  return refusal(own, [
    missing(`no skill registry in workspace ${ws.root} (${ws.detail}); create one in a member, or name it explicitly`),
  ]);
}

/**
 * The members of a workspace that hold a registry of their own.
 *
 * The directory order is the file system's, and the first of them is what an ambiguity
 * message would name first, so a caller that prints the list gets one that is the same on
 * every machine only if it is sorted here.
 */
export async function registryMembers(root) {
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const members = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    if (existsSync(join(root, entry.name, 'graph', 'skills.graph.json'))) members.push(entry.name);
  }
  return members.sort();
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
 * `SIMT_DEV_WORKSPACE` environment, the user-config location, and the repository
 * root, whose manifest declares the workspace the variable may point into (ADR-119). A single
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
export async function workspace(flags = {}, { repoRoot = repositoryRoot(flags) } = {}) {
  const key = JSON.stringify([
    flags?.workspace ?? null,
    process.env.SIMT_DEV_WORKSPACE ?? null,
    process.env.XDG_CONFIG_HOME ?? null,
    repoRoot,
    await revisionOf(join(repoRoot, MANIFEST_FILE)),
    await userConfigRevision(),
  ]);
  if (!workspacePromises.has(key)) {
    if (workspacePromises.size >= MAX_WORKSPACE_CACHE) {
      workspacePromises.delete(workspacePromises.keys().next().value);
    }
    workspacePromises.set(key, resolveWorkspace(flags, { repoRoot }));
  }
  return workspacePromises.get(key);
}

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

/**
 * What a registry that could not be read answers: no document, nothing counted, and the
 * findings that say why.
 */
function refused(path, findings, workspaceInfo = null) {
  return {
    ok: false,
    registry: null,
    path,
    errors: detailsOf(findings, 'error'),
    warnings: [],
    findings,
    verified: false,
    sources: noSources(),
    workspace: workspaceInfo ?? { root: null, source: 'none', detail: 'not resolved' },
  };
}

/**
 * Load and verify the registry.
 *
 * `verified` is true only when every declared source was measured against a body on this
 * machine. A source whose repository is not in the workspace is not measured, and that is a
 * warning rather than an error: the catalogue is still perfectly readable, and its byte
 * counts simply could not be checked against files. Treating an absent workspace as a
 * registry failure is the same mistake as printing 38 `ENOENT` lines - it converts "not
 * configured" into "broken" (ADR-014). What the lint must not do is claim the counts were
 * checked when some were not, so the sources it did and did not measure are returned as
 * lists and `verified` is derived from them.
 *
 * `errors` and `warnings` are the sentences of `findings`, which carry the same text with a
 * code, a severity and the thing each is about.
 *
 * @returns {Promise<{ok: boolean, registry: object|null, errors: string[], warnings: string[],
 *                    findings: object[], verified: boolean,
 *                    workspace: {root: string|null, source: string, detail: string},
 *                    sources: {declared: number, measured: object[], unmeasured: object[], unreadable: object[]}}>}
 */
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
  if (explicit === null) {
    const found = await defaultRegistry(flags);
    where = found.where;
    if (found.findings.length > 0) return refused(where, found.findings, found.workspace);
  }

  let registry;
  try {
    registry = JSON.parse(await readFile(where, 'utf8'));
  } catch (error) {
    const absent = explicit === null && error.code === 'ENOENT';
    const message = absent
      ? `no skill registry at ${where}; create one there, or name it explicitly`
      : error.code === 'EISDIR'
        ? `${where} is a directory; name the registry, a JSON file, not a directory of skills`
        : error instanceof SyntaxError
          ? `${where}: invalid JSON (${error.message})`
          : `${where}: unreadable (${error.code ?? error.message})`;
    return refused(where, [finding({ code: absent ? 'registry-not-found' : 'registry-unreadable', subject: where, detail: message })]);
  }

  // Before anything reads a field: a registry that is not shaped like one has no skills
  // to count, so the loader returns none, and the caller's report has nothing to dereference.
  const shape = registryShapeErrors(registry);
  if (shape.length > 0) {
    const unsupported = versionError(registry);
    return refused(
      where,
      shape.map((message) =>
        finding({
          code: message === unsupported ? 'registry-version' : 'registry-shape',
          subject: where,
          detail: `${where}: ${message}`,
        }),
      ),
    );
  }

  const findings = [];
  const root = repositoryRoot(flags);
  findings.push(...lintRegistry(registry, knownTags(root)).findings);

  // The migration path for a byte-only registry: the old check still runs, but the
  // reader learns that a same-size body can satisfy a declaration whose whole identity
  // is a count (ADR-202). One warning for the file, not one per source.
  const declared = (registry.skills ?? []).flatMap((skill) => skill.sources ?? []);
  const byteOnly = declared.filter((source) => source.sha256 === undefined).length;
  if (byteOnly > 0) {
    findings.push(
      finding({
        code: 'sources-no-digest',
        severity: 'warning',
        subject: where,
        detail:
          `${byteOnly} of ${declared.length} declared sources carry no sha256; their identity is a byte count, so a same-size body can satisfy them; ` +
          `${CLI} graph lint --json lists the digest of each source it measured under sources.measured, to add to the registry as "sha256"`,
      }),
    );
  }

  const ws = await workspace(flags, { repoRoot: root });
  const unverified = (code, detail) => finding({ code, severity: 'warning', subject: ws.root ?? 'workspace', detail });

  if (ws.error) {
    // A config file that exists and does not parse is a real mistake, and it is the
    // author's to fix - so this one IS an error. An absent config is not.
    findings.push(finding({ code: 'workspace-config-invalid', subject: ws.detail, detail: `${ws.detail}: ${ws.error}` }));
  } else if (ws.root === null) {
    findings.push(
      unverified('workspace-unconfigured', `skill sources are not available: no workspace configured, so workspace-member byte counts were not verified`),
      unverified('workspace-unconfigured', workspaceRemedy()),
    );
  } else if (!existsSync(ws.root)) {
    // A workspace that was CONFIGURED but is not there is a different fact from one
    // that was never configured: the reader named a directory that has moved. Naming
    // it is useful; turning it into 38 ENOENT lines is not, and it is the same
    // mistake as above with an extra cause (ADR-014).
    findings.push(
      unverified('workspace-unusable', `workspace-member sources were not verified: the configured workspace ${ws.root} (from ${ws.detail}) does not exist`),
    );
  } else if (!holdsAnyRepo(registry, ws.root)) {
    // Exists, but holds none of the directories the registry names. Either the
    // reader pointed at the wrong directory or the repos are not cloned there. Both
    // are one fact with one remedy, and neither is 38 ENOENT lines.
    const named = [...new Set((registry.skills ?? []).flatMap((s) => (s.sources ?? []).map((x) => x.repo)).filter(Boolean))].sort();
    findings.push(
      unverified(
        'workspace-unusable',
        named.length === 0
          ? `workspace-member sources were not verified: the registry names no repository, so there is nothing to look for in ${ws.root} (from ${ws.detail})`
          : `workspace-member sources were not verified: ${ws.root} (from ${ws.detail}) contains none of the ` +
              `repositories the registry names (${named.slice(0, 4).join(', ')}${named.length > 4 ? ', …' : ''})`,
      ),
    );
  }

  // Disk verification is async: a registry that no longer matches the repos is worse than
  // one that is merely malformed, because it still resolves. It runs whatever the
  // workspace answered, because a body that ships with the package is measured from the
  // package root on every machine; coupling the two is how the packaged-body check went
  // silent in exactly the environment that needs it most (the pre-push gate runs in a
  // disposable worktree whose "workspace: .." points at a directory holding none of the
  // repositories the registry names).
  const disk = await lintSourcesOnDisk(registry, ws.error ? null : ws.root, {
    noWorkspace: ws.error ? 'the workspace could not be resolved (see the error above)' : undefined,
  });
  findings.push(...disk.findings);

  const sources = {
    declared: disk.measured.length + disk.unmeasured.length + disk.unreadable.length,
    measured: disk.measured,
    unmeasured: disk.unmeasured,
    unreadable: disk.unreadable,
  };
  const errors = detailsOf(findings, 'error');

  return {
    ok: errors.length === 0,
    registry,
    path: where,
    errors,
    warnings: detailsOf(findings, 'warning'),
    findings,
    verified: sources.declared > 0 && sources.measured.length === sources.declared,
    sources,
    workspace: { root: ws.root, source: ws.source, detail: ws.detail },
  };
}

/**
 * The ways to name a workspace that this command honours. `SIMT_DEV_WORKSPACE` is not one:
 * it only chooses among workspaces a manifest already declares, so offering it as a remedy
 * sent the reader to set a variable that changed nothing.
 */
function workspaceRemedy() {
  return `to measure the rest, name the workspace with --workspace <path>, a "workspace" entry in ${MANIFEST_FILE}, or a "workspace" entry in ${configPaths()[0]}`;
}

/** The sources of a registry that was never read: none declared, none measured. */
function noSources() {
  return { declared: 0, measured: [], unmeasured: [], unreadable: [] };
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
