import assert from 'node:assert/strict';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';

import { deliverPrompt } from '../src/agenthooks/prompt.mjs';
import { adapter } from '../src/agenthooks/render.mjs';
import { assembleBrief } from '../src/brief/assemble.mjs';
import { prepareMapStructure, rankMapV2 } from '../src/index/map-v2.mjs';
import { readBuildMeta } from '../src/index/persist.mjs';
import { readRankerSupportBatch } from '../src/index/ranker-guard.mjs';
import { readFieldedFts, readGraph, reindex } from '../src/index/store.mjs';
import { explainGovernance, walkReverseImports } from '../src/index/why-graph.mjs';
import { FINGERPRINT_CACHE_FILE, readCachedFingerprint } from '../src/resolve/fingerprint-cache.mjs';
import { ensureGit, tempDir } from './fixture.mjs';

test('why-graph reverse 2-hop walk handles 10,000 edges in <= 15 ms without SQLite DB allocation', async () => {
  const root = await tempDir('scale-why-10k-');
  await mkdir(join(root, 'src/commands'), { recursive: true });
  await writeFile(join(root, 'src/target.mjs'), 'export const target = 1;\n');
  await writeFile(join(root, 'src/commands/status.mjs'), "import '../target.mjs';\n");
  await ensureGit(root);
  await reindex(root);

  const files = new Set(['src/target.mjs', 'src/commands/status.mjs']);
  const edges = [{ src: 'src/commands/status.mjs', dst: 'src/target.mjs', kind: 'import' }];
  for (let i = 0; i < 10000; i += 1) {
    const a = `src/mod-${i}.mjs`;
    const b = `src/mod-${(i + 1) % 10000}.mjs`;
    files.add(a);
    edges.push({ src: a, dst: b, kind: 'import' });
  }
  const ctx = { files, commands: new Set(['status']), roots: ['src'] };

  walkReverseImports(edges, ['src/target.mjs']);
  const times = [];
  for (let i = 0; i < 5; i += 1) {
    const start = performance.now();
    const walked = walkReverseImports(edges, ['src/target.mjs']);
    times.push(performance.now() - start);
    assert.ok(walked.some(({ path }) => path === 'src/commands/status.mjs'));
  }
  times.sort((a, b) => a - b);
  const median = times[2];
  assert.ok(median <= 15, `10k-edge walkReverseImports median ${median.toFixed(2)} ms exceeded 15 ms`);

  const explained = await explainGovernance(root, ['src/target.mjs'], ctx, { graph: { edges } });
  assert.ok(explained.witnesses);
});

test('SQLite-native rankMapV2 matches in-memory ranking parity including conceptual coupling', async () => {
  const root = await tempDir('scale-map-parity-');
  const files = {
    'src/auth.mjs': 'export function rotateJwt() { return 1; }\n// session token expiry renewal\n',
    'src/session.mjs': '// session token expiry renewal\nexport function renew() { return 2; }\n',
    'src/caller.mjs': "import { rotateJwt } from './auth.mjs';\nexport function run() { return rotateJwt(); }\n",
    'src/unrelated.mjs': 'export const unrelated = true;\n',
  };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const base = await readGraph(root);
  const fts = await readFieldedFts(root);

  const nativeResult = await rankMapV2(root, { ...base, nativeLexical: true, fieldedRows: [] }, 'rotateJwt', { explain: true });
  const memoryResult = await rankMapV2(root, { ...base, nativeLexical: false, fieldedRows: fts }, 'rotateJwt', {
    explain: true,
    structure: prepareMapStructure(base),
  });

  assert.deepEqual(
    nativeResult.ranked.map(({ path }) => path),
    memoryResult.ranked.map(({ path }) => path),
  );
  const nativeSession = nativeResult.evidence.find(({ path }) => path === 'src/session.mjs');
  const memSession = memoryResult.evidence.find(({ path }) => path === 'src/session.mjs');
  assert.ok(nativeSession?.channels?.coupling?.conceptual > 0);
  assert.ok(Math.abs(nativeSession.channels.coupling.conceptual - memSession.channels.coupling.conceptual) < 1e-6);
});

test('seeded structure rankMapV2 stays fast on 10,000-node in-memory graph', async () => {
  const files = [];
  const edges = [];
  const symbolEdges = [];
  const symbols = [];
  const fieldedRows = [];
  for (let i = 0; i < 10000; i += 1) {
    const path = `src/pkg-${i % 50}/mod-${i}.mjs`;
    files.push({ path });
    symbols.push({ path, name: `fn${i}`, exported: 1, line: 1 });
    if (i > 0) {
      const prev = `src/pkg-${(i - 1) % 50}/mod-${i - 1}.mjs`;
      edges.push({ src: path, dst: prev, kind: 'import' });
      symbolEdges.push({ src: `file:${path}`, dst: `file:${prev}`, kind: 'imports_symbol' });
    }
  }
  fieldedRows.push({
    kind: 'code',
    ref: 'src/pkg-0/mod-0.mjs',
    path_tokens: 'src pkg mod',
    symbol_names: 'fn0',
    qual_names: '',
    signatures: 'export function fn0',
    headings: '',
    body: 'target token rotation',
  });
  const graph = {
    files,
    symbols,
    edges,
    symbolGraph: { edges: symbolEdges },
    fieldedRows,
    nativeLexical: false,
  };
  await rankMapV2('.', graph, 'target token rotation');
  const times = [];
  for (let i = 0; i < 5; i += 1) {
    const start = performance.now();
    const res = await rankMapV2('.', graph, 'target token rotation');
    times.push(performance.now() - start);
    assert.equal(res.ranked[0].path, 'src/pkg-0/mod-0.mjs');
  }
  times.sort((a, b) => a - b);
  assert.ok(times[2] <= 80, `10k-node rankMapV2 median ${times[2].toFixed(2)} ms exceeded 80 ms`);
});

