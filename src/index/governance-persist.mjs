import { writeDecisionCatalog } from './decision-store.mjs';

export const GOVERNANCE_BASIS_KEY = 'governance_basis';

const GOVERNANCE_SCHEMA = `create table if not exists governance_nodes(
  key text primary key, kind text not null, id text not null, detail text not null, superseded_by text,
  source text, authority text, effective integer, conflicts text
) without rowid;
create table if not exists governance_edges(
  src text not null, kind text not null, dst text not null, primary key(src, kind, dst)
) without rowid;
create index if not exists governance_by_subject on governance_edges(kind, dst, src);`;

export function ensureGovernanceSchema(db) {
  db.exec(GOVERNANCE_SCHEMA);
  const columns = new Set(db.prepare('pragma table_info(governance_nodes)').all().map((row) => row.name));
  for (const [name, type] of [['source', 'text'], ['authority', 'text'], ['effective', 'integer'], ['conflicts', 'text']]) {
    if (!columns.has(name)) db.exec(`alter table governance_nodes add column ${name} ${type}`);
  }
}

export function writeGovernance(db, snapshot) {
  ensureGovernanceSchema(db);
  if (snapshot.decisions) writeDecisionCatalog(db, snapshot.decisions.authority, snapshot.decisions.sourceConfigs);
  db.exec(`delete from governance_edges;
    delete from governance_nodes;`);
  const insertNode = db.prepare('insert into governance_nodes values (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  for (const { key, kind, id, detail, supersededBy, source = null, authority = null, effective = null, conflicts = null } of snapshot.nodes.values()) {
    insertNode.run(key, kind, id, detail, supersededBy, source, authority,
      effective == null ? null : effective ? 1 : 0, conflicts == null ? null : JSON.stringify(conflicts));
  }
  const insertEdge = db.prepare('insert into governance_edges values (?, ?, ?)');
  for (const { src, kind, dst } of snapshot.edges) insertEdge.run(src, kind, dst);
  db.prepare('insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value').run(GOVERNANCE_BASIS_KEY, snapshot.basis);
}
