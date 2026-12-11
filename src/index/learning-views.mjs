export function groupCommitViews(examples) {
  const groups = new Map();
  for (const [index, example] of examples.entries()) {
    const key = example.sha || index;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(index);
  }
  return [...groups.values()];
}

export function commitViewWeights(groups) {
  const weights = [];
  for (const group of groups) {
    for (const index of group) weights[index] = 1 / group.length;
  }
  return weights;
}

export function meanByCommit(groups, values) {
  return groups.map((group) => group.reduce((sum, index) => sum + values[index], 0) / group.length);
}

export function temporalViews(examples) {
  const ordered = examples.map((ex, index) => ({ ex, order: ex.chronoIdx ?? index }))
    .sort((a, b) => a.order - b.order)
    .map(({ ex }) => ex);
  return groupCommitViews(ordered).map((group) => group.map((index) => ordered[index]));
}

/**
 * Training injects every commit positive into the pool, including ones stage-1 never retrieved.
 * A fit that learns from them teaches "no evidence" bins to expect gold, but serving only ever
 * ranks the stage-1 pool, so they are counted as a recall ceiling instead of used as labels.
 */
export function reachableCandidates(example) {
  return (example.candidates ?? []).filter((c) => c.inStage1 !== false);
}

export function restrictToReachable(examples) {
  return examples.map((ex) => ({ ...ex, candidates: reachableCandidates(ex) }));
}

export function reachabilitySummary(examples) {
  let positives = 0;
  let unreachablePositives = 0;
  for (const ex of examples) {
    for (const c of ex.candidates ?? []) {
      if (!c.label) continue;
      positives += 1;
      if (c.inStage1 === false) unreachablePositives += 1;
    }
  }
  return {
    positives,
    unreachablePositives,
    recallCeiling: positives ? Math.round((1 - unreachablePositives / positives) * 1e4) / 1e4 : 1,
  };
}