test('X16(a): fingerprint cache invalidates on package.json, simt.json, and dirty worktree edits', async () => {
  const root = await tempDir('x16-fp-cache-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fp-cache', type: 'module' }, null, 2) + '\n');
  await writeFile(join(root, 'simt.json'), JSON.stringify({ brief: { retrieval: 'v4' } }, null, 2) + '\n');
  await writeFile(join(root, 'src/app.mjs'), 'export function main() { return 1; }\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const first = await readCachedFingerprint(root);
  assert.ok(first.stack.includes('node'));
  assert.equal(first.manifest.brief.retrieval, 'v4');
  const cacheStat1 = await stat(join(root, FINGERPRINT_CACHE_FILE));
  assert.ok(cacheStat1.size > 0);

  // Clean repeat hits cache without changing cache file key.
  const second = await readCachedFingerprint(root);
  assert.deepEqual(second, first);

  // Touching package.json with a new dependency invalidates fingerprint.json immediately.
  await writeFile(
    join(root, 'package.json'),
    JSON.stringify({ name: 'fp-cache', type: 'module', dependencies: { react: '^18.0.0' } }, null, 2) + '\n',
  );
  const afterPkg = await readCachedFingerprint(root);
  assert.ok(afterPkg.stack.includes('react'), `expected react stack after package.json edit, got ${JSON.stringify(afterPkg.stack)}`);

  // Touching simt.json updates cached manifest immediately.
  await writeFile(join(root, 'simt.json'), JSON.stringify({ brief: { retrieval: 'v4', bytes: 1200 } }, null, 2) + '\n');
  const afterManifest = await readCachedFingerprint(root);
  assert.equal(afterManifest.manifest.brief.bytes, 1200);

  // Dirtying a new marker file invalidates even without touching package.json or simt.json.
  await writeFile(join(root, 'pyproject.toml'), '[project]\nname = "fp-cache"\n');
  const afterDirty = await readCachedFingerprint(root);
  assert.ok(afterDirty.stack.includes('python'), `expected python after pyproject.toml, got ${JSON.stringify(afterDirty.stack)}`);
});

test('X16(b): cached generatedRegions updates live on uncommitted edits without reindex', async () => {
  const root = await tempDir('x16-gen-regions-');
  const region = '<!-- simt:begin -->\n<!-- simt:generated -->\nRule text\n<!-- simt:end -->\n';
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'gen-regions', type: 'module' }, null, 2) + '\n');
  await writeFile(join(root, 'simt.json'), JSON.stringify({ brief: { retrieval: 'v4' } }, null, 2) + '\n');
  await writeFile(join(root, 'AGENTS.md'), `# Repo\n\n${region}`);
  await writeFile(join(root, 'NOTES.md'), '# Notes\n\nPlain notes.\n');
  await writeFile(join(root, 'src/core.mjs'), 'export function runCore() { return true; }\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const meta = await readBuildMeta(root);
  assert.deepEqual(JSON.parse(meta.meta.generated_regions_json), ['AGENTS.md']);

  const warm = await assembleBrief({ root, task: 'Fix runCore', retrieval: 'v4', build: false, federate: false });
  assert.ok(warm.sections.CAUTIONS.some((l) => l.includes('AGENTS.md') && !l.includes('NOTES.md')), warm.packed.text);

  // Uncommitted edit adding a valid region in NOTES.md updates CAUTIONS immediately without reindex.
  await writeFile(join(root, 'NOTES.md'), `# Notes\n\n${region}`);
  const afterAdd = await assembleBrief({ root, task: 'Fix runCore', retrieval: 'v4', build: false, federate: false });
  assert.ok(
    afterAdd.sections.CAUTIONS.some((l) => l.includes('AGENTS.md') && l.includes('NOTES.md')),
    afterAdd.packed.text,
  );

  // Uncommitted edit removing the region from AGENTS.md updates CAUTIONS immediately without reindex.
  await writeFile(join(root, 'AGENTS.md'), '# Repo\n\nHand edited only.\n');
  const afterRemove = await assembleBrief({ root, task: 'Fix runCore', retrieval: 'v4', build: false, federate: false });
  assert.ok(
    afterRemove.sections.CAUTIONS.some((l) => l.includes('NOTES.md') && !l.includes('AGENTS.md')),
    afterRemove.packed.text,
  );

  // Prompt delivery + single-open batch reader execute cleanly on the same state.
  const support = await readRankerSupportBatch(root, { needGrammar: true, needCalibration: true, needRanker: true });
  assert.ok(Array.isArray(support.grammar));
  const promptRes = await deliverPrompt(adapter('claude'), { prompt: 'Fix runCore', cwd: root });
  assert.ok(promptRes.json?.hookSpecificOutput?.additionalContext?.includes('src/core.mjs'));
  assert.ok(JSON.parse(await readFile(join(root, FINGERPRINT_CACHE_FILE), 'utf8')).value.stack.includes('node'));
});
