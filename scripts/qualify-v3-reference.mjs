import { readReceipt } from './qualify-receipt.mjs';

export const V3_ARM = 'full-v3';
export const V3_REFERENCE_GATE = 'v3 matches pinned reference';

const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
const finite = (values) => values.filter(Number.isFinite);

/**
 * Per-stratum mean RR and recall@10 of one arm, from a receipt alone. Mirrors `summarizeRetrieval`: a task
 * counts in its stratum once the arm observed it, and a null metric is excluded from the mean and the
 * measured count. The receipt stores each metric rounded to six places, so means agree to that precision.
 */
export function receiptArmSummary(receipt, arm) {
  const strata = new Map();
  for (const task of Object.values(receipt.tasks)) {
    const entry = task.arms[arm];
    if (!entry) continue;
    const cohort = strata.get(task.stratum) ?? [];
    cohort.push(entry);
    strata.set(task.stratum, cohort);
  }
  return [...strata].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([stratum, cohort]) => {
    const rr = finite(cohort.map((entry) => entry.rr));
    const recall = finite(cohort.map((entry) => entry.recallAt10));
    return {
      stratum,
      tasks: cohort.length,
      reciprocalRank: { value: mean(rr), measured: rr.length },
      recallAt10: { value: mean(recall), measured: recall.length },
    };
  });
}

const topPaths = (receipt, id, arm) => receipt.tasks[id]?.arms[arm]?.top?.map(([path]) => path) ?? null;

/**
 * Drift of the current run's v3 from a pinned reference receipt. A task moved when its top-20 path order
 * differs or either side lacks it; compared tasks are the union, so a dropped task cannot hide as agreement.
 */
export function compareV3Reference(current, reference, arm = V3_ARM) {
  const ids = [...new Set([...Object.keys(current.tasks), ...Object.keys(reference.tasks)])].sort();
  const stratumOf = (id) => current.tasks[id]?.stratum ?? reference.tasks[id].stratum;
  const byStratum = new Map();
  const moved = [];
  for (const id of ids) {
    const now = topPaths(current, id, arm);
    const then = topPaths(reference, id, arm);
    if (!now && !then) continue;
    const didMove = !now || !then || now.length !== then.length || now.some((path, index) => path !== then[index]);
    const cell = byStratum.get(stratumOf(id)) ?? { compared: 0, moved: 0 };
    cell.compared += 1;
    if (didMove) {
      cell.moved += 1;
      moved.push(id);
    }
    byStratum.set(stratumOf(id), cell);
  }
  const now = new Map(receiptArmSummary(current, arm).map((row) => [row.stratum, row]));
  const then = new Map(receiptArmSummary(reference, arm).map((row) => [row.stratum, row]));
  const strata = [...byStratum].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([stratum, { compared, moved: count }]) => ({
    stratum,
    tasksCompared: compared,
    tasksMoved: count,
    reference: { reciprocalRank: then.get(stratum)?.reciprocalRank.value ?? null, recallAt10: then.get(stratum)?.recallAt10.value ?? null },
    current: { reciprocalRank: now.get(stratum)?.reciprocalRank.value ?? null, recallAt10: now.get(stratum)?.recallAt10.value ?? null },
  }));
  return { arm, tasksCompared: strata.reduce((sum, row) => sum + row.tasksCompared, 0), tasksMoved: moved.length, moved, strata };
}

/**
 * Held apart from `evaluateRetrievalGates`, whose `cleared` is the paired v4/v5 verdict: drift in the
 * v3 reference says the yardstick moved, not that the candidate regressed, so it must not flip that verdict.
 */
export function v3ReferenceGate(drift, packageDecisions = { status: 'unrecorded' }) {
  const mismatch = packageDecisions.status === 'mismatch';
  return {
    arm: drift.arm,
    gate: V3_REFERENCE_GATE,
    value: drift.tasksMoved,
    verdict: drift.tasksMoved === 0 && !mismatch ? 'pass' : 'fail',
    moved: drift.moved,
    ...(mismatch ? {
      reason: `the package decisions differ from the reference's (reference ${packageDecisions.reference.digest}, run ${packageDecisions.current?.digest ?? 'unrecorded'}); the yardstick is not the one the reference measured`,
    } : {}),
  };
}

/** Whether the run indexed the package decisions the reference was measured with. */
export function comparePackageDecisions(current, reference) {
  const recorded = reference.packageDecisions ?? null;
  const now = current.packageDecisions ?? null;
  if (!recorded) return { status: 'unrecorded', reference: null, current: now };
  return { status: now?.digest === recorded.digest ? 'match' : 'mismatch', reference: recorded, current: now };
}

/** Read before the panel runs, so a wrong path or a receipt without v3 fails in seconds, not after the run. */
export async function readV3Reference(referencePath) {
  const reference = await readReceipt(referencePath);
  if (!reference.arms?.[V3_ARM]) throw new Error(`--v3-reference ${referencePath} has no ${V3_ARM} arm`);
  return { path: referencePath, receipt: reference };
}

export function applyV3Reference(gates, current, { path, receipt }) {
  const drift = compareV3Reference(current, receipt);
  const packageDecisions = comparePackageDecisions(current, receipt);
  return {
    v3Reference: { reference: path, packageDecisions, ...drift },
    gates: { ...gates, gates: [...gates.gates, v3ReferenceGate(drift, packageDecisions)] },
  };
}
