// The repo-local fine-tuned model store and its declarative registry (plan 0018 FT04).
//
// 0017 landed an imported bundle under `packages/embed/models/` — a checkout artefact,
// which dies with the checkout and exists in no repository that installed the package.
// The durable home is the consuming repository's own local state: bundles land under
// `.simt/local/models/<name>/`, and the repository's manifest declares which name serves
// which bytes. The declaration is the committable half; the bundle is gitignored, so a
// clone reproduces the store by re-importing the bundle it records (`finetune import`
// refuses a bundle whose digest differs from the declaration).
//
// This extends ADR-292's bundled-model channel rather than replacing it: a name resolves
// through the repository's declaration first, then the adapter's bundled registry, and a
// name neither carries is refused by name. Resolution never substitutes: an entry whose
// directory is gone is reported absent with the command that restores it.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

import { CLI, MANIFEST_FILE, STATE_DIR } from '../name.mjs';
import { readManifest, writeManifest } from '../projection/manifest.mjs';

/** The manifest key the declaration lives under. */
export const MODELS_KEY = 'models';

/** Where imported bundles land when the declaration names nothing: local state, one
 *  store per repository, covered by the same `.simt/local/` gitignore entry the trainer
 *  environment uses. */
export const DEFAULT_MODEL_STORE = join(STATE_DIR, 'local', 'models');

/** A name that is safe to use as a directory and readable in a remedy. Upper case is
 *  allowed because the registry is a map, not a path convention; the store directory is
 *  created from the name verbatim. */
export const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;

/**
 * The declared model entries of a manifest, filtered to the usable ones.
 *
 * A hand-edited entry with no path is not a declaration of anything: dropping it here
 * keeps `check` (which names the problem) the only reporter of a broken file, rather
 * than every reader inventing a second answer for the same bytes.
 *
 * @param {object|null} manifest
 * @returns {Record<string, {path: string, bundleSha256?: string, dimensions?: number, sequenceLength?: number, artefacts?: object[]}>}
 */
export function declaredModels(manifest) {
  const block = manifest?.[MODELS_KEY];
  if (block === null || typeof block !== 'object' || Array.isArray(block)) return {};
  const out = {};
  for (const [name, entry] of Object.entries(block)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.path !== 'string' || entry.path === '') continue;
    out[name] = { ...entry };
  }
  return out;
}

/**
 * The one digest a model's declaration records: every inference artefact's path, bytes
 * and hash, sorted, so two imports of the same bundle agree and a re-import can prove it
 * restored the bytes the declaration names.
 *
 * @param {Array<{path: string, bytes: number, sha256: string}>} artifacts
 * @returns {string} hex sha256
 */
export function bundleSha256(artifacts) {
  const rows = [...(artifacts ?? [])]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((art) => `${art.path}\u0000${art.bytes}\u0000${art.sha256}`);
  return createHash('sha256').update(rows.join('\n')).digest('hex');
}

/**
 * Whether a resolved path is inside the repository. The declaration stores a relative
 * path; a hand-edited absolute one (or a `..` that walks out) is refused rather than
 * served, because a model directory outside the repository is not this repository's
 * declaration to make.
 *
 * @param {string} root
 * @param {string} dir
 * @returns {boolean}
 */
export function insideRepository(root, dir) {
  const rel = relative(resolve(root), resolve(dir));
  return rel !== '' && !rel.startsWith('..') && !rel.startsWith('/');
}

/**
 * Read the repository's model declaration.
 *
 * @param {string} root
 * @returns {Promise<{models: Record<string, object>, declared: boolean, error: string|null}>}
 */
export async function readModelRegistry(root) {
  const { manifest, exists, error } = await readManifest(root);
  if (!exists) return { models: {}, declared: false, error: null };
  if (error !== null || manifest === null) return { models: {}, declared: false, error };
  return { models: declaredModels(manifest), declared: true, error: null };
}

/**
 * Resolve one name through the repository's declaration.
 *
 * Three answers, because the remedies differ: `none` means the declaration does not
 * carry the name (the caller falls through to the adapter's bundled registry), `local`
 * means it does and the directory is there, and `absent` means the name is declared but
 * its bytes are gone — reported by name, never answered with another model's vectors.
 *
 * @param {string} root
 * @param {string} name
 * @returns {Promise<{kind: 'none'|'local'|'absent', name: string, dir?: string, entry?: object, sha256?: string|null, error?: string}>}
 */
export async function resolveDeclaredModel(root, name) {
  const registry = await readModelRegistry(root);
  const entry = registry.models[name];
  if (entry === undefined) return { kind: 'none', name };
  const dir = resolve(root, entry.path);
  if (!insideRepository(root, dir)) {
    return {
      kind: 'absent',
      name,
      sha256: entry.bundleSha256 ?? null,
      error: `the model "${name}" is declared in ${MANIFEST_FILE} at ${entry.path}, which resolves outside this repository; fix the declaration, or re-import it: ${CLI} finetune import --name ${name} --yes`,
    };
  }
  if (!existsSync(dir)) {
    return {
      kind: 'absent',
      name,
      entry,
      sha256: entry.bundleSha256 ?? null,
      error: `the model "${name}" is declared in ${MANIFEST_FILE} but absent from ${entry.path}; re-import it: ${CLI} finetune import --name ${name} --yes`,
    };
  }
  return { kind: 'local', name, dir, entry, sha256: entry.bundleSha256 ?? null };
}

/**
 * Add or replace one name's declaration in the manifest.
 *
 * Written only after the bundle's bytes are in place and verified, so a declaration
 * never names a directory that is not there. An existing entry for the same name is
 * replaced only by an import that proved the same digest; the caller enforces that.
 *
 * @param {string} root
 * @param {{name: string, entry: object}} declaration
 * @returns {Promise<{ok: true, path: string} | {ok: false, error: string, remedy: string}>}
 */
export async function declareModel(root, { name, entry }) {
  const { manifest, exists, error } = await readManifest(root);
  if (!exists) {
    return {
      ok: false,
      error: `no ${MANIFEST_FILE} in ${root} to declare the model in`,
      remedy: `adopt the repository first: ${CLI} init --yes`,
    };
  }
  if (error !== null || manifest === null) {
    return {
      ok: false,
      error: `${MANIFEST_FILE} is ${error ?? 'unreadable'}`,
      remedy: `fix ${MANIFEST_FILE}, then re-run: ${CLI} finetune import --yes`,
    };
  }
  const next = {
    ...manifest,
    [MODELS_KEY]: { ...declaredModels(manifest), [name]: entry },
  };
  await writeManifest(root, next);
  return { ok: true, path: MANIFEST_FILE };
}
