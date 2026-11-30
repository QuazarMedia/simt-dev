import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { fusePhaseChannels } from '../src/index/phase-fusion.mjs';
import { reindex } from '../src/index/store.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

test('PhaseGraph preserves large score margins over near-ties unlike rank-only fusion', () => {
  const { ranked, phaseContribs } = fusePhaseChannels([
    {
      id: 'bm25f',
      weight: 2.0,
      items: [
        { path: 'src/strong.mjs', score: 20.0 },
        { path: 'src/mid.mjs', score: 2.0 },
        { path: 'src/tail.mjs', score: 1.5 },
        { path: 'src/tail2.mjs', score: 1.4 },
        { path: 'src/tail3.mjs', score: 1.3 },
        { path: 'src/tail4.mjs', score: 1.2 },
        { path: 'src/tail5.mjs', score: 1.1 },
        { path: 'src/tail6.mjs', score: 1.0 },
      ],
    },
    {
      id: 'commit_ir',
      weight: 2.0,
      items: [
        { path: 'src/flat.mjs', score: 5.1 },
        { path: 'src/flat2.mjs', score: 5.0 },
        { path: 'src/flat3.mjs', score: 4.9 },
        { path: 'src/flat4.mjs', score: 4.8 },
        { path: 'src/flat5.mjs', score: 4.7 },
        { path: 'src/flat6.mjs', score: 4.6 },
        { path: 'src/flat7.mjs', score: 4.5 },
        { path: 'src/flat8.mjs', score: 4.4 },
      ],
    },
  ]);

  assert.equal(ranked[0].path, 'src/strong.mjs');
  assert.ok(ranked[0].rank > ranked.find((r) => r.path === 'src/flat.mjs').rank);
  assert.ok(phaseContribs.get('src/strong.mjs').channels.bm25f.normScore > 0.7);
});

test('PhaseGraph prevents intra-family double-counting vs orthogonal cross-family consensus', () => {
  const sameFamily = fusePhaseChannels([
    {
      id: 'commit_ir',
      weight: 1.0,
      items: [
        { path: 'src/target.mjs', score: 10 },
        { path: 'src/other1.mjs', score: 1 },
      ],
    },
    {
      id: 'hyper_walk',
      weight: 1.0,
      items: [
        { path: 'src/target.mjs', score: 10 },
        { path: 'src/other2.mjs', score: 1 },
      ],
    },
  ]);

  const crossFamily = fusePhaseChannels([
    {
      id: 'commit_ir',
      weight: 1.0,
      items: [
        { path: 'src/target.mjs', score: 10 },
        { path: 'src/other1.mjs', score: 1 },
      ],
    },
    {
      id: 'code_lsa',
      weight: 1.0,
      items: [
        { path: 'src/target.mjs', score: 10 },
        { path: 'src/other2.mjs', score: 1 },
      ],
    },
  ]);

  assert.equal(sameFamily.phaseContribs.get('src/target.mjs').familyConsensusCount, 1);
  assert.equal(sameFamily.phaseContribs.get('src/target.mjs').consensusMult, 1);
  assert.equal(crossFamily.phaseContribs.get('src/target.mjs').familyConsensusCount, 2);
  assert.equal(crossFamily.phaseContribs.get('src/target.mjs').consensusMult, 1.14);
  assert.ok(crossFamily.ranked[0].rank > sameFamily.ranked[0].rank);
});

test('PhaseGraph handles 1-item, equal-score, and tie-break cases without NaN or Infinity', () => {
  const deg = fusePhaseChannels([
    { id: 'entity', weight: 3, items: [{ path: 'src/only.mjs', score: 4.0 }] },
    {
      id: 'bm25f',
      weight: 2,
      items: [
        { path: 'src/z.mjs', score: 2.5 },
        { path: 'src/a.mjs', score: 2.5 },
      ],
    },
    {
      id: 'commit_ir',
      weight: 2,
      items: [
        { path: 'src/a.mjs', score: 2.5 },
        { path: 'src/z.mjs', score: 2.5 },
      ],
    },
  ]);

  assert.equal(deg.ranked.length, 3);
  for (const row of deg.ranked) {
    assert.ok(Number.isFinite(row.rank), `expected finite rank for ${row.path}`);
  }
  const idxA = deg.ranked.findIndex((r) => r.path === 'src/a.mjs');
  const idxZ = deg.ranked.findIndex((r) => r.path === 'src/z.mjs');
  assert.equal(deg.ranked[idxA].rank, deg.ranked[idxZ].rank);
  assert.ok(idxA < idxZ);
});

test('rankMapV2 with phase-fusion lever populates PhaseGraph explain metadata', async () => {
  const root = await tempDir('phase-explain-');
  const files = {
    'package.json': '{"name":"phase-explain","type":"module"}\n',
    '.gitignore': '.simt/\n',
    'src/auth/token.mjs': 'export function verifyToken(raw) { return raw.length > 0; }\n',
    'src/auth/session.mjs': "import { verifyToken } from './token.mjs';\nexport function rotateSession(t) { return verifyToken(t); }\n",
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, body);
  }
  await ensureGit(root);
  await writeFile(join(root, 'src/auth/token.mjs'), 'export function verifyToken(raw) { return raw.length > 2; }\n');
  await git(['add', '.'], { cwd: root });
  await git(['commit', '-qm', 'tighten verifyToken length'], { cwd: root });
  await reindex(root, { fielded: true });

  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const mapped = await rankMapV2(root, graph, 'verifyToken session', {
    retrieval: 'v5',
    commitIr: true,
    conceptMap: true,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    explain: true,
  });
  assert.ok(mapped.evidence.length > 0);
  const top = mapped.evidence[0];
  assert.equal(typeof top.familyConsensusCount, 'number');
  const bm25f = top.channels.bm25f;
  assert.ok(bm25f);
  assert.equal(bm25f.family, 'F_lex');
  assert.equal(typeof bm25f.normScore, 'number');
  assert.equal(typeof bm25f.rankKernel, 'number');
  assert.equal(typeof bm25f.phi, 'number');
  assert.equal(typeof bm25f.contrib, 'number');
});
