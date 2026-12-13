import { getOrLoadPlanState } from './cache.mjs';
import { readDocuments } from './documents.mjs';
import { linkSlices, parseDocument } from './parser.mjs';
import { loadFormat } from './template.mjs';

async function readDocs(root, fmt, config) {
  const result = await readDocuments(root, fmt.directories, config?.limits ?? null, config?.archiveDirectory);
  if (result.error) return result;
  return {
    docs: result.docs.flatMap((doc) => {
      const parsed = parseDocument(fmt, doc.text);
      return parsed.rows.length === 0 ? [] : [{ ...doc, ...parsed }];
    }),
  };
}

export async function loadPlanState(root, { useCache = true } = {}) {
  return getOrLoadPlanState(root, {
    loadFormat,
    useCache,
    compute: async (loaded) => {
      const read = await readDocs(root, loaded.format, loaded.config);
      if (read.error) return { root, error: read.error, remedy: read.remedy };
      const { slices, diagnostics } = linkSlices(read.docs, loaded.format);
      return {
        root,
        docs: read.docs,
        slices,
        diagnostics,
        format: loaded.format,
        config: loaded.config,
      };
    },
  });
}
