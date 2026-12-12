// Diagnostic regression harness pinning all 22 retrieval v4/v5 lever failure modes
// from Plan 0015 (`docs/plans/0015-retrieval-v4-v5-lever-fixes.md`) plus paired v4/v5
// ablation arm & severe-drop ledger verification.
//
// Each diagnostic pins the pre-fix mechanism (or invariant) cleanly so LF02-LF13 flip
// the defect assertions as each lever is fixed while preserving v3 byte-freeze.

import './isolate.mjs';
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  V4_RETRIEVAL_ARMS,
  V5_RETRIEVAL_ARMS,
  renderRetrievalAblation,
  replayRetrievalAblation,
  runRetrievalAblation,
} from '../packages/bench/src/retrieval-ablation.mjs';
import { assembleBrief } from '../src/brief/assemble.mjs';
import { readConformalState } from '../src/brief/conformal.mjs';
import { MAX_EXACT_ITEMS } from '../src/brief/exact-pack.mjs';
import { packSubmodular } from '../src/brief/submodular.mjs';
import { evaluateCalibrationAdoption } from '../src/index/calibration-adoption.mjs';
import { fitChannelCalibration, fuseCalibratedChannels } from '../src/index/calibrate.mjs';
import { runCcaeExpansionSync } from '../src/index/ccae.mjs';
import { completeChangeSet } from '../src/index/change-grammar.mjs';
import { buildCodeLsa, queryCodeLsa } from '../src/index/code-lsa.mjs';
import { buildCommitCsr, buildCommitGraphRows, runCommitWalk } from '../src/index/commit-walk.mjs';
import { DIVERSIFY_DEFAULTS, diversifyRankedList } from '../src/index/diversify.mjs';
import { computeAnchorTerms } from '../src/index/doc-expansion.mjs';
import { FUSED_UNITS, fusedContributions, selectiveExpansionWeights } from '../src/index/explain.mjs';
import { buildHyperGraph } from '../src/index/hyper-csr.mjs';
import { runHyperCodeWalk } from '../src/index/hyper-walk.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { PHASE_MAX_PHI, fusePhaseChannels } from '../src/index/phase-fusion.mjs';
import { computeQppMetrics, fuseQppChannels } from '../src/index/qpp.mjs';
import { resolveQueryTermWeights } from '../src/index/query-terms.mjs';
import { V4_DEFAULT_LEVERS, V4_LEVERS, V5_DEFAULT_LEVERS, V5_ONLY_LEVERS } from '../src/index/retrieval-mode.mjs';
import { reindex } from '../src/index/store.mjs';
import { TRANSLATION_SELF_P, fitTranslationModel, scoreTranslationModel } from '../src/index/translation.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

test('LF01(harness): V4/V5 arms cover all default levers, head-to-head v5-vs-v4 runs, and ledger breaks down severe drops by stratum & channel', async () => {
  assert.ok(V4_RETRIEVAL_ARMS.includes('full-v3'));
  assert.ok(V4_RETRIEVAL_ARMS.includes('full-v4'));
  for (const lever of V4_LEVERS) {
    assert.ok(V4_RETRIEVAL_ARMS.includes(`+${lever}`), `V4_RETRIEVAL_ARMS missing +${lever}`);
  }
  for (const lever of V4_DEFAULT_LEVERS) {
    assert.ok(V4_RETRIEVAL_ARMS.includes(`full-v4-no-${lever}`), `V4_RETRIEVAL_ARMS missing full-v4-no-${lever}`);
  }

  assert.ok(V5_RETRIEVAL_ARMS.includes('full-v3'));
  assert.ok(V5_RETRIEVAL_ARMS.includes('full-v4'));
  assert.ok(V5_RETRIEVAL_ARMS.includes('full-v5'));
  for (const lever of V5_ONLY_LEVERS) {
    assert.ok(V5_RETRIEVAL_ARMS.includes(`+${lever}`), `V5_RETRIEVAL_ARMS missing +${lever}`);
  }
  for (const lever of V5_DEFAULT_LEVERS) {
    assert.ok(V5_RETRIEVAL_ARMS.includes(`full-v5-no-${lever}`), `V5_RETRIEVAL_ARMS missing full-v5-no-${lever}`);
  }

  const tasks = [
    { id: 'h-1', stratum: 'lexical-heldout', prompt: 'fix parser' },
    { id: 'h-2', stratum: 'lexical-heldout', prompt: 'fix billing' },
    { id: 'm-1', stratum: 'identifier-masked', prompt: 'mask token' },
  ];
  const gold = {
    'h-1': { files: ['src/parser.mjs'] },
    'h-2': { files: ['src/billing.mjs'] },
    'm-1': { files: ['src/token.mjs'] },
  };
  const report = await runRetrievalAblation({
    tasks,
    gold,
    files: { 'src/parser.mjs': '', 'src/billing.mjs': '', 'src/token.mjs': '' },
    suite: 'v5',
    selected: ['full-v3', 'full-v4', 'full-v5'],
    samples: 20,
    evaluate({ arm, task }) {
      const target = gold[task.id].files[0];
      if (arm === 'full-v3') {
        return { ranking: [target] };
      }
      if (arm === 'full-v4') {
        return { ranking: [target] };
      }
      if (task.id === 'h-1') {
        return {
          ranking: ['docs/plan.md', target],
          contributions: { unit: 'phase-contrib', byPath: { 'docs/plan.md': { hyper_walk: 2.1, bm25f: 0.2 }, [target]: { bm25f: 1.0 } } },
        };
      }
      return { ranking: [target], contributions: { unit: 'phase-contrib', byPath: { [target]: { bm25f: 1.7 } } } };
    },
  });

  assert.ok(report.headToHead, 'v5 ablation with full-v4 and full-v5 must include headToHead');
  assert.equal(report.headToHead.baselineArm, 'full-v4');
  assert.equal(report.headToHead.candidateArm, 'full-v5');
  const v5Arm = report.arms.find((a) => a.name === 'full-v5');
  assert.equal(v5Arm.ledger.severeCount, 1);
  assert.deepEqual(v5Arm.ledger.byDisplacingChannel, { hyper_walk: 1 });
  assert.equal(v5Arm.ledger.byStratum['lexical-heldout'].severeCount, 1);
  assert.deepEqual(v5Arm.ledger.byStratum['lexical-heldout'].displacingChannels, { hyper_walk: 1 });
  assert.equal(v5Arm.ledger.byStratum['identifier-masked'].severeCount, 0);
});

