// The on-disk form of the index (ADR-089, ADR-090, ADR-135).
//
// sqlite, with FTS5, on the Node floor that carries both. This file is the
// format; store.mjs is the walk that fills it. They are split because the walk
// and the format together crossed the review trigger.

import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { LOCAL_DIR } from '../state.mjs';
import { foldIdentifierText } from '../text/identifiers.mjs';
import { cmp } from '../util/sort.mjs';
import { writeCochange } from './cochange.mjs';
import { CHANGE_GRAMMAR_DDL } from './change-grammar.mjs';
import { COMMIT_FTS_DDL } from './commit-ir.mjs';
import {
  buildCommitCsr, COMMIT_GRAPH_DDL, encodeCommitCsrBuffer, writeCommitCsr,
} from './commit-walk.mjs';
import {
  buildHyperGraphFromDb, encodeHyperCsrBuffer, writeHyperCsr,
} from './hyper-walk.mjs';
import {
  buildCodeLsaFromDb, encodeCodeLsaBuffer, writeCodeLsa,
} from './code-lsa.mjs';
import { DOC_EXPANSION_STATE_DDL, syncDocExpansionInDb } from './doc-expansion.mjs';
import { syncLearningFromDb } from './ranker.mjs';
import { TRANSLATION_MODEL_DDL } from './translation.mjs';
import {
  CONCEPT_MAP_DDL, CONCEPT_SOURCES_DDL, rebuildConceptMapTable, writeConceptSources,
} from './concept-map.mjs';
import { writeCitations } from './commit-citations.mjs';
import { DECISION_SCHEMA } from './decision-store.mjs';
import { ensureGovernanceSchema, writeGovernance } from './governance-persist.mjs';
import { persistFileHits } from './hits.mjs';
import { BINDING_VERSION } from './bind.mjs';
import { BM25F_FIELDS } from './bm25f.mjs';
import { lexicalWriter } from './lexical-store.mjs';
import { persistSymbolGraph } from './symbol-persist.mjs';
import { buildCsrBufferFromDb, writeCsrBuffer } from './csr-snapshot.mjs';
import { flushBmwSync, prepareBmwSyncFromDb } from './bmw-index.mjs';

export const SQLITE_FILE = join(LOCAL_DIR, 'index.sqlite');
const SQLITE_FILE_LEGACY = '.simt/index.sqlite';
export const SCHEMA_V = '8';

// The writer has waited 5 s for a busy database since ADR-115; a reader that
// returned immediately turned a transient build into INDEX_BUSY for a caller that
// cannot retry. The same bound here lets the read wait, then name the contention.
const BUSY_TIMEOUT_MS = 5000;

function openRead(DatabaseSync, file, busyTimeout = BUSY_TIMEOUT_MS) {
  const db = new DatabaseSync(file);
  db.exec(`pragma busy_timeout = ${busyTimeout}`);
  return db;
}

const FTS_TOKENIZER = 'tokenize = "unicode61 remove_diacritics 2"';
const FTS_V5_SCHEMA = `create virtual table if not exists fts using fts5(body, node_id UNINDEXED, kind UNINDEXED, ${FTS_TOKENIZER})`;
// The v5 ranking used its JavaScript body scorer. Keep its input and section
// order without maintaining a second inverted index while v2 is evaluated.
const FTS_LEGACY_SCHEMA = `create table if not exists fts_legacy(body text, node_id integer, kind text);
  create index if not exists idx_fts_legacy_node on fts_legacy(node_id)`;
export const FTS_SCHEMA = `create virtual table if not exists fts using fts5(
  ${BM25F_FIELDS.join(', ')}, node_id UNINDEXED, kind UNINDEXED, ${FTS_TOKENIZER}
)`;
export const FTS_TRI_SCHEMA = 'create virtual table if not exists fts_tri using fts5(kind UNINDEXED, ref UNINDEXED, body, tokenize = "trigram")';

// The v4 `fts` shape. The 3 -> 4 step recreates the table with THIS shape so a
// v3 database emerges looking exactly like a genuine v4 one - the 4 -> 5 step
// then copies its `ref` column, which the v5 shape no longer has.
const FTS_V4_SCHEMA = 'create virtual table fts using fts5(kind UNINDEXED, ref UNINDEXED, body, tokenize = "unicode61 remove_diacritics 2")';

// A database written by a *newer* simt is never opened for write, and never
// read blind: the mismatched canonical file stays with its
// owner, and this version reads and writes a sidecar named after itself, so
// two pinned versions stop rewriting one file past each other (the ADR-059
// flip-flop). An *older* database is read and written in place, and the
// migration brings it current.
export function indexFileFor(root, version) {
  const base = SQLITE_FILE;
  if (version === '' || version === SCHEMA_V) return join(root, base);
  const dot = base.lastIndexOf('.');
  return join(root, `${base.slice(0, dot)}.v${SCHEMA_V}${base.slice(dot)}`);
}

