import { AsyncLocalStorage } from 'node:async_hooks';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { LOCAL_DIR } from '../state.mjs';

export const SQLITE_FILE = join(LOCAL_DIR, 'index.sqlite');
export const SQLITE_FILE_LEGACY = '.simt/index.sqlite';
export const SCHEMA_V = '8';

// The writer waits 5 s for a busy database (ADR-115); readers use the same bound
// so transient builds do not fail immediately with INDEX_BUSY.
export const BUSY_TIMEOUT_MS = 5000;

const BUILD_META_KEYS = [
  'schema', 'tree', 'inputs', 'resolution', 'build', 'embed_basis',
  'fts_fields', 'lexical_terms', 'commit_fts', 'commit_graph', 'change_grammar',
  'translation_model', 'concept_map', 'fts_constructs', 'fts_expansion', 'hits_scores',
  'generated_regions_json',
];

export function indexFileFor(root, version) {
  const base = SQLITE_FILE;
  if (version === '' || version === SCHEMA_V) return join(root, base);
  const dot = base.lastIndexOf('.');
  return join(root, `${base.slice(0, dot)}.v${SCHEMA_V}${base.slice(dot)}`);
}

export function canonicalForWrite(version) {
  const at = Number(version);
  return Number.isInteger(at) && at <= Number(SCHEMA_V);
}

export function corruptIndexError(cause) {
  const corrupt = new Error('the index file is corrupt; run the index build to replace it');
  corrupt.code = 'INDEX_CORRUPT';
  corrupt.cause = cause;
  return corrupt;
}

export function asIndexError(error) {
  const code = error?.code ?? error?.errno;
  if (code === 'SQLITE_BUSY' || code === 5 || /database is locked/i.test(error?.message ?? '')) {
    const busy = new Error('another index run is writing; wait a moment and run again');
    busy.code = 'INDEX_BUSY';
    busy.cause = error;
    return busy;
  }
  if (/file is not a database|database disk image|malformed|corrupt/i.test(error?.message ?? '')) {
    return corruptIndexError(error);
  }
  return error;
}

function openRead(DatabaseSync, file, busyTimeout = BUSY_TIMEOUT_MS) {
  const db = new DatabaseSync(file);
  db.exec(`pragma busy_timeout = ${busyTimeout}`);
  return db;
}

export async function storedVersion(file, busyTimeout = BUSY_TIMEOUT_MS) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = openRead(DatabaseSync, file, busyTimeout);
  try {
    const user = Number(db.prepare('pragma user_version').get()?.user_version ?? 0);
    if (user > 0) return String(user);
    return db.prepare("select value from meta where key = 'schema'").get()?.value ?? '';
  } finally {
    db.close();
  }
}

const readScope = new AsyncLocalStorage();

/**
 * Wrap a database so a scoped reader can use it as it would its own connection: statements are
 * prepared once per scope, and the reader's own begin, commit, rollback and close leave the
 * scope's single transaction alone.
 */
function scopedHandle(db) {
  const statements = new Map();
  return {
    prepare(sql) {
      let statement = statements.get(sql);
      if (!statement) {
        statement = db.prepare(sql);
        statements.set(sql, statement);
      }
      return statement;
    },
    exec(sql) {
      if (!/^\s*(begin|commit|rollback)\s*;?\s*$/i.test(sql)) db.exec(sql);
    },
    close() {},
  };
}

/**
 * Run `fn` with every `openResolvedRead` of `root` inside it sharing one connection and one read
 * transaction. A query's channels each opened their own, which cost a connection apiece and let a
 * reindex landing mid-query show two channels two different builds. Outside a scope, or for any
 * other root, readers open their own connection as before.
 */
export async function withReadScope(root, fn) {
  if (readScope.getStore()) return fn();
  const { db, error } = await openResolvedRead(root);
  if (error || !db) return fn();
  try {
    db.exec('begin');
    return await readScope.run({ root, handle: scopedHandle(db) }, fn);
  } finally {
    try { db.exec('commit'); } catch { /* a failed begin has nothing to end */ }
    db.close();
  }
}