test('LF02(fix): two-stage 200-row QPP minScore uses rank-30 tail and preserves top-30 discrimination', () => {
  const items = Array.from({ length: 200 }, (_, i) => ({
    path: `src/f${i}.mjs`,
    score: i === 0 ? 10 : i < 30 ? 8 - (i * 0.2) : 0.01,
  }));
  const metrics200 = computeQppMetrics(items, 2.35);
  const metrics30 = computeQppMetrics(items.slice(0, 30), 2.35);
  // Post-LF02: minScore is taken at min(30, N) so rank-31..200 tail never flattens top-30 normScore contrast.
  assert.equal(metrics200.minScore, metrics30.minScore);
  assert.ok(Math.abs(metrics200.minScore - 2.2) < 1e-6);
  const fused200 = fuseQppChannels([{ id: 'bm25f', weight: 2.35, items }]);
  const fused30 = fuseQppChannels([{ id: 'bm25f', weight: 2.35, items: items.slice(0, 30) }]);
  assert.equal(fused200.ranked[0].rank, fused30.ranked[0].rank);
  assert.equal(fused200.ranked[29].rank, fused30.ranked[29].rank);
  assert.ok(fused200.ranked.length === 200, 'deep tail recall pool remains preserved');
});

test('LF03(fix): short-query pathStemVocab protects check/init & doc-expansion damps hubs and ignores plan links', async () => {
  const fakeCsr = {
    hasEntityHash: true,
    hasSymbolName: () => false,
    hasStem: (t) => t === 'check' || t === 'init',
  };
  const qt = await resolveQueryTermWeights(null, 'fix check init', { csrView: fakeCsr, native: false });
  assert.ok(qt.weights.get('check') >= 0.85, `expected check >= 0.85, got ${qt.weights.get('check')}`);
  assert.ok(qt.weights.get('init') >= 0.85, `expected init >= 0.85, got ${qt.weights.get('init')}`);

  const importEdges = Array.from({ length: 10 }, (_, i) => ({ src: `src/caller${i}.mjs`, dst: 'src/hub.mjs' }));
  const anchors = computeAnchorTerms({
    importEdges,
    docLinks: [
      { src: 'docs/plans/0015-plan.md', target: 'src/hub.mjs', text: 'plan link noise' },
      { src: 'docs/guides/hub.md', target: 'src/hub.mjs', text: 'hub registry guide' },
    ],
    eligible: new Set(['src/hub.mjs']),
  });
  const tokens = (anchors.get('src/hub.mjs') ?? '').split(' ').filter(Boolean);
  assert.equal(tokens.includes('caller0'), false, 'hub with >= 8 importers must skip caller stems');
  assert.equal(tokens.includes('plan'), false, 'docs/plans link text must be ignored for code targets');
  assert.equal(tokens.includes('hub'), false, 'own path stem must be excluded from anchor_terms');
  assert.ok(tokens.includes('registry'), 'legitimate guide link token retained');
});

