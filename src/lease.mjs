// File leases: one path, one session, for the length of a TTL
//
// The data is deliberately dumb: one JSON file beside the index, absolute expiry
// timestamps, no lock. Sessions claim paths with `simt lease <paths>` and the
// pre-edit hook reads the same file to refuse an edit from anyone who is not the
// holder. Two writers racing loses one write rather than corrupting the file, and a
// lost write is a claim the next run re-makes — anything stronger would be a
// coordination system built around a file that a TTL already cleans up.
//
// What is NOT tolerated is an unreadable file: `readLeases` reports that as an error
// rather than answering "no leases", because a claim file that stopped parsing is the
// one state in which silently forgetting every holder would hand a routing-around
// path to the session that broke it. Which way that fails is the caller's decision —
// the hook refuses edits, the command refuses to write (ADR-101 rulings 4).

import { existsSync, realpathSync } from 'node:fs';
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { localRel } from './state.mjs';

/** Where the claims live, in every repository: beside the index and the ledger. */
export const LEASE_FILE = localRel('leases.json');
const LEASE_FILE_LEGACY = '.simt/leases.json';

/** The schema the file is written with; a reader that does not know it refuses. */
const LEASE_SCHEMA = 2;

/**
 * How long a claim lives when the caller does not say.
 *
 * An hour: longer than one focused task step, short enough that a session which
 * crashed mid-edit does not hold a path for the rest of the day.
 */
export const DEFAULT_TTL_SECONDS = 3600;

/**
 * A v1 record in the v2 shape.
 *
 * v1 stored `{path, session, harness, expiresAt}`; v2 stores a resource, a holder, a
 * fencing token and an acquisition time . The reader accepts both because a claim
 * file written by the previous release is still a claim the hook must honour, and
 * refusing it would silently un-lease every held path on upgrade.
 */
export function toV2(entry) {
  if (entry !== null && typeof entry === 'object' && entry.resource !== undefined && entry.holder !== undefined) {
    return entry;
  }
  // `...entry` keeps the fields a caller put on its own claim - a slice claim carries
  // `kind: 'slice'` and the slice id - which the schema does not name but must not drop.
  return {
    ...entry,
    resource: { kind: 'path', id: entry.path },
    holder: { session: entry.session, harness: entry.harness ?? null },
    fence: Number.isInteger(entry.fence) ? entry.fence : 1,
    acquiredAt: typeof entry.acquiredAt === 'number' ? entry.acquiredAt : null,
    expiresAt: entry.expiresAt,
  };
}

/**
 * The v2 record flattened into the fields every reader of this tool already uses.
 *
 * Keeping `path`, `session`, `harness` and `expiresAt` on the in-memory entry is not
 * backwards compatibility theatre: the hook, the command and four call sites compare
 * those fields, and rewriting all of them to reach through `resource.id` would be a
 * second change riding on a schema change.
 */
export function flattenLease(entry) {
  const v2 = toV2(entry);
  return {
    ...v2,
    path: v2.resource.id,
    session: v2.holder.session,
    harness: v2.holder.harness ?? null,
    expiresAt: v2.expiresAt,
  };
}

/** A record that is worth honouring, or null. A bad expiry would hold a path forever. */
function normaliseLease(entry) {
  if (entry === null || typeof entry !== 'object') return null;
  const v2 = entry.resource !== undefined ? entry : toV2(entry);
  const id = v2?.resource?.id;
  const session = v2?.holder?.session;
  if (typeof id !== 'string' || typeof session !== 'string' || !Number.isFinite(v2.expiresAt)) return null;
  if (v2.resource.kind !== 'path' && v2.resource.kind !== 'dir') return null;
  return flattenLease(v2);
}

/**
 * Whether a claim covers a repository-relative path.
 *
 * A `dir` claim covers everything under it, which is what makes "this session owns
 * `src/index/`" one claim instead of forty . The prefix test includes the separator
 * so `src/index` does not cover `src/indexer`.
 */
