import { computeHistoryTerms, commitSubjectTokens } from './doc-expansion.mjs';

/**
 * `history_terms` as an index built at a checkpoint would hold them: `computeHistoryTerms` over
 * the checkpoint's commits, with the inputs the indexer hands it (file-level document
 * frequencies, each file's own identifiers, BM25F base scores from per-file term sets).
 * The usefulness filter reads whole-slice statistics, so a slice is rescored rather than
 * extended; what carries from one checkpoint to the next is each commit's tokens.
 */
export function createCausalHistoryTerms(staticCtx) {
  const { fileTerms, df: termDf, termToPaths } = staticCtx.conceptIdx;
  const docCount = fileTerms.size;
  const tokenMemo = new Map();
  const tokensOf = (record) => {
    let tokens = tokenMemo.get(record);
    if (!tokens) {
      tokens = commitSubjectTokens(record);
      tokenMemo.set(record, tokens);
    }
    return tokens;
  };
  const identCache = new Map();
  const ownIdentTokensByPath = {
    get(path) {
      let set = identCache.get(path);
      if (set === undefined) {
        const row = staticCtx.ftsRowByPath.get(path);
        set = null;
        if (row) {
          set = new Set();
          for (const tok of `${row.path_tokens ?? ''} ${row.symbol_names ?? ''}`.split(/\s+/)) if (tok) set.add(tok);
        }
        identCache.set(path, set);
      }
      return set ?? undefined;
    },
  };
  const idfOf = (term) => {
    const df = termDf.get(term) ?? 0;
    return Math.log(1 + (Math.max(docCount, 1) - df + 0.5) / (df + 0.5));
  };

  return function historyTermsFor(slice) {
    return computeHistoryTerms(slice, {
      root: staticCtx.root,
      eligible: staticCtx.paths,
      termDf,
      docCount,
      ownIdentTokensByPath,
      tokensOf,
      baseScoresForCommit: (entry, relevantPaths) => {
        const scores = new Map();
        // Serving restricts the scan to the relevant paths only while there are few of them; the
        // scores read are the relevant ones either way.
        const restrict = relevantPaths && relevantPaths.size > 0 && relevantPaths.size <= 512;
        for (const term of new Set(entry.tokens)) {
          const idf = idfOf(term);
          if (restrict) {
            for (const path of relevantPaths) {
              if (fileTerms.get(path)?.has(term)) scores.set(path, (scores.get(path) ?? 0) + idf);
            }
          } else {
            for (const path of termToPaths.get(term) ?? []) scores.set(path, (scores.get(path) ?? 0) + idf);
          }
        }
        return scores;
      },
    });
  };
}
