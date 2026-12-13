import { fieldQueryTerms } from './bm25f.mjs';
import { buildConceptMap, buildConceptObservations, commitConceptObservation, selectConceptExpansions } from './concept-map.mjs';
import { cmp } from '../util/sort.mjs';

/**
 * The concept map an index built at a checkpoint would hold: PPMI over the files' prose and code
 * terms, the governance pairs and only the commits of that checkpoint. File and governance
 * observations come from the index being trained; those whose file did not exist yet are dropped.
 * A commit's observation does not depend on the slice it sits in, so it is built once.
 */
export function createCausalConceptMaps({ sources, governancePairs = [], root = null }) {
  if (!Array.isArray(sources)) return null;
  const codeByPath = new Map();
  for (const { path, codeTerms } of sources) {
    const terms = Array.isArray(codeTerms) ? codeTerms : String(codeTerms ?? '').split(' ').filter(Boolean);
    if (terms.length) codeByPath.set(path, terms);
  }
  const memo = new Map();
  const commitObservation = (record) => {
    let observation = memo.get(record);
    if (observation === undefined) {
      observation = commitConceptObservation(record, (path) => codeByPath.get(path), root);
      memo.set(record, observation);
    }
    return observation;
  };

  return function conceptMapFor(slice, futureAdded) {
    const live = futureAdded?.size;
    const observations = buildConceptObservations({
      fileEntries: live ? sources.filter(({ path }) => !futureAdded.has(path)) : sources,
      governancePairs: live
        ? governancePairs.filter(({ docPath, targetPath }) => !futureAdded.has(docPath) && !futureAdded.has(targetPath))
        : governancePairs,
      root,
    });
    for (const record of slice) {
      const observation = commitObservation(record);
      if (observation) observations.push(observation);
    }
    const byProse = new Map();
    for (const row of buildConceptMap(observations)) {
      const list = byProse.get(row.proseTerm);
      if (list) list.push(row); else byProse.set(row.proseTerm, [row]);
    }
    return byProse;
  };
}

/** The code terms a query's prose terms translate to, as serving's `readConceptExpansions` picks them. */
export function conceptTermsFor(byProse, query) {
  const unique = [...new Set(fieldQueryTerms(query))].sort(cmp);
  return selectConceptExpansions(unique.flatMap((term) => byProse.get(term) ?? []), unique, { maxPerTerm: 3 });
}
