import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import { conformalKeyForMode, conformalEvidenceFailures, CONFORMAL_STATE_KEY } from '../src/brief/conformal.mjs';
import {
  CALIBRATION_ADOPTION_KEY, CALIBRATION_STATE_KEY, CALIBRATION_V5_ADOPTION_KEY, CALIBRATION_V5_STATE_KEY,
  RANKER_ADOPTION_KEY, RANKER_V5_ADOPTION_KEY,
} from '../src/index/calibrate.mjs';
import { readSqliteRows } from '../src/index/persist.mjs';
import { FAMILY_WEIGHTS_V5_KEY } from '../src/index/ranker-guard.mjs';
import { canonicalJson } from '../src/index/training.mjs';
import { retrievalArmFeatures } from '../packages/bench/src/retrieval-ablation.mjs';
import { leaveOneOutParent } from '../packages/bench/src/retrieval-attribution.mjs';
import { gradeRanking } from '../packages/bench/src/retrieval-metrics.mjs';

export const RECEIPT_FILE = 'receipt.json.gz';
export const RECEIPT_VERSION = 1;
/** Worker `observations.json` is `{ [arm]: { [taskId]: observation } }`; this key carries the per-base adoption beside it. */
export const ADOPTION_KEY = '$adoption';
export const RECEIPT_TOP_PATHS = 20;

const ADOPTION_KEYS = [
  CALIBRATION_STATE_KEY, CALIBRATION_V5_STATE_KEY, CALIBRATION_ADOPTION_KEY, CALIBRATION_V5_ADOPTION_KEY,
  RANKER_ADOPTION_KEY, RANKER_V5_ADOPTION_KEY, CONFORMAL_STATE_KEY, conformalKeyForMode('v5'), FAMILY_WEIGHTS_V5_KEY,
];

const round6 = (value) => Math.round(value * 1e6) / 1e6;
const isAdopted = (state) => state?.adopted === 1 || state?.adopted === true;
const absent = { decision: 'absent', reason: 'not-stored', stats: null };

function decisionOf(state, fallbackReason) {
  if (!state) return absent;
  const { reason, ...stats } = state;
  return { decision: isAdopted(state) ? 'adopted' : 'rejected', reason: reason ?? fallbackReason, stats };
}

function conformalDecision(state) {
  if (!state) return absent;
  const failed = conformalEvidenceFailures(state);
  const active = failed.length === 0;
  const { cord, ...stats } = state;
  return { decision: active ? 'adopted' : 'rejected', reason: active ? 'evidence-tests-passed' : failed.join('+'), stats };
}

/**
 * Every adoption decision an index holds for one mode, as stored. The v5 keys win over the v4 keys they
 * extend, which is the order the serving readers use, so the receipt records what a ranking could have served.
 */
export async function readBaseAdoption(root, mode) {
  const { rows, error } = await readSqliteRows(
    root,
    `select key, value from learning_state where key in (${ADOPTION_KEYS.map(() => '?').join(', ')})`,
    ADOPTION_KEYS,
    { legacySql: null },
  );
  if (error) return null;
  const byKey = new Map(rows.map((row) => [row.key, JSON.parse(row.value)]));
  const v5 = mode === 'v5';
  const pick = (v5Key, v4Key) => (v5 && byKey.has(v5Key) ? byKey.get(v5Key) : byKey.get(v4Key));
  const model = pick(CALIBRATION_V5_STATE_KEY, CALIBRATION_STATE_KEY);
  const calAdoption = pick(CALIBRATION_V5_ADOPTION_KEY, CALIBRATION_ADOPTION_KEY);
  const cord = model?.cord
    ? {
      decision: (calAdoption ? isAdopted(calAdoption) : Boolean(model.adopted)) ? 'adopted' : 'rejected',
      reason: 'served-with-calibration',
      stats: { alphaT: model.cord.alphaT, recalibration: model.cord.recalibration ?? null, ...model.metrics },
    }
    : absent;
  return {
    calibration: calAdoption ? decisionOf(calAdoption, 'unrecorded') : absent,
    cord,
    ranker: decisionOf(pick(RANKER_V5_ADOPTION_KEY, RANKER_ADOPTION_KEY), 'unrecorded'),
    familyWeights: v5 ? decisionOf(byKey.get(FAMILY_WEIGHTS_V5_KEY), 'unrecorded')
      : { decision: 'not-applicable', reason: 'v5-only', stats: null },
    conformal: conformalDecision(pick(conformalKeyForMode('v5'), CONFORMAL_STATE_KEY)),
  };
}

