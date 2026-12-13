import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { assembleBrief } from '../src/brief/assemble.mjs';
import {
  CONFORMAL_BANDS_VERSION,
  CONFORMAL_EVIDENCE_VERSION,
  CONFORMAL_STATE_KEY,
  CONFORMAL_V5_STATE_KEY,
  conformalEvidenceFailures,
  conformalPredictionSet,
  coverageTest,
  evaluateConformalCoverage,
  fitConformalThreshold,
  hasConformalEvidence,
  readConformalState,
} from '../src/brief/conformal.mjs';
import { assembleCompositeBrief } from '../src/brief/multi.mjs';
import { decomposePrompt } from '../src/brief/decompose.mjs';
import { SCHEMA_V, SQLITE_FILE } from '../src/index/persist.mjs';
import { reindex } from '../src/index/store.mjs';
import { LEARNING_STATE_DDL, writeLearningState } from '../src/index/training.mjs';
import { BIN, ensureGit, simt, tempDir } from './fixture.mjs';

function makeCalibrationDataset(count = 160) {
  const examples = [];
  for (let i = 0; i < count; i += 1) {
    // Deterministic spread of positive probabilities so 1 - alpha = 0.90 sits cleanly in [0.87, 0.95]
    const bucket = i % 20;
    const posProb = bucket === 0 ? 0.08 : bucket === 1 ? 0.14 : 0.25 + ((i * 7) % 65) / 100;
    const candidates = [
      { path: `src/mod-${i}.mjs`, prob: Math.min(0.96, posProb) },
      { path: `src/alt-a-${i}.mjs`, prob: 0.12 + ((i * 3) % 15) / 100 },
      { path: `src/alt-b-${i}.mjs`, prob: 0.09 + ((i * 5) % 10) / 100 },
      { path: `src/alt-c-${i}.mjs`, prob: 0.04 },
    ];
    examples.push({
      id: `ex-${i}`,
      positives: [`src/mod-${i}.mjs`],
      candidates,
    });
  }
  return examples;
}