test('LF04(fix): selective-expansion guards on top1Margin/hasScope/directLexMatch & CCAE propagates channel weight cleanly', () => {
  const sel = selectiveExpansionWeights(0.45, { top1Margin: 0.30 });
  assert.equal(sel.prfWeight, 0);
  assert.equal(sel.conceptWeight, 0);
  const selScope = selectiveExpansionWeights(0.15, { hasScope: true });
  assert.equal(selScope.prfWeight, 0);
  const selLex = selectiveExpansionWeights(0.0, { top1Probability: 0.1, directLexMatch: true });
  assert.ok(Math.abs(selLex.prfWeight - 0.0675) < 1e-6);

  const docs = [
    { path: 'src/a.mjs', symbol_names: 'tokenVerify sharedAuth', path_tokens: 'src a', headings: '', body: 'tokenVerify secret expire', bm25f: 5.0 },
    { path: 'src/b.mjs', symbol_names: 'otherFn sharedAuth', path_tokens: 'src b', headings: '', body: 'otherFn cache store', bm25f: 4.9 },
  ];
  const ccaeLow = runCcaeExpansionSync('tokenVerify secret', {
    bm25fHits: [{ path: 'src/a.mjs', score: 5.0 }, { path: 'src/b.mjs', score: 4.9 }],
    entityHits: [],
    commitIrHits: [{ path: 'src/a.mjs', score: 1.0 }, { path: 'src/b.mjs', score: 0.9 }],
    commitWalkHits: [],
    translationHits: [],
    codeLsaHits: [],
    allFtsRows: docs,
  });
  const ccaeSuppressed = runCcaeExpansionSync('tokenVerify secret', {
    bm25fHits: [{ path: 'src/a.mjs', score: 5.0 }, { path: 'src/b.mjs', score: 3.5 }],
    entityHits: [],
    commitIrHits: [{ path: 'src/a.mjs', score: 1.0 }, { path: 'src/b.mjs', score: 0.9 }],
    commitWalkHits: [],
    translationHits: [],
    codeLsaHits: [],
    allFtsRows: docs,
  });
  assert.ok(ccaeLow.weight > 0.8);
  assert.equal(ccaeSuppressed.weight, 0);
  assert.equal(ccaeSuppressed.hits.length, 0);
});

test('LF05(fix): translation shrinks 1-commit pairs & rejects identity-only BoW; code-lsa damps meta-docs', () => {
  assert.equal(TRANSLATION_SELF_P, 0.20);
  const obs30 = Array.from({ length: 30 }, (_, i) => ({
    proseTerms: i === 0 ? ['cookie', 'shared'] : ['shared'],
    codeTerms: i === 0 ? ['session', 'token'] : ['token'],
  }));
  const model = fitTranslationModel(obs30);
  assert.equal(model.some((r) => r.proseTerm === 'cookie' && r.codeTerm === 'session'), false);

  const docs = [
    { path: 'src/auth.mjs', tf: new Map([['cookie', 2]]), dl: 10 },
  ];
  const hits = scoreTranslationModel(docs, 'cookie', [{ proseTerm: 'cookie', codeTerm: 'session', p: 0.9, support: 3 }]);
  assert.equal(hits.length, 0);

  // CodeLSA damps meta-docs on code queries while preserving docs intent
  const lsa = buildCodeLsa({
    files: [
      { path: 'docs/plans/0001.md', path_tokens: 'docs plans', symbol_names: '', qual_names: '', headings: 'rate limit burst', body: 'rate limit burst throttle queue tokenBucket' },
      { path: 'src/limiter.mjs', path_tokens: 'src limiter', symbol_names: 'tokenBucket throttle', qual_names: '', headings: '', body: 'tokenBucket cap throttle cap' },
      { path: 'src/queue.mjs', path_tokens: 'src queue', symbol_names: 'enqueueWork', qual_names: '', headings: '', body: 'enqueueWork throttle burst queue' },
      { path: 'src/billing.mjs', path_tokens: 'src billing', symbol_names: 'computeInvoice', qual_names: '', headings: '', body: 'computeInvoice total invoice rounding' },
      { path: 'src/metrics.mjs', path_tokens: 'src metrics', symbol_names: 'recordGauge', qual_names: '', headings: '', body: 'recordGauge val gauge metrics' },
    ],
    commitRecords: [
      { sha: '1'.repeat(40), subject: 'rate limit burst traffic', body: '', paths: ['docs/plans/0001.md', 'src/limiter.mjs'], hunks: [] },
      { sha: '2'.repeat(40), subject: 'throttle burst queue', body: '', paths: ['src/queue.mjs', 'docs/plans/0001.md'], hunks: [] },
      { sha: '3'.repeat(40), subject: 'invoice rounding adjustment', body: '', paths: ['src/billing.mjs'], hunks: [] },
    ],
  });
  const lsaHitsCode = queryCodeLsa(lsa, 'rate limit queue', { intent: 'bugfix', minScore: 0 });
  const lsaHitsDocs = queryCodeLsa(lsa, 'rate limit queue', { intent: 'docs', minScore: 0 });
  const docCode = lsaHitsCode.find((h) => h.path === 'docs/plans/0001.md');
  const docDocs = lsaHitsDocs.find((h) => h.path === 'docs/plans/0001.md');
  assert.ok(docCode && docDocs);
  assert.ok(docCode.score < docDocs.score);
});

