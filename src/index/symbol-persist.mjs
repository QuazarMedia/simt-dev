import { bindSymbols, BINDING_VERSION } from './bind.mjs';
import { canonicalJson } from '../util/canonical.mjs';

const edgeSql = (props = 'e.props', excludeContains = false) => `select e.src_id as srcId, src.key as src, e.kind, e.dst_key as dst,
  e.dst_id as dstId, ${props}, s.path
  from edges e join nodes src on src.id = e.src_id join sources s on s.id = e.owner_source_id
  where e.props is not null and e.props != ''${excludeContains ? " and e.kind != 'contains'" : ''}`;

function edgeIdentity({ src, kind, dst }) {
  return JSON.stringify([src, kind, dst]);
}

export function persistSymbolGraph(db) {
  const files = db.prepare(`select path, lang, json_extract(props, '$.bindings') as bindings,
    json_extract(props, '$.imports') as imports
    from sources where kind = 'blob' order by path`).all().map(({ path, lang, bindings, imports }) => ({
    path, lang, imports: JSON.parse(imports ?? '[]'), ...(bindings == null ? {} : JSON.parse(bindings)),
  }));
  const symbols = db.prepare(`select s.path, n.name, n.line, json_extract(n.props, '$.sig') as sig,
    json_extract(n.props, '$.exported') as exported
    from nodes n join sources s on s.id = n.source_id
    where s.kind = 'blob' and n.kind = 'symbol' order by s.path, n.line, n.name`).all();
  const { ownerRows, bindingCoverage, unresolved, starExports } = bindSymbols(files, symbols);
  const nodeIds = new Map();
  const owners = new Map();
  for (const row of db.prepare(`select n.id, n.key, s.id as ownerId, s.path, n.kind
    from nodes n join sources s on s.id = n.source_id
    where s.kind = 'blob' and n.kind in ('file', 'symbol', 'binding_symbol')`).all()) {
    nodeIds.set(row.key, row.id);
    owners.set(row.path, row.ownerId);
  }

  const addNode = db.prepare(`insert into nodes(key, kind, source_id, name, line, trust)
    values (?, 'binding_symbol', ?, ?, ?, 'observed')`);
  for (const [path, { nodes }] of ownerRows) {
    for (const { key, name, line } of nodes) {
      if (nodeIds.has(key)) continue;
      const { lastInsertRowid } = addNode.run(key, owners.get(path), name, line);
      nodeIds.set(key, lastInsertRowid);
    }
  }

  // A changed target can keep the same key but receive a different node ID.
  // Reconcile that edge along with changed bindings, keeping unaffected rows.
  const oldEdges = new Map(db.prepare(edgeSql()).all().map((row) => [edgeIdentity(row), row]));
  const upsert = db.prepare(`insert into edges(src_id, kind, dst_key, dst_id, weight, owner_source_id, trust, props)
    values (?, ?, ?, ?, 1, ?, 'observed', ?)
    on conflict(src_id, kind, dst_key) do update set dst_id = excluded.dst_id, props = excluded.props`);
  for (const [path, { edges }] of ownerRows) {
    for (const row of edges) {
      const identity = edgeIdentity(row);
      const old = oldEdges.get(identity);
      oldEdges.delete(identity);
      const src = nodeIds.get(row.src);
      const dst = nodeIds.get(row.dst);
      if (src === undefined || dst === undefined) continue;
      const props = canonicalJson({ viaBarrels: row.viaBarrels, lines: row.lines });
      if (old?.srcId === src && old.dstId === dst && old.props === props) continue;
      upsert.run(src, row.kind, row.dst, dst, owners.get(path), props);
    }
  }
  const drop = db.prepare('delete from edges where src_id = ? and kind = ? and dst_key = ?');
  for (const row of oldEdges.values()) drop.run(row.srcId, row.kind, row.dst);
  const upsertMeta = db.prepare('insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value');
  upsertMeta.run('binding_coverage', canonicalJson(bindingCoverage));
  upsertMeta.run('binding_unresolved', canonicalJson(unresolved));
  upsertMeta.run('binding_star_exports', canonicalJson(starExports));
  upsertMeta.run('binding_version', String(BINDING_VERSION));
}

/**
 * Incrementally re-bind `changedPaths` and their direct/barrel importers when
 * no star-export barrels are active and the affected neighborhood is small.
 * Falls back to full `persistSymbolGraph(db)` whenever coverage or barrels require it.
 */