describe('brief/conformal (R14)', () => {
  it('fits split-conformal tau with held-out empirical coverage in [0.87, 0.95]', () => {
    const all = makeCalibrationDataset(200);
    const calib = all.slice(0, 100);
    const test = all.slice(100);

    const fitted = fitConformalThreshold(calib, { alpha: 0.1 });
    assert.equal(fitted.alpha, 0.1);
    assert.equal(fitted.sampleCount, 100);
    assert.ok(fitted.tau > 0 && fitted.tau < 1);

    const evalRes = evaluateConformalCoverage(test, fitted.tau);
    assert.ok(
      evalRes.coverage >= 0.87 && evalRes.coverage <= 0.95,
      `expected held-out coverage in [0.87, 0.95], got ${evalRes.coverage}`,
    );
  });

  it('selects deep mode for 1-2 files and breadth mode for > 6 files', () => {
    const confState = { alpha: 0.1, tau: 0.7 }; // threshold = 0.30

    const peaked = [
      { path: 'src/auth.mjs', prob: 0.88, rank: 10 },
      { path: 'src/session.mjs', prob: 0.42, rank: 5 },
      { path: 'src/noise-1.mjs', prob: 0.11, rank: 1 },
      { path: 'src/noise-2.mjs', prob: 0.05, rank: 0.5 },
    ];
    const deep = conformalPredictionSet(peaked, confState);
    assert.equal(deep.mode, 'deep');
    assert.equal(deep.setSize, 2);
    assert.equal(deep.topProbability, 0.88);
    assert.deepEqual(deep.set.map((r) => r.path), ['src/auth.mjs', 'src/session.mjs']);

    const diffuse = Array.from({ length: 9 }, (_, i) => ({
      path: `src/file-${i}.mjs`,
      prob: 0.45 - i * 0.01,
      rank: 5 - i * 0.1,
    }));
    const breadth = conformalPredictionSet(diffuse, confState);
    assert.equal(breadth.mode, 'breadth');
    assert.equal(breadth.setSize, 9);
  });

  it('drives deep vs breadth brief assembly and reports confidence in brief --json while leaving v3 unchanged', async () => {
    const tmp = await tempDir('conformal-');
    await mkdir(join(tmp, 'src'), { recursive: true });
    for (let i = 0; i < 9; i += 1) {
      const padding = Array.from({ length: 210 }, (_, line) => `// line ${line}`).join('\n');
      await writeFile(
        join(tmp, 'src', `widget-${i}.mjs`),
        `${padding}\nexport function renderWidget${i}(input) {\n  return { id: ${i}, widget: input };\n}\n`,
        'utf8',
      );
    }
    await ensureGit(tmp);
    await simt(['init', '--yes'], { cwd: tmp });
    await reindex(tmp);

    // Cold / unadopted fallback: no confidence field yet, v3 unaffected
    const v3Before = await assembleBrief({ root: tmp, task: 'renderWidget0', retrieval: 'v3', build: false, recordSeen: false });
    assert.equal(v3Before.confidence, undefined);
    const v4Cold = await assembleBrief({ root: tmp, task: 'renderWidget0', retrieval: 'v4', build: false, recordSeen: false });
    assert.equal(v4Cold.confidence, undefined);

    // Seed conformal_v4 + adoption for deep mode (threshold = 0.75 -> only top file >= 0.75)
    const dbPath = join(tmp, SQLITE_FILE);
    const db = new DatabaseSync(dbPath);
    db.exec(LEARNING_STATE_DDL);
    writeLearningState(db, 'ranker_adoption_v4', { adopted: 1, deltaMrrLb: 0.05 });
    writeLearningState(db, CONFORMAL_STATE_KEY, { version: 1, alpha: 0.1, tau: 0.25, threshold: 0.75, sampleCount: 50, coverage: 0.9 });
    db.close();

    const deepBrief = await assembleBrief({ root: tmp, task: 'renderWidget0', retrieval: 'v4', build: false, recordSeen: false });
    assert.ok(deepBrief.confidence);
    assert.equal(deepBrief.confidence.alpha, 0.1);
    assert.ok(deepBrief.confidence.setSize >= 1 && deepBrief.confidence.setSize <= 2);
    assert.ok(deepBrief.scopes && deepBrief.scopes.length > 0, 'deep mode should preserve scope spans');

    // CLI --json exposes confidence in v4 and keeps v3 unchanged
    const jsonOut = execFileSync(
      process.execPath,
      [BIN, 'brief', 'renderWidget0', '--retrieval', 'v4', '--json'],
      { cwd: tmp, encoding: 'utf8' },
    );
    const parsedV4 = JSON.parse(jsonOut);
    assert.ok(parsedV4.confidence);
    assert.equal(parsedV4.confidence.alpha, 0.1);

    const v3After = await assembleBrief({ root: tmp, task: 'renderWidget0', retrieval: 'v3', build: false, recordSeen: false });
    assert.equal(v3After.confidence, undefined);
    assert.equal(v3After.packed.text, v3Before.packed.text);

    // Seed breadth conformal threshold (tau = 0.95 -> threshold = 0.05 -> > 6 files)
    const db2 = new DatabaseSync(dbPath);
    writeLearningState(db2, CONFORMAL_STATE_KEY, { version: 1, alpha: 0.1, tau: 0.95, threshold: 0.05, sampleCount: 50, coverage: 0.9 });
    db2.close();

    const breadthBrief = await assembleBrief({ root: tmp, task: 'renderWidget', retrieval: 'v4', build: false, recordSeen: false });
    assert.ok(breadthBrief.confidence);
    assert.ok(breadthBrief.confidence.setSize > 6, `expected > 6 files in breadth set, got ${breadthBrief.confidence.setSize}`);
    assert.equal(breadthBrief.scopes, undefined, 'breadth mode disables inline scope spans to pack more files');
    assert.ok(
      breadthBrief.items.some((item) => item.section === 'ADVICE' && item.text.includes('broad conformal set')),
      'breadth mode adds drill-down advice',
    );

    // Composite brief passes confidence in v4 without expanding packed byte count vs v3
    const multiPrompt = 'renderWidget0 and renderWidget1';
    const parts = decomposePrompt(multiPrompt);
    const compV3 = await assembleCompositeBrief({ root: tmp, task: multiPrompt, parts, paths: null, budget: 2048, flags: {}, build: false, commands: [], section: null, retrieval: 'v3', recordSeen: false });
    const compV4 = await assembleCompositeBrief({ root: tmp, task: multiPrompt, parts, paths: null, budget: 2048, flags: {}, build: false, commands: [], section: null, retrieval: 'v4', recordSeen: false });
    assert.ok(compV4.confidence);
    assert.ok(compV4.packed.after <= 2048, `expected v4 composite bytes (${compV4.packed.after}) <= budget 2048`);
    const keptSubtasksV3 = compV3.composite.subtaskCoverage.filter((s) => s.kept > 0).length;
    const keptSubtasksV4 = compV4.composite.subtaskCoverage.filter((s) => s.kept > 0).length;
    assert.ok(
      keptSubtasksV4 >= keptSubtasksV3,
      `expected v4 composite coverage (${keptSubtasksV4}) >= v3 (${keptSubtasksV3})`,
    );
    const compV4Tight = await assembleCompositeBrief({ root: tmp, task: multiPrompt, parts, paths: null, budget: compV3.packed.after, flags: {}, build: false, commands: [], section: null, retrieval: 'v4', recordSeen: false });
    assert.ok(compV4Tight.packed.after <= compV3.packed.after, `expected v4 composite bytes (${compV4Tight.packed.after}) <= tight cap (${compV3.packed.after})`);

    // X10: Decoupled readConformalState returns version 2 conformal_v4 even when ranker_adoption_v4.adopted === 0 (eta = 0)
    const db3 = new DatabaseSync(dbPath);
    writeLearningState(db3, 'ranker_adoption_v4', { adopted: 0, eta: 0, holdoutTop1Ece: 0.028 });
    writeLearningState(db3, CONFORMAL_STATE_KEY, { version: 2, alpha: 0.1, tau: 0.25, threshold: 0.75, sampleCount: 50, coverage: 0.9, top1Ece: 0.028 });
    writeLearningState(db3, 'ranker_adoption_v5', { adopted: 0, eta: 0, holdoutTop1Ece: 0.024 });
    writeLearningState(db3, CONFORMAL_V5_STATE_KEY, { version: 2, alpha: 0.1, tau: 0.30, threshold: 0.70, sampleCount: 55, coverage: 0.91, top1Ece: 0.024 });
    db3.close();
    const decoupledState = await readConformalState(tmp, { mode: 'v4' });
    assert.ok(decoupledState);
    assert.equal(decoupledState.version, 2);
    const decoupledV5 = await readConformalState(tmp, { mode: 'v5' });
    assert.ok(decoupledV5);
    assert.equal(decoupledV5.tau, 0.30);

    const decoupledBrief = await assembleBrief({ root: tmp, task: 'renderWidget0', retrieval: 'v4', build: false, recordSeen: false });
    assert.ok(decoupledBrief.confidence);
    const v5JsonOut = execFileSync(
      process.execPath,
      [BIN, 'brief', 'renderWidget0', '--retrieval', 'v5', '--json'],
      { cwd: tmp, encoding: 'utf8' },
    );
    const parsedV5 = JSON.parse(v5JsonOut);
    assert.ok(parsedV5.confidence);
    assert.equal(parsedV5.confidence.alpha, 0.1);
    assert.ok(typeof parsedV5.confidence.topProbability === 'number');

    // LF12: deep mode (setSize=1) never drops a secondary resolver-matched anchor in assembleBrief
    const db4 = new DatabaseSync(dbPath);
    writeLearningState(db4, CONFORMAL_V5_STATE_KEY, { version: 2, alpha: 0.1, tau: 0.01, threshold: 0.99, sampleCount: 55, coverage: 0.91, top1Ece: 0.024 });
    db4.close();
    const multiAnchorBrief = await assembleBrief({ root: tmp, task: 'renderWidget0 renderWidget1', retrieval: 'v5', build: false, recordSeen: false });
    const keptPaths = new Set(multiAnchorBrief.items.filter((i) => i.section === 'FILES').map((i) => i.path));
    assert.ok(keptPaths.has('src/widget-0.mjs') && keptPaths.has('src/widget-1.mjs'), 'deep mode preserves secondary resolver anchor');
  });
});