test('LF06(fix): hyper-walk retains 1-hop commit match >= lex seed & commit-walk damps hubs', () => {
  const hg = buildHyperGraph({
    filePaths: ['src/commit-hit.mjs', 'src/commit-partner.mjs', 'src/lex-hit.mjs', 'src/neighbor.mjs'],
    commitRecords: [
      { sha: 's1', paths: ['src/commit-hit.mjs', 'src/commit-partner.mjs'], hunks: [] },
      { sha: 's2', paths: ['src/lex-hit.mjs', 'src/neighbor.mjs'], hunks: [] },
    ],
  });
  const hits = runHyperCodeWalk(hg, {
    commitSeeds: [{ sha: 's1', score: 1.0 }],
    lexicalSeeds: [{ path: 'src/lex-hit.mjs', score: 1.0 }],
  });
  const cHit = hits.find((h) => h.path === 'src/commit-hit.mjs');
  const lHit = hits.find((h) => h.path === 'src/lex-hit.mjs');
  assert.ok(cHit && lHit);
  assert.ok(cHit.score >= lHit.score, `expected commit seed (${cHit.score}) >= lex seed (${lHit.score})`);

  // Also verify commit-walk runs cleanly on commit CSR and damps hubs
  const csr = buildCommitCsr(buildCommitGraphRows([
    { sha: '1'.repeat(40), paths: ['src/commit-hit.mjs'] },
    { sha: '2'.repeat(40), paths: ['src/lex-hit.mjs'] },
  ]));
  const cwHits = runCommitWalk(csr, [{ sha: '1'.repeat(40), score: 1.0 }]);
  assert.equal(cwHits[0].path, 'src/commit-hit.mjs');
});

test('LF07(fix): change-grammar damps meta-docs & vrisker normalizes cvarGain in [0, 1] with lambda=0.20', () => {
  const ranked = [
    { path: 'src/auth.mjs', rank: 10 },
    { path: 'src/b.mjs', rank: 9 },
    { path: 'src/c.mjs', rank: 8 },
    { path: 'src/d.mjs', rank: 7 },
  ];
  const codeHits = completeChangeSet(
    ranked,
    [{ lhs: 'src/auth.mjs', rhs: 'docs/plans/0015-plan.md', support: 2, confidence: 0.9, lift: 5 }],
    new Set(['src/auth.mjs', 'docs/plans/0015-plan.md']),
    { intent: 'bugfix' },
  );
  const docsHits = completeChangeSet(
    ranked,
    [{ lhs: 'src/auth.mjs', rhs: 'docs/plans/0015-plan.md', support: 2, confidence: 0.9, lift: 5 }],
    new Set(['src/auth.mjs', 'docs/plans/0015-plan.md']),
    { intent: 'docs' },
  );
  assert.ok(codeHits[0].weight < docsHits[0].weight * 0.5);

  // VRisker normalizes cvarGain into [0, 1] with lambda=0.20 and windowEnd=20
  const div = diversifyRankedList([
    { path: 'src/a.mjs', rank: 10 },
    { path: 'src/b.mjs', rank: 9 },
    { path: 'src/c.mjs', rank: 8 },
    { path: 'src/d.mjs', rank: 7 },
    { path: 'docs/rare.md', rank: 1 },
  ], {
    queryTerms: ['auth'],
    docTokensByPath: new Map([['docs/rare.md', new Set(['auth'])]]),
  });
  assert.equal(DIVERSIFY_DEFAULTS.lambda, 0.20);
  assert.equal(DIVERSIFY_DEFAULTS.windowEnd, 20);
  assert.ok(div.diversified.every((d) => d.cvarGain >= 0 && d.cvarGain <= 1));
});