/**
 * Resolve and open the readable SQLite database in a single connection when the
 * canonical file belongs to this version or an older one, avoiding the double
 * open/close of checking user_version separately.
 */
export async function openResolvedRead(root, { busyTimeout = BUSY_TIMEOUT_MS } = {}) {
  const scope = readScope.getStore();
  if (scope?.root === root) return { db: scope.handle, error: null };
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return { db: null, error: null };
  }
  let file = join(root, SQLITE_FILE);
  try {
    await stat(file);
  } catch {
    file = join(root, SQLITE_FILE_LEGACY);
    try {
      await stat(file);
    } catch {
      return { db: null, error: null };
    }
  }
  let db;
  try {
    db = openRead(DatabaseSync, file, busyTimeout);
    const user = Number(db.prepare('pragma user_version').get()?.user_version ?? 0);
    const version = user > 0
      ? String(user)
      : (db.prepare("select value from meta where key = 'schema'").get()?.value ?? '');
    if (canonicalForWrite(version)) {
      return { db, error: null };
    }
    db.close();
    db = null;
    const sidecar = indexFileFor(root, version);
    try {
      await stat(sidecar);
    } catch {
      return { db: null, error: null };
    }
    db = openRead(DatabaseSync, sidecar, busyTimeout);
    return { db, error: null };
  } catch (error) {
    try { db?.close(); } catch { /* ignore close after failed probe */ }
    return { db: null, error: asIndexError(error) };
  }
}

export async function readSqliteRows(root, sql, params = [], { busyTimeout = BUSY_TIMEOUT_MS, legacySql } = {}) {
  const { db, error } = await openResolvedRead(root, { busyTimeout });
  if (error) return { rows: [], error };
  if (!db) return { rows: [], error: null };
  try {
    if (legacySql !== undefined) {
      db.exec('begin');
      const schema = Number(db.prepare('pragma user_version').get().user_version);
      if (schema < 6) {
        if (legacySql === null) return { rows: [], error: null };
        sql = legacySql;
      }
    }
    return { rows: db.prepare(sql).all(...params), error: null };
  } catch (error) {
    return { rows: [], error: asIndexError(error) };
  } finally {
    db.close();
  }
}

export async function readSchema(root) {
  const { rows } = await readSqliteRows(root, "select value from meta where key = 'schema'");
  return rows[0]?.value ?? '';
}

export async function readBuildMeta(root) {
  const placeholders = BUILD_META_KEYS.map(() => '?').join(', ');
  const { rows, error } = await readSqliteRows(
    root,
    `select key, value from meta where key in (${placeholders})`,
    BUILD_META_KEYS,
  );
  if (error) return { meta: {}, error };
  return { meta: Object.fromEntries(rows.map((row) => [row.key, row.value])), error: null };
}

export async function readSqliteBatch(root, queries = []) {
  const { db, error } = await openResolvedRead(root);
  if (error) return { results: null, error };
  if (!db) return { results: null, error: null };
  try {
    db.exec('begin');
    const results = queries.map(([sql, params = []]) => db.prepare(sql).all(...params));
    db.exec('commit');
    return { results, error: null };
  } catch (error) {
    try { db.exec('rollback'); } catch { /* a failed begin has nothing to undo */ }
    return { results: null, error: asIndexError(error) };
  } finally {
    db.close();
  }
}

export async function countSqlite(root) {
  const { rows } = await readSqliteRows(
    root,
    `select
      (select count(*) from nodes where kind = 'symbol') as symbols,
      (select count(*) from edges where coalesce(props, '') = '') as edges,
      (select count(*) from vectors) as embeddings`,
  );
  const row = rows[0] ?? {};
  return {
    symbols: Number(row.symbols ?? 0),
    edges: Number(row.edges ?? 0),
    embeddings: Number(row.embeddings ?? 0),
  };
}
