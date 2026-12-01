import { isMetaDocPath } from '../brief/kind.mjs';
import { cmp } from '../util/sort.mjs';
import { commitIrQuery } from './commit-ir.mjs';
import { loadHyperCsr } from './hyper-csr.mjs';
import { readSqliteRows } from './persist.mjs';

export {
  HYPER_CSR_FILE,
  buildHyperGraph,
  buildHyperGraphFromDb,
  decodeHyperCsrBuffer,
  encodeHyperCsrBuffer,
  loadHyperCsr,
  readHyperCsr,
  writeHyperCsr,
} from './hyper-csr.mjs';

const DEFAULT_RESTART = 0.35;
const DEFAULT_ITERATIONS = 3;
const COMMIT_SEED_CAP = 15;
const LEX_SEED_CAP = 8;
const SEM_SEED_CAP = 5;

const round6 = (v) => Math.round(v * 1e6) / 1e6;

function normalizeMultiSeeds(hcg, seedsInput, maxCommitIdx, minCommitIdx) {
  const isObj = seedsInput && !Array.isArray(seedsInput);
  const rawCommit = (isObj ? (seedsInput.commitSeeds ?? seedsInput.seeds) : seedsInput) ?? [];
  const rawLex = (isObj ? seedsInput.lexicalSeeds : []) ?? [];
  const rawSem = (isObj ? seedsInput.semanticSeeds : []) ?? [];

  const commitMass = [];
  const singletonCommitSeeds = [];
  let commitSum = 0;
  for (const s of rawCommit.slice(0, COMMIT_SEED_CAP)) {
    const score = Number(s.score);
    if (!(score > 0)) continue;
    const cid = hcg.shaToCommit.get(s.sha);
    if (cid !== undefined) {
      if (maxCommitIdx !== null && hcg.cHistoryIdxs[cid] > maxCommitIdx) continue;
      if (minCommitIdx !== null && hcg.cHistoryIdxs[cid] < minCommitIdx) continue;
      commitMass.push([cid, score]);
      commitSum += score;
    } else if (Array.isArray(s.files) && s.files.length > 0) {
      const fids = [];
      for (const p of s.files) {
        const fid = hcg.fileId ? hcg.fileId(p) : hcg.pathToId.get(p);
        if (fid !== undefined) fids.push(fid);
      }
      if (fids.length > 0) {
        singletonCommitSeeds.push({ sha: s.sha ?? '', fids, score });
        commitSum += score;
      }
    }
  }

  const lexFiltered = [];
  for (const s of rawLex.slice(0, LEX_SEED_CAP)) {
    const fid = hcg.fileId ? hcg.fileId(s.path) : hcg.pathToId.get(s.path);
    const score = Number(s.score);
    if (fid !== undefined && score > 0) lexFiltered.push([fid, score]);
  }
  const lexMass = [];
  if (lexFiltered.length) {
    const maxLex = Math.max(...lexFiltered.map(([, v]) => v));
    let expSum = 0;
    const exps = lexFiltered.map(([fid, v]) => {
      const e = Math.exp(Math.min(0, v - maxLex));
      expSum += e;
      return [fid, e];
    });
    for (const [fid, e] of exps) lexMass.push([fid, e / expSum]);
  }

  const semMass = [];
  let semSum = 0;
  for (const s of rawSem.slice(0, SEM_SEED_CAP)) {
    const fid = hcg.fileId ? hcg.fileId(s.path) : hcg.pathToId.get(s.path);
    const score = Number(s.score);
    if (fid !== undefined && score > 0) {
      semMass.push([fid, score]);
      semSum += score;
    }
  }

  const hasCommit = commitMass.length > 0 || singletonCommitSeeds.length > 0;
  const commitSeedCount = commitMass.length + singletonCommitSeeds.length;
  const sparseCommits = commitSeedCount < 5;
  const wC = hasCommit ? 0.80 : 0;
  const wL = lexMass.length ? (hasCommit && !sparseCommits ? 0.08 : 0.15) : 0;
  const wS = semMass.length ? (hasCommit && !sparseCommits ? 0.02 : 0.05) : 0;
  const wTot = wC + wL + wS;
  if (!(wTot > 0)) return null;

  return {
    commits: commitMass.map(([cid, v]) => [cid, (wC / wTot) * (v / commitSum)]),
    singletonCommits: singletonCommitSeeds.map((entry) => ({
      sha: entry.sha,
      fids: entry.fids,
      mass: (wC / wTot) * (entry.score / commitSum),
    })),
    files: [
      ...lexMass.map(([fid, v]) => [fid, (wL / wTot) * v]),
      ...semMass.map(([fid, v]) => [fid, (wS / wTot) * (v / semSum)]),
    ],
  };
}

