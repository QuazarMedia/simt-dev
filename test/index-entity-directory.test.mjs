import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { searchEntityCandidates } from '../src/index/entities.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { readFieldedFts, readGraph, reindex } from '../src/index/store.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

test('path_suffixes and idx_symbols_folded_name serve entity lookups identically to in-memory overlay', async () => {
  const root = await tempDir('entity-dir-');
  const files = {
    'src/core/auth/verify.mjs': 'export function validateSessionSignature(tok) { return tok.length > 0; }\n',
    'src/core/billing/ledger.mjs': 'export function appendLedgerEntry(entry) { return entry; }\n',
    'src/api/auth/verify.mjs': 'export function handleVerifyRequest(req) { return req; }\n',
    'docs/München notes.md': '# Session verification\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const db = new DatabaseSync(join(root, SQLITE_FILE), { readOnly: true });
  try {
    const suffixCount = db.prepare('select count(*) as n from path_suffixes').get().n;
    assert.ok(suffixCount >= 8, `expected populated path_suffixes, got ${suffixCount}`);
    const row = db.prepare("select path from path_suffixes where suffix = 'billing/ledger.mjs'").get();
    assert.equal(row.path, 'src/core/billing/ledger.mjs');
    const folded = db.prepare("select path from path_suffixes where suffix = 'munchen notes.md'").get();
    assert.equal(folded.path, 'docs/München notes.md');
  } finally {
    db.close();
  }

  const graph = await readGraph(root);
  const fts = await readFieldedFts(root);
  const live = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  assert.equal(live._sqliteSynced, true);

  for (const task of [
    'Fix billing/ledger.mjs',
    'Fix core verify.mjs',
    'validateSessionSignature',
    'Edit "docs/munchen notes.md"',
    'handleVerifyRequest in api/auth/verify.mjs',
  ]) {
    const viaSqlite = await searchEntityCandidates(root, task, {
      files: live.files,
      csrView: live.csrView,
      _sqliteSynced: live._sqliteSynced,
      _dirtyPathSet: live._dirtyPathSet,
      _overlayFiles: live._overlayFiles,
      _overlaySymbols: live._overlaySymbols,
    });
    const viaMemory = await searchEntityCandidates(root, task, {
      files: graph.files,
      symbols: graph.symbols,
      fts,
    });
    assert.deepEqual(viaSqlite.anchors, viaMemory.anchors, task);
    assert.deepEqual(viaSqlite.candidates, viaMemory.candidates, task);
  }

  // Dirty worktree symbol edit overlays cleanly on top of SQLite entity directory.
  await writeFile(
    join(root, 'src/core/billing/ledger.mjs'),
    'export function appendLedgerEntry(entry) { return entry; }\nexport function reconcileQuarterTotals() { return 0; }\n',
  );
  const dirtyLive = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const dirtyEntity = await searchEntityCandidates(root, 'reconcileQuarterTotals', {
    files: dirtyLive.files,
    symbols: dirtyLive.symbols,
    csrView: dirtyLive.csrView,
    _sqliteSynced: dirtyLive._sqliteSynced,
    _dirtyPathSet: dirtyLive._dirtyPathSet,
    _overlayFiles: dirtyLive._overlayFiles,
    _overlaySymbols: dirtyLive._overlaySymbols,
  });
  assert.equal(dirtyEntity.candidates[0].path, 'src/core/billing/ledger.mjs');
  assert.equal(dirtyEntity.candidates[0].tier, 2);

  // Incremental reindex removes old suffixes on file deletion.
  await git(['rm', '-f', 'src/core/billing/ledger.mjs'], { cwd: root });
  await reindex(root, { fielded: true });
  const dbAfter = new DatabaseSync(join(root, SQLITE_FILE), { readOnly: true });
  try {
    const gone = dbAfter.prepare("select path from path_suffixes where suffix = 'billing/ledger.mjs'").all();
    assert.deepEqual(gone, []);
  } finally {
    dbAfter.close();
  }
});
