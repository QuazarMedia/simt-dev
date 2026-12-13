import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, it } from 'node:test';

import { SQLITE_FILE } from '../src/index/persist.mjs';
import { reindex } from '../src/index/store.mjs';
import { LEARNING_STATE_DDL, writeLearningState } from '../src/index/training.mjs';
import {
  ADOPTION_KEY, adoptionRatePerMode, buildReceipt, mergeWorkerObservations, readBaseAdoption, readReceipt,
  receiptArmFeatures, writeReceipt,
} from '../scripts/qualify-receipt.mjs';
import { ensureGit, simt, tempDir } from './fixture.mjs';

const adopted = (reason = 'adopted') => ({ decision: 'adopted', reason, stats: { severeDropRate: 0 } });
const rejected = (reason) => ({ decision: 'rejected', reason, stats: { severeDropRate: 0.02 } });

function syntheticRun() {
  const tasks = [
    { id: 't1', base: 'aaa', stratum: 'lexical' },
    { id: 't2', base: 'bbb', stratum: 'verbose-body' },
  ];
  const gold = { t1: { files: ['src/a.mjs'] }, t2: { files: ['src/z.mjs'] } };
  const rank = (paths) => ({
    ranking: paths,
    guards: { feedback: 'confident-top1' },
    contributions: { unit: 'nats', byPath: { [paths[0]]: { bm25: 0.5, entity: 0.25 } } },
  });
  const observations = {
    'full-v3': { t1: { ranking: ['src/b.mjs', 'src/a.mjs'] }, t2: { ranking: ['src/z.mjs'] } },
    'full-v5': { t1: rank(['src/a.mjs', 'src/b.mjs']), t2: rank(['src/y.mjs', 'src/x.mjs']) },
  };
  const adoption = {
    aaa: { v5: { calibration: adopted(), conformal: rejected('top1-ece') }, v4: { calibration: rejected('holdout-guard-failed') } },
    bbb: { v5: { calibration: adopted(), conformal: adopted('evidence-bands-met') } },
  };
  return { suite: 'v5', tasks, gold, observations, adoption, armFeatures: (arm) => [arm === 'full-v3' ? 'v3' : 'v5'] };
}