it('measures commit-weighted subject and body coverage once per commit', () => {
  const view = (sha, prob) => ({ sha, positives: ['a.mjs'], candidates: [{ path: 'a.mjs', prob }] });
  const views = [view('one', 0.9), view('one', 0.4), view('two', 0.8)];
  const fitted = fitConformalThreshold(views, { alpha: 0.5 });
  assert.equal(fitted.sampleCount, 2);
  assert.equal(fitted.tau, 0.6);
  assert.deepEqual(evaluateConformalCoverage(views, 0.5), { covered: 1.5, total: 2, coverage: 0.75 });
});

it('keeps tau below 1 when minority body views miss stage-1 recall while penalizing unreachable views honestly', () => {
  const calib = [];
  for (let i = 0; i < 40; i += 1) {
    calib.push({
      sha: `c-${i}`,
      view: 'subject',
      positives: ['gold'],
      candidates: [{ path: 'gold', prob: 0.55 + (i % 5) * 0.05, inStage1: true }],
    });
    // 5 of 40 body views miss stage-1 recall completely (would push Math.max tau to 1.0 under alpha=0.1)
    calib.push({
      sha: `c-${i}`,
      view: 'body',
      positives: ['gold'],
      candidates: i < 5
        ? [{ path: 'gold', prob: 0, inStage1: false }, { path: 'other', prob: 0.6, inStage1: true }]
        : [{ path: 'gold', prob: 0.50 + (i % 5) * 0.05, inStage1: true }],
    });
  }
  const fitted = fitConformalThreshold(calib, { alpha: 0.1 });
  assert.equal(fitted.sampleCount, 40);
  assert.ok(fitted.tau < 0.6, `expected commit-weighted tau < 0.6, got ${fitted.tau}`);
  const evalCov = evaluateConformalCoverage(calib, fitted.tau);
  assert.ok(evalCov.coverage >= 0.88 && evalCov.coverage <= 0.96, `unexpected coverage ${evalCov.coverage}`);
});