// The canonical file is opened for write when the stored version is this one
// or older - the ordered migration upgrades the older one in place. A newer
// version owns its file, and opening it here would demote the stamp.
function canonicalForWrite(version) {
  const at = Number(version);
  return Number.isInteger(at) && at <= Number(SCHEMA_V);
}

// Ordered schema migrations: each step upgrades a database written at `from`
// to `to`, applied in list order. A database at a version past the last step
// is not opened for write at all (indexFileFor routes it to a sidecar).
const MIGRATIONS = [
  {
    from: 3,
    to: 4,
    apply: (db) => {
      db.exec('drop table if exists fts');
      db.exec(FTS_V4_SCHEMA);
      db.exec('drop table if exists fts_tri');
      db.exec(FTS_TRI_SCHEMA);
    },
  },
  // v4 is per-kind tables (files/symbols/edges/embeddings); v5 is the entity
  // layout (sources/nodes/edges/vectors) with the read shapes restored as SQL
  // in the store. `edges` and `fts` are built under `_v5` names and swapped in
  // after the copy, because the v4 tables of those names still hold data.
  // fts_tri keeps its (kind, ref, body) shape - the CJK trigram path is
  // untouched .
  {
    from: 4,
    to: 5,
    apply: (db) => {
      db.exec(TABLES);
      db.exec(EDGES_DDL.replaceAll('edges(', 'edges_v5('));
      db.exec(FTS_V5_SCHEMA.replace('exists fts ', 'exists fts_v5 '));
      db.exec(`insert into sources(kind, path, revision, lang, bytes, status, props)
        select 'blob', path, blob, lang, bytes, 'indexed', json_object('pkg', coalesce(pkg, '')) from files`);
      db.exec(`insert into nodes(key, kind, source_id)
        select 'file:' || path, 'file', id from sources where kind = 'blob'`);
      db.exec(`insert into nodes(key, kind, source_id, name, line, props)
        select 'sym:' || s.path || '#' || s.name || '@' || coalesce(s.line, 0), 'symbol', src.id,
               s.name, s.line, json_object('kind', coalesce(s.kind, 'symbol'), 'sig', coalesce(s.sig, ''), 'exported', coalesce(s.exported, 0))
        from symbols s join sources src on src.kind = 'blob' and src.path = s.path`);
      db.exec(`insert into edges_v5(src_id, kind, dst_key, dst_id, weight, owner_source_id, trust)
        select sn.id, e.kind, e.dst, dn.id, e.weight, src.id, 'observed'
        from edges e
        join sources src on src.kind = 'blob' and src.path = e.src
        join nodes sn on sn.source_id = src.id and sn.kind = 'file'
        left join sources dst on dst.kind = 'blob' and dst.path = e.dst
        left join nodes dn on dn.source_id = dst.id and dn.kind = 'file'`);
      db.exec(`insert into vectors(node_id, model, dims, vec)
        select n.id, em.model, em.dims, em.vec
        from embeddings em
        join sources s on s.kind = 'blob' and s.path = em.path
        join nodes n on n.source_id = s.id and n.kind = 'file'`);
      db.exec(`insert into fts_v5(body, node_id, kind)
        select f.body, n.id, f.kind
        from fts f
        join sources s on s.kind = 'blob' and s.path = f.ref
        join nodes n on n.source_id = s.id and n.kind = 'file'`);
      db.exec('drop table files');
      db.exec('drop table symbols');
      db.exec('drop table embeddings');
      db.exec('drop table edges');
      db.exec('drop table fts');
      db.exec('alter table edges_v5 rename to edges');
      db.exec('alter table fts_v5 rename to fts');
    },
  },
  {
    from: 5,
    to: 6,
    apply: (db) => {
      db.exec(FTS_LEGACY_SCHEMA);
      db.exec('insert into fts_legacy(body, node_id, kind) select body, node_id, kind from fts order by rowid');
      db.exec('drop table fts');
      db.exec(FTS_SCHEMA);
    },
  },
  {
    from: 6,
    to: 7,
    apply: (db) => {
      const ftsCols = db.prepare('pragma table_info(fts)').all().map((row) => row.name);
      if (!ftsCols.includes('string_literals')) {
        db.exec('drop table fts');
        db.exec(FTS_SCHEMA);
        db.prepare("insert into meta(key, value) values ('fts_fields', '0') on conflict(key) do update set value = '0'").run();
        db.prepare("insert into meta(key, value) values ('lexical_terms', '0') on conflict(key) do update set value = '0'").run();
      }
      db.exec(COMMIT_FTS_DDL);
      db.exec(CONCEPT_MAP_DDL);
      db.exec(CONCEPT_SOURCES_DDL);
    },
  },
  {
    from: 7,
    to: 8,
    apply: (db) => {
      db.exec(DECISION_SCHEMA);
      ensureGovernanceSchema(db);
    },
  },
];

/**
 * Bring an open database up to the current schema and stamp it. `user_version`
 * 0 means "written before the stamp existed": those databases carried the
 * version in meta only, so every step at or below the current schema runs -
 * each is idempotent on an already-migrated table set.
 */
