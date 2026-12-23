import { normalCdf, pairedMeanCi } from '../../../src/measure/stats.mjs';

// The numbers of dev:ADR-306. The ADR is the authority; a figure changes there first.

/** Per stratum, the one metric a gate reads. Every other metric is reported and none is gated. */
export const PRIMARY_ENDPOINTS = Object.freeze({
  lexical: 'reciprocalRank',
  'lexical-legacy-30': 'reciprocalRank',
  'lexical-120': 'reciprocalRank',
  'lexical-heldout': 'reciprocalRank',
  'identifier-masked': 'reciprocalRank',
  'verbose-body': 'reciprocalRank',
  'plain-words': 'reciprocalRank',
  'vocabulary-gap': 'reciprocalRank',
  'zero-overlap-symptom': 'reciprocalRank',
  'error-literal': 'reciprocalRank',
  'scale-50k': 'reciprocalRank',
  composite: 'minSubtaskCoverage@2048',
  'real-composite': 'minSubtaskCoverage@2048',
  'impact-governance': 'precisionAt10',
});

export const MINIMUM_EFFECT = 0.03;
export const MARGIN_FLOOR = 0.010;
export const MARGIN_CEILING = 0.050;
/** z(0.975) + z(0.80): the margin that gives a non-inferiority gate 80% power when the arms are equal. */
export const MARGIN_Z_SUM = 1.959964 + 0.841621;
const Z_ALPHA = 1.959964;

/** Declared spread of paired primary deltas; a stratum absent here keeps the floor margin. */
export const DECLARED_SIGMA = Object.freeze({
  'identifier-masked': 0.22,
  'lexical-120': 0.21,
  'lexical-heldout': 0.20,
  'lexical-legacy-30': 0.11,
  'plain-words': 0.20, // dev:ADR-318
  'real-composite': 0.38,
  'verbose-body': 0.18,
});

export const MARGIN_POLICY = Object.freeze({
  floor: MARGIN_FLOOR,
  ceiling: MARGIN_CEILING,
  zSum: MARGIN_Z_SUM,
  minimumEffect: MINIMUM_EFFECT,
  sigma: DECLARED_SIGMA,
});

export function stratumMargin(stratum, n) {
  const sigma = DECLARED_SIGMA[stratum];
  if (sigma === undefined || !(n > 0)) return MARGIN_FLOOR;
  return Math.min(MARGIN_CEILING, Math.max(MARGIN_FLOOR, MARGIN_Z_SUM * sigma / Math.sqrt(n)));
}

/** Power of a gate at a true primary-endpoint difference of `effect`; null where no spread is declared. */
export function gatePower({ kind, stratum, n, margin, effect = MINIMUM_EFFECT }) {
  const sigma = DECLARED_SIGMA[stratum];
  if (sigma === undefined || !(n > 0)) return null;
  const se = sigma / Math.sqrt(n);
  if (kind === 'non-inferior') return normalCdf((effect + margin) / se - Z_ALPHA);
  if (kind === 'superior') return normalCdf(effect / se - Z_ALPHA);
  throw new Error(`unknown gate kind: ${kind}`);
}

export const unitOf = (units, id) => (units instanceof Map ? units.get(id) : units?.[id]) ?? id;

/**
 * Severe losses and gains counted per unit (a commit, or the task itself): a unit is a loss when any of
 * its rows is a severe loss and a gain when any is a severe gain, so one unit can be both. The net-harm
 * bound resamples units with the shared generator, in the percentile convention of `pairedMeanCi`.
 */
export function summarizeLedgerUnits(rows, { samples, seed }) {
  const byUnit = new Map();
  for (const row of rows) {
    const entry = byUnit.get(row.unit) ?? { loss: false, gain: false };
    entry.loss ||= row.severe;
    entry.gain ||= row.severeGain;
    byUnit.set(row.unit, entry);
  }
  const flags = [...byUnit.values()];
  const units = flags.length;
  const severeLossUnits = flags.filter((f) => f.loss).length;
  const severeGainUnits = flags.filter((f) => f.gain).length;
  const net = flags.map((f) => Number(f.loss) - Number(f.gain));
  return {
    units,
    severeLossUnits,
    severeGainUnits,
    lossUnitShare: units > 0 ? severeLossUnits / units : 0,
    netHarm: units > 0 ? (severeLossUnits - severeGainUnits) / units : 0,
    netHarmUpper95: units > 0 ? pairedMeanCi(net, { samples, seed }).ci95[1] : null,
  };
}