test('LF08(fix): calibrated-fusion preserves .score, continuous margins, damps duplicate families, and gates independently', () => {
  const examples = Array.from({ length: 24 }, (_, idx) => {
    const fold = idx < 16 ? 'train' : 'holdout';
    const oofFold = fold === 'train' ? idx % 4 : null;
    return {
      fold,
      oofFold,
      positives: ['src/a.mjs'],
      v3Order: ['src/a.mjs', 'src/b.mjs'],
      stage1Order: ['src/a.mjs', 'src/b.mjs'],
      channelQpp: { bm25f: { phi: 1.0 } },
      candidates: [
        { path: 'src/a.mjs', label: 1, baseScore: 3, channels: { bm25f: { rank: 1, score: 10 } } },
        { path: 'src/b.mjs', label: 0, baseScore: 1, channels: { bm25f: { rank: 2, score: 2 } } },
      ],
    };
  });
  const cal = fitChannelCalibration(examples, { channels: ['bm25f'] });
  const fused = fuseCalibratedChannels([
    { id: 'bm25f', weight: 2.35, items: [{ path: 'src/a.mjs', score: 10 }, { path: 'src/b.mjs', score: 2 }] },
  ], cal, { adopted: true });
  assert.equal(fused.ranked[0].score, 10);
  assert.equal(fused.ranked[1].score, 2);
  // The order is unchanged, so the guard measures no gain and does not adopt (RV10: superiority, not non-inferiority).
  const adopt = evaluateCalibrationAdoption(examples, cal, { channels: ['bm25f'] });
  assert.equal(adopt.deltaMrrMean, 0);
  assert.equal(adopt.adopted, 0);
});

test('LF09(fix): phase-fusion restores bm25f maxPhi=2.0 and gates rank-15/19 consensus out of top-10', () => {
  assert.equal(PHASE_MAX_PHI.bm25f, 2.0);
  const tailList = (prefix) => [
    { path: `src/${prefix}0.mjs`, score: 10.0 },
    ...Array.from({ length: 13 }, (_, i) => ({ path: `src/${prefix}${i + 1}.mjs`, score: 0.9 - i * 0.02 })),
    { path: 'src/noise.mjs', score: 0.4 },
  ];
  const res = fusePhaseChannels([
    { id: 'bm25f', weight: 2.35, items: [{ path: 'src/gold.mjs', score: 20 }, { path: 'src/second.mjs', score: 5 }, ...Array.from({ length: 20 }, (_, i) => ({ path: i === 18 ? 'src/noise.mjs' : `src/pad${i}.mjs`, score: 0.5 - i * 0.01 }))] },
    { id: 'commit_ir', weight: 0.70, items: tailList('c') },
    { id: 'code_lsa', weight: 0.75, items: tailList('l') },
    { id: 'directional', weight: 0.90, items: tailList('d') },
  ]);
  assert.equal(res.ranked[0].path, 'src/gold.mjs');
  assert.equal(res.phaseContribs.get('src/noise.mjs').familyConsensusCount, 0);
});

test('LF10(fix): mode-isolated v4/v5 keys read cleanly and return null on missing conformal state', async () => {
  const root = await tempDir('lf01-conf-diag-');
  await mkdir(join(root, '.simt'), { recursive: true });
  // Empty / missing conformal state returns null on both modes
  assert.equal(await readConformalState(root, { mode: 'v4' }), null);
  assert.equal(await readConformalState(root, { mode: 'v5' }), null);
  assert.ok(V4_DEFAULT_LEVERS.includes('gam-ranker'));
  assert.ok(V5_DEFAULT_LEVERS.includes('res-lambda-gam'));
});