export function leaseCovers(lease, rel) {
  const resource = toV2(lease).resource;
  if (resource.kind === 'dir') return rel === resource.id || rel.startsWith(`${resource.id}/`);
  return rel === resource.id;
}

/**
 * The store the lease commands read and write through.
 *
 * A file today; a remote store and a server clock later . Everything above this line
 * is a function of the records, not of the file, so the second implementation changes
 * where `read` and `write` point and nothing else.
 */
export function fileLeaseStore(root) {
  return {
    root,
    read: () => readLeases(root),
    write: (leases) => writeLeases(root, leases),
    withLock: (fn) => withLeaseLock(root, fn),
  };
}

/**
 * The one spelling a path has for lease matching: repository-relative, symlinks
 * resolved, case-folded when the repository's git compares case-insensitively, or
 * null when the path is not inside the repository at all.
 *
 * A payload that reaches a file through a symlinked directory spells it one way,
 * the claim recorded for the file spells it the other, and on a case-insensitive
 * volume the two spellings that differ in case are the same file
 *. Both sides of a comparison go through this, so a claim and an edit meet
 * in the same spelling whatever road each one took to get there.
 *
 * The real path of the deepest existing ancestor is joined with the remainder,
 * because `realpath` on a file that does not exist yet — the normal state of a
 * write payload — would refuse. The root itself leases nothing — there is no
 * edit that "is" the repository — so it answers null like a path that escapes it.
 */
export function canonicalLeasePath(root, input, { ignoreCase = false } = {}) {
  const base = resolve(root, String(input ?? ''));
  let anchor = base;
  while (anchor !== resolve(anchor, '..')) {
    if (existsSync(anchor)) break;
    anchor = dirname(anchor);
  }
  let realAnchor;
  try {
    realAnchor = realpathSync(anchor);
  } catch {
    realAnchor = anchor;
  }
  const rest = relative(anchor, base);
  const abs = rest === '' ? realAnchor : join(realAnchor, rest);
  let realRoot;
  try {
    realRoot = realpathSync(resolve(root));
  } catch {
    realRoot = resolve(root);
  }
  const rel = relative(realRoot, abs);
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`)) return null;
  const slashed = rel.split(sep).join('/');
  return ignoreCase ? slashed.toLowerCase() : slashed;
}

const leaseReadCache = new Map();

async function fileSig(filePath) {
  try {
    const st = await stat(filePath);
    return `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return 'missing';
    return `err:${error.code ?? error.message}`;
  }
}

/**
 * Read the claims.
 *
 * Missing is `{ leases: [] }` — a repository that never leased anything is the
 * default state, not a failure. Everything else (permissions, a half-written file, a
 * hand edit that no longer parses) comes back as `error` with no leases, and the
 * caller decides which way that fails. `file` names the one that failed, which is the legacy
 * file when that is the damaged one: `path` is always the current file, so a remedy built
 * from it would send the reader to repair a file that reads fine.
 *
 * @returns {Promise<{path: string, leases: object[], error: string|null, file?: string}>}
 */