describe('qualification receipt', () => {
  it('records the levers of the leave-one-out arms the ledger counterfactual observes', () => {
    const input = syntheticRun();
    input.observations['full-v4'] = { t1: { ranking: ['src/a.mjs'] } };
    input.observations['full-v4-no-calibrated-fusion'] = { t1: { ranking: ['src/b.mjs', 'src/a.mjs'] } };
    const receipt = buildReceipt({ ...input, armFeatures: receiptArmFeatures('v5') });
    const full = receipt.arms['full-v4'].levers;
    const without = receipt.arms['full-v4-no-calibrated-fusion'].levers;
    assert.ok(full.includes('calibrated-fusion'));
    assert.deepEqual(without, full.filter((lever) => lever !== 'calibrated-fusion'));
    assert.equal(receipt.tasks.t1.arms['full-v4-no-calibrated-fusion'].rr, 0.5);
  });

  it('round-trips a run and answers the adoption rate per mode without an index', async () => {
    const directory = await tempDir('receipt-');
    const input = syntheticRun();
    const entry = await writeReceipt(directory, buildReceipt(input));
    const again = await writeReceipt(await tempDir('receipt-again-'), buildReceipt(input));
    assert.equal(entry.sha256, again.sha256, 'the same run must archive to the same digest');
    assert.equal(entry.tasks, 2);

    const receipt = await readReceipt(join(directory, entry.path));
    const hit = receipt.tasks.t1.arms['full-v5'];
    assert.equal(hit.rr, 1);
    assert.deepEqual(hit.top[0], ['src/a.mjs', 0.75, { bm25: 0.5, entity: 0.25 }]);
    assert.equal(hit.guards.feedback, 'confident-top1');
    assert.equal(receipt.tasks.t1.arms['full-v3'].rr, 0.5);
    assert.equal(receipt.tasks.t2.arms['full-v5'].recallAt10, 0);
    assert.deepEqual(receipt.arms['full-v5'].levers, ['v5']);

    const rates = adoptionRatePerMode(receipt);
    assert.deepEqual(rates.v5.calibration, { adopted: 2, total: 2, rate: 1 });
    assert.deepEqual(rates.v5.conformal, { adopted: 1, total: 2, rate: 0.5 });
    assert.deepEqual(rates.v4.calibration, { adopted: 0, total: 1, rate: 0 });
  });

  it('merges worker outputs into observations by arm and adoption by base', () => {
    const merged = mergeWorkerObservations([
      { 'full-v5': { t1: { ranking: ['a'] } }, [ADOPTION_KEY]: { aaa: { v5: { calibration: adopted() } } } },
      { 'full-v5': { t2: { ranking: ['b'] } }, [ADOPTION_KEY]: { aaa: { v4: { calibration: rejected('x') } }, bbb: {} } },
    ]);
    assert.deepEqual(Object.keys(merged.observations['full-v5']), ['t1', 't2']);
    assert.deepEqual(Object.keys(merged.adoption.aaa), ['v5', 'v4']);
    assert.ok(!(ADOPTION_KEY in merged.observations));
  });

  it('reads every adoption decision an index stores, as stored', async () => {
    const root = await tempDir('receipt-index-');
    await mkdir(join(root, 'src'), { recursive: true });
    await writeFile(join(root, 'src', 'a.mjs'), 'export const a = 1;\n');
    await ensureGit(root);
    await simt(['init', '--yes'], { cwd: root });
    await reindex(root);
    const db = new DatabaseSync(join(root, SQLITE_FILE));
    db.exec(LEARNING_STATE_DDL);
    writeLearningState(db, 'calibration_v5', { cord: { alphaT: 1.5 }, metrics: { holdoutTop1Ece: 0.02 } });
    writeLearningState(db, 'cal_adoption_v5', { adopted: 1, reason: 'adopted', deltaMrrLower95: 0.01 });
    writeLearningState(db, 'ranker_adoption_v5', { adopted: 0, reason: 'no-significant-gain', holdoutCount: 40 });
    writeLearningState(db, 'family_weights_v5', { adopted: 0, reason: 'insufficient-data', familyWeights: { lexical: 1 } });
    writeLearningState(db, 'conformal_v5', { sampleCount: 50, tau: 0.2, empirical: { total: 30, coverage: 0.95 }, top1Ece: 0.01, candidateEce: 0.01 });
    db.close();

    const v5 = await readBaseAdoption(root, 'v5');
    assert.equal(v5.calibration.decision, 'adopted');
    assert.equal(v5.calibration.stats.deltaMrrLower95, 0.01);
    assert.equal(v5.cord.stats.alphaT, 1.5);
    assert.equal(v5.cord.stats.holdoutTop1Ece, 0.02);
    assert.deepEqual([v5.ranker.decision, v5.ranker.reason], ['rejected', 'no-significant-gain']);
    assert.equal(v5.familyWeights.reason, 'insufficient-data');
    assert.deepEqual([v5.conformal.decision, v5.conformal.reason], ['rejected', 'coverage-out-of-band']);
    const v4 = await readBaseAdoption(root, 'v4');
    assert.equal(v4.familyWeights.decision, 'not-applicable');
    assert.equal(v4.ranker.decision, 'absent');
  });
});

describe('qualification receipt package decisions', () => {
  it('records the package decisions the run indexed with, and omits the field when none is given', async () => {
    const packageDecisions = { commit: null, digest: 'd'.repeat(64) };
    const recorded = buildReceipt({ ...syntheticRun(), packageDecisions });
    assert.deepEqual(recorded.packageDecisions, packageDecisions);
    const directory = await tempDir('receipt-pd-');
    await writeReceipt(directory, recorded);
    assert.deepEqual((await readReceipt(join(directory, 'receipt.json.gz'))).packageDecisions, packageDecisions);
    assert.equal('packageDecisions' in buildReceipt(syntheticRun()), false);
  });
});
