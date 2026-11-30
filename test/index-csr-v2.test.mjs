import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { measureMapPhases } from '../packages/bench/src/retrieval-metrics.mjs';
import { CSR_FILE, readCsrSnapshot } from '../src/index/csr-snapshot.mjs';
import { buildEntityHashTables, lookupHashTable } from '../src/index/csr-v2-sections.mjs';
import { searchEntityCandidates } from '../src/index/entities.mjs';
import { nativeConceptualPartners } from '../src/index/lexical-store.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { resolveQueryTermWeights } from '../src/index/query-terms.mjs';
import { reindex } from '../src/index/store.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

async function buildCsrV2Repo() {
  const root = await tempDir('csr-v2-');
  const files = {
    'package.json': '{"name":"csr-v2-fixture","type":"module"}\n',
    '.gitignore': '.simt/\n',
    'src/core/auth.mjs': 'export function verifyToken(raw) { return raw.length > 0; }\n',
    'docs/café-notes.md': '# Café Notes\n\nAuth token expiry notes.\n',
    'src/core/session.mjs': "import { verifyToken } from './auth.mjs';\nexport function startSession(raw) { return verifyToken(raw); }\n",
    'src/billing/ledger.mjs': "import { startSession } from '../core/session.mjs';\nexport function postLedgerEntry(id) { return startSession(id); }\n",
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
  await git(['commit', '-qm', 'tighten auth verification'], { cwd: root });
  await reindex(root, { fielded: true });
  return root;
}

test('SIMTCSR2 header, Section A/B/C parity vs SQLite, and byte-identical determinism', async () => {
  const root = await buildCsrV2Repo();
  const raw1 = await readFile(join(root, CSR_FILE));
  assert.equal(raw1.toString('ascii', 0, 8), 'SIMTCSR2');
  assert.equal(raw1.readUInt32LE(8), 2);

  await rm(join(root, '.simt'), { recursive: true, force: true });
  await reindex(root, { fielded: true });
  const raw2 = await readFile(join(root, CSR_FILE));
  assert.ok(raw1.equals(raw2), 'graph.csr v2 must be byte-identical across clean reindex runs');

  const snap = await readCsrSnapshot(root);
  assert.ok(snap);
  assert.equal(snap.csrView.hasEntityHash, true);
  assert.equal(snap.csrView.hasConceptualNeighbors, true);
  assert.equal(snap.csrView.hasSymbolName('verifyToken'), true);
  assert.equal(snap.csrView.hasSymbolName('postLedgerEntry'), true);
  assert.equal(snap.csrView.hasSymbolName('nonexistentSymbolXYZ'), false);
  assert.equal(snap.csrView.hasStem('session'), true);
  assert.equal(snap.csrView.hasStem('café'), true);

  // Unicode normalization round-trip in Section A hash tables.
  const unicodeTables = buildEntityHashTables(['docs/café.md'], ['caféToken'], new Uint32Array([0, 1]));
  assert.deepEqual([...lookupHashTable(unicodeTables.symNameHash, 'cafetoken')], [0]);
  assert.deepEqual([...lookupHashTable(unicodeTables.suffixHash, 'cafe.md')], [0]);

  // Section B parity: incoming imports & symbol entrypoints.
  const imports = snap.csrView.importEdgesToTargets(['src/core/auth.mjs', 'src/core/session.mjs']);
  assert.deepEqual(
    imports.map(({ src, dst }) => `${src}->${dst}`),
    ['src/api/login.mjs->src/core/session.mjs', 'src/billing/ledger.mjs->src/core/session.mjs', 'src/core/session.mjs->src/core/auth.mjs'],
  );
  const entrypoints = snap.csrView.symbolEntrypointsForPaths(['src/core/auth.mjs']);
  assert.ok(entrypoints.size >= 1);

  // Section C parity: conceptualPartners matches nativeConceptualPartners.
  const anchors = new Set(['src/core/auth.mjs']);
  const csrPartners = snap.csrView.conceptualPartners(anchors, { limit: 60 });
  const sqlPartners = await nativeConceptualPartners(root, anchors, { limit: 60 });
  assert.deepEqual(csrPartners, sqlPartners);

  // Section A entity directory parity vs SQLite fallback.
  const csrEntities = await searchEntityCandidates(root, 'verifyToken session.mjs café-notes.md', {
    csrView: snap.csrView,
    _sqliteSynced: true,
    expectedBuild: snap.meta.build,
    expectedTree: snap.meta.tree,
  });
  await rm(join(root, CSR_FILE));
  const sqlEntities = await searchEntityCandidates(root, 'verifyToken session.mjs café-notes.md', {
    _sqliteSynced: true,
  });
  assert.deepEqual(csrEntities.anchors, sqlEntities.anchors);
});

test('clean loadLiveGraph + rankMapV2 + measureMapPhases never materialize filesArray/symbolsArray/edgesArray', async () => {
  const root = await buildCsrV2Repo();
  const graph = await loadLiveGraph(root, {
    fielded: true, nativeLexical: true, binding: true, cochange: true,
  });
  assert.ok(graph.csrView);
  assert.equal(graph._dirtyFiles, false);

  let filesCalled = 0;
  let symbolsCalled = 0;
  let edgesCalled = 0;
  let symEdgesCalled = 0;
  const origFiles = graph.csrView.filesArray.bind(graph.csrView);
  const origSymbols = graph.csrView.symbolsArray.bind(graph.csrView);
  const origEdges = graph.csrView.edgesArray.bind(graph.csrView);
  const origSymEdges = graph.csrView.symbolEdgesArray.bind(graph.csrView);
  graph.csrView.filesArray = () => { filesCalled += 1; return origFiles(); };
  graph.csrView.symbolsArray = () => { symbolsCalled += 1; return origSymbols(); };
  graph.csrView.edgesArray = () => { edgesCalled += 1; return origEdges(); };
  graph.csrView.symbolEdgesArray = () => { symEdgesCalled += 1; return origSymEdges(); };

  const mapped = await rankMapV2(root, graph, 'verifyToken session login', {
    retrieval: 'v5',
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
  });
  assert.ok(mapped.ranked.length > 0);
  assert.equal(filesCalled, 0, 'clean rankMapV2 must not materialize graph.files');
  assert.equal(symbolsCalled, 0, 'clean rankMapV2 must not materialize graph.symbols');
  assert.equal(edgesCalled, 0, 'clean rankMapV2 must not materialize graph.edges');
  assert.equal(symEdgesCalled, 0, 'clean rankMapV2 must not materialize symbolGraph.edges');

  const weights = await resolveQueryTermWeights(root, 'verifyToken session login', {
    csrView: graph.csrView,
    native: true,
  });
  assert.ok(weights.weights.size > 0);

  const phases = await measureMapPhases({ root, graph, task: 'verifyToken session login' });
  assert.ok(phases.ranked > 0);
  assert.equal(filesCalled, 0, 'measureMapPhases must not materialize graph.files');
  assert.equal(symbolsCalled, 0, 'measureMapPhases must not materialize graph.symbols');
  assert.equal(edgesCalled, 0, 'measureMapPhases must not materialize graph.edges');
  assert.equal(symEdgesCalled, 0, 'measureMapPhases must not materialize symbolGraph.edges');
});

test('readCsrSnapshot retains backward-compatible SIMTCSR1 reading', async () => {
  const root = await buildCsrV2Repo();
  const raw = await readFile(join(root, CSR_FILE));
  const v1 = Buffer.from(raw);
  v1.write('SIMTCSR1', 0, 'ascii');
  v1.writeUInt32LE(1, 8);
  await writeFile(join(root, CSR_FILE), v1);

  const snap = await readCsrSnapshot(root);
  assert.ok(snap);
  assert.equal(snap.csrView.hasEntityHash, false);
  assert.equal(snap.csrView.hasConceptualNeighbors, false);
  const graph = snap.materializeGraph();
  assert.equal(graph.files.length, 8);
  assert.ok(graph.csrView.importEdgesToTargets(['src/core/auth.mjs']).length >= 1);
});