/** The one place worker outputs are combined: arm observations by arm and task, adoption by base and mode. */
export function mergeWorkerObservations(parts) {
  const observations = {};
  const adoption = {};
  for (const part of parts) {
    for (const [arm, byTask] of Object.entries(part)) {
      if (arm === ADOPTION_KEY) {
        for (const [base, byMode] of Object.entries(byTask)) Object.assign(adoption[base] ??= {}, byMode);
        continue;
      }
      Object.assign(observations[arm] ??= {}, byTask);
    }
  }
  return { observations, adoption };
}

function rankedEntry(path, byPath) {
  const channels = byPath?.[path] ?? null;
  const score = channels ? round6(Object.values(channels).reduce((sum, value) => sum + value, 0)) : null;
  return [path, score, channels];
}

function taskArmEntry(label, observation) {
  const entry = { guards: observation.guards ?? null };
  if (!Array.isArray(observation.ranking)) return entry;
  const graded = gradeRanking(observation.ranking, label.files);
  const byPath = observation.contributions?.byPath;
  return {
    ...entry,
    fusionUnit: observation.contributions?.unit ?? null,
    rr: graded.reciprocalRank === null ? null : round6(graded.reciprocalRank),
    recallAt10: graded.recallAt10 === null ? null : round6(graded.recallAt10),
    top: observation.ranking.slice(0, RECEIPT_TOP_PATHS).map((path) => rankedEntry(path, byPath)),
  };
}

/**
 * An arm's levers as the receipt records them. The ledger's counterfactual observes leave-one-out
 * arms that no arm registry names, so their levers are the parent arm's less the one removed.
 */
export function receiptArmFeatures(suite) {
  return (arm) => {
    const parent = leaveOneOutParent(arm);
    return parent ? retrievalArmFeatures(suite, parent.arm).filter((feature) => feature !== parent.lever) : retrievalArmFeatures(suite, arm);
  };
}

/**
 * Shape one run for archiving. A path's score is the sum of its stored channel contributions in the
 * fusion unit, because the observation keeps contributions and not the fused total; paths past the
 * contribution window have a null score and null channels.
 */
export function buildReceipt({ suite, tasks, gold, observations, adoption, armFeatures, packageDecisions }) {
  const arms = {};
  for (const arm of Object.keys(observations).sort()) arms[arm] = { levers: armFeatures(arm) };
  const byTask = {};
  for (const task of tasks) {
    const perArm = {};
    for (const arm of Object.keys(arms)) {
      const observation = observations[arm]?.[task.id];
      if (observation) perArm[arm] = taskArmEntry(gold[task.id], observation);
    }
    if (Object.keys(perArm).length) byTask[task.id] = {
      base: task.base ?? null, ...(task.sha ? { sha: task.sha } : {}), stratum: task.stratum, arms: perArm,
    };
  }
  return {
    version: RECEIPT_VERSION, suite, arms, tasks: byTask, bases: adoption, ...(packageDecisions ? { packageDecisions } : {}),
  };
}

/** Writes the receipt beside quality.json and returns the entry quality.json records. */
export async function writeReceipt(directory, receipt) {
  const bytes = gzipSync(Buffer.from(canonicalJson(receipt)), { level: 9 });
  await writeFile(join(directory, RECEIPT_FILE), bytes);
  return {
    path: RECEIPT_FILE,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    tasks: Object.keys(receipt.tasks).length,
  };
}

export const RANKINGS_FILE = 'rankings.json.gz';

/** Every full ranking of a run with its labels, so that runs over several repositories can be pooled. */
export async function writeRankings(directory, { suite, tasks, gold, observations }) {
  const kept = Object.fromEntries(Object.entries(observations).map(([arm, byTask]) => [
    arm, Object.fromEntries(Object.entries(byTask).map(([id, { ranking }]) => [id, { ranking }])),
  ]));
  await writeFile(join(directory, RANKINGS_FILE), gzipSync(Buffer.from(canonicalJson({ suite, tasks, gold, observations: kept }))));
}

export async function readReceipt(path) {
  return JSON.parse(gunzipSync(await readFile(path)).toString('utf8'));
}

/** Per mode and decision kind: how many bases adopted. Needs only the receipt, never an index. */
export function adoptionRatePerMode(receipt) {
  const rates = {};
  for (const byMode of Object.values(receipt.bases)) {
    for (const [mode, decisions] of Object.entries(byMode)) {
      for (const [kind, { decision }] of Object.entries(decisions)) {
        if (decision === 'absent' || decision === 'not-applicable') continue;
        const cell = (rates[mode] ??= {})[kind] ??= { adopted: 0, total: 0, rate: 0 };
        cell.total += 1;
        if (decision === 'adopted') cell.adopted += 1;
        cell.rate = round6(cell.adopted / cell.total);
      }
    }
  }
  return rates;
}
