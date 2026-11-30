// Incremental fold-in projection for `latent.svd` (`CodeLSA`), amortized
// between full `REFIT_MIN_COMMITS = 25` SPPMI-SVD refits.

import { cmp } from '../util/sort.mjs';
import { isUntangledCommit } from './commit-ir.mjs';
import {
  CODE_LSA_NOISE,
  extractCodeLsaTokens,
  MAX_FILE_BRIDGE_TERMS,
  SPPMI_SHIFT,
} from './code-lsa.mjs';
import { STOPWORDS } from '../text/tokens.mjs';
import { quantizeRows } from './svd.mjs';

function readFtsForPathsFromDb(db, paths) {
  if (!paths.length) return new Map();
  const hasMap = db.prepare("select 1 as ok from sqlite_master where type = 'table' and name = 'fts_node_map'").get()?.ok === 1
    && db.prepare('select 1 as ok from fts_node_map limit 1').get()?.ok === 1;
  const rows = hasMap
    ? db.prepare(
      `select substr(n.key, 6) as path, f.path_tokens, f.symbol_names, f.qual_names, f.headings, f.body, f.string_literals
       from nodes n
       join fts_node_map m on m.node_id = n.id
       join fts f on f.rowid = m.fts_rowid
       where n.key in (select 'file:' || value from json_each(?))
       order by path, f.rowid`,
    ).all(JSON.stringify(paths))
    : db.prepare(
      `select s.path as path, f.path_tokens, f.symbol_names, f.qual_names, f.headings, f.body, f.string_literals
       from fts f join nodes n on n.id = f.node_id join sources s on s.id = n.source_id
       where s.kind = 'blob' and s.path in (select value from json_each(?))
       order by s.path, f.rowid`,
    ).all(JSON.stringify(paths));
  const byPath = new Map();
  for (const r of rows) if (!byPath.has(r.path)) byPath.set(r.path, r);
  return byPath;
}

/**
 * Project modified or newly added files into the existing SPPMI-SVD subspace
 * without refitting SVD (amortized between `REFIT_MIN_COMMITS = 25` refits).
 */