/**
 * Symmetric degree-normalized 2-hop residual diffusion over `HyperCodeWalk`.
 * Returns scored hits plus witness steps (`{ seed, steps }`) for `--explain`.
 */
export function runHyperCodeWalk(hcg, seedsInput, {
  restart = DEFAULT_RESTART,
  iterations = DEFAULT_ITERATIONS,
  allowPath = null,
  limit = 80,
  maxCommitIdx = null,
  minCommitIdx = null,
  intent = 'default',
  isMeta = null,
} = {}) {
  const F = hcg?.fileCount ?? 0;
  const C = hcg?.commitCount ?? 0;
  const S = hcg?.symbolCount ?? 0;
  if (F === 0) return [];
  const metaCheck = isMeta ?? isMetaDocPath;
  const isDocFile = (p) => /\.mdx?$/i.test(p ?? '');
  const docShareWeight = intent === 'docs' ? 0.15 : 0.04;

  const normSeeds = normalizeMultiSeeds(hcg, seedsInput, maxCommitIdx, minCommitIdx);
  if (!normSeeds) return [];

  const {
    fDegPowAlpha, fDegPowOut,
    cOffsets, cTargets, cWeights, cNormDenom, cHistoryIdxs,
    fCommitOffsets, fCommitTargets, fCommitWeights,
    cSymOffsets, cSymTargets,
    fSymOffsets, fSymTargets,
    symFileIds, symCommitOffsets, symCommitTargets, symNbrOffsets, symNbrTargets,
    docOffsets, docTargets, docWeights,
    gramOffsets, gramTargets, gramWeights,
    filePaths, commitShas, symNames,
  } = hcg;

  const isCausal = minCommitIdx !== null;
  const commitBlocked = (cid) => (
    (maxCommitIdx !== null && cHistoryIdxs[cid] > maxCommitIdx)
    || (minCommitIdx !== null && cHistoryIdxs[cid] < minCommitIdx)
  );
  let causalDegPowAlpha = fDegPowAlpha;
  let causalDegPowOut = fDegPowOut;
  let causalCommitWeightSum = null;
  let causalSymActive = null;
  let causalFSymCount = null;
  const causalCNormDenom = isCausal ? new Float64Array(C).fill(-1) : null;
  if (isCausal) {
    causalSymActive = new Uint8Array(S);
    for (let s = 0; s < S; s += 1) {
      for (let e = symCommitOffsets[s]; e < symCommitOffsets[s + 1]; e += 1) {
        if (!commitBlocked(symCommitTargets[e])) {
          causalSymActive[s] = 1;
          break;
        }
      }
    }
    const rawDeg = new Float64Array(F);
    const posDeg = [];
    causalCommitWeightSum = new Float64Array(F);
    causalFSymCount = new Uint32Array(F);
    const ageShift = minCommitIdx > 0 ? (2 ** (minCommitIdx / 150)) : 1;
    for (let f = 0; f < F; f += 1) {
      let cDeg = 0;
      let wSum = 0;
      for (let e = fCommitOffsets[f]; e < fCommitOffsets[f + 1]; e += 1) {
        const cid = fCommitTargets[e];
        if (commitBlocked(cid)) continue;
        cDeg += (cWeights ? cWeights[cid] * ageShift : fCommitWeights[e]);
        wSum += fCommitWeights[e];
      }
      causalCommitWeightSum[f] = wSum;
      let activeS = 0;
      for (let e = fSymOffsets[f]; e < fSymOffsets[f + 1]; e += 1) {
        if (causalSymActive[fSymTargets[e]]) activeS += 1;
      }
      causalFSymCount[f] = activeS;
      let dDeg = (docOffsets[f + 1] - docOffsets[f]) * 0.15;
      let gDeg = 0;
      for (let e = gramOffsets[f]; e < gramOffsets[f + 1]; e += 1) gDeg += gramWeights[e];
      const rd = cDeg + dDeg + gDeg + activeS * 0.60;
      rawDeg[f] = rd;
      if (rd > 0) posDeg.push(rd);
    }
    let med = 0;
    if (posDeg.length) {
      posDeg.sort((a, b) => a - b);
      const mid = posDeg.length >>> 1;
      med = posDeg.length % 2 === 1 ? posDeg[mid] : (posDeg[mid - 1] + posDeg[mid]) * 0.5;
    }
    const dMin = med > 0 ? med * 0.25 : 1.0;
    causalDegPowAlpha = new Float64Array(F);
    causalDegPowOut = new Float64Array(F);
    for (let f = 0; f < F; f += 1) {
      const df = Math.max(dMin, rawDeg[f]);
      causalDegPowAlpha[f] = df ** -0.65;
      causalDegPowOut[f] = df ** -0.35;
    }
  }
  const commitDenom = (cid) => {
    if (!isCausal) return cNormDenom[cid];
    if (causalCNormDenom[cid] >= 0) return causalCNormDenom[cid];
    let sum = 0;
    for (let e = cOffsets[cid]; e < cOffsets[cid + 1]; e += 1) {
      sum += causalDegPowAlpha[cTargets[e]];
    }
    causalCNormDenom[cid] = sum;
    return sum;
  };

  const p1 = new Float64Array(F);
  const p1LexSem = new Float64Array(F);
  const v0 = new Float64Array(F);
  const fProb = new Float64Array(F);
  const fNext = new Float64Array(F);
  const cAccum = new Float64Array(C);
  const sAccum = new Float64Array(S);

  const v0Active = [];
  const fSeen = new Uint8Array(F);
  const cSeen = new Uint8Array(C);
  const sSeen = new Uint8Array(S);
  const activeCommits = [];
  const activeSyms = [];
  const touchedAll = [];
  const inTouchedAll = new Uint8Array(F);

  const witnessBestMass = new Float64Array(F);
  const witnessSeedSha = new Array(F).fill('');
  const witnessKind = new Uint8Array(F); // 1=commit, 2=symbol, 3=doc_link, 4=grammar_virtual
  const witnessVia = new Int32Array(F).fill(-1);
  const witnessSeedFile = new Int32Array(F).fill(-1);
  const cBestMass = new Float64Array(C);
  const cBestSeedSha = new Array(C).fill('');
  const sBestMass = new Float64Array(S);
  const sBestSeedSha = new Array(S).fill('');

  const markFile = (f, nextList) => {
    if (!fSeen[f]) {
      fSeen[f] = 1;
      nextList.push(f);
    }
    if (!inTouchedAll[f]) {
      inTouchedAll[f] = 1;
      touchedAll.push(f);
    }
  };
  const markCommit = (c) => {
    if (!cSeen[c]) {
      cSeen[c] = 1;
      activeCommits.push(c);
    }
  };
  const markSym = (s) => {
    if (!sSeen[s]) {
      sSeen[s] = 1;
      activeSyms.push(s);
    }
  };

  let activeFiles = [];
  for (const [cid, mass] of normSeeds.commits) {
    const denom = commitDenom(cid);
    if (!(denom > 0)) continue;
    for (let e = cOffsets[cid]; e < cOffsets[cid + 1]; e += 1) {
      const f = cTargets[e];
      const delta = mass * causalDegPowAlpha[f] / denom;
      p1[f] += delta;
      v0[f] += delta;
      fProb[f] += delta;
      markFile(f, activeFiles);
      if (delta > witnessBestMass[f]) {
        witnessBestMass[f] = delta;
        witnessSeedSha[f] = commitShas[cid] ?? '';
        witnessKind[f] = 1;
        witnessVia[f] = cid;
      }
    }
  }
  for (const sc of normSeeds.singletonCommits) {
    let denom = 0;
    for (const fid of sc.fids) denom += causalDegPowAlpha[fid];
    if (!(denom > 0)) continue;
    for (const f of sc.fids) {
      const delta = sc.mass * causalDegPowAlpha[f] / denom;
      p1[f] += delta;
      v0[f] += delta;
      fProb[f] += delta;
      markFile(f, activeFiles);
      if (delta > witnessBestMass[f]) {
        witnessBestMass[f] = delta;
        witnessSeedSha[f] = sc.sha;
        witnessKind[f] = 1;
        witnessVia[f] = -1;
      }
    }
  }
  for (const [fid, mass] of normSeeds.files) {
    p1[fid] += mass;
    p1LexSem[fid] += mass;
    v0[fid] += mass;
    fProb[fid] += mass;
    markFile(fid, activeFiles);
    if (mass > witnessBestMass[fid]) {
      witnessBestMass[fid] = mass;
      witnessSeedFile[fid] = fid;
      witnessKind[fid] = 1;
    }
  }
  for (const f of activeFiles) {
    v0Active.push(f);
    fSeen[f] = 0;
  }
  if (!v0Active.length) return [];

  const keep = 1 - restart;
  for (let iter = 0; iter < iterations; iter += 1) {
    const nextActive = [];
    for (let i = 0; i < activeFiles.length; i += 1) {
      const f = activeFiles[i];
      const p = fProb[f];
      if (!(p > 1e-12)) continue;

      const fcStart = fCommitOffsets[f];
      const fcEnd = fCommitOffsets[f + 1];
      const fsStart = fSymOffsets[f];
      const fsEnd = fSymOffsets[f + 1];
      const dStart = docOffsets[f];
      const dEnd = docOffsets[f + 1];
      const gStart = gramOffsets[f];
      const gEnd = gramOffsets[f + 1];

      const fsCount = isCausal ? causalFSymCount[f] : (fsEnd - fsStart);
      const hasC = isCausal ? causalCommitWeightSum[f] > 0 : fcEnd > fcStart;
      const hasS = fsCount > 0;
      const hasD = dEnd > dStart;
      const hasG = gEnd > gStart;
      const relSum = (hasC ? 0.55 : 0) + (hasS ? 0.20 : 0) + (hasD ? docShareWeight : 0) + (hasG ? 0.10 : 0);
      if (!(relSum > 0)) continue;

      const originSeedSha = witnessSeedSha[f];
      const originFile = witnessSeedFile[f] >= 0 ? witnessSeedFile[f] : f;

      if (hasC) {
        const wRel = keep * p * (0.55 / relSum) * (isCausal ? (1 / causalCommitWeightSum[f]) : 1);
        for (let e = fcStart; e < fcEnd; e += 1) {
          const cid = fCommitTargets[e];
          if (commitBlocked(cid)) continue;
          const step = wRel * fCommitWeights[e];
          cAccum[cid] += step;
          markCommit(cid);
          if (step > cBestMass[cid]) {
            cBestMass[cid] = step;
            cBestSeedSha[cid] = originSeedSha || commitShas[cid] || '';
          }
        }
      }
      if (hasS) {
        const symShare = (keep * p * (0.20 / relSum)) / fsCount;
        for (let e = fsStart; e < fsEnd; e += 1) {
          const sid = fSymTargets[e];
          if (isCausal && !causalSymActive[sid]) continue;
          sAccum[sid] += symShare;
          markSym(sid);
          if (symShare > sBestMass[sid]) {
            sBestMass[sid] = symShare;
            sBestSeedSha[sid] = originSeedSha;
          }
        }
      }
      if (hasD) {
        const wRel = keep * p * (docShareWeight / relSum);
        const srcIsDoc = isDocFile(filePaths[f]) || metaCheck(filePaths[f]);
        for (let e = dStart; e < dEnd; e += 1) {
          const dst = docTargets[e];
          const dstPath = filePaths[dst];
          const dstIsMetaOrDoc = metaCheck(dstPath) || isDocFile(dstPath);
          const docDamp = (intent !== 'docs' && !srcIsDoc && dstIsMetaOrDoc) ? 0.05 : 1;
          const step = wRel * docWeights[e] * docDamp;
          if (!(step > 0)) continue;
          fNext[dst] += step;
          markFile(dst, nextActive);
          if (step > witnessBestMass[dst]) {
            witnessBestMass[dst] = step;
            witnessSeedSha[dst] = originSeedSha;
            witnessSeedFile[dst] = originFile;
            witnessKind[dst] = 3;
            witnessVia[dst] = f;
          }
        }
      }
      if (hasG) {
        const wRel = keep * p * (0.10 / relSum);
        for (let e = gStart; e < gEnd; e += 1) {
          const dst = gramTargets[e];
          const step = wRel * gramWeights[e];
          fNext[dst] += step;
          markFile(dst, nextActive);
          if (step > witnessBestMass[dst]) {
            witnessBestMass[dst] = step;
            witnessSeedSha[dst] = originSeedSha;
            witnessSeedFile[dst] = originFile;
            witnessKind[dst] = 4;
            witnessVia[dst] = f;
          }
        }
      }
    }

    for (let i = 0; i < activeSyms.length; i += 1) {
      const sid = activeSyms[i];
      const sp = sAccum[sid];
      const sSha = sBestSeedSha[sid];
      sAccum[sid] = 0;
      sBestMass[sid] = 0;
      sBestSeedSha[sid] = '';
      sSeen[sid] = 0;
      if (!(sp > 1e-12)) continue;

      const scStart = symCommitOffsets[sid];
      const scEnd = symCommitOffsets[sid + 1];
      const snStart = symNbrOffsets[sid];
      const snEnd = symNbrOffsets[sid + 1];
      let activeSc = scEnd - scStart;
      if (isCausal && activeSc > 0) {
        activeSc = 0;
        for (let e = scStart; e < scEnd; e += 1) {
          if (!commitBlocked(symCommitTargets[e])) activeSc += 1;
        }
      }
      const hasSc = activeSc > 0;
      const hasSn = snEnd > snStart;
      const cMass = hasSc ? (hasSn ? 0.5 * sp : sp) : 0;
      const nMass = hasSn ? (hasSc ? 0.5 * sp : sp) : 0;

      if (cMass > 0) {
        const perC = cMass / activeSc;
        for (let e = scStart; e < scEnd; e += 1) {
          const cid = symCommitTargets[e];
          if (commitBlocked(cid)) continue;
          cAccum[cid] += perC;
          markCommit(cid);
          if (perC > cBestMass[cid]) {
            cBestMass[cid] = perC;
            cBestSeedSha[cid] = sSha || commitShas[cid] || '';
          }
        }
      }
      if (nMass > 0) {
        const perN = nMass / (snEnd - snStart);
        const defFid = symFileIds[sid];
        for (let e = snStart; e < snEnd; e += 1) {
          const dst = symNbrTargets[e];
          fNext[dst] += perN;
          markFile(dst, nextActive);
          if (perN > witnessBestMass[dst]) {
            witnessBestMass[dst] = perN;
            witnessSeedSha[dst] = sSha || witnessSeedSha[defFid];
            witnessSeedFile[dst] = witnessSeedFile[defFid] >= 0 ? witnessSeedFile[defFid] : defFid;
            witnessKind[dst] = 2;
            witnessVia[dst] = sid;
          }
        }
      }
    }
    activeSyms.length = 0;

    for (let i = 0; i < activeCommits.length; i += 1) {
      const cid = activeCommits[i];
      const cp = cAccum[cid];
      const cSha = cBestSeedSha[cid] || commitShas[cid] || '';
      cAccum[cid] = 0;
      cBestMass[cid] = 0;
      cBestSeedSha[cid] = '';
      cSeen[cid] = 0;
      if (!(cp > 1e-12)) continue;
      const denom = commitDenom(cid);
      if (!(denom > 0)) continue;
      const csStart = cSymOffsets[cid];
      const csEnd = cSymOffsets[cid + 1];
      const symShare = csEnd > csStart ? 0.15 * cp : 0;
      const fileShare = cp - symShare;

      for (let e = cOffsets[cid]; e < cOffsets[cid + 1]; e += 1) {
        const dst = cTargets[e];
        const step = fileShare * causalDegPowAlpha[dst] / denom;
        fNext[dst] += step;
        markFile(dst, nextActive);
        if (step > witnessBestMass[dst]) {
          witnessBestMass[dst] = step;
          witnessSeedSha[dst] = cSha;
          witnessKind[dst] = 1;
          witnessVia[dst] = cid;
        }
      }
      if (symShare > 0) {
        const perSym = symShare / (csEnd - csStart);
        for (let e = csStart; e < csEnd; e += 1) {
          const sid = cSymTargets[e];
          const dst = symFileIds[sid];
          fNext[dst] += perSym;
          markFile(dst, nextActive);
          if (perSym > witnessBestMass[dst]) {
            witnessBestMass[dst] = perSym;
            witnessSeedSha[dst] = cSha;
            witnessKind[dst] = 2;
            witnessVia[dst] = sid;
          }
        }
      }
    }
    activeCommits.length = 0;

    for (let i = 0; i < activeFiles.length; i += 1) fProb[activeFiles[i]] = 0;
    for (let i = 0; i < v0Active.length; i += 1) {
      const f = v0Active[i];
      fNext[f] += restart * v0[f];
      markFile(f, nextActive);
    }
    for (let i = 0; i < nextActive.length; i += 1) {
      const f = nextActive[i];
      fProb[f] = fNext[f];
      fNext[f] = 0;
      fSeen[f] = 0;
    }
    activeFiles = nextActive;
  }

  const hits = [];
  for (let i = 0; i < touchedAll.length; i += 1) {
    const f = touchedAll[i];
    const path = filePaths[f];
    if (allowPath && !allowPath(path)) continue;
    const p3 = fProb[f];
    const residual = Math.max(0, p3 - 0.25 * p1LexSem[f]);
    const score = round6(residual * causalDegPowOut[f]);
    if (!(score > 0)) continue;

    const kindCode = witnessKind[f];
    const seedSha = witnessSeedSha[f];
    const seedFid = witnessSeedFile[f];
    const viaId = witnessVia[f];
    const seedLabel = seedSha || (seedFid >= 0 ? filePaths[seedFid] : path);
    const kindName = kindCode === 2
      ? 'symbol'
      : kindCode === 3
        ? 'doc_link'
        : kindCode === 4
          ? 'grammar_virtual'
          : 'commit';
    const viaLabel = kindCode === 2 && viaId >= 0
      ? symNames[viaId]
      : (kindCode === 3 || kindCode === 4) && viaId >= 0
        ? filePaths[viaId]
        : (viaId >= 0 && commitShas[viaId] ? commitShas[viaId] : seedLabel);

    const commits = [];
    if (kindCode === 1 && seedSha) commits.push(seedSha);
    if (kindCode === 1 && viaId >= 0 && commitShas[viaId] && commitShas[viaId] !== seedSha) {
      commits.push(commitShas[viaId]);
    }
    hits.push({
      path,
      score,
      witness: { seed: seedLabel, steps: [{ kind: kindName, dst: path, via: viaLabel }] },
      ...(commits.length ? { commits } : {}),
    });
  }

  return hits.sort((a, b) => b.score - a.score || cmp(a.path, b.path)).slice(0, limit);
}

