import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SQLITE_FILE } from '../src/index/persist.mjs';

// Rewrites the lexical rows in reverse so every tie in `fts` now resolves the opposite way
// under rowid order: the same corpus, as a rebuild that walked files in another order would store it.
export function reverseFtsRowOrder(root) {
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  try {
    const rows = db.prepare('select rowid as rid, * from fts order by rowid').all();
    const cols = Object.keys(rows[0]).filter((c) => c !== 'rid');
    const insertFts = db.prepare(`insert into fts(rowid, ${cols.join(', ')}) values (?, ${cols.map(() => '?').join(', ')})`);
    const insertMap = db.prepare('insert into fts_node_map(fts_rowid, node_id) values (?, ?)');
    db.exec('begin');
    db.exec('delete from fts');
    db.exec('delete from fts_node_map');
    rows.reverse().forEach((row, i) => {
      insertFts.run(i + 1, ...cols.map((c) => row[c]));
      insertMap.run(i + 1, row.node_id);
    });
    db.exec('commit');
  } finally {
    db.close();
  }
}
