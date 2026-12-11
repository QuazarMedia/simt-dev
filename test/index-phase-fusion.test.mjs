import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { guardHistoricalHits } from '../src/index/channels.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { PHASE_FAMILY_RESIDUAL, PHASE_MAX_PHI, fusePhaseChannels } from '../src/index/phase-fusion.mjs';
import { tuneFamilyWeights } from '../src/index/ranker-guard.mjs';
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

test('LF09: strong bm25f lead beats three rank-15/rank-24 secondary hits and keeps >= 15:1 head-to-tail discrimination', () => {
  assert.equal(PHASE_MAX_PHI.bm25f, 2.0);
  assert.equal(PHASE_MAX_PHI.entity, 2.0);
  assert.equal(PHASE_MAX_PHI.stem, 2.0);
  assert.equal(PHASE_MAX_PHI.ccae, 0.9);

  const makeTail = (prefix, count, targetRank) => {
    const items = [];
    for (let i = 0; i < count; i += 1) {
      if (i + 1 === targetRank) items.push({ path: 'src/distractor.mjs', score: 0.4 });
      else items.push({ path: `src/${prefix}-${i}.mjs`, score: Math.max(0.1, 10 - i * 0.45) });
    }
    return items;
  };

  const bmItems = [
    { path: 'src/gold.mjs', score: 20 },
    { path: 'src/second.mjs', score: 5 },
    ...Array.from({ length: 22 }, (_, i) => ({
      path: i === 20 ? 'src/distractor.mjs' : `src/bm-pad-${i}.mjs`,
      score: Math.max(0.2, 2.0 - i * 0.08),
    })),
  ];

  const res = fusePhaseChannels([
    { id: 'bm25f', weight: 2.35, items: bmItems },
    { id: 'commit_ir', weight: 0.70, items: makeTail('cir', 20, 15) },
    { id: 'code_lsa', weight: 0.75, items: makeTail('lsa', 26, 24) },
    { id: 'directional', weight: 0.90, items: makeTail('dir', 26, 24) },
  ]);

  assert.equal(res.ranked[0].path, 'src/gold.mjs');
  const goldContrib = res.phaseContribs.get('src/gold.mjs').channels.bm25f.contrib;
  const tailContrib = res.phaseContribs.get('src/distractor.mjs').channels.bm25f.contrib;
  assert.ok(goldContrib / tailContrib >= 15, `expected >= 15:1 head-to-tail ratio, got ${(goldContrib / tailContrib).toFixed(2)}`);
  assert.equal(res.phaseContribs.get('src/distractor.mjs').familyConsensusCount, 0);
});

test('LF09: tuneFamilyWeights evaluates candidate weights identically to fusePhaseChannels', () => {
  const examples = [];
  for (let i = 0; i < 40; i += 1) {
    const fold = i < 24 ? 'train' : 'holdout';
    const lists = [
      {
        id: 'bm25f',
        weight: 1.0,
        items: [
          { path: 'src/lex-trap.mjs', score: 9 },
          { path: 'src/other.mjs', score: 2 },
          { path: 'src/hist-gold.mjs', score: 1 },
        ],
      },
      {
        id: 'commit_walk',
        weight: 1.0,
        items: [
          { path: 'src/hist-gold.mjs', score: 9 },
          { path: 'src/lex-trap.mjs', score: 0.1 },
        ],
      },
    ];
    examples.push({
      sha: `tw-${i}`,
      fold,
      positives: ['src/hist-gold.mjs'],
      lists,
      candidates: [
        { path: 'src/lex-trap.mjs', label: 0, channels: { bm25f: { rank: 1, score: 9 }, commit_walk: { rank: 2, score: 0.1 } } },
        { path: 'src/hist-gold.mjs', label: 1, channels: { bm25f: { rank: 3, score: 1 }, commit_walk: { rank: 1, score: 9 } } },
        { path: 'src/other.mjs', label: 0, channels: { bm25f: { rank: 2, score: 2 } } },
      ],
    });
  }
  const tuned = tuneFamilyWeights(examples);
  assert.equal(tuned.adopted, 1);
  const holdout = examples.filter((e) => e.fold === 'holdout');
  for (const ex of holdout) {
    const direct = fusePhaseChannels(ex.lists, { familyWeights: tuned.familyWeights }).ranked;
    assert.equal(direct[0].path, 'src/hist-gold.mjs');
  }
});


