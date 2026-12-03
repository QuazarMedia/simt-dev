// The on-disk form of the index (ADR-089, ADR-090, ADR-135).
//
// sqlite, with FTS5, on the Node floor that carries both. This file is the
// format; store.mjs is the walk that fills it. They are split because the walk
// and the format together crossed the review trigger.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { parse as parseRegion } from '../projection/markers.mjs';
import { foldIdentifierText } from '../text/identifiers.mjs';
import { cmp } from '../util/sort.mjs';
import {
  asIndexError, BUSY_TIMEOUT_MS, canonicalForWrite, countSqlite,
  indexFileFor, readBuildMeta, readSchema, readSqliteBatch, readSqliteRows, SCHEMA_V,
  SQLITE_FILE, SQLITE_FILE_LEGACY, storedVersion,
} from './sqlite-read.mjs';

export { countSqlite, indexFileFor, readBuildMeta, readSchema, readSqliteBatch, readSqliteRows, SCHEMA_V, SQLITE_FILE };
import { writeCochange } from './cochange.mjs';
import { CHANGE_GRAMMAR_DDL } from './change-grammar.mjs';
import { COMMIT_FTS_DDL } from './commit-ir.mjs';
import {
  buildCommitCsr, COMMIT_GRAPH_DDL, encodeCommitCsrBuffer, writeCommitCsr,
} from './commit-walk.mjs';
import { writeHyperCsr } from './hyper-walk.mjs';
import { patchOrBuildHyperCsrFromDb } from './hyper-patch.mjs';
import {
  buildCodeLsaFromDb, decodeCodeLsaBuffer, encodeCodeLsaBuffer,
  LATENT_SVD_FILE, writeCodeLsa,
} from './code-lsa.mjs';
import { foldInCodeLsa } from './code-lsa-patch.mjs';
import { DOC_EXPANSION_STATE_DDL, syncDocExpansionInDb } from './doc-expansion.mjs';
import { syncLearningFromDb } from './ranker.mjs';
import { REFIT_MIN_COMMITS, shouldRefitModels } from './training.mjs';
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
import { persistSymbolGraph, persistSymbolGraphIncremental } from './symbol-persist.mjs';
import { writeCsrBuffer } from './csr-snapshot.mjs';
import { patchOrBuildCsrFromDb } from './csr-patch.mjs';
import { flushBmwSync, prepareBmwSyncFromDb } from './bmw-index.mjs';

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
create index if not exists idx_edges_import_dst on edges(kind, dst_id) where kind = 'import' and dst_id is not null;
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

/**
 * Whether a stored vector carries any signal. A zero vector is a placeholder, not an
 * answer: it scores 0 against everything, so a dense arm over it measures nothing.
 */
