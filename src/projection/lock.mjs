// The lock records the two digests a frozen check compares (ADR-086).
//
// Input is everything the projection reads that a repository can change, plus the
// digest of what this package ships. Output is the region body. An output that moves
// while the input does not is a renderer that is not a function of its inputs, and
// that is the failure `--frozen` exists to catch. An input that moves is a stale
// lock: the projection changed because the repository did, and the lock was not
// rewritten.

import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { readLockedVariants } from '../kernel/variants.mjs';
import { CLI, LOCK_FILE } from '../name.mjs';
import { fingerprint } from '../resolve/fingerprint.mjs';
import { desiredRegion, provenanceDigest, LOCAL_PROFILE_DIR } from './rules.mjs';
import { readLockText } from './lock-file.mjs';
import { readManifest } from './manifest.mjs';

/** The lock's own format. Bumped only when a reader must interpret an old file
 *  differently; an absent field means 1, because every lock written before this
 *  field existed was written by the only format there has been. */
const LOCK_VERSION = 1;

/** Manifest keys that change what the region contains. Anything else in the file is
 *  the repository's own notes, and hashing it would make a comment fail the lock. */
const MANIFEST_KEYS = ['mode', 'budget', 'shared', 'surfaces', 'gates'];

/**
 * The lock this repository's projection should have.
 *
 * @param {string} root
 * @param {object} [flags] the same flags `sync` rendered with, so the output is the
 *   body that was written and not a body for a different set of surfaces
 * @param {object} [manifest] the manifest to digest, in place of the one on disk. A
 *   writer that is about to write a manifest (a fresh `init`) passes it here so the
 *   lock records the state the repo will have, not the state it has .
 */
export async function computeLock(root, flags = {}, manifest = undefined) {
  const variants =
    flags?.variants !== undefined ? flags.variants : await readLockedVariants(root);
  const desired = await desiredRegion(root, { ...flags, variants });
  const inputs = await inputDigest(root, variants, manifest, flags?.ctx);
  const outputs = createHash('sha256').update(desired.body).digest('hex');
  const hasVariants =
    variants && typeof variants === 'object' && Object.keys(variants).length > 0;
  return hasVariants ? { version: LOCK_VERSION, inputs, outputs, variants } : { version: LOCK_VERSION, inputs, outputs };
}

/** Read a lock, or null when the file is not there. A lock that cannot be used is an
 *  error the caller reports, not a missing lock: absence and damage are different
 *  repairs. A lock under the legacy name is a lock (ADR-110): it is read until the
 *  next write migrates it, and a permission failure on the new name is not an excuse
 *  to fall back to an older file.
 *
 *  Damage comes back as `error` with the `file` it is in and the `remedy` that clears
 *  it, because the repair depends on what broke: a directory or a file that will not
 *  open is removed so `sync` can write one, and a document that reads but is wrong is
 *  rewritten by `sync` itself (ADR-325). */
export async function readLock(root) {
  const damaged = (file, error, remedy = `run: ${CLI} sync --yes`) => ({ lock: null, error: `${file} ${error}`, file, remedy });
  let read;
  try {
    read = await readLockText(root);
  } catch (error) {
    const file = error.lockFile ?? LOCK_FILE;
    const isDirectory = error.code === 'EISDIR';
    return damaged(
      file,
      isDirectory ? 'is a directory, not a file' : `cannot be read (${error.code ?? error.message})`,
      `run: rm ${isDirectory ? '-r' : '-f'} ${file} && ${CLI} sync --yes`,
    );
  }
  const { text, name: file } = read;
  if (text === null) return { lock: null, error: null };
  let lock;
  try {
    lock = JSON.parse(text);
  } catch (error) {
    return damaged(file, `is not valid JSON: ${error.message.replace(/\s+/g, ' ')}`);
  }
  if (lock === null || typeof lock !== 'object' || Array.isArray(lock)) {
    const found = lock === null ? 'null' : Array.isArray(lock) ? 'an array' : `a ${typeof lock}`;
    return damaged(file, `must hold a JSON object, found ${found}`);
  }
  // Absent means 1. A version above this build's is a lock it cannot judge, and reading
  // it anyway would report drift for a format change.
  if (lock.version !== undefined && (!Number.isInteger(lock.version) || lock.version < 1)) {
    return damaged(file, 'version must be an integer of at least 1');
  }
  if (lock.version > LOCK_VERSION) {
    return damaged(file, `is version ${lock.version}, and this build reads up to version ${LOCK_VERSION}`);
  }
  if (typeof lock.inputs !== 'string' || typeof lock.outputs !== 'string') {
    return damaged(file, 'must be an object with inputs and outputs');
  }
  if (
    lock.variants !== undefined &&
    (typeof lock.variants !== 'object' || lock.variants === null || Array.isArray(lock.variants))
  ) {
    return damaged(file, 'variants must be an object');
  }
  return { lock, error: null };
}

async function inputDigest(root, variants = {}, manifest = undefined, ctx = null) {
  const hash = createHash('sha256');
  hash.update(`provenance:${await provenanceDigest()}\n`);
  const { stack, facts } = await fingerprint(root, { ctx });
  hash.update(`signals:${JSON.stringify({ stack, facts })}\n`);
  const owned = {};
  if (manifest === undefined) manifest = (await readManifest(root)).manifest;
  if (manifest && typeof manifest === 'object') {
    for (const key of MANIFEST_KEYS) {
      if (manifest[key] !== undefined) owned[key] = manifest[key];
    }
  }
  hash.update(`manifest:${JSON.stringify(owned)}\n`);
  let names = [];
  try {
    names = (await readdir(join(root, LOCAL_PROFILE_DIR))).filter((n) => n.endsWith('.md')).sort();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  for (const name of names) {
    const bytes = await readFile(join(root, LOCAL_PROFILE_DIR, name));
    hash.update(`profile:${name}:${bytes.length}:`);
    hash.update(bytes);
  }
  try {
    const raw = await readFile(join(root, 'package.json'), 'utf8');
    const scripts = JSON.parse(raw).scripts ?? {};
    hash.update(`scripts:${JSON.stringify(scripts)}\n`);
  } catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  const variantKeys =
    variants && typeof variants === 'object' ? Object.keys(variants).sort() : [];
  if (variantKeys.length > 0) {
    const winners = {};
    for (const key of variantKeys) {
      const entry = variants[key];
      winners[key] =
        typeof entry === 'string' ? entry : (entry?.winner ?? entry?.variant ?? null);
    }
    hash.update(`variants:${JSON.stringify(winners)}\n`);
  }
  return hash.digest('hex');
}
