import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { assembleBrief } from '../src/brief/assemble.mjs';
import { writeChangeGrammar } from '../src/index/change-grammar.mjs';
import { SQLITE_FILE, reindex } from '../src/index/store.mjs';
import { ensureGit, tempDir } from './fixture.mjs';

test('composite intent projection locates tests, config, and docs from semantic code anchors', async () => {
  const root = await tempDir('brief-intent-proj-');
  const files = {
    'simt.json': '{"brief":{"retrieval":"v2"}}',
    'src/billing.mjs': 'export function chargeInvoice() { return true; } // invoice payment retry\n',
    'test/billing.test.mjs': "import { chargeInvoice } from '../src/billing.mjs';\n",
    'src/config/billing.json': '{"enabled":true}\n',
    'docs/guides/billing.md': '# Billing\nInvoice payment retry behavior.\n',
    'src/auth.mjs': 'export function authenticate() { return true; }\n',
    'test/auth.test.mjs': "import { authenticate } from '../src/auth.mjs';\n",
    'src/config/auth.json': '{"enabled":false}\n',
    'docs/guides/auth.md': '# Auth\nAuthentication guide.\n',
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const task = 'Fix invoice payment retry logic, add regression tests for invoice retry, enable billing in the config, and document invoice retry in the guide';
  const result = await assembleBrief({ root, task, retrieval: 'v2', budget: 4096 });
  assert.equal(result.composite.subtasks.length, 4);
  const [t1, t2, t3, t4] = result.composite.subtasks;
  assert.equal(t1.files[0].path, 'src/billing.mjs');
  assert.equal(t2.files[0].path, 'test/billing.test.mjs');
  assert.equal(t3.files[0].path, 'src/config/billing.json');
  assert.equal(t4.files[0].path, 'docs/guides/billing.md');
});

test('negative-scope exclusions apply across projected test and config targets', async () => {
  const root = await tempDir('brief-intent-excl-');
  const files = {
    'simt.json': '{"brief":{"retrieval":"v2"}}',
    'src/cache.mjs': 'export function evictCache() { return 1; } // cache eviction\n',
    'test/cache.test.mjs': "import { evictCache } from '../src/cache.mjs';\n",
    'src/config/cache.json': '{"enabled":true}\n',
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const task = 'Fix cache eviction and update config without modifying src/config/cache.json';
  const result = await assembleBrief({ root, task, retrieval: 'v2' });
  const configSubtask = result.composite.subtasks[1];
  assert.ok(!configSubtask.files.some(({ path }) => path === 'src/config/cache.json'));
});

test('v4 composite intent projection instantiates mined change_grammar rules from code anchors with fallback', async () => {
  const root = await tempDir('brief-v4-grammar-proj-');
  const files = {
    'src/handlers/ledger.mjs': 'export function postLedgerEntry() { return true; } // double entry ledger posting\n',
    'test/integration_ledger.test.mjs': "import { test } from 'node:test';\n",
    'docs/runbooks/ledger_guide.md': '# Runbook\nOperational steps.\n',
    'config/ledger_settings.json': '{"strict":true}\n',
    'src/handlers/other.mjs': 'export function noopOther() { return false; }\n',
    'test/other.test.mjs': "import { noopOther } from '../src/handlers/other.mjs';\n",
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const db = new DatabaseSync(join(root, SQLITE_FILE));
  writeChangeGrammar(db, [
    { lhs: 'src/handlers/{x}.mjs', rhs: 'test/integration_{x}.test.mjs', support: 5, confidence: 0.9, lift: 4.0 },
    { lhs: 'src/handlers/{x}.mjs', rhs: 'docs/runbooks/{x}_guide.md', support: 4, confidence: 0.85, lift: 3.5 },
    { lhs: 'src/handlers/{x}.mjs', rhs: 'config/{x}_settings.json', support: 4, confidence: 0.8, lift: 3.0 },
  ]);
  db.close();

  const task = 'Fix double entry ledger posting, add regression tests for ledger posting, update config for ledger posting, and document ledger posting';
  const result = await assembleBrief({ root, task, retrieval: 'v4', budget: 4096 });
  assert.equal(result.composite.retrieval, 'v4');
  assert.equal(result.composite.subtasks.length, 4);

  const [codeTask, testTask, configTask, docsTask] = result.composite.subtasks;
  assert.equal(codeTask.files[0].path, 'src/handlers/ledger.mjs');
  assert.equal(testTask.files[0].path, 'test/integration_ledger.test.mjs');
  assert.equal(configTask.files[0].path, 'config/ledger_settings.json');
  assert.equal(docsTask.files[0].path, 'docs/runbooks/ledger_guide.md');
  assert.ok(testTask.evidence.some((e) => e.path === 'test/integration_ledger.test.mjs' && e.channels.change_grammar));

  // Unmatched anchor falls back cleanly to projectByRole
  const fallbackRes = await assembleBrief({ root, task: 'Update noopOther and add tests for noopOther', retrieval: 'v4', budget: 4096 });
  assert.equal(fallbackRes.composite.subtasks[1].files[0].path, 'test/other.test.mjs');
});

test('v4/v5 precision-gated role projection protects rank-1 code hits on mixed code+test subtasks and rejects weak grammar rules', async () => {
  const root = await tempDir('brief-v5-precision-proj-');
  const files = {
    'src/handlers/ledger.mjs': 'export function postLedgerEntry() { return true; } // double entry ledger posting\n',
    'test/integration_ledger.test.mjs': "import { postLedgerEntry } from '../src/handlers/ledger.mjs';\n",
    'test/unrelated_smoke.test.mjs': "import { test } from 'node:test';\n",
    'src/handlers/scheduler.mjs': 'export function scheduleBatch(items) { return items; }\n',
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const db = new DatabaseSync(join(root, SQLITE_FILE));
  writeChangeGrammar(db, [
    // Low-confidence / low-lift rule must be rejected by X13 precision gate
    { lhs: 'src/handlers/{x}.mjs', rhs: 'test/unrelated_smoke.test.mjs', support: 3, confidence: 0.45, lift: 2.2 },
    // High-precision corroborated rule
    { lhs: 'src/handlers/{x}.mjs', rhs: 'test/integration_{x}.test.mjs', support: 5, confidence: 0.9, lift: 4.0 },
  ]);
  db.close();

  const mixedTask = '- fix(handlers): postLedgerEntry ledger posting with tests.\n- fix(handlers): scheduleBatch batching.';
  const res = await assembleBrief({ root, task: mixedTask, retrieval: 'v5', budget: 4096 });
  assert.equal(res.composite.retrieval, 'v5');
  assert.equal(res.composite.subtasks[0].files[0].path, 'src/handlers/ledger.mjs');
  assert.ok(res.composite.subtasks[0].files.some((f, i) => i >= 1 && f.path === 'test/integration_ledger.test.mjs'));
  assert.ok(!res.composite.subtasks[0].files.some((f) => f.path === 'test/unrelated_smoke.test.mjs'));
});