export function hasVectorSignal(vec) {
  if (!vec || vec.length === 0) return false;
  for (let i = 0; i < vec.length; i += 1) if (vec[i] !== 0) return true;
  return false;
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
  let symbolsChanged = true;
  let importEdgesChanged = true;
  let docLinksChanged = true;
  let symEdgesChanged = false;
  let hitsChanged = true;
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
    db.exec('create table if not exists fts_node_map(fts_rowid integer primary key, node_id integer not null); create index if not exists idx_fts_node_map_node on fts_node_map(node_id)');
    if (invalidatedFielded) db.exec('delete from fts; delete from fts_node_map');
    if (!cold && meta.fielded && !invalidatedFielded) {
      const hasFtsMap = db.prepare('select 1 as ok from fts_node_map limit 1').get()?.ok === 1;
      if (!hasFtsMap && db.prepare('select 1 as ok from fts limit 1').get()?.ok === 1) {
        db.exec('insert into fts_node_map(fts_rowid, node_id) select rowid, node_id from fts');
      }
    }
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
        db.exec('delete from fts_node_map');
      }
    }
    const trackSmallInc = !cold && !meta.hitsRefresh && !meta.conceptMapRefresh
      && next.length > 0 && next.length <= 16 && removed.length === 0 && !(meta.edgeOwners?.length);
    const oldStateByPath = new Map();
    if (trackSmallInc) {
      const srcStmt = db.prepare(
        `select id, json_extract(props, '$.bindings') as bindings, json_extract(props, '$.docLinks') as docLinks
         from sources where kind = 'blob' and path = ?`,
      );
      const edgeStmt = db.prepare(
        `select kind, dst_key as dst from edges where owner_source_id = ? and kind != 'contains' and coalesce(props, '') = '' order by kind, dst_key`,
      );
      const symStmt = db.prepare(
        `select name, line, json_extract(props, '$.sig') as sig, json_extract(props, '$.exported') as exported
         from nodes where source_id = ? and kind = 'symbol' order by line, name`,
      );
      const conStmt = db.prepare('select prose_terms as prose, code_terms as code from concept_sources where source_id = ?');
      for (const row of next) {
        const s = srcStmt.get(row.path);
        if (!s) continue;
        oldStateByPath.set(row.path, {
          bindings: s.bindings ?? null,
          docLinks: s.docLinks ?? null,
          edges: edgeStmt.all(s.id).map((e) => `${e.kind}\0${e.dst}`).join('\n'),
          symbols: symStmt.all(s.id).map((y) => `${y.name}\0${y.line}\0${y.exported ? 1 : 0}\0${y.sig ?? ''}`).join('\n'),
          concept: conStmt.get(s.id) ?? null,
        });
      }
    }
    // `prepare` compiles only the FIRST statement in a string : a
    // multi-statement delete prepared as one ran only its head, and the
    // surviving `file:` node collided with the next insert on `nodes.key`.
    const dropDependents = [
      db.prepare('delete from vectors where node_id in (select id from nodes where source_id = ?)'),
      db.prepare('delete from fts_legacy where node_id in (select id from nodes where source_id = ?)'),
      ...(meta.fielded ? [
        db.prepare('delete from fts where rowid in (select fts_rowid from fts_node_map where node_id in (select id from nodes where source_id = ?))'),
        db.prepare('delete from fts_node_map where node_id in (select id from nodes where source_id = ?)'),
      ] : []),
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
    const addFtsNodeMap = meta.fielded ? db.prepare('insert or replace into fts_node_map(fts_rowid, node_id) values (?, ?)') : null;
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
        ...(row.hasGeneratedRegion ? { hasGeneratedRegion: true } : {}),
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
      const rowid = Number(res.lastInsertRowid);
      addFtsNodeMap.run(rowid, entry.nodeId);
      if (!firstFtsRowidBySource.has(entry.sourceId)) {
        firstFtsRowidBySource.set(entry.sourceId, rowid);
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
    let bindingsChanged = true;
    let conceptSourcesChanged = true;
    if (trackSmallInc) {
      const symsByPath = new Map();
      for (const s of symbols) {
        let arr = symsByPath.get(s.path);
        if (!arr) { arr = []; symsByPath.set(s.path, arr); }
        arr.push(`${s.name}\0${s.line ?? 0}\0${s.exported ? 1 : 0}\0${s.sig ?? ''}`);
      }
      const edgesByPath = new Map();
      for (const e of edges) {
        if (e.kind === 'contains') continue;
        let arr = edgesByPath.get(e.src);
        if (!arr) { arr = []; edgesByPath.set(e.src, arr); }
        arr.push(`${e.kind}\0${e.dst}`);
      }
      const conceptByPath = new Map((meta.conceptRows ?? []).map((r) => [r.path, r]));
      symbolsChanged = false;
      importEdgesChanged = false;
      bindingsChanged = false;
      docLinksChanged = Boolean(meta.governance && next.some((r) => r.path.startsWith('docs/') || r.path.startsWith('rules/')));
      conceptSourcesChanged = false;
      for (const row of next) {
        const old = oldStateByPath.get(row.path);
        if (!old) {
          if (symsByPath.has(row.path)) symbolsChanged = true;
          if (edgesByPath.has(row.path)) importEdgesChanged = true;
          if (row.bindings?.namedImports?.length || row.bindings?.reexports?.length) bindingsChanged = true;
          if (row.docLinks?.length) docLinksChanged = true;
          const con = conceptByPath.get(row.path);
          if (con && (con.proseTerms.length || con.codeTerms.length)) conceptSourcesChanged = true;
          continue;
        }
        const newSyms = (symsByPath.get(row.path) ?? []).sort().join('\n');
        const oldSyms = old.symbols ? old.symbols.split('\n').sort().join('\n') : '';
        if (newSyms !== oldSyms) symbolsChanged = true;
        const newEdges = (edgesByPath.get(row.path) ?? []).sort().join('\n');
        if (newEdges !== old.edges) importEdgesChanged = true;
        if (JSON.stringify(row.bindings ?? null) !== old.bindings) bindingsChanged = true;
        if (JSON.stringify(row.docLinks ?? null) !== (old.docLinks ?? 'null')) docLinksChanged = true;
        const con = conceptByPath.get(row.path);
        if (con && (!old.concept || con.proseTerms.join(' ') !== old.concept.prose || con.codeTerms.join(' ') !== old.concept.code)) {
          conceptSourcesChanged = true;
        }
      }
    }
    const upsertMeta = db.prepare(
      'insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value',
    );
    const priorBinding = db.prepare("select value from meta where key = 'binding_version'").get()?.value;
    symEdgesChanged = false;
    if (trackSmallInc && priorBinding === String(BINDING_VERSION)) {
      if (symbolsChanged || bindingsChanged || importEdgesChanged) {
        symEdgesChanged = persistSymbolGraphIncremental(db, next.map((r) => r.path));
      }
    } else if (next.length || removed.length || meta.edgeOwners?.length || priorBinding !== String(BINDING_VERSION)) {
      persistSymbolGraph(db);
      symEdgesChanged = true;
    }
    hitsChanged = Boolean(
      cold || meta.hitsRefresh || removed.length > 0 || (meta.edgeOwners?.length ?? 0) > 0
      || importEdgesChanged || symEdgesChanged,
    );
    if (hitsChanged || (!trackSmallInc && next.length > 0)) {
      if (next.length || removed.length || meta.edgeOwners?.length || meta.hitsRefresh || cold) {
        persistFileHits(db);
      }
    }
    if (meta.cochange) writeCochange(db, meta.cochange);
    if (meta.governance) writeGovernance(db, meta.governance);
    if (meta.citations) writeCitations(db, meta.citations);
    if (meta.conceptRows?.length) writeConceptSources(db, meta.conceptRows, ids);
    if (cold || removed.length || meta.cochange || meta.conceptMapRefresh || conceptSourcesChanged || docLinksChanged) {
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
        const termTotals = db.prepare('select coalesce(sum(cf), 0) as total, count(*) as vocab from term_stats').get();
        upsertMeta.run('term_stats_totals', JSON.stringify({
          total: termTotals?.total ?? 0,
          vocab: termTotals?.vocab ?? 0,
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
    // Maintain the sorted list of tracked files with a valid generated region so
    // warm briefs avoid spawning `git grep` over 50k files.
    const priorRegionsRow = cold ? null : db.prepare("select value from meta where key = 'generated_regions_json'").get();
    let regionSet;
    if (priorRegionsRow?.value) {
      try {
        regionSet = new Set(JSON.parse(priorRegionsRow.value));
      } catch {
        regionSet = null;
      }
    }
    if (!regionSet) {
      regionSet = new Set();
      if (!cold) {
        const candidates = db.prepare(
          "select path from sources where kind = 'blob' and (json_extract(props, '$.hasGeneratedRegion') = 1 or json_extract(props, '$.generated') = 1)",
        ).all();
        for (const { path } of candidates) {
          try {
            const text = readFileSync(join(root, path), 'utf8');
            if (parseRegion(text, 'html').status === 'ok') regionSet.add(path);
          } catch { /* ignore unreadable candidate */ }
        }
      }
    }
    for (const path of removed) regionSet.delete(path);
    for (const row of next) {
      if (row.hasGeneratedRegion) regionSet.add(row.path);
      else regionSet.delete(row.path);
    }
    upsertMeta.run('generated_regions_json', JSON.stringify([...regionSet].sort(cmp)));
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
    const changedPaths = next.map((r) => r.path);
    csrBuffer = patchOrBuildCsrFromDb(db, root, {
      cold,
      priorBuild,
      changedPaths,
      removedPaths: removed,
      edgeOwners: meta.edgeOwners ?? [],
      hitsChanged,
      symbolsChanged,
      edgesChanged: importEdgesChanged,
      symEdgesChanged,
      cochangeChanged: Boolean(meta.cochange),
    });
    if (meta.cochange?.commitGraphRows) {
      commitCsrBuffer = encodeCommitCsrBuffer(
        buildCommitCsr(meta.cochange.commitGraphRows, { build: meta.build ?? '' }),
      );
    }
    hyperCsrBuffer = patchOrBuildHyperCsrFromDb(db, root, {
      cold,
      priorBuild,
      commitRecords: meta.cochange?.commitRecords ?? null,
      changedPaths,
      removedPaths: removed,
      symbolsChanged,
      edgesChanged: importEdgesChanged,
      symEdgesChanged,
      docLinksChanged,
      cochangeRefreshed: Boolean(meta.cochange),
      build: meta.build ?? '',
    });
    if (meta.fielded) {
      let lsaRecords = meta.cochange?.commitRecords ?? null;
      if (!Array.isArray(lsaRecords)) {
        const rawRec = db.prepare("select value from meta where key = 'commit_ir_records'").get()?.value;
        if (rawRec) {
          try { lsaRecords = JSON.parse(rawRec); } catch { lsaRecords = []; }
        } else {
          lsaRecords = [];
        }
      }
      let priorLsa = null;
      if (!cold && !invalidatedFielded && (changedPaths.length + removed.length) <= 64) {
        try {
          priorLsa = decodeCodeLsaBuffer(readFileSync(join(root, LATENT_SVD_FILE)));
        } catch {
          priorLsa = null;
        }
      }
      const priorLsaHead = db.prepare("select value from meta where key = 'latent_svd_head'").get()?.value ?? '';
      const lsaGate = shouldRefitModels(
        priorLsaHead ? { head: priorLsaHead } : null,
        lsaRecords,
        { minNewCommits: REFIT_MIN_COMMITS },
      );
      const canFoldIn = Boolean(
        !cold && !invalidatedFielded && priorLsa && priorLsa.rank > 0 && priorLsa.vocabCount > 0
        && (changedPaths.length + removed.length) <= 64
        && ((!lsaRecords.length && !priorLsaHead) || !lsaGate.refit),
      );
      const folded = canFoldIn
        ? foldInCodeLsa(priorLsa, db, {
          changedPaths,
          removedPaths: removed,
          commitRecords: lsaRecords,
          root,
          build: meta.build ?? '',
        })
        : null;
      if (folded) {
        codeLsaBuffer = encodeCodeLsaBuffer(folded);
      } else {
        codeLsaBuffer = encodeCodeLsaBuffer(buildCodeLsaFromDb(db, {
          commitRecords: lsaRecords,
          root,
          build: meta.build ?? '',
        }));
        const headSha = Array.isArray(lsaRecords) && lsaRecords.length ? (lsaRecords[0]?.sha ?? '') : '';
        db.prepare('insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value')
          .run('latent_svd_head', headSha);
      }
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

/** One digest spelling for an index input: JSON of the canonical value. */
export function digestOfParts(value) {
  return createHash('sha1').update(JSON.stringify(value), 'utf8').digest('hex');
}

/** A digest of text bytes, for an injected parser's identity. */
export function digestOfText(text) {
  return createHash('sha1').update(String(text ?? ''), 'utf8').digest('hex');
}

function byPath(a, b) {
  return cmp(a.path, b.path);
}