export function applyHyperMultiFileDamp(hits, multiFileCommits) {
  if (!(multiFileCommits < 15) || !hits.length) return hits;
  const damp = Math.max(0, multiFileCommits / 15);
  return hits
    .map((h) => (h.witness?.steps?.[0]?.kind === 'commit'
      ? { ...h, score: round6(h.score * damp) }
      : h))
    .filter((h) => h.score > 0)
    .sort((a, b) => b.score - a.score || cmp(a.path, b.path));
}

export async function searchHyperWalk(root, task, {
  seeds = null,
  lexicalSeeds = null,
  semanticSeeds = null,
  hcg = null,
  expectedBuild = null,
  allowPath = null,
  limit = 80,
  intent = 'default',
  isMeta = null,
} = {}) {
  let seedRows = seeds;
  let loaded = hcg;
  if (!seedRows) {
    const match = commitIrQuery(task);
    if (!match && !lexicalSeeds?.length && !semanticSeeds?.length) return [];
    const [commitRes, csrRes] = await Promise.all([
      match
        ? readSqliteRows(
          root,
          `select sha, files_json as filesJson, -bm25(commit_fts, 0, 0, 0, 0, 2.0, 1.0) as score
           from commit_fts
           where commit_fts match ?
           order by score desc, age asc, sha asc
           limit ?`,
          [match, COMMIT_SEED_CAP],
        )
        : Promise.resolve({ rows: [] }),
      loaded ? Promise.resolve(loaded) : loadHyperCsr(root, { expectedBuild }),
    ]);
    seedRows = (commitRes.error ? [] : (commitRes.rows ?? [])).map((r) => ({
      sha: r.sha,
      score: r.score,
      files: r.filesJson ? JSON.parse(r.filesJson) : undefined,
    }));
    loaded = csrRes;
  } else if (!loaded) {
    loaded = await loadHyperCsr(root, { expectedBuild });
  }
  if (!loaded) return [];
  const hits = runHyperCodeWalk(loaded, {
    commitSeeds: seedRows ?? [],
    lexicalSeeds: lexicalSeeds ?? [],
    semanticSeeds: semanticSeeds ?? [],
  }, { allowPath, limit, intent, isMeta });
  return applyHyperMultiFileDamp(hits, loaded.multiFileCommits);
}