it('conformal coverage excludes a gold file that retrieval did not return', () => {
  const examples = [{
    sha: 'commit',
    positives: ['gold'],
    candidates: [{ path: 'gold', prob: 0, inStage1: false }, { path: 'other', prob: 0.6 }],
  }];

  assert.equal(fitConformalThreshold(examples).tau, 1);
  assert.deepEqual(evaluateConformalCoverage(examples, 1), { covered: 0, total: 1, coverage: 0 });
});

it('keeps the fixed bands for a state fitted under them, and refuses it when one fails', async () => {
  const root = await tempDir('conformal-evidence-');
  await mkdir(join(root, '.simt/local'), { recursive: true });
  const db = new DatabaseSync(join(root, SQLITE_FILE));
  const banded = {
    version: CONFORMAL_BANDS_VERSION, sampleCount: 20, top1Ece: 0.040,
    candidateEce: 0.025, empirical: { total: 20, coverage: 0.9 },
  };
  try {
    db.exec(`pragma user_version = ${Number(SCHEMA_V)}`);
    for (const patch of [
      { empirical: null }, { empirical: { total: 9, coverage: 0.9 } },
      { empirical: { total: 20, coverage: 0.95 } }, { top1Ece: 0.041 },
      // A version-3 state was fitted under dev:ADR-294, so the 0.05 allowance of a version-2 state is not for it.
      { top1Ece: 0.045 }, { candidateEce: 0.026 },
    ]) {
      writeLearningState(db, CONFORMAL_STATE_KEY, { ...banded, ...patch });
      assert.equal(await readConformalState(root), null, JSON.stringify(patch));
    }
    assert.equal(hasConformalEvidence(banded), true);
    writeLearningState(db, CONFORMAL_STATE_KEY, banded);
    assert.deepEqual(await readConformalState(root), banded);
  } finally {
    db.close();
  }
});

