// Files ranked by the past commits whose messages a prompt resembles (dev:ADR-318).

import { aggregateCommitHits } from './commit-ir.mjs';
import { rankByCosine } from './vectors.mjs';

const NEAREST_COMMITS = 30;
const Z_POWER = 4;
export const COMMIT_DENSE_LIMIT = 40;

/**
 * `commits` is the array `readCommitVectors` returned. A commit counts by how far its cosine sits
 * above the mean of the whole scan, in standard deviations, so the weight does not depend on the
 * range an encoder spreads its cosines over.
 */
export function scoreCommitDense(commits, queryVector, { allowPath = null } = {}) {
  const nearest = rankByCosine(commits, queryVector, { limit: NEAREST_COMMITS });
  const { mean, sigma } = nearest.stats ?? {};
  if (!(sigma > 0)) return [];
  const bySha = new Map(commits.map((commit) => [commit.sha, commit]));
  const scored = nearest.map(({ sha, score }) => ({
    ...bySha.get(sha),
    relevance: Math.max(0, (score - mean) / sigma) ** Z_POWER,
  }));
  return aggregateCommitHits(scored, allowPath, COMMIT_DENSE_LIMIT);
}
