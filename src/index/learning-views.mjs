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
