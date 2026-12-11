import { createHash } from 'node:crypto';

import { cmp } from '../../../src/util/sort.mjs';

export const DETERMINISM_FRACTION = 0.25;
export const DETERMINISM_SEED = 'retrieval-determinism-v1';

/**
 * The tasks whose evaluation is repeated to prove determinism. Each stratum keeps the same
 * fraction (at least one task) ranked by a seeded hash of the task ID, so the sample depends only
 * on the panel, never on the machine or on how the panel is sharded across workers.
 */
export function sampleDeterminismTasks(tasks, { fraction = DETERMINISM_FRACTION, seed = DETERMINISM_SEED } = {}) {
  if (!(fraction > 0 && fraction <= 1)) throw new Error('determinism fraction must be in (0, 1]');
  const byStratum = new Map();
  for (const { id, stratum } of tasks) {
    if (!byStratum.has(stratum)) byStratum.set(stratum, []);
    byStratum.get(stratum).push(id);
  }
  const rank = (id) => createHash('sha256').update(`${seed}\0${id}`).digest('hex');
  const sampled = new Set();
  for (const ids of byStratum.values()) {
    const ranked = ids.map((id) => [rank(id), id]).sort((a, b) => cmp(a[0], b[0]) || cmp(a[1], b[1]));
    for (const [, id] of ranked.slice(0, Math.ceil(fraction * ranked.length))) sampled.add(id);
  }
  return sampled;
}
