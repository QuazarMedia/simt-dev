// Builds a qualification index and keeps a cache of them keyed by base commit, so a run
// indexes each base once across arms, panels and runs that share the cache.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { dirname, join } from 'node:path';

import { reindex } from '../src/index/store.mjs';
import { git, gitText } from '../src/sys/git.mjs';
import { DEFAULT_EMBED_MODEL, configureQualificationEmbedding, denseIndexReceipt } from './qualify-dense.mjs';

export async function buildQualificationIndex(root, embed, model = DEFAULT_EMBED_MODEL) {
  if (embed) await configureQualificationEmbedding(root, model);
  const result = await reindex(root, { fielded: true, embed });
  if (embed) {
    if (!['embedded', 'cached'].includes(result.embedState)) {
      throw new Error(`dense qualification index build ${result.embedState}: ${result.embedError ?? root}`);
    }
    denseIndexReceipt(root, model);
  }
}

export async function saveQualificationIndex(root, dest) {
  if (existsSync(join(dest, '.done'))) return;
  const parent = dirname(dest);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, '.index-'));
  try {
    await cp(join(root, '.simt'), staging, { recursive: true });
    await writeFile(join(staging, '.done'), '1\n');
    try {
      await rename(staging, dest);
    } catch (error) {
      if (!existsSync(join(dest, '.done'))) throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export async function preindexBaseShas(baselinePath, directory, simtCacheDir, bases, { needsEmbed = false, embedModel = DEFAULT_EMBED_MODEL, packageDecisionsRoot = null } = {}) {
  const unique = [...new Set(bases.filter(Boolean))].sort();
  const missing = unique.filter((sha) => !existsSync(join(simtCacheDir, sha, '.done')));
  if (!missing.length) return new Set(unique);
  await mkdir(simtCacheDir, { recursive: true });
  // Order commits chronologically and assign contiguous slices so each worker
  // walks small 1-to-few-file incremental diffs instead of jumping across history.
  let ordered = missing;
  try {
    const revList = (await gitText(baselinePath, ['rev-list', '--reverse', '--all'])).split('\n').filter(Boolean);
    const pos = new Map(revList.map((sha, i) => [sha, i]));
    ordered = [...missing].sort((a, b) => (pos.get(a) ?? Infinity) - (pos.get(b) ?? Infinity));
  } catch { /* fall back to input order */ }
  const workerCount = Math.min(Math.max(1, cpus().length - 2), 8, ordered.length);
  process.stderr.write(`preindex ${ordered.length} unique bases across ${workerCount} processes\n`);
  const chunkSize = Math.ceil(ordered.length / workerCount);
  const buckets = Array.from({ length: workerCount }, (_, idx) => ordered.slice(idx * chunkSize, (idx + 1) * chunkSize))
    .filter((b) => b.length > 0);
  const qualifierUrl = import.meta.url;
  const denseUrl = new URL('./qualify-dense.mjs', import.meta.url).href;
  const sourceUrl = new URL('../src/decisions/source.mjs', import.meta.url).href;
  const workerScript = `
    import { rm } from 'node:fs/promises';
    import { join } from 'node:path';
    import { buildQualificationIndex, saveQualificationIndex } from ${JSON.stringify(qualifierUrl)};
    import { checkoutQualificationBase } from ${JSON.stringify(denseUrl)};
    import { freezePackageDecisions } from ${JSON.stringify(sourceUrl)};
    const [workerDir, cacheDir, workerIdx, packageRoot, ...shas] = process.argv.slice(1);
    freezePackageDecisions(packageRoot || null);
    const embed = process.env.SIMT_PREINDEX_EMBED === '1';
    const model = process.env.SIMT_PREINDEX_EMBED_MODEL;
    for (let i = 0; i < shas.length; i += 1) {
      const sha = shas[i];
      await checkoutQualificationBase(workerDir, sha);
      await rm(join(workerDir, '.simt'), { recursive: true, force: true });
      await buildQualificationIndex(workerDir, embed, model);
      await saveQualificationIndex(workerDir, join(cacheDir, sha));
      if ((i + 1) % 5 === 0 || i + 1 === shas.length) {
        process.stderr.write(\`preindex w\${workerIdx}: \${i + 1}/\${shas.length} (\${sha.slice(0, 8)})\\n\`);
      }
    }
  `;
  const workers = Array.from({ length: buckets.length }, (_, idx) => join(directory, `preindex-worker-${idx}`));
  await Promise.all(workers.map((w) => rm(w, { recursive: true, force: true })
    .then(() => git(directory, ['clone', '-q', '--shared', '--no-checkout', baselinePath, w]))));
  try {
    await Promise.all(workers.map((worker, idx) => new Promise((resolveDone, rejectDone) => {
      const child = execFile(
        process.execPath,
        ['--input-type=module', '-e', workerScript, worker, simtCacheDir, String(idx), packageDecisionsRoot ?? '', ...buckets[idx]],
        { maxBuffer: 16 * 1024 * 1024, env: { ...process.env, SIMT_PREINDEX_EMBED: needsEmbed ? '1' : '0', SIMT_PREINDEX_EMBED_MODEL: embedModel } },
        (err) => (err ? rejectDone(err) : resolveDone()),
      );
      child.stderr?.pipe(process.stderr);
    })));
  } finally {
    await Promise.all(workers.map((w) => rm(w, { recursive: true, force: true })));
  }
  return new Set(unique);
}