describe('conformal evidence is a test of the recorded statistics', () => {
  const calibration = (debiased, pValue = 0.4) => ({ bins: 5, ece: debiased + 0.03, expected: 0.03, debiased, pValue });
  const qualified = {
    version: CONFORMAL_EVIDENCE_VERSION,
    alpha: 0.1,
    sampleCount: 129,
    empirical: { total: 129, covered: 116, coverage: 0.8992 },
    evidence: { pass: true, reasons: [], commits: 258, top1: calibration(0.01), candidates: { ...calibration(0.002), upper: 0.006 } },
  };

  it('passes a state whose statistics hold and names each statistic that does not', () => {
    assert.deepEqual(conformalEvidenceFailures(qualified), []);
    assert.equal(hasConformalEvidence(qualified), true);
    const failing = (patch) => conformalEvidenceFailures({ ...qualified, ...patch });
    const evidence = (patch) => ({ ...qualified.evidence, ...patch });
    assert.deepEqual(failing({ evidence: evidence({ top1: calibration(0.01, 0.049) }) }), ['top1-ece']);
    assert.deepEqual(failing({ evidence: evidence({ top1: calibration(0.0401) }) }), ['top1-ece']);
    // The candidate test is of size: an upper bound within 0.02 passes whatever the p-value, one above it fails.
    assert.deepEqual(failing({ evidence: evidence({ candidates: { ...calibration(0.002), upper: 0.0201 } }) }), ['candidate-ece']);
    assert.deepEqual(failing({ evidence: evidence({ candidates: { ...calibration(0.002, 0.0001), upper: 0.02 } }) }), []);
    assert.deepEqual(failing({ evidence: evidence({ commits: 209 }) }), ['pooled-commits']);
    assert.deepEqual(failing({ empirical: { total: 129, covered: 100, coverage: 0.7752 } }), ['coverage']);
    assert.deepEqual(failing({ empirical: { total: 9, covered: 9, coverage: 1 } }), ['empirical-total']);
    assert.deepEqual(failing({ sampleCount: 9 }), ['sample-count']);
  });

  it('re-derives the verdict, so a state that claims a pass it does not show is refused', () => {
    const lying = { ...qualified, evidence: { ...qualified.evidence, pass: true, candidates: { ...calibration(0.06), upper: 0.07 } } };
    assert.equal(hasConformalEvidence(lying), false);
    assert.equal(hasConformalEvidence({ ...qualified, evidence: undefined }), false);
  });

  it('puts the coverage test at the edges of the interval a split fit of that size has', () => {
    const at = (coverage) => coverageTest({ covered: coverage * 129, total: 129, fitCommits: 129 });
    assert.equal(at(0.9).pass, true);
    // The standard error is sqrt(0.09 (1 / 129 + 1 / 131)) = 0.0372, so the interval is 0.0729 either side.
    assert.equal(at(0.9 + 0.072).pass, true);
    assert.equal(at(0.9 + 0.0735).pass, false);
    assert.equal(at(0.9 - 0.072).pass, true);
    assert.equal(at(0.9 - 0.0735).pass, false);
    // Fewer commits to fit on widen it: 45 and 45 accept what the old window of 0.88 to 0.94 refused.
    const small = (coverage) => coverageTest({ covered: coverage * 45, total: 45, fitCommits: 45 });
    assert.equal(small(0.8).pass, true);
    assert.equal(small(1).pass, true);
  });

  it('serves a passing version-4 state and refuses a failing one, whatever the old bands would say', async () => {
    const root = await tempDir('conformal-evidence-v4-');
    await mkdir(join(root, '.simt/local'), { recursive: true });
    const db = new DatabaseSync(join(root, SQLITE_FILE));
    try {
      db.exec(`pragma user_version = ${Number(SCHEMA_V)}`);
      // top1Ece 0.0946 is what the old gate refused for a calibrated model; here the test passes it.
      const served = { ...qualified, top1Ece: 0.0946, candidateEce: 0.0042, coverage: 0.9 };
      writeLearningState(db, CONFORMAL_STATE_KEY, served);
      assert.deepEqual(await readConformalState(root), served);
      writeLearningState(db, CONFORMAL_STATE_KEY, { ...served, evidence: { ...served.evidence, candidates: { ...calibration(0.02), upper: 0.03 } } });
      assert.equal(await readConformalState(root), null);
      // A version-2 state with top1Ece 0.05 or less is still read by its own branch.
      writeLearningState(db, CONFORMAL_STATE_KEY, { version: 2, alpha: 0.1, tau: 0.3, threshold: 0.7, sampleCount: 50, top1Ece: 0.05 });
      assert.equal((await readConformalState(root)).version, 2);
    } finally {
      db.close();
    }
  });
});

describe('RV33 conformal fallback reads the anchor a row carries', () => {
  it('prefers tier1Anchor over resolver', () => {
    const state = { alpha: 0.1, tau: 0.5, cord: { weights: [0, 0, 0, 0, 3, 0, 0], alphaT: 1 } };
    const rows = (extra) => [
      { path: 'a', rank: 2, resolver: 1, ...extra },
      { path: 'b', rank: 1, resolver: 0 },
    ];
    const anchored = conformalPredictionSet(rows({ tier1Anchor: true }), state);
    const unanchored = conformalPredictionSet(rows({ tier1Anchor: false }), state);
    assert.ok(anchored.topProbability > unanchored.topProbability, 'a row that is resolver-matched but not tier 1 is not anchored');
  });
});