function migrateDb(db) {
  let at = Number(db.prepare('pragma user_version').get()?.user_version ?? 0);
  // `user_version 0` is ambiguous: a cold build has no legacy tables at all,
  // and a pre-stamp database still holds the v3 shape. The 4 -> 5 step copies
  // FROM the v4 tables (`files`, `symbols`, ...), so a cold build must not run
  // it - the 3 -> 4 step would leave its `fts` in the v4 shape behind.
  const legacy =
    at !== 0 ||
    db.prepare(`select count(*) as n from sqlite_master where type = 'table' and name in ('files', 'symbols', 'embeddings')`).get().n > 0;
  if (legacy) {
    for (const step of MIGRATIONS) {
      if (at === 0 || (at >= step.from && at < step.to)) {
        step.apply(db);
        at = step.to; // the next step sees the version this one left behind
      }
    }
  }
  db.exec(`pragma user_version = ${Number(SCHEMA_V)}`);
}

const TABLES = `
create table if not exists sources(
  id integer primary key,
  kind text not null default 'blob',
  path text not null,
  revision text,
  lang text,
  bytes integer,
  status text not null default 'indexed',
  props text,
  unique(kind, path)
);
create table if not exists nodes(
  id integer primary key,
  key text not null unique,
  kind text,
  source_id integer,
  name text,
  line integer,
  span_start integer,
  span_end integer,
  digest text,
  trust text not null default 'observed',
  props text
);
create table if not exists vectors(
  node_id integer primary key,
  model text,
  dims integer,
  vec blob
);
create table if not exists meta(key text primary key, value text);
`;

// The v5 edges table. Named `edges_v5` in the 4 -> 5 migration, because the
// v4 database still holds an `edges` table of a different shape until the
// copy below is done.
const EDGES_DDL = `create table if not exists edges(
  src_id integer,
  kind text,
  dst_key text,
  dst_id integer,
  weight real,
  owner_source_id integer,
  trust text,
  props text,
  primary key(src_id, kind, dst_key)
);`;

// the v4 layout had no index on the edge endpoints or the node owners -
// the dependent, impact and coverage walks each paid a full scan per file.
// Executed after `migrateDb`, not in the preamble: on a v3 database the v3
// `edges` table survives `if not exists` until the 4 -> 5 step swaps in the
// v5 shape, and `idx_edges_dst` needs the `dst_id` column that only the v5
// table has.
const INDEXES = `
create index if not exists idx_edges_dst on edges(dst_id, kind);
create index if not exists idx_edges_dst_key on edges(kind, dst_key, src_id);
create index if not exists idx_edges_owner on edges(owner_source_id);
create index if not exists idx_nodes_source on nodes(source_id);
create index if not exists idx_nodes_kind_name on nodes(kind, name);
create index if not exists idx_symbols_folded_name on nodes(lower(name)) where kind = 'symbol';
create table if not exists path_suffixes(
  suffix text not null,
  source_id integer not null,
  path text not null,
  primary key (suffix, source_id)
) without rowid;
create index if not exists idx_path_suffixes_source on path_suffixes(source_id);
`;

export function pathSuffixesFor(path) {
  const parts = foldIdentifierText(path).toLowerCase().split('/');
  const seen = new Set();
  const out = [];
  for (let i = 0; i < parts.length; i += 1) {
    const suffix = parts.slice(i).join('/');
    if (!seen.has(suffix)) {
      seen.add(suffix);
      out.push(suffix);
    }
  }
  return out;
}

const SCHEMA = `${TABLES}\n${EDGES_DDL}\n`;

export function encodeVectorBlob(vec) {
  if (!Array.isArray(vec) && !(vec instanceof Float32Array)) return Buffer.alloc(0);
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec, (v) => Number(v) || 0);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function decodeVectorBlob(blob) {
  if (!blob) return new Float32Array(0);
  if (blob instanceof Float32Array) return blob;
  if (Array.isArray(blob)) return Float32Array.from(blob, (v) => Number(v) || 0);
  const buf = Buffer.isBuffer(blob)
    ? blob
    : blob instanceof Uint8Array
      ? Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength)
      : typeof blob === 'string'
        ? Buffer.from(blob, 'base64')
        : Buffer.alloc(0);
  const count = Math.floor(buf.byteLength / 4);
  if (count === 0) return new Float32Array(0);
  const copy = new Uint8Array(count * 4);
  copy.set(new Uint8Array(buf.buffer, buf.byteOffset, count * 4));
  return new Float32Array(copy.buffer);
}

let tmpSeq = 0;

/** A per-writer temp file: pid plus a sequence, so in-process concurrent writers meet on no shared path. */
function tmpFor(file) {
  tmpSeq += 1;
  return `${file}.${process.pid}.${tmpSeq}.tmp`;
}

/**
 * What the index was built from, so a reader can tell a current tree from an
 * old one without re-reading any blob.
 *
 * The digest covers the `git ls-files -s` listing the build consumed: same
 * bytes in, same digest out. Stored beside `schema` in `meta`, written on every
 * build including the no-change one, so a build that changed nothing still
 * vouches for the tree it saw.
 */