export function persistSymbolGraphIncremental(db, changedPaths) {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0 || changedPaths.length > 16) {
    persistSymbolGraph(db);
    return true;
  }
  const starRaw = db.prepare("select value from meta where key = 'binding_star_exports'").get()?.value;
  if (starRaw) {
    try {
      const stars = JSON.parse(starRaw);
      if (Array.isArray(stars) && stars.length > 0) {
        persistSymbolGraph(db);
        return true;
      }
    } catch {
      persistSymbolGraph(db);
      return true;
    }
  }
  const seedSet = new Set(changedPaths);
  const importerStmt = db.prepare(
    `select distinct s.path from edges e join sources s on s.id = e.owner_source_id
     where e.kind in ('import', 'imports_symbol', 'calls_symbol')
       and e.dst_key in (select value from json_each(?))`,
  );
  const affectedOwners = new Set(seedSet);
  for (const row of importerStmt.all(JSON.stringify([...seedSet]))) {
    if (row?.path) affectedOwners.add(row.path);
  }
  if (affectedOwners.size > 128) {
    persistSymbolGraph(db);
    return true;
  }

  const needed = new Set(affectedOwners);
  const outStmt = db.prepare(
    `select distinct e.dst_key as dst
     from edges e join sources s on s.id = e.owner_source_id
     where s.path in (select value from json_each(?)) and e.kind = 'import' and e.dst_id is not null`,
  );
  let frontier = [...affectedOwners];
  for (let hop = 0; hop < 4 && frontier.length > 0; hop += 1) {
    const next = [];
    for (const row of outStmt.all(JSON.stringify(frontier))) {
      if (row?.dst && !needed.has(row.dst)) {
        needed.add(row.dst);
        next.push(row.dst);
      }
    }
    frontier = next;
    if (needed.size > 512) {
      persistSymbolGraph(db);
      return true;
    }
  }

  const neededArr = [...needed];
  const files = db.prepare(
    `select path, lang, json_extract(props, '$.bindings') as bindings, json_extract(props, '$.imports') as imports
     from sources where kind = 'blob' and path in (select value from json_each(?)) order by path`,
  ).all(JSON.stringify(neededArr)).map(({ path, lang, bindings, imports }) => ({
    path, lang, imports: JSON.parse(imports ?? '[]'), ...(bindings == null ? {} : JSON.parse(bindings)),
  }));
  if (files.some((f) => (f.reexports ?? []).some((r) => r.isStar))) {
    persistSymbolGraph(db);
    return true;
  }

  const symbols = db.prepare(
    `select s.path, n.name, n.line, json_extract(n.props, '$.sig') as sig,
       json_extract(n.props, '$.exported') as exported
     from sources s cross join nodes n on n.source_id = s.id
     where s.kind = 'blob' and s.path in (select value from json_each(?)) and n.kind = 'symbol'
     order by s.path, n.line, n.name`,
  ).all(JSON.stringify(neededArr));

  const { ownerRows } = bindSymbols(files, symbols);
  const nodeIds = new Map();
  const owners = new Map();
  for (const row of db.prepare(
    `select n.id, n.key, s.id as ownerId, s.path
     from sources s cross join nodes n on n.source_id = s.id
     where s.kind = 'blob' and s.path in (select value from json_each(?))
       and n.kind in ('file', 'symbol', 'binding_symbol')`,
  ).all(JSON.stringify(neededArr))) {
    nodeIds.set(row.key, row.id);
    owners.set(row.path, row.ownerId);
  }

  const addNode = db.prepare(`insert into nodes(key, kind, source_id, name, line, trust)
    values (?, 'binding_symbol', ?, ?, ?, 'observed')`);
  for (const path of affectedOwners) {
    const entry = ownerRows.get(path);
    if (!entry) continue;
    for (const { key, name, line } of entry.nodes) {
      if (nodeIds.has(key)) continue;
      const { lastInsertRowid } = addNode.run(key, owners.get(path), name, line);
      nodeIds.set(key, lastInsertRowid);
    }
  }

  const ownerArr = [...affectedOwners];
  const oldEdges = new Map(db.prepare(
    `select e.src_id as srcId, src.key as src, e.kind, e.dst_key as dst,
       e.dst_id as dstId, e.props, s.path
     from sources s
     join edges e on e.owner_source_id = s.id
     join nodes src on src.id = e.src_id
     where s.kind = 'blob' and s.path in (select value from json_each(?))
       and e.props is not null and e.props != ''`,
  ).all(JSON.stringify(ownerArr)).map((row) => [edgeIdentity(row), row]));
  const upsert = db.prepare(`insert into edges(src_id, kind, dst_key, dst_id, weight, owner_source_id, trust, props)
    values (?, ?, ?, ?, 1, ?, 'observed', ?)
    on conflict(src_id, kind, dst_key) do update set dst_id = excluded.dst_id, props = excluded.props`);
  let changed = false;
  for (const path of affectedOwners) {
    const entry = ownerRows.get(path);
    if (!entry) continue;
    for (const row of entry.edges) {
      const identity = edgeIdentity(row);
      const old = oldEdges.get(identity);
      oldEdges.delete(identity);
      const src = nodeIds.get(row.src);
      const dst = nodeIds.get(row.dst);
      if (src === undefined || dst === undefined) continue;
      const props = canonicalJson({ viaBarrels: row.viaBarrels, lines: row.lines });
      if (old?.srcId === src && old.dstId === dst && old.props === props) continue;
      upsert.run(src, row.kind, row.dst, dst, owners.get(path), props);
      if (row.kind !== 'contains' && (!old || old.props !== props)) changed = true;
    }
  }
  const drop = db.prepare('delete from edges where src_id = ? and kind = ? and dst_key = ?');
  for (const row of oldEdges.values()) {
    drop.run(row.srcId, row.kind, row.dst);
    if (row.kind !== 'contains') changed = true;
  }
  return changed;
}

export function symbolGraphQueries({ lightweight = false } = {}) {
  return [
    [`${edgeSql(lightweight ? 'null as props' : undefined, lightweight)} order by src, e.kind, dst`],
    [lightweight ? "select key, value from meta where key in ('binding_coverage', 'binding_version')"
      : "select key, value from meta where key in ('binding_coverage', 'binding_version', 'binding_unresolved', 'binding_star_exports')"],
  ];
}