export async function readLeases(root) {
  const path = join(root, LEASE_FILE);
  const legacyPath = join(root, LEASE_FILE_LEGACY);
  const cacheKey = resolve(root);
  const sig = `${await fileSig(path)}|${await fileSig(legacyPath)}`;
  const cached = leaseReadCache.get(cacheKey);
  if (cached && cached.sig === sig) {
    return cached.result;
  }

  const candidates = [
    { name: LEASE_FILE, path },
    { name: LEASE_FILE_LEGACY, path: legacyPath },
  ];
  const documents = [];

  for (const candidate of candidates) {
    let text;
    try {
      text = await readFile(candidate.path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') continue;
      return { path, leases: [], error: `${candidate.name} could not be read (${error.message})`, file: candidate.name };
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return { path, leases: [], error: `${candidate.name} is not valid JSON (${error.message})`, file: candidate.name };
    }
    if (parsed === null || typeof parsed !== 'object' || !Array.isArray(parsed.leases)) {
      return { path, leases: [], error: `${candidate.name} is not a lease document (no leases array)`, file: candidate.name };
    }
    // A malformed entry is dropped rather than trusted: an expiry that is not a number
    // would otherwise live forever, which is the opposite of what a TTL promises.
    documents.push(parsed.leases.map(normaliseLease).filter((lease) => lease !== null));
  }

  // A new claim file must not hide an old one. The two paths can both exist between the
  // state-directory move and the next write, and a claim in the old file is still a claim
  // the hook has to enforce. The current file wins a duplicate because it is the one a
  // write has just replaced; a new session or resource is kept from either file.
  const seen = new Set();
  const leases = [];
  for (const entries of documents) {
    for (const lease of entries) {
      const key = `${lease.resource.kind}\0${lease.resource.id}\0${lease.holder.session}`;
      if (seen.has(key)) continue;
      seen.add(key);
      leases.push(lease);
    }
  }
  const result = { path, leases, error: null };
  leaseReadCache.set(cacheKey, { sig, result });
  return result;
}

/**
 * The claims still live at `now`, sorted by path so two reads of the same file
 * answer in the same order.
 *
 * Expiry is evaluated by the reader, never swept: the hook that decides an edit is
 * the moment a TTL has to be honoured, and a sweeper would be a second process whose
 * absence would otherwise change nothing.
 */
export function activeLeases({ leases } = { leases: [] }, now = Date.now()) {
  return leases.filter((l) => l.expiresAt > now).sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Replace the claim file wholesale, sorted by path for deterministic bytes.
 *
 * Not journaled for `undo`: the file is local coordination state like the check
 * cache, and restoring yesterday's holders would undo claims other sessions are
 * relying on right now.
 */
export async function writeLeases(root, leases) {
  leaseReadCache.delete(resolve(root));
  const path = join(root, LEASE_FILE);
  // v2 on disk: a resource, a holder and a fence, sorted by resource id so two writes of
  // the same claims produce the same bytes .
  const records = leases
    .map(toV2)
    .map((l) => ({
      // Additive, not a rename: the pre-edit hook, the slice claim and the tests read
      // `path` and `session` straight off the file, and a v2 writer that stopped writing
      // them would break every one of those readers at once.
      ...l,
      resource: l.resource,
      holder: { session: l.holder.session, harness: l.holder.harness ?? null },
      fence: l.fence,
      acquiredAt: l.acquiredAt,
      expiresAt: l.expiresAt,
    }))
    .sort((a, b) => a.resource.id.localeCompare(b.resource.id));
  const body = `${JSON.stringify({ schemaVersion: LEASE_SCHEMA, leases: records }, null, 2)}\n`;
  await mkdir(dirname(path), { recursive: true });
  // Atomic against a concurrent writer and a concurrent reader: a half-written
  // claim file fails closed for every edit.
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, body, 'utf8');
  await rename(tmp, path);
  // The write is the migration. Every caller of this function hands over the whole set
  // it read, so once the new file is in place the old one is a shadow that would
  // otherwise resurrect a released claim on the next read. Removing it after the rename
  // is what makes a crash idempotent: a surviving legacy file is merged on the next read
  // and retired by the next successful write.
  try {
    await unlink(join(root, LEASE_FILE_LEGACY));
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  return path;
}

/** A lock is stale when its holder died holding it, not when it is merely slow. */
const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 10_000;

/**
 * Run `fn` with the claim file held: an `O_EXCL` lockfile (stale ones reaped),
 * the read-modify-write re-done inside, the lock released afterwards.
 *
 * Twelve concurrent claims stored seven before this: every claimant read the
 * same file, each wrote back only what it had seen. Re-reading under the lock
 * closes that race.
 */
export async function withLeaseLock(root, fn) {
  const lockPath = join(root, `${LEASE_FILE}.lock`);
  await mkdir(dirname(lockPath), { recursive: true });
  const deadline = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = await open(lockPath, 'wx');
      await fd.close();
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const st = await stat(lockPath);
        stale = Date.now() - st.mtimeMs > LOCK_STALE_MS;
      } catch {
        stale = true;
      }
      if (stale) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`could not take the lease lock; remove ${lockPath} if no lease run is active`);
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}