async function resolveGitDir(root) {
  const dotGit = join(root, '.git');
  try {
    const info = await stat(dotGit);
    if (info.isDirectory()) return dotGit;
    if (info.isFile()) {
      const text = await readFile(dotGit, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(text);
      if (match) return resolve(root, match[1].trim());
    }
  } catch { /* not a git root */ }
  return null;
}

/** Fast nanosecond stat stamp for `.git/index`, with a 1s racy-git safety check. */
export async function gitIndexStamp(root) {
  const gitDir = await resolveGitDir(root);
  if (!gitDir) return null;
  try {
    const info = await stat(join(gitDir, 'index'), { bigint: true });
    const mtimeMs = Number(info.mtimeNs / 1000000n);
    return {
      stamp: `${info.ino}:${info.size}:${info.mtimeNs}:${info.ctimeNs}`,
      safe: Date.now() - mtimeMs >= 1000,
    };
  } catch {
    return null;
  }
}

/** Fast nanosecond stat stamp for root directory + manifests affecting repo signals. */
export async function signalsStat(root) {
  const targets = ['', 'package.json', 'simt.json', 'simt-dev.json'];
  const parts = await Promise.all(targets.map(async (rel) => {
    try {
      const info = await stat(rel ? join(root, rel) : root, { bigint: true });
      return `${rel}:${info.ino}:${info.size}:${info.mtimeNs}`;
    } catch {
      return `${rel}:-`;
    }
  }));
  return parts.join('|');
}

/** Read HEAD commit SHA directly from `.git/HEAD` without spawning git. */
export async function readHeadShaFast(root) {
  const gitDir = await resolveGitDir(root);
  if (!gitDir) return null;
  try {
    const head = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim();
    if (/^[0-9a-f]{40,}$/i.test(head)) return head;
    if (head.startsWith('ref: ')) {
      const ref = head.slice(5).trim();
      const loose = await readFile(join(gitDir, ref), 'utf8').catch(() => null);
      if (loose) {
        const sha = loose.trim();
        if (/^[0-9a-f]{40,}$/i.test(sha)) return sha;
      }
      const packed = await readFile(join(gitDir, 'packed-refs'), 'utf8').catch(() => null);
      if (packed) {
        for (const line of packed.split('\n')) {
          if (!line || line.startsWith('#') || line.startsWith('^')) continue;
          const [sha, name] = line.trim().split(' ');
          if (name === ref && /^[0-9a-f]{40,}$/i.test(sha)) return sha;
        }
      }
    }
  } catch { /* fall back to git */ }
  return null;
}

export function treeDigest(listed) {
  const rows = [...(listed ?? [])]
    .map((entry) => `${entry.blob ?? ''} ${entry.path ?? ''}`)
    .sort()
    .join('\n');
  return createHash('sha1').update(rows, 'utf8').digest('hex');
}

export async function writeSqlite(root, next, removed, symbols, edges, fts, embeddings = [], tree = '', meta = {}) {
  const { DatabaseSync } = await import('node:sqlite');
  // The canonical file is written when it is this version's or older (the
  // migration upgrades the older one in place,): a database at
  // a newer version stays with its owner, and the build goes to the sidecar
  // this version owns.
  let file = join(root, SQLITE_FILE);
  try {
    await stat(file);
  } catch {
    file = join(root, SQLITE_FILE_LEGACY);
    try {
      await stat(file);
    } catch {
      file = null;
    }
  }
  if (file) {
    let version = SCHEMA_V;
    try {
      version = await storedVersion(file);
    } catch {
      version = SCHEMA_V; // unreadable: rebuild it in place, as a cold build would
    }
    file = canonicalForWrite(version) ? file : indexFileFor(root, version);
  } else {
    file = join(root, SQLITE_FILE);
  }
  await mkdir(dirname(file), { recursive: true });
  // A cold build goes to a temp file that is renamed over the target: three
  // concurrent cold runs used to interleave schema creation and leave a locked,
  // table-less database behind . Each writer builds its own complete file
  // and the rename is atomic, so the last writer wins with a whole index.
  let cold = false;
  try {
    await stat(file);
  } catch {
    cold = true;
  }
  const target = cold ? tmpFor(file) : file;
  if (cold) {
    try {
      await stat(target);
      const { unlink } = await import('node:fs/promises');
      await unlink(target);
    } catch {
      // No stale temp file: build fresh.
    }
  }
  const db = new DatabaseSync(target);
  let priorBuild = '';
  let invalidatedFielded = false;
  let expansionTouched = new Set();
  try {
    db.exec('pragma journal_mode = WAL');
    db.exec(`pragma busy_timeout = ${BUSY_TIMEOUT_MS}`);
    db.exec('pragma synchronous = normal');
    db.exec(SCHEMA);
    db.exec(FTS_TRI_SCHEMA);
    db.exec('begin immediate');
    migrateDb(db);
    db.exec(DECISION_SCHEMA);
    ensureGovernanceSchema(db);
    db.exec(FTS_SCHEMA);
    db.exec(FTS_LEGACY_SCHEMA);
    db.exec(COMMIT_FTS_DDL);
    db.exec(COMMIT_GRAPH_DDL);
    db.exec(CHANGE_GRAMMAR_DDL);
    db.exec(TRANSLATION_MODEL_DDL);
    db.exec(DOC_EXPANSION_STATE_DDL);
    db.exec(CONCEPT_MAP_DDL);
    db.exec(CONCEPT_SOURCES_DDL);
    // The `edges` table is v5-shaped now on every path: the preamble created
    // it on a cold build, the migration swapped it in on a legacy one.
    db.exec(INDEXES);
    // One source row per file, keyed (kind, path): the revision is the git blob
    // sha, so an unchanged blob keeps its row, and the file's node, vectors,
    // edges and fts rows all hang off it. `props` carries what the v5 columns
    // do not name - the package directory, which the files read shape serves.
    // A plain rebuild retains the legacy ranking. After an experimental build
    // activates the fielded table, changed or removed rows must update both.
    priorBuild = db.prepare("select value from meta where key = 'build'").get()?.value ?? '';
    const fieldedWasBuilt = db.prepare("select value from meta where key = 'fts_fields'").get()?.value === '1';
    invalidatedFielded = fieldedWasBuilt && !meta.fielded;
    if (invalidatedFielded) db.exec('delete from fts');
    const lexical = lexicalWriter(db, {
      enabled: meta.fielded && (next.length > 0 || removed.length > 0),
      invalidated: invalidatedFielded,
    });
    const upsertSource = db.prepare(`insert into sources(kind, path, revision, lang, bytes, status, props)
      values('blob', ?, ?, ?, ?, 'indexed', ?)
      on conflict(kind, path) do update set revision = excluded.revision, lang = excluded.lang,
        bytes = excluded.bytes, props = excluded.props`);
    const sourceIdOf = db.prepare(`select id from sources where kind = 'blob' and path = ?`);
    if (meta.fielded) {
      const ftsCols = db.prepare('pragma table_info(fts)').all().map((row) => row.name);
      if (!ftsCols.includes('string_literals') || !ftsCols.includes('history_terms')) {
        db.exec('drop table fts');
        db.exec(FTS_SCHEMA);
      }
    }
    // `prepare` compiles only the FIRST statement in a string : a
    // multi-statement delete prepared as one ran only its head, and the
    // surviving `file:` node collided with the next insert on `nodes.key`.
    const dropDependents = [
      db.prepare('delete from vectors where node_id in (select id from nodes where source_id = ?)'),
      db.prepare('delete from fts_legacy where node_id in (select id from nodes where source_id = ?)'),
      ...(meta.fielded ? [db.prepare('delete from fts where node_id in (select id from nodes where source_id = ?)')] : []),
      db.prepare('delete from edges where owner_source_id = ?'),
      db.prepare('delete from path_suffixes where source_id = ?'),
      db.prepare('delete from nodes where source_id = ?'),
    ];
    function removeDependents(sourceId) {
      lexical?.drop(sourceId);
      for (const statement of dropDependents) statement.run(sourceId);
    }
    const addFileNode = db.prepare(`insert into nodes(key, kind, source_id, trust) values('file:' || ?, 'file', ?, 'observed')`);
    const addSuffix = db.prepare('insert or ignore into path_suffixes(suffix, source_id, path) values (?, ?, ?)');
    const addSymbol = db.prepare(`insert into nodes(key, kind, source_id, name, line, props)
      values('sym:' || ? || '#' || ? || '@' || ?, 'symbol', ?, ?, ?, ?)`);
    const addEdge = db.prepare(`insert into edges(src_id, kind, dst_key, dst_id, weight, owner_source_id, trust)
      values (?, ?, ?, ?, ?, ?, 'observed')`);
    const addFts = db.prepare('insert into fts_legacy(body, node_id, kind) values (?, ?, ?)');
    const addFielded = meta.fielded ? db.prepare(`insert into fts(${BM25F_FIELDS.join(', ')}, node_id, kind)
      values (${BM25F_FIELDS.map(() => '?').join(', ')}, ?, ?)`) : null;
    const addTri = db.prepare('insert into fts_tri(kind, ref, body) values (?, ?, ?)');
    // A changed file rebuilds its rows, but the trigram table is keyed by path rather
    // than node id, so nothing else deletes the old bodies. Left in place, a file that
    // dropped its CJK text stayed findable by it.
    const dropTri = db.prepare('delete from fts_tri where ref = ?');
    // An unchanged importer re-resolves its edges when the tracked path set or the
    // language table moves. Its source row and nodes stay; only the edges it owns
    // are replaced.
    const dropEdgesByOwner = db.prepare('delete from edges where owner_source_id = ?');
    const upsertVector = db.prepare(`insert into vectors(node_id, model, dims, vec) values (?, ?, ?, ?)
      on conflict(node_id) do update set model = excluded.model, dims = excluded.dims, vec = excluded.vec`);
    for (const row of next) {
      const sourceId = sourceIdOf.get(row.path)?.id;
      if (sourceId !== undefined) removeDependents(sourceId);
      dropTri.run(row.path);
      upsertSource.run(row.path, row.blob, row.lang, row.bytes, JSON.stringify({
        pkg: row.pkg ?? '',
        imports: Array.isArray(row.imports) ? row.imports : [],
        bindings: row.bindings,
        ...(row.docLinks?.length ? { docLinks: row.docLinks } : {}),
        resolution: row.resolution ?? 'none',
        hasLineFacts: row.hasLineFacts,
        lines: row.lines,
        generated: row.generated,
      }));
    }
    const deleteSource = db.prepare('delete from sources where id = ?');
    const dropIncoming = db.prepare('delete from edges where dst_key = ?');
    for (const path of removed) {
      const sourceId = sourceIdOf.get(path)?.id;
      if (sourceId === undefined) continue;
      removeDependents(sourceId);
      dropIncoming.run(path);
      deleteSource.run(sourceId);
      // fts_tri is still path-keyed: the trigram table keeps its v4 shape .
      dropTri.run(path);
    }
    for (const path of Array.isArray(meta.edgeOwners) ? meta.edgeOwners : []) {
      const sourceId = sourceIdOf.get(path)?.id;
      if (sourceId !== undefined) dropEdgesByOwner.run(sourceId);
    }
    for (const row of next) {
      addFileNode.run(row.path, sourceIdOf.get(row.path).id);
    }
    // The ids a changed file's rows hang off were just rebuilt; an unchanged
    // file's rows keep their old ids. One query maps every path to both.
    const ids = new Map();
    for (const r of db.prepare(`select s.path, s.id as source_id, n.id as node_id
      from sources s join nodes n on n.source_id = s.id and n.kind = 'file'
      where s.kind = 'blob'`).all()) {
      ids.set(r.path, { sourceId: r.source_id, nodeId: r.node_id });
    }
    const hasSuffixes = db.prepare('select 1 as ok from path_suffixes limit 1').get();
    if (!hasSuffixes && ids.size > 0) {
      for (const [path, entry] of ids) {
        for (const suffix of pathSuffixesFor(path)) addSuffix.run(suffix, entry.sourceId, path);
      }
    } else {
      for (const row of next) {
        const entry = ids.get(row.path);
        if (!entry) continue;
        for (const suffix of pathSuffixesFor(row.path)) addSuffix.run(suffix, entry.sourceId, row.path);
      }
    }
    for (const row of symbols) {
      const entry = ids.get(row.path);
      if (!entry) continue;
      addSymbol.run(row.path, row.name, row.line, entry.sourceId, row.name, row.line,
        JSON.stringify({ kind: row.kind ?? 'symbol', sig: row.sig ?? '', exported: row.exported ? 1 : 0 }));
    }
    for (const row of edges) {
      const src = ids.get(row.src);
      if (!src) continue;
      const dst = ids.get(row.dst);
      addEdge.run(src.nodeId, row.kind, row.dst, dst ? dst.nodeId : null, row.weight, src.sourceId);
    }
    for (const row of fts) {
      const entry = ids.get(row.ref);
      if (!entry) continue;
      addFts.run(row.body, entry.nodeId, row.kind);
      // The trigram table carries folded raw text for CJK-bearing sections
      // only; an ASCII-only section is already reachable through `fts`.
      if (row.raw) addTri.run(row.kind, row.ref, row.raw);
    }
    const firstFtsRowidBySource = new Map();
    for (const row of meta.fieldedRows ?? []) {
      const entry = ids.get(row.ref);
      if (!entry) continue;
      const res = addFielded.run(...BM25F_FIELDS.map((field) => row[field] ?? ''), entry.nodeId, row.kind);
      if (!firstFtsRowidBySource.has(entry.sourceId)) {
        firstFtsRowidBySource.set(entry.sourceId, Number(res.lastInsertRowid));
      }
    }
    lexical?.add(meta.fieldedRows ?? [], ids);
    for (const row of embeddings) {
      const entry = ids.get(row.path);
      if (!entry) continue;
      const vecBlob = Buffer.isBuffer(row.vec) || row.vec instanceof Uint8Array ? row.vec : encodeVectorBlob(row.vec);
      const dims = Number.isInteger(row.dims) ? row.dims : Math.floor(vecBlob.byteLength / 4);
      upsertVector.run(entry.nodeId, row.model ?? '', dims, vecBlob);
    }
    const upsertMeta = db.prepare(
      'insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value',
    );
    const priorBinding = db.prepare("select value from meta where key = 'binding_version'").get()?.value;
    if (next.length || removed.length || meta.edgeOwners?.length || priorBinding !== String(BINDING_VERSION)) persistSymbolGraph(db);
    if (next.length || removed.length || meta.edgeOwners?.length || meta.hitsRefresh) persistFileHits(db);
    if (meta.cochange) writeCochange(db, meta.cochange);
    if (meta.governance) writeGovernance(db, meta.governance);
    if (meta.citations) writeCitations(db, meta.citations);
    if (meta.conceptRows?.length) writeConceptSources(db, meta.conceptRows, ids);
    if (next.length || removed.length || meta.cochange || meta.governance || meta.conceptMapRefresh) {
      rebuildConceptMapTable(db);
    }
    if (meta.fielded) {
      expansionTouched = syncDocExpansionInDb(db, {
        ids,
        commitRecords: meta.cochange?.commitRecords ?? null,
        changedPaths: next.map((r) => r.path),
        removedPaths: removed,
        resolveImportFn: meta.resolveImport ?? null,
        root,
        firstFtsRowidBySource,
        rebuildAll: Boolean(meta.expansionRefresh || invalidatedFielded),
      }) ?? new Set();
      upsertMeta.run('fts_expansion', '1');
    }
    upsertMeta.run('schema', SCHEMA_V);
    if (meta.fielded || invalidatedFielded) {
      const ready = meta.fielded ? '1' : '0';
      upsertMeta.run('fts_fields', ready);
      upsertMeta.run('lexical_terms', ready);
      if (meta.fielded) {
        upsertMeta.run('fts_constructs', '1');
        const avgClauses = BM25F_FIELDS.map((field) =>
          `avg(case when ${field} != '' then length(${field}) - length(replace(${field}, ' ', '')) + 1 else 0 end) as ${field}`,
        ).join(',\n            ');
        const stats = db.prepare(`select count(*) as n, ${avgClauses} from fts`).get();
        upsertMeta.run('fts_field_stats', JSON.stringify({
          N: stats?.n ?? 0,
          avgdl: Object.fromEntries(BM25F_FIELDS.map((field) => [field, stats?.[field] || 1])),
        }));
      } else {
        upsertMeta.run('fts_expansion', '0');
      }
    }
    upsertMeta.run('tree', tree);
    if (meta.gitIndexStat) upsertMeta.run('git_index_stat', meta.gitIndexStat);
    if (meta.signalsStat) upsertMeta.run('signals_stat', meta.signalsStat);
    if (meta.governanceSignals) upsertMeta.run('governance_signals', JSON.stringify(meta.governanceSignals));
    // What the build read, beside the tree it saw. A reader compares digests
    // instead of guessing from a blob: an unchanged blob under a new parser,
    // package root or tracked path set is a rebuild, and an absent stamp is one
    // too (the cache was written by a reading this version cannot describe).
    upsertMeta.run('inputs', meta.inputs ?? '');
    upsertMeta.run('resolution', meta.resolution ?? '');
    upsertMeta.run('build', meta.build ?? '');
    // The embedding exchange's basis, as JSON, or empty when this build did not embed.
    // Read back by `readBuildMeta`: the model, the endpoint and byte counts - never a
    // credential and never the content that was embedded (ADR-204).
    upsertMeta.run('embed_basis', meta.embedBasis ? JSON.stringify(meta.embedBasis) : '');
    db.exec('commit');
  } catch (error) {
    try { db.exec('rollback'); } catch { /* a failed begin has nothing to undo */ }
    throw asIndexError(error);
  }
  let learning = null;
  let csrBuffer = null;
  let commitCsrBuffer = null;
  let hyperCsrBuffer = null;
  let codeLsaBuffer = null;
  let bmwPlan = null;
  try {
    if (meta.fielded && meta.trainLearning !== false) {
      learning = syncLearningFromDb(db, {
        root,
        commitRecords: meta.cochange?.commitRecords ?? null,
      });
    }
    csrBuffer = buildCsrBufferFromDb(db);
    if (meta.cochange?.commitGraphRows) {
      commitCsrBuffer = encodeCommitCsrBuffer(
        buildCommitCsr(meta.cochange.commitGraphRows, { build: meta.build ?? '' }),
      );
    }
    hyperCsrBuffer = encodeHyperCsrBuffer(buildHyperGraphFromDb(db, {
      commitRecords: meta.cochange?.commitRecords ?? null,
      root,
      build: meta.build ?? '',
    }));
    if (meta.fielded) {
      codeLsaBuffer = encodeCodeLsaBuffer(buildCodeLsaFromDb(db, {
        commitRecords: meta.cochange?.commitRecords ?? null,
        root,
        build: meta.build ?? '',
      }));
    }
    const touchedPaths = new Set([...next.map((r) => r.path), ...removed, ...expansionTouched]);
    bmwPlan = prepareBmwSyncFromDb(db, root, {
      cold,
      invalidatedFielded,
      fielded: Boolean(meta.fielded),
      expansionRefresh: Boolean(meta.expansionRefresh),
      priorBuild,
      build: meta.build ?? '',
      tree,
      touchedPaths,
    });
  } finally {
    db.close();
  }
  if (cold) await rename(target, file);
  if (csrBuffer) await writeCsrBuffer(root, csrBuffer);
  if (commitCsrBuffer) await writeCommitCsr(root, commitCsrBuffer);
  if (hyperCsrBuffer) await writeHyperCsr(root, hyperCsrBuffer);
  if (codeLsaBuffer) await writeCodeLsa(root, codeLsaBuffer);
  if (bmwPlan) await flushBmwSync(root, bmwPlan);
  return { learning };
}

/**
 * The version a database declares: `PRAGMA user_version` when stamped, else the
 * meta `schema` row databases written before the stamp carried it in. Throws
 * when the file cannot be read as a database - the caller decides whether that
 * is a cold start or a corrupt one.
 */
async function storedVersion(file, busyTimeout = BUSY_TIMEOUT_MS) {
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

/** A damaged index file is named, not silent. */
function corruptIndexError(cause) {
  const corrupt = new Error('the index file is corrupt; run the index build to replace it');
  corrupt.code = 'INDEX_CORRUPT';
  corrupt.cause = cause;
  return corrupt;
}

/**
 * A contended index write is a retryable race, not a broken repository: name it
 * so the command maps its own remedy instead of blaming the git checkout .
 */
function asIndexError(error) {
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

/**
 * The sqlite file a read opens: the canonical file when it is this version's
 * or older, the sidecar when it belongs to a newer one,
 * null when no index for this version exists. Throws when a present file
 * cannot be read as a database - corrupt, not cold.
 */
async function resolveSqliteFile(root, { busyTimeout = BUSY_TIMEOUT_MS } = {}) {
  // The pre-move path is a fallback for one release.
  let file = join(root, SQLITE_FILE);
  try {
    await stat(file);
  } catch {
    file = join(root, SQLITE_FILE_LEGACY);
    try {
      await stat(file);
    } catch {
      return null;
    }
  }
  const version = await storedVersion(file, busyTimeout);
  // An older database is readable in place: its tables carry the same columns,
  // and the next write migrates it. Only a newer one is routed to a sidecar.
  if (canonicalForWrite(version)) return file;
  const sidecar = indexFileFor(root, version);
  try {
    await stat(sidecar);
    return sidecar;
  } catch {
    return null; // this version has not built its sidecar yet: cold
  }
}

/**
 * Read rows from the index. Returns `{ rows, error }`: a missing index is
 * `{ rows: [], error: null }` (cold), a present index that cannot be read is
 * an empty row set with a named error - "locked", "no such column" and
 * "corrupt" used to all look like "no results".
 *
 * The optional `busyTimeout` lets the timeout test reach the mapping without
 * holding the suite for the production bound; callers otherwise take the default.
 */
export async function readSqliteRows(root, sql, params = [], { busyTimeout = BUSY_TIMEOUT_MS, legacySql } = {}) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return { rows: [], error: null };
  }
  let file;
  try {
    file = await resolveSqliteFile(root, { busyTimeout });
  } catch (error) {
    return { rows: [], error: asIndexError(error) };
  }
  if (!file) return { rows: [], error: null };
  const db = openRead(DatabaseSync, file, busyTimeout);
  try {
    if (legacySql !== undefined) {
      // Read the stamp and the selected table in one snapshot so a concurrent
      // migration cannot rename that table between the two statements.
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

const BUILD_META_KEYS = [
  'schema', 'tree', 'inputs', 'resolution', 'build', 'embed_basis',
  'fts_fields', 'lexical_terms', 'commit_fts', 'commit_graph', 'change_grammar',
  'translation_model', 'concept_map', 'fts_constructs', 'fts_expansion', 'hits_scores',
];

/**
 * The stamps a build leaves, with the read error attached.
 *
 * One open for all five: a reader that compared `tree` from one connection and
 * `inputs` from another could see two different builds as one.
 */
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

/**
 * Run several reads on one connection, inside one read transaction.
 *
 * The graph is files, symbols and edges; three separate opens could straddle a
 * concurrent build and answer with rows from two of them. WAL makes the
 * transaction's snapshot cheap, and a read is exactly where "which build is
 * this" has to have one answer.
 */
export async function readSqliteBatch(root, queries = []) {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    return { results: null, error: null };
  }
  let file;
  try {
    file = await resolveSqliteFile(root);
  } catch (error) {
    return { results: null, error: asIndexError(error) };
  }
  if (!file) return { results: null, error: null };
  const db = openRead(DatabaseSync, file);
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

/** One digest spelling for an index input: JSON of the canonical value. */
export function digestOfParts(value) {
  return createHash('sha1').update(JSON.stringify(value), 'utf8').digest('hex');
}

/** A digest of text bytes, for an injected parser's identity. */
export function digestOfText(text) {
  return createHash('sha1').update(String(text ?? ''), 'utf8').digest('hex');
}

export async function countSqlite(root) {
  // One open, three counts: the v4 layout paid a full open/close per metric,
  // and a read that only wants the counts was buying three connections .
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

function byPath(a, b) {
  return cmp(a.path, b.path);
}