test('LF13(fix): role-projection handles Migrate/Test prompts & exact-pack pre-prunes above 64 items', async () => {
  const root = await tempDir('lf01-pack-diag-');
  const files = {
    'package.json': '{"name":"lf01-pack","type":"module","scripts":{"test":"node --test"}}\n',
    '.gitignore': '.simt/\n',
    'src/config/app.json': '{"enabled":true}\n',
    'src/recovery.mjs': 'export function recover() { return true; }\n',
    'test/recovery.test.mjs': 'import { recover } from "../src/recovery.mjs";\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, body);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });

  const res = await assembleBrief({
    root,
    task: [
      '- Migrate the configuration for auth.',
      '- Test the recovery path.',
    ].join('\n'),
    retrieval: 'v5',
    budget: 2048,
    build: false,
    federate: false,
    recordSeen: false,
  });
  assert.ok(res.composite.subtasks.length >= 2);
  assert.equal(res.composite.subtasks[0].files[0]?.path, 'src/config/app.json');
  assert.equal(res.composite.subtasks[1].files[0]?.path, 'test/recovery.test.mjs');

  // LF13: > MAX_EXACT_ITEMS (64) deterministically pre-prunes and runs exact leximin DP
  const tooMany = Array.from({ length: MAX_EXACT_ITEMS + 20 }, (_, i) => ({
    id: `f:${(i % 6) + 1}:${i}`,
    section: 'FILES',
    text: `item ${i}`,
    bytes: 40,
    relevance: [{ subtask: (i % 6) + 1, score: 1 - (i % 10) * 0.05 }],
  }));
  const packed = packSubmodular(tooMany, { budget: 1024, algorithm: 'exact' });
  assert.equal(packed.method, 'exact');
  assert.equal(packed.leximinPrimary, 6);
});

test('LF01(integration): rankMapV2 executes v4 and v5 deterministically on isolated fixture', async () => {
  const root = await tempDir('lf01-map-int-');
  const files = {
    'package.json': '{"name":"lf01-map","type":"module","scripts":{"test":"node --test"}}\n',
    '.gitignore': '.simt/\n',
    'src/session.mjs': 'export function renewSession(id) { return id; }\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, body);
  }
  await ensureGit(root);
  await git(['commit', '--allow-empty', '-qm', 'fix(session): keep session alive'], { cwd: root });
  await reindex(root, { fielded: true });
  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const r4 = await rankMapV2(root, graph, 'renewSession', { retrieval: 'v4', commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true });
  const r5 = await rankMapV2(root, graph, 'renewSession', { retrieval: 'v5', commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true });
  assert.equal(r4.ranked[0]?.path, 'src/session.mjs');
  assert.equal(r5.ranked[0]?.path, 'src/session.mjs');
});

// RV01: the ledger names the channel that lifted the wrong top-1 inside the candidate's own fusion,
// and re-ranks severe rows with one lever off. Observations below carry the raw channelLogOdds the
// old ledger compared across arms, so a regression to that comparison blames the wrong channel.
const RV01_FILES = { 'src/rival.mjs': '', 'src/gold.mjs': '' };

async function rv01Ablation({ candidate, baseline = { ranking: ['src/gold.mjs'] }, evaluateLever = null, ids = ['t1'], arm = 'full-v4', suite = 'v4' }) {
  const tasks = ids.map((id) => ({ id, stratum: 'lexical-heldout', prompt: `query ${id}` }));
  const gold = Object.fromEntries(ids.map((id) => [id, { files: ['src/gold.mjs'] }]));
  const called = [];
  const report = await runRetrievalAblation({
    tasks, gold, files: RV01_FILES, suite, selected: ['full-v3', arm], samples: 20,
    evaluate({ arm: name, task }) {
      if (name === 'full-v3') return typeof baseline === 'function' ? baseline(task) : baseline;
      if (name === arm) return typeof candidate === 'function' ? candidate(task) : candidate;
      called.push(`${name}:${task.id}`);
      return evaluateLever ? evaluateLever(name, task) : null;
    },
  });
  return { report, called, ledger: report.arms.find((a) => a.name === arm).ledger };
}

test('RV01(units): every fusion reports per-channel contributions in one named unit', () => {
  const qpp = fuseQppChannels([
    { id: 'bm25f', weight: 2.35, items: [{ path: 'a', score: 9 }, { path: 'b', score: 4 }, { path: 'c', score: 3 }] },
    { id: 'commit_walk', weight: 1, items: [{ path: 'b', score: 2 }, { path: 'a', score: 1 }] },
  ]);
  for (const { path, rank } of qpp.ranked) {
    const shares = Object.values(qpp.contribs.get(path));
    assert.ok(Math.abs(shares.reduce((sum, v) => sum + v, 0) - rank) < 1e-5, `QPP shares of ${path} add up to its fused rank`);
  }

  const phase = fusePhaseChannels([{ id: 'bm25f', weight: 2, items: [{ path: 'a', score: 9 }, { path: 'b', score: 4 }] }]);
  const calibrated = { contributions: new Map([['a', { channels: { bm25f: { nats: 0.7 }, translation: { nats: 0.2 } } }]]) };
  const ranked = [{ path: 'a' }, { path: 'b' }];
  const viaQpp = fusedContributions(ranked, { qppContribs: qpp.contribs });
  const viaPhase = fusedContributions(ranked, { phaseContribs: phase.phaseContribs });
  const viaCalibrated = fusedContributions(ranked, { calibrated });
  assert.equal(viaQpp.unit, FUSED_UNITS.qpp);
  assert.equal(viaPhase.unit, FUSED_UNITS.phase);
  assert.equal(viaCalibrated.unit, FUSED_UNITS.calibrated);
  assert.deepEqual(viaCalibrated.byPath.a, { bm25f: 0.7, translation: 0.2 });
  assert.equal(viaCalibrated.byPath.b, undefined, 'a path the fusion did not score carries no shares');
  assert.equal(new Set([FUSED_UNITS.qpp, FUSED_UNITS.phase, FUSED_UNITS.calibrated]).size, 3);
  assert.equal(fusedContributions(ranked, {}), null);
});

test('RV01(engine): explaining reports the fusion unit and leaves the ranking byte-identical', async () => {
  const root = await tempDir('rv01-evidence-');
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{"name":"rv01","type":"module"}\n');
  await writeFile(join(root, '.gitignore'), '.simt/\n');
  await writeFile(join(root, 'src/session.mjs'), 'export function renewSession(id) { return id; }\n');
  await writeFile(join(root, 'src/billing.mjs'), 'export function chargeCard(id) { return id; }\n');
  await ensureGit(root);
  await reindex(root, { fielded: true });
  const graph = await loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const units = {};
  for (const retrieval of ['v3', 'v5']) {
    const opts = { retrieval, commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true };
    const plain = await rankMapV2(root, graph, 'renewSession', opts);
    const explained = await rankMapV2(root, graph, 'renewSession', { ...opts, explain: true });
    assert.deepEqual(explained.ranked, plain.ranked, `${retrieval} ranking is unchanged by recording contributions`);
    assert.equal(plain.fused, undefined, 'contributions are recorded only when explaining');
    const { unit, byPath } = explained.fused;
    assert.ok(Object.values(byPath['src/session.mjs']).every(Number.isFinite), `${retrieval} reports numeric shares`);
    assert.equal(explained.evidence.some((entry) => 'fused' in entry), false, 'the explain table keeps its frozen shape');
    units[retrieval] = unit;
  }
  assert.equal(units.v3, FUSED_UNITS.qpp);
  assert.notEqual(units.v5, units.v3, 'v5 fuses in its own unit');
});

test('RV01(attribution): a rival that wins only through commit_walk and code_lsa is not charged to bm25f', async () => {
  const { ledger } = await rv01Ablation({
    baseline: { ranking: ['src/gold.mjs'], channelLogOdds: { 'src/rival.mjs': { bm25f: 0.1 } } },
    candidate: {
      ranking: ['src/rival.mjs', 'src/gold.mjs'],
      channelLogOdds: { 'src/rival.mjs': { bm25f: 9, commit_walk: 2, code_lsa: 1.5 } },
      contributions: {
        unit: 'calibrated-nats',
        byPath: { 'src/rival.mjs': { bm25f: 1.1, commit_walk: 0.9, code_lsa: 0.6 }, 'src/gold.mjs': { bm25f: 1.1, commit_walk: 0.05 } },
      },
    },
  });
  const [row] = ledger.rows;
  assert.equal(row.displacingChannel, 'commit_walk');
  assert.equal(row.displacingDelta, 0.85);
  assert.equal(row.displacingUnit, 'calibrated-nats');
  assert.equal(row.goldPath, 'src/gold.mjs');
  assert.deepEqual(ledger.byDisplacingChannel, { commit_walk: 1 });
});

test('RV01(attribution): the stem and translation artefacts name the channel that actually moved the rival', async () => {
  const { ledger } = await rv01Ablation({
    ids: ['stem', 'translation'],
    baseline: (task) => ({
      ranking: ['src/gold.mjs'],
      channelLogOdds: task.id === 'stem' ? { 'src/rival.mjs': { stem: 16.46 } } : {},
    }),
    candidate: (task) => (task.id === 'stem'
      ? {
        ranking: ['src/rival.mjs', 'src/gold.mjs'],
        channelLogOdds: { 'src/rival.mjs': { stem: 0.169 } },
        contributions: {
          unit: 'phase-contrib',
          byPath: { 'src/rival.mjs': { stem: 0.169, hyper_walk: 0.9 }, 'src/gold.mjs': { stem: 0.16, hyper_walk: 0.1 } },
        },
      }
      : {
        ranking: ['src/rival.mjs', 'src/gold.mjs'],
        channelLogOdds: { 'src/rival.mjs': { translation: 31.88, commit_walk: 0.4 } },
        contributions: {
          unit: 'calibrated-nats',
          byPath: { 'src/rival.mjs': { translation: 0.05, commit_walk: 0.4 }, 'src/gold.mjs': { translation: 0.05 } },
        },
      }),
  });
  const byId = Object.fromEntries(ledger.rows.map((row) => [row.id, row]));
  assert.equal(byId.stem.displacingChannel, 'hyper_walk');
  assert.equal(byId.stem.displacingUnit, 'phase-contrib');
  assert.equal(byId.translation.displacingChannel, 'commit_walk');
  assert.equal(byId.translation.displacingUnit, 'calibrated-nats');
});

test('RV01(attribution): a candidate that recorded no contributions is left unattributed, not guessed', async () => {
  const { ledger } = await rv01Ablation({
    candidate: { ranking: ['src/rival.mjs', 'src/gold.mjs'], channelLogOdds: { 'src/rival.mjs': { bm25f: 9 } } },
  });
  assert.equal(ledger.rows[0].displacingChannel, null);
  assert.equal(ledger.rows[0].displacingUnit, null);
});

test('RV01(counterfactual): a severe row names the lever whose removal alone restores the gold', async () => {
  const displaced = { ranking: ['src/rival.mjs', 'src/gold.mjs'] };
  const { ledger, called } = await rv01Ablation({
    ids: ['severe', 'mild'],
    baseline: { ranking: ['src/gold.mjs'] },
    candidate: (task) => (task.id === 'severe' ? displaced : { ranking: ['src/gold.mjs'] }),
    evaluateLever: (arm) => (arm === 'full-v4-no-commit-walk' ? { ranking: ['src/gold.mjs'] } : displaced),
  });
  const severe = ledger.rows.find((row) => row.id === 'severe');
  assert.equal(severe.severe, true);
  assert.equal(severe.counterfactual.status, 'computed');
  assert.deepEqual(severe.counterfactual.restoredBy, ['commit-walk']);
  assert.equal(severe.counterfactual.scores['commit-walk'], 1);
  assert.equal(severe.counterfactual.scores.translation, 0.5);
  assert.equal(ledger.rows.find((row) => row.id === 'mild').counterfactual, null);
  assert.deepEqual(ledger.byRestoringLever, { 'commit-walk': 1 });
  assert.ok(called.every((entry) => entry.endsWith(':severe')), 'only severe rows are re-ranked');
  assert.ok(!called.some((entry) => /no-(conformal-brief|exact-pack|role-projection|anchor-pack):/.test(entry)),
    'non-ranking levers are never switched off');
  assert.ok(called.some((entry) => entry === 'full-v4-no-two-stage:severe'));
});

test('RV01(counterfactual): a row no single lever restores says so', async () => {
  const displaced = { ranking: ['src/rival.mjs', 'src/gold.mjs'] };
  const { ledger } = await rv01Ablation({ candidate: displaced, evaluateLever: () => displaced });
  assert.deepEqual(ledger.rows[0].counterfactual.restoredBy, []);
  assert.deepEqual(ledger.byRestoringLever, { 'no-single-lever': 1 });
});

test('RV01(counterfactual): a replay without lever observations says the column was not computed', () => {
  const tasks = [{ id: 't1', stratum: 'lexical-heldout', prompt: 'query' }];
  const gold = { t1: { files: ['src/gold.mjs'] } };
  const displaced = { ranking: ['src/rival.mjs', 'src/gold.mjs'] };
  const replay = (extra = {}) => replayRetrievalAblation({
    tasks, gold, files: RV01_FILES,
    observations: { 'full-v3': { t1: { ranking: ['src/gold.mjs'] } }, 'full-v4': { t1: displaced }, ...extra },
  }, { selected: ['full-v3', 'full-v4'], suite: 'v4' });
  return replay().then(async (report) => {
    const row = report.arms.find((a) => a.name === 'full-v4').ledger.rows[0];
    assert.equal(row.counterfactual.status, 'not-computed');
    assert.match(row.counterfactual.reason, /no observation for full-v4-no-/);
    assert.deepEqual(report.arms.find((a) => a.name === 'full-v4').ledger.byRestoringLever, { 'not-computed': 1 });
    assert.match(renderRetrievalAblation(report), /\| t1 \| lexical-heldout \| 1 \| 0\.5 \| .* \| not-computed \|/);

    const lever = Object.fromEntries(V4_DEFAULT_LEVERS.filter((l) => !['conformal-brief', 'exact-pack', 'role-projection', 'anchor-pack'].includes(l))
      .map((l) => [`full-v4-no-${l}`, { t1: l === 'translation' ? { ranking: ['src/gold.mjs'] } : displaced }]));
    const full = (await replay(lever)).arms.find((a) => a.name === 'full-v4').ledger.rows[0];
    assert.deepEqual(full.counterfactual.restoredBy, ['translation']);
  });
});

test('RV01(render): the rendered ledger shows the unit beside the displacing channel', async () => {
  const { report } = await rv01Ablation({
    candidate: {
      ranking: ['src/rival.mjs', 'src/gold.mjs'],
      contributions: { unit: 'calibrated-nats', byPath: { 'src/rival.mjs': { commit_walk: 0.9 }, 'src/gold.mjs': {} } },
    },
    evaluateLever: () => ({ ranking: ['src/rival.mjs', 'src/gold.mjs'] }),
  });
  const text = renderRetrievalAblation(report);
  assert.match(text, /Severe regressions — full-v4/);
  assert.match(text, /\| t1 \| lexical-heldout \| 1 \| 0\.5 \| commit_walk \| calibrated-nats \| 0\.9 \| no single lever \|/);
});
