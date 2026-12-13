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

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { CLI, MANIFEST_FILE } from '../name.mjs';
import { knownTags } from '../resolve/fingerprint.mjs';
import { detailsOf, finding } from '../report.mjs';
import { configPaths } from '../workspace.mjs';
import { resolveContext } from './location.mjs';
import { registryShapeErrors, versionError } from './shape.mjs';
import { lintRegistry } from './rules.mjs';
import { lintSourcesOnDisk, pinResolvers } from './sources.mjs';

// Re-exported because they were this module's, and `package.json` exports it by that name.
export { digestOfFiles, measureSkill } from './sources.mjs';
export { registryLocation, registryMembers, workspace } from './location.mjs';
export { lintRegistry };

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
 * `context` is what `resolveContext` answered; a command that also reads the workspace or the
 * repository root passes the one it resolved, so the run asks those questions once.
 *
 * @returns {Promise<{ok: boolean, registry: object|null, errors: string[], warnings: string[],
 *                    findings: object[], verified: boolean,
 *                    workspace: {root: string|null, source: string, detail: string},
 *                    sources: {declared: number, measured: object[], unmeasured: object[], unreadable: object[]}}>}
 */
export async function loadRegistry(path = null, flags = {}, { context = null } = {}) {
  // An explicitly named path wins over the default (ADR-061). When none is given, the
  // context looks in the repository, the package root and then the workspace's members;
  // what it reports is a fact about ABSENCE - no registry here, or more than one and the
  // reader must pick. A named path that is missing is a different fact: the reader pointed
  // at a file that is not there, and it names that path.
  //
  // Resolution order for the registry itself: positional path,
  // then `--registry`, then `SIMT_REGISTRY`, then the default tiers above.
  const resolved = context ?? (await resolveContext(flags, { path }));
  const where = resolved.registry.where;
  if (resolved.registry.findings.length > 0) return refused(where, resolved.registry.findings, resolved.registry.workspace);

  let registry;
  try {
    registry = JSON.parse(await readFile(where, 'utf8'));
  } catch (error) {
    const absent = !resolved.explicit && error.code === 'ENOENT';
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
  findings.push(...lintRegistry(registry, knownTags(resolved.root)).findings);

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

  const ws = resolved.workspace;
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
  const disk = await lintSourcesOnDisk(registry, pinResolvers(resolved));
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
