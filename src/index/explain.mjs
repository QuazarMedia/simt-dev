import { BM25F_FIELDS, fieldQueryTerms } from './bm25f.mjs';

export function matchedFields(rows, task, paths, fields = BM25F_FIELDS) {
  const terms = new Set(fieldQueryTerms(task));
  const result = new Map();
  for (const row of rows) {
    if (!paths.has(row.ref)) continue;
    const found = result.get(row.ref) ?? new Set();
    for (const field of fields) {
      if (!found.has(field) && row[field]?.split(' ').some((term) => terms.has(term))) found.add(field);
    }
    result.set(row.ref, found);
  }
  return result;
}

export function explainRanks(
  ranked, lists, fields, feedback = null, qpp = null, activeFields = BM25F_FIELDS, phaseContribs = null,
) {
  const evidence = new Map(ranked.map(({ path, rank }) => {
    const phase = phaseContribs?.get(path);
    return [path, {
      path,
      rank,
      ...(phase ? { familyConsensusCount: phase.familyConsensusCount } : {}),
      channels: {},
    }];
  }));
  for (const { id, qppId, weight, items } of lists) {
    const qppMeta = qpp ? (qpp[qppId ?? id] ?? qpp[id] ?? null) : null;
    for (const [index, { path, ...row }] of items.entries()) {
      const entry = evidence.get(path);
      if (!entry) continue;
      const phaseChannel = phaseContribs?.get(path)?.channels?.[id] ?? null;
      entry.channels[id] = {
        rank: index + 1,
        weight: qppMeta ? qppMeta.effectiveWeight : weight,
        ...row,
        ...(qppMeta ? { qpp: qppMeta } : {}),
        ...(phaseChannel ? {
          normScore: phaseChannel.normScore,
          rankKernel: phaseChannel.rankKernel,
          phi: phaseChannel.phi,
          family: phaseChannel.family,
          contrib: phaseChannel.contrib,
        } : {}),
        ...(id === 'bm25f' ? {
          matchedFields: activeFields.filter((field) => fields.get(path)?.has(field)),
          ...(feedback?.conceptExpansions?.length ? { conceptExpansions: feedback.conceptExpansions } : {}),
        } : {}),
      };
    }
  }
  return [...evidence.values()];
}

// Each fusion path scores a candidate in its own unit, so a per-channel number means something only
// next to another number from the same path. The unit travels with the numbers for that reason.
export const FUSED_UNITS = Object.freeze({ phase: 'phase-contrib', calibrated: 'calibrated-nats', qpp: 'qpp-rank' });

/**
 * Each ranked path's per-channel share of the fused score, in the unit of the fusion that produced
 * the ranking; null where that fusion reports no shares (plain RRF). It is returned beside the
 * evidence rather than inside it because the explain table is a frozen, user-visible contract.
 */
export function fusedContributions(ranked, { phaseContribs = null, calibrated = null, qppContribs = null }) {
  const unit = phaseContribs ? FUSED_UNITS.phase : calibrated?.contributions ? FUSED_UNITS.calibrated
    : qppContribs ? FUSED_UNITS.qpp : null;
  if (!unit) return null;
  const byPath = {};
  for (const { path } of ranked) {
    let channels = null;
    if (unit === FUSED_UNITS.phase) {
      const row = phaseContribs.get(path)?.channels;
      channels = row ? Object.fromEntries(Object.entries(row).map(([id, { contrib }]) => [id, contrib])) : null;
    } else if (unit === FUSED_UNITS.calibrated) {
      const row = calibrated.contributions.get(path)?.channels;
      channels = row ? Object.fromEntries(Object.entries(row).map(([id, { nats }]) => [id, nats])) : null;
    } else {
      channels = qppContribs.get(path) ?? null;
    }
    if (channels) byPath[path] = channels;
  }
  return { unit, byPath };
}

export function lexicalNqc(rows) {
  if (!Array.isArray(rows) || rows.length < 2) return 0;
  const k = Math.min(10, rows.length);
  const m = Math.min(30, rows.length);
  const top = rows.slice(0, k).map(({ score }) => score);
  const tail = rows.slice(0, m).map(({ score }) => score);
  const tailMean = tail.reduce((sum, value) => sum + value, 0) / tail.length + 1e-9;
  const topMean = top.reduce((sum, value) => sum + value, 0) / top.length;
  const variance = top.reduce((sum, value) => sum + (value - topMean) ** 2, 0) / top.length;
  return Math.sqrt(variance) / tailMean;
}

export function hasExactAnchor(anchors) {
  for (const hits of anchors?.values() ?? []) {
    if (hits.some(({ kind, quoted }) => kind === 'path' || kind === 'suffix' || kind === 'qualified-symbol' || quoted === true)) {
      return true;
    }
  }
  return false;
}

export function selectiveExpansionWeights(nqc, {
  top1Probability = null,
  top1Margin = null,
  hasScope = false,
  directLexMatch = false,
  prfMax = 0.3,
  conceptMax = 0.35,
} = {}) {
  const nqcVal = Number.isFinite(nqc) ? nqc : 0;
  const marginVal = Number.isFinite(top1Margin) ? Math.min(1, Math.max(0, top1Margin)) : 0;
  if (hasScope || (marginVal >= 0.28 && nqcVal >= 0.40)) {
    return { pTop1: 1, prfWeight: 0, conceptWeight: 0 };
  }
  const jointProb = Math.min(1, Math.max(0, Math.max(nqcVal / 0.75, marginVal / 0.45)));
  const pTop1 = Number.isFinite(top1Probability)
    ? Math.min(1, Math.max(0, top1Probability))
    : jointProb;
  const lexAtten = directLexMatch ? 0.25 : 1;
  const scale = (1 - pTop1) * lexAtten;
  const round = (v) => Math.round(v * 1e6) / 1e6;
  return {
    pTop1: round(pTop1),
    prfWeight: round(prfMax * scale),
    conceptWeight: round(conceptMax * scale),
  };
}
