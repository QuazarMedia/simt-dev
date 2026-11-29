import assert from 'node:assert/strict';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { assembleBrief } from '../src/brief/assemble.mjs';
import { CSR_FILE, readCsrSnapshot } from '../src/index/csr-snapshot.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { renderMap } from '../src/index/map.mjs';
import { reindex } from '../src/index/store.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

async function buildSampleRepo() {
  const root = await tempDir('csr-snapshot-');
  const files = {
    'package.json': '{"name":"csr-fixture","type":"module"}\n',
    '.gitignore': '.simt/\n',
    'src/core/auth.mjs': 'export function verifyToken(raw) { return raw.length > 0; }\n',
    'src/core/session.mjs': "import { verifyToken } from './auth.mjs';\nexport function startSession(raw) { return verifyToken(raw); }\n",
    'src/api/login.mjs': "import { startSession } from '../core/session.mjs';\nexport function handleLogin(raw) { return startSession(raw); }\n",
    'test/login.test.mjs': "import { handleLogin } from '../src/api/login.mjs';\nexport function run() { return handleLogin('x'); }\n",
  };
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
  await ensureGit(root);
  await writeFile(join(root, 'src/core/auth.mjs'), 'export function verifyToken(raw) { return raw.length > 1; }\n');
  await writeFile(join(root, 'src/core/session.mjs'), "import { verifyToken } from './auth.mjs';\nexport function startSession(raw) { return verifyToken(raw) && true; }\n");
  await git(['add', '.'], { cwd: root });
  await git(['commit', '-qm', 'tighten auth token check'], { cwd: root });
  await reindex(root, { fielded: true });
  return root;
}

test('reindex writes graph.csr and loadLiveGraph produces byte-identical rankings with or without snapshot', async () => {
  const root = await buildSampleRepo();
  const csrStat = await stat(join(root, CSR_FILE));
  assert.ok(csrStat.size > 32);

  const csr = await readCsrSnapshot(root);
  assert.ok(csr);
  assert.equal(csr.csrView.fileCount, 6);

  const liveWithCsr = await loadLiveGraph(root, {
    fielded: true, nativeLexical: true, binding: true, cochange: true,
  });
  assert.ok(liveWithCsr.csrView);

  const opts = {
    commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, explain: true,
  };
  const task = 'verifyToken login session';
  const mapWithCsr = await rankMapV2(root, liveWithCsr, task, opts);
  const renderedWithCsr = renderMap(mapWithCsr.ranked, liveWithCsr.csrView, { level: 'signatures', budget: 2048 });
  const briefWithCsr = await assembleBrief({ root, task, budget: 2048, build: false, federate: false, retrieval: 'v3' });

  // Remove graph.csr to force the SQLite fallback path and compare byte-for-byte.
  await rm(join(root, CSR_FILE));
  const liveNoCsr = await loadLiveGraph(root, {
    fielded: true, nativeLexical: true, binding: true, cochange: true,
  });
  assert.equal(liveNoCsr.csrView, undefined);
  const mapNoCsr = await rankMapV2(root, liveNoCsr, task, opts);
  const renderedNoCsr = renderMap(mapNoCsr.ranked, liveNoCsr.symbols, { level: 'signatures', budget: 2048 });
  const briefNoCsr = await assembleBrief({ root, task, budget: 2048, build: false, federate: false, retrieval: 'v3' });

  assert.deepEqual(mapWithCsr.ranked, mapNoCsr.ranked);
  assert.deepEqual(mapWithCsr.evidence, mapNoCsr.evidence);
  assert.equal(renderedWithCsr.text, renderedNoCsr.text);
  assert.equal(briefWithCsr.packed.text, briefNoCsr.packed.text);
});

test('corrupt or stale graph.csr falls back to SQLite and live overlay patches dirty worktree edits', async () => {
  const root = await buildSampleRepo();

  // Corrupt snapshot -> clean fallback.
  await writeFile(join(root, CSR_FILE), Buffer.from('BADMAGIC'));
  const fallback = await loadLiveGraph(root, {
    fielded: true, nativeLexical: true, binding: true, cochange: true,
  });
  assert.equal(fallback.csrView, undefined);
  assert.equal(fallback.files.length, 6);

  // Restore valid snapshot via reindex, then verify dirty edit overlays cleanly and matches SQLite.
  await reindex(root, { fielded: true });
  await writeFile(
    join(root, 'src/api/login.mjs'),
    "import { startSession } from '../core/session.mjs';\nexport function handleLogin(raw) { return startSession(raw); }\nexport function auditLedgerBalance() { return true; }\n",
  );
  const dirtyWithCsr = await loadLiveGraph(root, {
    fielded: true, nativeLexical: true, binding: true, cochange: true,
  });
  assert.ok(dirtyWithCsr.csrView);
  assert.equal(dirtyWithCsr._dirtySymbols, true);
  assert.ok(dirtyWithCsr.symbols.some((s) => s.name === 'auditLedgerBalance'));
  const rankedDirty = await rankMapV2(root, dirtyWithCsr, 'auditLedgerBalance', {
    commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true,
  });
  assert.equal(rankedDirty.ranked[0].path, 'src/api/login.mjs');

  await rm(join(root, CSR_FILE));
  const dirtyNoCsr = await loadLiveGraph(root, {
    fielded: true, nativeLexical: true, binding: true, cochange: true,
  });
  const rankedDirtyNoCsr = await rankMapV2(root, dirtyNoCsr, 'auditLedgerBalance', {
    commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true,
  });
  assert.deepEqual(rankedDirty.ranked, rankedDirtyNoCsr.ranked);
});
