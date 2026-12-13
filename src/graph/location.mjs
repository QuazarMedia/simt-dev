// Where a registry is, and the one resolved context a command answers from.
//
// Three directories decide what a lint can say about the bodies a registry names: the
// repository the reader is in, the registry that repository (or the package, or a workspace
// member) selects, and the workspace that holds the sibling repositories. They used to be
// worked out where each was first needed, so a command that asked about the registry and then
// about the specification resolved the workspace twice and could, in principle, have asked
// two different questions. `resolveContext` answers all three once, and everything after it
// reads the answer.

import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import { detailsOf, finding } from '../report.mjs';
import { implicitRoot } from '../repo-root.mjs';
import { memoisedWorkspace, PACKAGE_ROOT } from '../workspace.mjs';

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
function repoRegistryPath(root) {
  return join(root, '.simt', 'skills.graph.json');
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
export function repositoryRoot(flags) {
  return flags?.root ? resolve(process.cwd(), String(flags.root)) : implicitRoot();
}

/**
 * The workspace for these inputs, answered once for the inputs that decide it
 * (`memoisedWorkspace`). `repoRoot` defaults to the repository the flags name.
 */
export async function workspace(flags = {}, { repoRoot = repositoryRoot(flags) } = {}) {
  return memoisedWorkspace(flags, { repoRoot });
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
 * `known` is a workspace the caller already resolved, so the answer is not worked out twice;
 * without it the workspace is resolved only when the first two tiers find nothing, which is
 * what keeps a caller that only wants the path from paying for it.
 *
 * @returns {Promise<{where: string|null, errors: string[], findings: object[],
 *   workspace: {root: string|null, source: string, detail: string}|null}>}
 */
async function defaultRegistry(flags, { root = repositoryRoot(flags), known = null } = {}) {
  const local = repoRegistryPath(root);
  if (existsSync(local)) return { where: local, errors: [], findings: [], workspace: null };
  const own = defaultRegistryPath();
  if (existsSync(own)) return { where: own, errors: [], findings: [], workspace: null };

  const ws = known ?? (await workspace(flags, { repoRoot: root }));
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
 * The registry a reader named, in the order the help documents: the positional path, then
 * `--registry`, then `SIMT_REGISTRY`, then the older `SIMT_DEV_REGISTRY`. Null names none.
 */
export function namedRegistry(path, flags) {
  return path ?? flags?.registry ?? process.env.SIMT_REGISTRY ?? process.env.SIMT_DEV_REGISTRY ?? null;
}

/**
 * The repository, the registry and the workspace this command answers from, worked out once.
 *
 * `registry` is `{where, findings, workspace}`: the file to read and, when none was found,
 * why. An explicitly named path wins over the default tiers (ADR-061), and a path that is
 * missing is a different fact from a registry that is absent, so a named one is returned as
 * named and the read that follows reports it.
 *
 * @param {object} [flags]
 * @param {{path?: string|null}} [options] the positional registry argument, when the command takes one
 */
export async function resolveContext(flags = {}, { path = null } = {}) {
  const root = repositoryRoot(flags);
  const resolved = await workspace(flags, { repoRoot: root });
  const explicit = namedRegistry(path, flags);
  const registry =
    explicit === null
      ? await defaultRegistry(flags, { root, known: resolved })
      : { where: explicit, errors: [], findings: [], workspace: null };
  return { root, registry, workspace: resolved, explicit: explicit !== null };
}
