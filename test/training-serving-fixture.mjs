// Parity tests stage a serving index whose history is a hand-written record list rather than the
// repository's git log. Every table serving derives from that history has to follow the same
// list, or training (which derives them from the records) and serving disagree for a reason the
// harness introduced: `history_terms`, the BM25F length statistics, the lexical sidecar and the
// concept map.

import { writeBmwSidecar, buildBmwFromDb } from '../src/index/bmw-format.mjs';
import { BM25F_FIELDS } from '../src/index/bm25f.mjs';
import { rebuildConceptMapTable } from '../src/index/concept-map.mjs';
import { syncDocExpansionInDb } from '../src/index/doc-expansion.mjs';

export async function writeHistoryDerivedTables(db, root, records) {
  const upsert = db.prepare('insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value');
  upsert.run('commit_ir_records', JSON.stringify(records));
  rebuildConceptMapTable(db);

  const ids = new Map(db.prepare("select path, id from sources where kind = 'blob'").all()
    .map(({ path, id }) => [path, { sourceId: id }]));
  db.exec('delete from doc_expansion_state');
  syncDocExpansionInDb(db, { ids, commitRecords: records, root, rebuildAll: true });

  const avgClauses = BM25F_FIELDS.map((field) =>
    `avg(case when ${field} != '' then length(${field}) - length(replace(${field}, ' ', '')) + 1 else 0 end) as ${field}`).join(', ');
  const stats = db.prepare(`select count(*) as n, ${avgClauses} from fts`).get();
  upsert.run('fts_field_stats', JSON.stringify({
    N: stats?.n ?? 0,
    avgdl: Object.fromEntries(BM25F_FIELDS.map((field) => [field, stats?.[field] || 1])),
  }));
  const meta = (key) => db.prepare('select value from meta where key = ?').get(key)?.value ?? '';
  await writeBmwSidecar(root, buildBmwFromDb(db, { build: meta('build'), tree: meta('tree') }));
}