test('CCAE adds bounded energy to direct lexical evidence and can still introduce a file', () => {
  const lexical = { id: 'bm25f', weight: 1, items: [{ path: 'src/current.mjs', score: 10 }] };
  const expansion = { id: 'ccae', weight: 10, items: [
    { path: 'src/current.mjs', score: 1 },
    { path: 'src/discovered.mjs', score: 1 },
  ] };
  const baseline = fusePhaseChannels([lexical]);
  const fused = fusePhaseChannels([lexical, expansion]);
  const direct = baseline.phaseContribs.get('src/current.mjs').channels.bm25f.contrib;
  const added = fused.phaseContribs.get('src/current.mjs').channels.ccae.contrib;
  assert.ok(added > 0 && added <= direct * 0.35 + 1e-6);
  assert.ok(fused.phaseContribs.get('src/discovered.mjs').channels.ccae.contrib > added);
});

const mk = (paths, base = 10) => paths.map((path, i) => ({ path, score: base - i * 0.5 }));

test('files with identical evidence get identical contributions whatever their paths', () => {
  const tied = [{ path: 'src/lead.mjs', score: 9 }, { path: 'bin/c.mjs', score: 5 }, { path: 'src/c.mjs', score: 5 }, { path: 'src/z.mjs', score: 1 }];
  const { phaseContribs } = fusePhaseChannels([
    { id: 'bm25f', weight: 2, items: tied },
    { id: 'commit_ir', weight: 1, items: tied.map((e) => ({ ...e, commits: [{ sha: 's1' }] })) },
  ]);
  const a = phaseContribs.get('bin/c.mjs');
  const b = phaseContribs.get('src/c.mjs');
  assert.deepEqual(a, { ...b, channels: a.channels });
  assert.deepEqual(a.channels, b.channels);
  assert.equal(a.consensusMult, b.consensusMult);
});

test('dev:ADR-303 pins the residual family weights and the commit_ir ceiling', () => {
  assert.deepEqual({ ...PHASE_FAMILY_RESIDUAL }, { F_lex: 1.0, F_hist: 0.65, F_sem: 0.50, F_graph: 1.0 });
  assert.equal(PHASE_MAX_PHI.commit_ir, 2.0);
});

test('a stem hit on the rival does not change the consensus damping margin', () => {
  const bm = [{ path: 'src/lead.mjs', score: 10 }, { path: 'src/rival.mjs', score: 4 }];
  const without = fusePhaseChannels([{ id: 'bm25f', weight: 2, items: bm }]);
  const withStem = fusePhaseChannels([
    { id: 'bm25f', weight: 2, items: bm },
    { id: 'stem', weight: 1, items: [{ path: 'src/rival.mjs', score: 5 }] },
  ]);
  assert.equal(withStem.phaseContribs.get('src/rival.mjs').lexTop1Margin, without.phaseContribs.get('src/rival.mjs').lexTop1Margin);
});

test('dev:ADR-303: a commit read by two history channels adds its residual through each', () => {
  const ir = { id: 'commit_ir', weight: 1, items: mk(['src/a.mjs', 'src/b.mjs']).map((e) => ({ ...e, commits: [{ sha: 'c1' }] })) };
  const walk = { id: 'commit_walk', weight: 1, items: mk(['src/a.mjs', 'src/b.mjs']).map((e) => ({ ...e, commits: ['c1'] })) };
  const fused = fusePhaseChannels([ir, walk]).phaseContribs.get('src/a.mjs');
  const { commit_ir: irPart, commit_walk: walkPart } = fused.channels;
  const expected = Math.max(irPart.contrib, walkPart.contrib) + PHASE_FAMILY_RESIDUAL.F_hist * Math.min(irPart.contrib, walkPart.contrib);
  assert.ok(Math.abs(fused.baseScore - expected) < 1e-5, `${fused.baseScore} vs ${expected}`);
});

test('guardHistoricalHits checks every tied head, so a path that sorts first cannot hide a documentation head', () => {
  const lexical = [{ path: 'src/a.mjs', score: 1 }];
  const run = (code) => guardHistoricalHits({
    exactAnchor: false, top1Margin: 0.1, tier1: [], lexical, translationHits: [], intent: 'bugfix',
    commitHits: [
      { path: code, score: 1, commits: ['c1'] },
      { path: 'docs/note.md', score: 1, commits: ['c1'] },
    ],
  });
  assert.deepEqual([...run('bin/c.mjs').guardedDocPaths], ['docs/note.md']);
  assert.deepEqual([...run('src/c.mjs').guardedDocPaths], ['docs/note.md']);
});