export function foldInCodeLsa(priorLsa, db, {
  changedPaths = [],
  removedPaths = [],
  commitRecords = [],
  root = null,
  build = '',
} = {}) {
  if (!priorLsa || !(priorLsa.rank > 0) || !(priorLsa.vocabCount > 0)) return null;
  const k = priorLsa.rank;
  const V = priorLsa.vocabCount;
  const uniqueChanged = [...new Set(changedPaths)].sort(cmp);
  const removedSet = new Set(removedPaths);
  const allKnownInPrior = removedSet.size === 0 && uniqueChanged.every((p) => priorLsa.pathToId.has(p));

  const filePaths = allKnownInPrior
    ? priorLsa.filePaths
    : db.prepare("select path from sources where kind = 'blob' order by path").all().map((r) => r.path);
  const F = filePaths.length;
  const pathToId = allKnownInPrior
    ? priorLsa.pathToId
    : new Map(filePaths.map((p, i) => [p, i]));

  const changedFts = readFtsForPathsFromDb(db, uniqueChanged);
  const commitTermByPath = new Map(uniqueChanged.map((p) => [p, new Map()]));
  for (const rec of commitRecords ?? []) {
    const recPaths = [...new Set(rec?.paths ?? [])];
    const touched = recPaths.filter((p) => commitTermByPath.has(p));
    if (!touched.length || !isUntangledCommit(recPaths, root)) continue;
    const subjTokens = extractCodeLsaTokens(`${rec.subject ?? ''} ${rec.body ?? ''}`, 96);
    for (const p of touched) {
      const m = commitTermByPath.get(p);
      for (const [tok, cnt] of subjTokens) m.set(tok, (m.get(tok) ?? 0) + cnt);
    }
    for (const h of rec.hunks ?? []) {
      const m = commitTermByPath.get(h?.path);
      if (!m) continue;
      for (const tok of h.tokens ?? []) {
        if (tok.length < 2 || STOPWORDS.has(tok) || CODE_LSA_NOISE.has(tok)) continue;
        m.set(tok, (m.get(tok) ?? 0) + 1);
      }
    }
  }

  const logShift = Math.log(SPPMI_SHIFT);
  const invSqrtSigmas = new Float64Array(k);
  for (let j = 0; j < k; j += 1) {
    const s = priorLsa.sigmas[j];
    invSqrtSigmas[j] = s > 1e-12 ? (1 / Math.sqrt(s)) : 0;
  }

  const foldedByPath = new Map();
  for (const p of uniqueChanged) {
    const row = changedFts.get(p);
    const combined = row
      ? [row.path_tokens ?? p, row.symbol_names ?? '', row.qual_names ?? '', row.headings ?? '', row.body ?? '', row.string_literals ?? ''].join(' ')
      : p;
    const codeM = extractCodeLsaTokens(combined, 300);
    const commM = commitTermByPath.get(p) ?? new Map();
    const rawEntries = [];
    for (const [tok, cCnt] of codeM) {
      const tid = priorLsa.termToId.get(tok);
      if (tid === undefined) continue;
      const w = Math.log1p(cCnt) + 1.5 * Math.log1p(commM.get(tok) ?? 0);
      if (w > 0) rawEntries.push([tid, w]);
    }
    for (const [tok, cmCnt] of commM) {
      if (codeM.has(tok)) continue;
      const tid = priorLsa.termToId.get(tok);
      if (tid === undefined) continue;
      const w = 1.5 * Math.log1p(cmCnt);
      if (w > 0) rawEntries.push([tid, w]);
    }
    rawEntries.sort((a, b) => a[0] - b[0]);

    let cSum = 0;
    for (let i = 0; i < rawEntries.length; i += 1) cSum += rawEntries[i][1];
    const col = [];
    let normSq = 0;
    if (cSum > 0 && priorLsa.totalWeight > 0 && priorLsa.rowSums?.length === V) {
      for (const [tid, w] of rawEntries) {
        const rs = priorLsa.rowSums[tid];
        if (!(rs > 0)) continue;
        const pmi = Math.log((w * priorLsa.totalWeight) / (rs * cSum)) - logShift;
        if (pmi > 0) {
          col.push([tid, pmi]);
          normSq += pmi * pmi;
        }
      }
    }
    if (!col.length) {
      for (const [tid, w] of rawEntries) {
        const val = w * priorLsa.termIdfs[tid];
        if (val > 0) {
          col.push([tid, val]);
          normSq += val * val;
        }
      }
    }
    if (normSq > 1e-12) {
      const inv = 1 / Math.sqrt(normSq);
      for (const pair of col) pair[1] *= inv;
    }

    const vf = new Float64Array(k);
    for (const [tid, w] of col) {
      const uScale = priorLsa.uScales[tid];
      if (!(uScale > 0)) continue;
      const base = tid * k;
      const ws = w * uScale;
      for (let j = 0; j < k; j += 1) vf[j] += ws * priorLsa.uQuant[base + j];
    }
    let vNormSq = 0;
    for (let j = 0; j < k; j += 1) {
      vf[j] *= invSqrtSigmas[j];
      vNormSq += vf[j] * vf[j];
    }
    if (vNormSq > 1e-12) {
      const inv = 1 / Math.sqrt(vNormSq);
      for (let j = 0; j < k; j += 1) vf[j] *= inv;
    }
    const { scales, quant } = quantizeRows([vf], k);
    const topTerms = [...rawEntries]
      .sort((a, b) => (b[1] * priorLsa.termIdfs[b[0]]) - (a[1] * priorLsa.termIdfs[a[0]]) || a[0] - b[0])
      .slice(0, MAX_FILE_BRIDGE_TERMS)
      .map(([tid]) => tid);
    foldedByPath.set(p, { scale: scales[0], quant, topTerms });
  }

  const vScales = new Float32Array(F);
  const vQuant = new Int8Array(F * k);
  const fTermOffsets = new Uint32Array(F + 1);
  let totalFt = 0;
  for (let f = 0; f < F; f += 1) {
    const p = filePaths[f];
    const folded = foldedByPath.get(p);
    if (folded) {
      vScales[f] = folded.scale;
      vQuant.set(folded.quant, f * k);
      totalFt += folded.topTerms.length;
    } else {
      const oldId = priorLsa.pathToId.get(p);
      if (oldId !== undefined) {
        vScales[f] = priorLsa.vScales[oldId];
        vQuant.set(priorLsa.vQuant.subarray(oldId * k, (oldId + 1) * k), f * k);
        totalFt += priorLsa.fTermOffsets[oldId + 1] - priorLsa.fTermOffsets[oldId];
      }
    }
  }
  const fTermIds = new Uint32Array(totalFt);
  let ftPos = 0;
  for (let f = 0; f < F; f += 1) {
    fTermOffsets[f] = ftPos;
    const p = filePaths[f];
    const folded = foldedByPath.get(p);
    if (folded) {
      for (const tid of folded.topTerms) fTermIds[ftPos++] = tid;
    } else {
      const oldId = priorLsa.pathToId.get(p);
      if (oldId !== undefined) {
        const s = priorLsa.fTermOffsets[oldId];
        const e = priorLsa.fTermOffsets[oldId + 1];
        fTermIds.set(priorLsa.fTermIds.subarray(s, e), ftPos);
        ftPos += e - s;
      }
    }
  }
  fTermOffsets[F] = ftPos;

  return {
    ...priorLsa,
    build,
    fileCount: F,
    ftCount: totalFt,
    filePaths,
    pathToId,
    vScales,
    vQuant,
    fTermOffsets,
    fTermIds,
  };
}
