// Run with an isolated checkout of the baseline and an empty writable output directory.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { deliverPrompt } from '../src/agenthooks/prompt.mjs';
import { adapter } from '../src/agenthooks/render.mjs';
import { assembleBrief } from '../src/brief/assemble.mjs';
import { drillFooter } from '../src/brief/drilldown.mjs';
import { buildPacket, keptSections } from '../src/brief/packet.mjs';
import { buildCompactPacket } from '../src/brief/render.mjs';
import { lessonScopes } from '../src/commands/why.mjs';
import { loadRegistry } from '../src/graph/load.mjs';
import { BM25F_FIELDS, V3_BM25F_FIELDS } from '../src/index/bm25f.mjs';
import { readCalibrationState } from '../src/index/calibrate.mjs';
import { readChangeGrammar } from '../src/index/change-grammar.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { readRankerState } from '../src/index/ranker.mjs';
import {
  ALL_LEVERS, V4_LEVERS, V4_DEFAULT_LEVERS, V5_ONLY_LEVERS, V5_DEFAULT_LEVERS, isV4OrHigher, isV5,
} from '../src/index/retrieval-mode.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { fingerprint } from '../src/resolve/fingerprint.mjs';
import { run } from '../src/run.mjs';
import { git, gitText } from '../src/sys/git.mjs';
import { runForensics } from '../packages/bench/src/forensics.mjs';
import {
  buildRetrievalCorpus, loadV4Corpus, scaleFiles50k,
} from '../packages/bench/src/multitask-corpus.mjs';
import {
  V4_RETRIEVAL_ARMS, V5_RETRIEVAL_ARMS, evaluateRetrievalGates, replayRetrievalAblation, runRetrievalAblation,
} from '../packages/bench/src/ablate.mjs';
import { measureMapPhases, summarizeLatency } from '../packages/bench/src/retrieval-metrics.mjs';

const fixtureCommit = ['-c', 'gc.auto=0', '-c', 'commit.gpgsign=false', '-c', 'user.name=Retrieval Qualification',
  '-c', 'user.email=qualification@example.invalid', 'commit', '-qm'];
const STRATUM_REPETITIONS = 3;
const LATENCY_SAMPLES = 20;
const ALL_LEVER_NAMES = new Set(ALL_LEVERS);
const V4_LEVER_SET = new Set(V4_LEVERS);
const V5_ONLY_SET = new Set(V5_ONLY_LEVERS);
const NON_RANKING_LEVERS = new Set(['conformal-brief', 'exact-pack', 'role-projection', 'anchor-pack']);
const V4_RANKING_LEVERS = new Set(ALL_LEVERS.filter((l) => !NON_RANKING_LEVERS.has(l)));
const lexOptions = {
  '+bm25f-ident': { feedbackEnabled: false, directional: false, coupling: false },
  '+guarded-prf': { directional: false, coupling: false },
  '+directional-graph': { feedbackEnabled: false, coupling: false },
  'full-v2': {},
  'v2-candidate': {},
  '+commit-ir': { commitIr: true },
  '+pmi-thesaurus': { conceptMap: true },
  '+qpp-fusion': { qppFusion: true },
  '+sdm-constructs': { sdm: true },
  '+hits-walk': { hitsWalk: true },
  '+nash-pack': {},
  'full-v3': { commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v3' },
  'full-v4': { commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v4' },
  'full-v4-unconditional': { commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v4', unconditional: true },
  'full-v5': { commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v5' },
};

function rankingOptionsForArm(arm, features = []) {
  if (lexOptions[arm]) {
    if (arm === 'full-v4' || arm === 'full-v4-unconditional') {
      const v4Levers = Array.isArray(features) ? features.filter((f) => V4_LEVER_SET.has(f)) : [];
      if (v4Levers.length > 0) return { ...lexOptions[arm], v4Levers };
    }
    if (arm === 'full-v5') {
      const v4Levers = Array.isArray(features) ? features.filter((f) => ALL_LEVER_NAMES.has(f)) : [];
      if (v4Levers.length > 0) return { ...lexOptions[arm], v4Levers };
    }
    return lexOptions[arm];
  }
  if (arm.startsWith('full-v5-no-') || (arm.startsWith('+') && V5_ONLY_SET.has(arm.slice(1)))) {
    const v4Levers = features.filter((f) => ALL_LEVER_NAMES.has(f));
    return {
      commitIr: true,
      conceptMap: true,
      qppFusion: true,
      sdm: true,
      hitsWalk: true,
      retrieval: 'v5',
      v4Levers,
      embed: v4Levers.includes('dense-calibrated'),
    };
  }
  if (arm.startsWith('full-v4-no-') || (arm.startsWith('+') && V4_LEVER_SET.has(arm.slice(1)))) {
    const v4Levers = features.filter((f) => V4_LEVER_SET.has(f));
    return {
      commitIr: true,
      conceptMap: true,
      qppFusion: true,
      sdm: true,
      hitsWalk: true,
      retrieval: 'v4',
      v4Levers,
      embed: v4Levers.includes('dense-calibrated'),
    };
  }
  if (arm.startsWith('+')) {
    return { commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v3' };
  }
  return null;
}

async function document(engine, root, command, args = [], flags = {}) {
  const result = await engine(command, { root, args, flags: { json: true, ...flags } });
  if (!result.documents[0] || (!result.ok && command !== 'check')) {
    throw new Error(`${command} failed: ${JSON.stringify(result.error ?? result.documents[0])}`);
  }
  return result.documents[0];
}

async function stage(root, files) {
  await mkdir(root);
  const dirs = new Set([root]);
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, path);
    const dir = dirname(file);
    if (!dirs.has(dir)) {
      await mkdir(dir, { recursive: true });
      dirs.add(dir);
    }
    await writeFile(file, content);
  }
  await git(root, ['init', '-q']);
  await git(root, ['add', '--', '.']);
  await git(root, [...fixtureCommit, 'Create fixture']);
}

async function addCochangeHistory(root, pairs) {
  for (const [source, partner] of pairs) {
    const code = await readFile(join(root, source), 'utf8');
    for (let index = 0; index < 2; index += 1) {
      await writeFile(join(root, source), code + `// revision ${index}\n`);
      await writeFile(join(root, partner), JSON.stringify({ enabled: index !== 0 }) + '\n');
      await git(root, ['add', '--', source, partner]);
      await git(root, [...fixtureCommit, 'Update coupled files']);
    }
  }
}

function observation(items, packed) {
  const sections = keptSections(items, packed.cut);
  const tokens = (lines = []) => [...new Set(lines.join(' ').match(/[\w@./-]+/gu) ?? [])];
  const facets = Object.fromEntries(Object.entries(sections).map(([facet, lines]) => [facet, tokens(lines)]));
  return { text: packed.text, files: facets.FILES ?? [], facets };
}

async function addCommitHistory(root, commits = []) {
  for (const [file, message] of commits) {
    const abs = join(root, file);
    const body = await readFile(abs, 'utf8');
    await writeFile(abs, body + '\n');
    await git(root, ['add', '--', file]);
    await git(root, [...fixtureCommit, message]);
  }
}

function armRetrievalMode(arm) {
  if (arm === 'full-v5' || arm.startsWith('full-v5-no-')) return 'v5';
  if (arm.startsWith('+') && V5_ONLY_SET.has(arm.slice(1))) return 'v5';
  if (arm === 'full-v4' || arm === 'full-v4-unconditional' || arm.startsWith('full-v4-no-')) return 'v4';
  if (arm.startsWith('+') && V4_LEVER_SET.has(arm.slice(1))) return 'v4';
  if (arm === 'full-v3') return 'v3';
  return 'v2';
}

async function preindexBaseShas(baselinePath, directory, simtCacheDir, bases) {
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
  const storeUrl = pathToFileURL(resolve(dirname(new URL(import.meta.url).pathname), '../src/index/store.mjs')).href;
  const gitUrl = pathToFileURL(resolve(dirname(new URL(import.meta.url).pathname), '../src/sys/git.mjs')).href;
  const workerScript = `
    import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
    import { join } from 'node:path';
    import { reindex } from ${JSON.stringify(storeUrl)};
    import { git } from ${JSON.stringify(gitUrl)};
    const [workerDir, cacheDir, workerIdx, ...shas] = process.argv.slice(1);
    for (let i = 0; i < shas.length; i += 1) {
      const sha = shas[i];
      await git(workerDir, ['checkout', '-q', '--detach', sha]);
      await reindex(workerDir, { fielded: true });
      const dest = join(cacheDir, sha);
      await rm(dest, { recursive: true, force: true });
      await mkdir(dest, { recursive: true });
      await cp(join(workerDir, '.simt'), dest, { recursive: true });
      await writeFile(join(dest, '.done'), '1\\n');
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
        ['--input-type=module', '-e', workerScript, worker, simtCacheDir, String(idx), ...buckets[idx]],
        { maxBuffer: 16 * 1024 * 1024 },
        (err) => (err ? rejectDone(err) : resolveDone()),
      );
      child.stderr?.pipe(process.stderr);
    })));
  } finally {
    await Promise.all(workers.map((w) => rm(w, { recursive: true, force: true })));
  }
  return new Set(unique);
}

async function parallelShardEvaluation({
  baselinePath, corpusRepo, directory, corpus, selected, suite, simtCacheDir, mode,
}) {
  const workerCount = Math.min(Math.max(1, cpus().length - 2), 8, corpus.tasks.length);
  const byBase = new Map();
  for (const t of corpus.tasks) {
    const key = t.base ?? '';
    if (!byBase.has(key)) byBase.set(key, []);
    byBase.get(key).push(t);
  }
  const groups = [...byBase.entries()].map(([base, list]) => ({
    base,
    list,
    weight: list.reduce((sum, t) => sum + ((t.stratum === 'composite' || t.stratum === 'real-composite') ? 12 : 1), 0),
  })).sort((a, b) => b.weight - a.weight);
  const totalWeight = groups.reduce((s, g) => s + g.weight, 0);
  const buckets = Array.from({ length: workerCount }, () => ({ weight: 0, ids: [] }));
  for (const g of groups) {
    if (!g.base || g.weight > Math.ceil(totalWeight / workerCount)) {
      for (const t of g.list) {
        buckets.sort((a, b) => a.weight - b.weight);
        buckets[0].ids.push(t.id);
        buckets[0].weight += (t.stratum === 'composite' || t.stratum === 'real-composite') ? 12 : 1;
      }
    } else {
      buckets.sort((a, b) => a.weight - b.weight);
      for (const t of g.list) buckets[0].ids.push(t.id);
      buckets[0].weight += g.weight;
    }
  }
  const activeBuckets = buckets.filter((b) => b.ids.length > 0);
  process.stderr.write(`evaluate ${corpus.tasks.length} tasks across ${activeBuckets.length} workers\n`);
  const scriptPath = resolve(new URL(import.meta.url).pathname);
  const workerDirs = activeBuckets.map((_, idx) => join(directory, `eval-worker-${idx}`));
  const { files, cochanges, commits = [] } = corpus.fixture;
  const hasFixture = Object.keys(files).length > 0;
  const fixtureTemplate = join(directory, 'fixture-template');
  try {
    if (hasFixture) {
      await rm(fixtureTemplate, { recursive: true, force: true });
      await stage(fixtureTemplate, files);
      await addCochangeHistory(fixtureTemplate, cochanges);
      if (commits.length) await addCommitHistory(fixtureTemplate, commits);
      await reindex(fixtureTemplate, { fielded: true });
    }
    const settled = await Promise.allSettled(activeBuckets.map(async (bucket, idx) => {
      const wDir = workerDirs[idx];
      await rm(wDir, { recursive: true, force: true });
      await mkdir(wDir, { recursive: true });
      if (hasFixture) {
        await cp(fixtureTemplate, join(wDir, 'fixture-candidate'), { recursive: true });
      }
      const idsFile = join(wDir, 'task-ids.json');
      const obsFile = join(wDir, 'observations.json');
      await writeFile(idsFile, JSON.stringify(bucket.ids));
      const args = [
        scriptPath, baselinePath, wDir, mode,
        '--suite', suite,
        '--arms', selected.join(','),
        '--task-ids-file', idsFile,
        '--observations-out', obsFile,
        ...(corpusRepo ? ['--corpus-repo', corpusRepo] : []),
      ];
      await execFileAsync(process.execPath, args, {
        env: { ...process.env, SIMT_CACHE_DIR: simtCacheDir },
        maxBuffer: 64 * 1024 * 1024,
      });
    }));
    const failed = settled.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    const mergedObs = {};
    for (let idx = 0; idx < activeBuckets.length; idx += 1) {
      const part = JSON.parse(await readFile(join(workerDirs[idx], 'observations.json'), 'utf8'));
      for (const [arm, byTask] of Object.entries(part)) {
        mergedObs[arm] ??= {};
        Object.assign(mergedObs[arm], byTask);
      }
    }
    return replayRetrievalAblation(
      { tasks: corpus.tasks, gold: corpus.gold, files: corpus.fixture.files, observations: mergedObs },
      { selected, suite: suite === 'v5' ? 'v5' : 'v4', baselineArm: 'full-v3' },
    );
  } finally {
    await Promise.all([
      ...(hasFixture ? [rm(fixtureTemplate, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})] : []),
      ...workerDirs.map((w) => rm(w, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})),
    ]);
  }
}

async function corpusEvaluation(baseline, baselinePath, directory, corpus, {
  selected, suite = 'v2', corpusRepo = null, mode = 'quality', observationsOut = null,
} = {}) {
  const isV4Suite = suite === 'v4' || suite === 'v5';
  const simtCacheDir = process.env.SIMT_CACHE_DIR ? resolve(process.env.SIMT_CACHE_DIR) : join(directory, 'simt-cache');
  const preindexedBases = corpus.tasks.some(({ base }) => base) && isV4Suite
    ? await preindexBaseShas(corpusRepo ?? baselinePath, directory, simtCacheDir, corpus.tasks.map((t) => t.base))
    : new Set();
  if (!observationsOut && isV4Suite && corpus.tasks.length >= 64) {
    return parallelShardEvaluation({
      baselinePath, corpusRepo, directory, corpus, selected, suite, simtCacheDir, mode,
    });
  }
  const before = join(directory, 'fixture-baseline');
  const after = join(directory, 'fixture-candidate');
  const lexicalBefore = join(directory, 'history-baseline');
  const lexicalAfter = join(directory, 'history-candidate');
  const { files, cochanges, commits = [] } = corpus.fixture;
  const hasFixture = Object.keys(files).length > 0;
  const fixtureReady = hasFixture && !observationsOut ? false : (hasFixture && existsSync(join(after, '.simt')));
  const needsLegacyCheckout = !isV4Suite;
  const histories = corpus.tasks.some(({ base }) => base)
    ? (needsLegacyCheckout ? [lexicalBefore, lexicalAfter] : [lexicalAfter])
    : [];
  await Promise.all([
    ...(hasFixture ? [
      ...(needsLegacyCheckout ? [stage(before, files)] : []),
      ...(fixtureReady ? [] : [stage(after, files)]),
    ] : []),
    ...histories.map((path) => git(directory, ['clone', '-q', '--shared', '--no-checkout', corpusRepo ?? baselinePath, path])),
  ]);
  if (hasFixture && (!fixtureReady || needsLegacyCheckout)) {
    if (!fixtureReady) {
      await addCochangeHistory(after, cochanges);
      if (commits.length) await addCommitHistory(after, commits);
    }
    await Promise.all([
      ...(needsLegacyCheckout ? [baseline.reindex(before)] : []),
      ...(fixtureReady ? [] : [reindex(after, { fielded: true })]),
    ]);
  }

  let current;
  let currentBase = null;
  let graph;
  let basePreloaded = null;
  let compositePre = null;
  let cachedBundleV3 = null;
  let cachedBundleV4 = null;
  const reusable = new Map();
  const cachedBases = new Set(preindexedBases);
  const cachedBaseMeta = new Map();
  const collectedObs = observationsOut ? {} : null;
  const report = await runRetrievalAblation({
    tasks: corpus.tasks,
    gold: corpus.gold,
    files,
    selected,
    suite: isV4Suite ? suite : 'v2',
    async evaluate(ctx) {
      const result = await evaluateInner(ctx);
      if (collectedObs) {
        collectedObs[ctx.arm] ??= {};
        if (!Object.hasOwn(collectedObs[ctx.arm], ctx.task.id)) {
          collectedObs[ctx.arm][ctx.task.id] = result;
        }
      }
      return result;
    },
  });
  if (observationsOut) {
    await writeFile(observationsOut, JSON.stringify(collectedObs));
  }
  return report;

  async function evaluateInner({ task, arm, features, budgets }) {
      if (current !== task.id) {
        current = task.id;
        reusable.clear();
        cachedBundleV3 = null;
        cachedBundleV4 = null;
        if (task.base && task.base !== currentBase) {
          currentBase = task.base;
          await Promise.all(histories.map((path) =>
            git(path, ['checkout', '-q', '--detach', task.base])));
          if (needsLegacyCheckout) await baseline.reindex(lexicalBefore);
          const cachedSimt = join(simtCacheDir, task.base);
          const targetSimt = join(lexicalAfter, '.simt');
          if (cachedBases.has(task.base) || existsSync(join(cachedSimt, '.done'))) {
            await rm(targetSimt, { recursive: true, force: true });
            await cp(cachedSimt, targetSimt, { recursive: true });
            await rm(join(targetSimt, '.done'), { force: true });
            cachedBases.add(task.base);
          } else {
            await reindex(lexicalAfter, { fielded: true });
            await mkdir(cachedSimt, { recursive: true });
            await cp(targetSimt, cachedSimt, { recursive: true });
            await writeFile(join(cachedSimt, '.done'), '1\n');
            cachedBases.add(task.base);
          }
          graph = null;
          basePreloaded = null;
          compositePre = null;
        } else if (!task.base) {
          if (currentBase !== null) {
            graph = null;
            basePreloaded = null;
            compositePre = null;
          }
          currentBase = null;
        }
        process.stderr.write(`qualify ${task.stratum} ${task.id}\n`);
      }

      function replay(key, load) {
        if (!reusable.has(key)) reusable.set(key, { rows: [], count: 0 });
        const entry = reusable.get(key);
        const index = entry.count % STRATUM_REPETITIONS;
        entry.count += 1;
        entry.rows[index] ??= load();
        return entry.rows[index];
      }

      if (['lexical', 'lexical-legacy-30', 'lexical-120', 'lexical-heldout', 'identifier-masked', 'verbose-body',
        'vocabulary-gap', 'zero-overlap-symptom', 'error-literal', 'scale-50k'].includes(task.stratum)) {
        const legacy = task.base ? lexicalBefore : before;
        const fresh = task.base ? lexicalAfter : after;
        const options = rankingOptionsForArm(arm, features);
        if (!options) return replay('legacy-ranking', async () => ({
          ranking: (await document(baseline.run, legacy, 'map', [], { task: task.prompt, budget: '8192' })).files.map(({ path }) => path),
        }));
        const rankingLevers = options.v4Levers
          ? options.v4Levers.filter((l) => V4_RANKING_LEVERS.has(l))
          : (isV5(options.retrieval)
            ? V5_DEFAULT_LEVERS.filter((l) => V4_RANKING_LEVERS.has(l))
            : (options.retrieval === 'v4' ? V4_DEFAULT_LEVERS.filter((l) => V4_RANKING_LEVERS.has(l)) : []));
        const effectiveRetrieval = isV4OrHigher(options.retrieval) && rankingLevers.length === 0 ? 'v3' : (options.retrieval ?? 'v2');
        const rankKey = `rank:${effectiveRetrieval}:${Boolean(options.unconditional)}:${rankingLevers.join(',')}:${Boolean(options.commitIr)}:${Boolean(options.conceptMap)}:${Boolean(options.qppFusion)}:${Boolean(options.sdm)}:${Boolean(options.hitsWalk)}:${options.feedbackEnabled ?? true}:${options.directional ?? true}:${options.coupling ?? true}`;
        return replay(rankKey, async () => {
          graph ??= await loadLiveGraph(fresh, {
            fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true,
          });
          if (!basePreloaded) {
            const cacheKey = task.base ?? 'fixture';
            let meta = cachedBaseMeta.get(cacheKey);
            if (!meta) {
              const [calibration, ranker, grammarRows] = await Promise.all([
                readCalibrationState(fresh),
                readRankerState(fresh),
                readChangeGrammar(fresh),
              ]);
              meta = { calibration, ranker, grammarRows };
              cachedBaseMeta.set(cacheKey, meta);
            }
            basePreloaded = meta;
          }
          const useV4Fields = isV4OrHigher(effectiveRetrieval) && rankingLevers.includes('doc-expansion');
          const preloadedBundle = useV4Fields
            ? (cachedBundleV4 ??= await searchFtsBm25FBundle(fresh, task.prompt, { fields: BM25F_FIELDS }))
            : (cachedBundleV3 ??= await searchFtsBm25FBundle(fresh, task.prompt, { fields: V3_BM25F_FIELDS }));
          const effectiveOpts = effectiveRetrieval === 'v3' && isV4OrHigher(options.retrieval)
            ? { ...options, retrieval: 'v3', v4Levers: null }
            : options;
          const calArg = options.unconditional && basePreloaded.calibration
            ? { ...basePreloaded.calibration, adopted: true }
            : basePreloaded.calibration;
          const rankerArg = options.unconditional && basePreloaded.ranker
            ? { ...basePreloaded.ranker, adopted: true }
            : basePreloaded.ranker;
          const mapRes = await rankMapV2(fresh, graph, task.prompt, {
            ...effectiveOpts,
            preloadedBundle,
            calibration: calArg,
            ranker: rankerArg,
            grammarRows: basePreloaded.grammarRows,
            ...(isV4Suite ? { explain: true } : {}),
          });
          const ranking = mapRes.ranked.map(({ path }) => path);
          if (!isV4Suite) return { ranking };
          const channelLogOdds = {};
          for (const entry of (mapRes.evidence ?? []).slice(0, 10)) {
            const ch = {};
            for (const key of Object.keys(entry.channels ?? {}).sort()) {
              const info = entry.channels[key];
              const val = info?.contrib ?? info?.nats ?? info?.score ?? (info?.rank ? 1 / info.rank : 0);
              if (Number.isFinite(val)) ch[key] = Math.round(val * 1e6) / 1e6;
            }
            channelLogOdds[entry.path] = ch;
          }
          return { ranking, channelLogOdds };
        });
      }

      if (task.stratum === 'composite' || task.stratum === 'real-composite') {
        const retrieval = armRetrievalMode(arm);
        const isV4Arm = isV4Suite || isV4OrHigher(retrieval);
        const split = isV4Arm || arm === '+decompose' || arm === 'full-v2' || arm === 'v2-candidate'
          || arm === '+nash-pack' || arm === 'full-v3' || (arm.startsWith('+') && arm in lexOptions);
        const repack = !isV4Arm && (arm === '+submodular-pack' || arm === '+decompose');
        const nash = isV4Arm || arm === '+nash-pack' || arm === 'full-v3';
        const scopeSpans = isV4Arm || arm === 'full-v3';
        if (!split && !repack) return replay('legacy-packet', async () => {
          const packets = {};
          for (const budget of budgets) {
            const result = await baseline.assembleBrief({ root: before, task: task.prompt, budget, build: false, federate: false });
            packets[budget] = observation(result.items, result.packed);
          }
          return { packets };
        });
        const targetRoot = task.base ? lexicalAfter : after;
        const isFullDefaultArm = arm === 'full-v4' || arm === 'full-v4-unconditional' || arm === 'full-v5';
        const v4Levers = isV4OrHigher(retrieval) && !isFullDefaultArm
          ? features.filter((f) => (isV5(retrieval) ? ALL_LEVER_NAMES.has(f) : V4_LEVER_SET.has(f)))
          : null;
        const defaultCompLevers = isV5(retrieval) ? V5_DEFAULT_LEVERS : V4_DEFAULT_LEVERS;
        const activeCompLevers = v4Levers
          ? v4Levers.filter((l) => l !== 'conformal-brief' && l !== 'dense-calibrated')
          : (isV4OrHigher(retrieval) ? defaultCompLevers.filter((l) => l !== 'conformal-brief' && l !== 'dense-calibrated') : []);
        const effectiveCompRetrieval = isV4OrHigher(retrieval) && activeCompLevers.length === 0 ? 'v3' : retrieval;
        const useExactPack = isV4OrHigher(effectiveCompRetrieval) && (!v4Levers || v4Levers.includes('exact-pack') || v4Levers.includes('anchor-pack'));
        const embed = features.includes('dense-calibrated');
        const compositeKey = `composite:${task.base ?? 'fixture'}:${effectiveCompRetrieval}:${activeCompLevers.join(',')}:${split}:${repack}:${nash}:${scopeSpans}:${embed}`;
        return replay(compositeKey, async () => {
          const packets = {};
          if (repack) {
            const args = { root: split ? targetRoot : before, task: task.prompt, budget: 0, build: false, federate: false, recordSeen: false };
            const result = split ? await assembleBrief({ ...args, retrieval: effectiveCompRetrieval }) : await baseline.assembleBrief(args);
            const pack = split ? buildPacket : buildCompactPacket;
            for (const budget of budgets) packets[budget] = observation(result.items, pack(result.items, { budget }));
          } else {
            if (!compositePre) {
              graph ??= await loadLiveGraph(targetRoot, {
                fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true,
              });
              const [repo, registry, lessons] = await Promise.all([
                fingerprint(targetRoot),
                loadRegistry(null, { root: targetRoot }),
                lessonScopes(targetRoot),
              ]);
              compositePre = { graph, repo, registry, lessons };
            }
            const flags = {
              ...(v4Levers ? { v4Levers } : {}),
              ...(embed ? { embed: true } : {}),
              _preloaded: compositePre,
            };
            const firstResult = await assembleBrief({
              root: targetRoot,
              task: task.prompt,
              budget: budgets[0],
              build: false,
              federate: false,
              recordSeen: false,
              retrieval: effectiveCompRetrieval,
              nash,
              scopeSpans,
              flags,
            });
            packets[budgets[0]] = observation(firstResult.items, firstResult.packed);
            if (firstResult.composite) {
              const algorithm = useExactPack ? 'exact' : (nash ? 'nash' : 'auto');
              for (const budget of budgets.slice(1)) {
                const footerBytes = Math.min(350, Math.floor(budget / 4));
                const footer = drillFooter(firstResult.composite.subtasks, firstResult.composite.drillDown, footerBytes);
                const packed = buildCompactPacket(firstResult.items, { budget, footer, algorithm });
                packets[budget] = observation(firstResult.items, packed);
              }
            } else {
              for (const budget of budgets.slice(1)) {
                const result = await assembleBrief({
                  root: targetRoot,
                  task: task.prompt,
                  budget,
                  build: false,
                  federate: false,
                  recordSeen: false,
                  retrieval: effectiveCompRetrieval,
                  nash,
                  scopeSpans,
                  flags,
                });
                packets[budget] = observation(result.items, result.packed);
              }
            }
          }
          return { packets };
        });
      }

      const [impact, why] = task.requests;
      const retrieval = armRetrievalMode(arm);
      const isV4Arm = isV4Suite || isV4OrHigher(retrieval);
      const symbol = isV4Arm || arm === '+symbol-bind' || arm === 'full-v2' || arm === 'v2-candidate' || arm === 'full-v3';
      const coupled = isV4Arm || arm === '+cochange' || arm === 'full-v2' || arm === 'v2-candidate' || arm === 'full-v3';
      const governs = isV4Arm || arm === '+governance' || arm === 'full-v2' || arm === 'v2-candidate' || arm === 'full-v3';
      return replay(`structural:${retrieval}:${symbol}:${coupled}:${governs}`, async () => {
        const legacy = needsLegacyCheckout
          ? await replay('legacy-structural', async () => ({
            impact: await document(baseline.run, before, 'impact', [why.target]),
            why: await document(baseline.run, before, 'why', [why.target]),
          }))
          : null;
        const precise = symbol || coupled
          ? await document(run, after, 'impact', [`${why.target}#${impact.target}`], { retrieval }) : null;
        const reach = symbol ? precise : legacy.impact;
        const policy = governs ? await document(run, after, 'why', [why.target], { retrieval }) : legacy.why;
        return {
          impact: [...reach.importers, ...reach.tests, ...(coupled ? precise.cochange.map(({ dst }) => dst) : [])],
          governance: policy.items.filter(({ kind }) => ['decision', 'rule', 'skill'].includes(kind)).map(({ id }) => id),
        };
      });
    }
}

function scaleFiles(count) {
  const files = {
    'package.json': '{"name":"scale-fixture","type":"module","scripts":{"test":"node --test"}}\n',
    '.gitignore': '.simt/\n',
    'test/dispatch.test.mjs': 'import { dispatch } from "../src/dispatch.mjs";\nif (dispatch() < 1) throw new Error("dispatch");\n',
    'src/dispatch.mjs': 'import { rate } from "./rate.mjs";\nexport function dispatch() { return rate(); }\n',
    'src/rate.mjs': 'export function rate() { return 1; }\nexport function quota() { return 2; }\n',
    'src/profile.mjs': 'import { quota } from "./rate.mjs";\nexport function profile() { return quota(); }\n',
    'docs/decisions/ADR-001-rate.md': '# ADR-001 — Rate\n\nStatus: accepted\n\nAffects: `src/rate.mjs`\n',
  };
  for (let i = Object.keys(files).length; i < count; i += 1) {
    files[`src/modules/m${String(i).padStart(5, '0')}.mjs`] = `export const moduleValue${i} = ${i};\n`;
  }
  return files;
}

async function scaleEvaluation(baseline, directory, count, { v3 = false, v4 = false, suite = 'v2' } = {}) {
  const paired = count < 50_000;
  const prior = join(directory, `scale-${count}-baseline`);
  const next = join(directory, `scale-${count}-candidate`);
  const files = count >= 50_000 ? scaleFiles50k(count) : scaleFiles(count);
  await (paired ? Promise.all([stage(prior, files), stage(next, files)]) : stage(next, files));
  let indexFullMs = 0;
  if (paired) {
    await Promise.all([baseline.reindex(prior), reindex(next, { fielded: true })]);
  } else {
    const start = performance.now();
    await reindex(next, { fielded: true });
    indexFullMs = performance.now() - start;
  }
  const edit = files['src/rate.mjs'].replace('return 1', 'return 3');
  await Promise.all((paired ? [prior, next] : [next]).map((path) => writeFile(join(path, 'src/rate.mjs'), edit)));
  let indexIncMs = 0;
  if (!paired) {
    await git(next, ['add', 'src/rate.mjs']);
    await git(next, [...fixtureCommit, 'Update rate for incremental reindex timing']);
    const start = performance.now();
    await reindex(next, { fielded: true });
    indexIncMs = performance.now() - start;
    await writeFile(join(next, 'src/rate.mjs'), edit.replace('return 3', 'return 5'));
  }
  const prompt = 'Fix rate in src/rate.mjs, and add tests for dispatch in src/dispatch.mjs.';
  const common = { changed: true };
  const commands = [
    ['brief', [prompt], {}, { retrieval: 'v2' }],
    ['map', [], { task: prompt }, { task: prompt, retrieval: 'v2' }],
    ['impact', ['rate'], {}, { retrieval: 'v2' }],
    ['why', ['src/rate.mjs'], {}, { retrieval: 'v2' }],
    ['check', [], {}, common],
    ['gate', [], common, { ...common, precise: true }],
  ];
  const rows = [];
  if (!paired) {
    rows.push({ count, command: 'index-full', baseline: null, candidate: summarizeLatency([indexFullMs]) });
    rows.push({ count, command: 'index-incremental', baseline: null, candidate: summarizeLatency([indexIncMs]) });
  }
  for (const [command, args, oldFlags, newFlags] of commands) {
    process.stderr.write(`qualify ${count} files ${command}\n`);
    const timings = { baseline: [], candidate: [] };
    for (let index = -1; index < LATENCY_SAMPLES; index += 1) {
      const arms = paired
        ? (index % 2 === 1 ? [['candidate', run, next, newFlags], ['baseline', baseline.run, prior, oldFlags]]
          : [['baseline', baseline.run, prior, oldFlags], ['candidate', run, next, newFlags]])
        : [['candidate', run, next, newFlags]];
      for (const [name, engine, root, flags] of arms) {
        const start = performance.now();
        await document(engine, root, command, args, flags);
        if (index >= 0) timings[name].push(performance.now() - start);
      }
    }
    rows.push({
      count,
      command,
      baseline: paired ? summarizeLatency(timings.baseline) : null,
      candidate: summarizeLatency(timings.candidate),
    });
  }
  if (v3 || v4) {
    process.stderr.write(`qualify ${count} files map-v3 / brief-v3\n`);
    const v3Map = [];
    const v3Brief = [];
    for (let index = -1; index < LATENCY_SAMPLES; index += 1) {
      let start = performance.now();
      const [loaded, preloadedBundle] = await Promise.all([
        loadLiveGraph(next, { fielded: true, nativeLexical: true, binding: true, cochange: true }),
        searchFtsBm25FBundle(next, prompt, { fields: V3_BM25F_FIELDS }).catch(() => null),
      ]);
      await rankMapV2(next, loaded, prompt, {
        preloadedBundle: loaded.nativeLexical && preloadedBundle && !preloadedBundle.error ? preloadedBundle : null,
        commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v3',
      });
      if (index >= 0) v3Map.push(performance.now() - start);
      start = performance.now();
      await assembleBrief({
        root: next, task: prompt, budget: 2048, build: false, federate: false,
        retrieval: 'v3', nash: true, scopeSpans: true,
      });
      if (index >= 0) v3Brief.push(performance.now() - start);
    }
    rows.push({
      count,
      command: 'map-v3',
      baseline: rows.find(({ command }) => command === 'map').baseline,
      candidate: summarizeLatency(v3Map),
    });
    rows.push({
      count,
      command: 'brief-v3',
      baseline: rows.find(({ command }) => command === 'brief').baseline,
      candidate: summarizeLatency(v3Brief),
    });
  }
  if (v4) {
    process.stderr.write(`qualify ${count} files map-v4 / brief-v4\n`);
    const v4Map = [];
    const v4Brief = [];
    for (let index = -1; index < LATENCY_SAMPLES; index += 1) {
      let start = performance.now();
      const [loaded, preloadedBundle] = await Promise.all([
        loadLiveGraph(next, { fielded: true, nativeLexical: true, binding: true, cochange: true }),
        searchFtsBm25FBundle(next, prompt, { fields: BM25F_FIELDS }).catch(() => null),
      ]);
      await rankMapV2(next, loaded, prompt, {
        preloadedBundle: loaded.nativeLexical && preloadedBundle && !preloadedBundle.error ? preloadedBundle : null,
        commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v4',
      });
      if (index >= 0) v4Map.push(performance.now() - start);
      start = performance.now();
      await assembleBrief({
        root: next, task: prompt, budget: 2048, build: false, federate: false,
        retrieval: 'v4', nash: true, scopeSpans: true,
      });
      if (index >= 0) v4Brief.push(performance.now() - start);
    }
    rows.push({
      count,
      command: 'map-v4',
      baseline: rows.find(({ command }) => command === 'map-v3').candidate,
      candidate: summarizeLatency(v4Map),
    });
    rows.push({
      count,
      command: 'brief-v4',
      baseline: rows.find(({ command }) => command === 'brief-v3').candidate,
      candidate: summarizeLatency(v4Brief),
    });
  }
  if (suite === 'v5') {
    process.stderr.write(`qualify ${count} files map-v5 / brief-v5\n`);
    const v5Map = [];
    const v5Brief = [];
    for (let index = -1; index < LATENCY_SAMPLES; index += 1) {
      let start = performance.now();
      const [loaded, preloadedBundle] = await Promise.all([
        loadLiveGraph(next, { fielded: true, nativeLexical: true, binding: true, cochange: true }),
        searchFtsBm25FBundle(next, prompt, { fields: BM25F_FIELDS }).catch(() => null),
      ]);
      await rankMapV2(next, loaded, prompt, {
        preloadedBundle: loaded.nativeLexical && preloadedBundle && !preloadedBundle.error ? preloadedBundle : null,
        commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: 'v5',
      });
      if (index >= 0) v5Map.push(performance.now() - start);
      start = performance.now();
      await assembleBrief({
        root: next, task: prompt, budget: 2048, build: false, federate: false,
        retrieval: 'v5', nash: true, scopeSpans: true,
      });
      if (index >= 0) v5Brief.push(performance.now() - start);
    }
    rows.push({
      count,
      command: 'map-v5',
      baseline: rows.find(({ command }) => command === 'map-v3').candidate,
      candidate: summarizeLatency(v5Map),
    });
    rows.push({
      count,
      command: 'brief-v5',
      baseline: rows.find(({ command }) => command === 'brief-v3').candidate,
      candidate: summarizeLatency(v5Brief),
    });
  }
  const graph = await loadLiveGraph(next, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const phaseSamples = { ftsMs: [], entityMs: [], graphMs: [], couplingMs: [], packMs: [] };
  for (let index = 0; index < LATENCY_SAMPLES; index += 1) {
    const phases = await measureMapPhases({ root: next, graph, task: prompt });
    for (const [name, samples] of Object.entries(phaseSamples)) samples.push(phases[name]);
  }
  rows.find(({ command }) => command === 'map').candidate.phases = Object.fromEntries(
    Object.entries(phaseSamples).map(([name, samples]) => [name, summarizeLatency(samples)]));
  return [...rows, await hookEvaluation(count, paired ? prior : null, next, baseline.deliverPrompt, prompt, { suite })];
}

async function hookEvaluation(count, prior, next, baseline, prompt, { suite = 'v2' } = {}) {
  const roots = prior ? [prior, next] : [next];
  for (const root of roots) {
    const candidateConfig = suite === 'v5' ? { brief: { retrieval: 'v5' } } : { brief: { retrieval: 'v2' } };
    const baselineConfig = suite === 'v5' || suite === 'v4' ? { brief: { retrieval: 'v3' } } : { brief: {} };
    await writeFile(join(root, 'simt.json'), JSON.stringify(root === next ? candidateConfig : baselineConfig));
  }
  const calls = prior ? [baseline, deliverPrompt] : [deliverPrompt];
  const row = adapter('claude');
  const durations = roots.map(() => []);
  for (let run = -1; run < LATENCY_SAMPLES; run += 1) {
    const order = roots.length === 2 ? (run % 2 === 0 ? [0, 1] : [1, 0]) : [0];
    for (const index of order) {
      const root = roots[index];
      const start = performance.now();
      const result = await calls[index](row, { prompt, cwd: root }, { root });
      if (run >= 0) durations[index].push(performance.now() - start);
      if (!result.json) throw new Error(`prompt delivery failed: ${result.skipped}`);
    }
  }
  return {
    count,
    command: 'prompt-submit',
    baseline: prior ? summarizeLatency(durations[0]) : null,
    candidate: summarizeLatency(durations[prior ? 1 : 0]),
  };
}

async function main(argv) {
  let suite = 'v2';
  let corpusRepo = null;
  let strataArg = null;
  let armsArg = null;
  let taskIdsFile = null;
  let observationsOut = null;
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--suite' && argv[i + 1]) {
      suite = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--suite=')) {
      suite = argv[i].slice('--suite='.length);
    } else if (argv[i] === '--corpus-repo' && argv[i + 1]) {
      corpusRepo = resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i].startsWith('--corpus-repo=')) {
      corpusRepo = resolve(argv[i].slice('--corpus-repo='.length));
    } else if (argv[i] === '--strata' && argv[i + 1]) {
      strataArg = argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean);
      i += 1;
    } else if (argv[i].startsWith('--strata=')) {
      strataArg = argv[i].slice('--strata='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (argv[i] === '--arms' && argv[i + 1]) {
      armsArg = argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean);
      i += 1;
    } else if (argv[i].startsWith('--arms=')) {
      armsArg = argv[i].slice('--arms='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (argv[i] === '--task-ids-file' && argv[i + 1]) {
      taskIdsFile = resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--observations-out' && argv[i + 1]) {
      observationsOut = resolve(argv[i + 1]);
      i += 1;
    } else {
      positional.push(argv[i]);
    }
  }
  const [baselinePath, directory, mode = 'all'] = positional;
  if (!baselinePath || !directory || !['all', 'quality', 'structure', 'scale', 'hooks', 'forensics'].includes(mode) || !['v2', 'v3', 'v4', 'v5'].includes(suite)) {
    throw new Error('usage: node scripts/qualify-retrieval.mjs <baseline-checkout> <empty-output-dir> [quality|structure|scale|hooks|forensics] [--suite v2|v3|v4|v5] [--corpus-repo <path>] [--strata <csv>] [--arms <csv>]');
  }
  const baselineRoot = resolve(baselinePath);
  const output = resolve(directory);
  await mkdir(output, { recursive: true });
  process.env.SIMT_DEV_WORKSPACE = 'off';
  if (mode === 'forensics') {
    const targetRepo = corpusRepo ?? baselineRoot;
    const defaultStrata = corpusRepo ? ['lexical-heldout'] : ['lexical-legacy-30', 'lexical-120'];
    const strata = strataArg ?? defaultStrata;
    const corpus = await loadV4Corpus({ corpusRepo, strata });
    const rankingTasks = corpus.tasks.filter((t) => t.stratum !== 'real-composite');
    const workdir = join(output, 'forensics-worktree');
    await git(output, ['clone', '-q', '--shared', '--no-checkout', targetRepo, workdir]);
    const report = await runForensics({
      repoRoot: targetRepo,
      workdir,
      tasks: rankingTasks,
      gold: corpus.gold,
      onProgress: ({ index, total, task }) => process.stderr.write(`forensics ${index}/${total} ${task.stratum} ${task.id}\n`),
    });
    const payload = {
      baseline: await gitText(baselineRoot, ['rev-parse', 'HEAD']),
      node: process.version,
      platform: process.platform,
      suite,
      ...report,
    };
    await writeFile(join(output, 'forensics.json'), JSON.stringify(payload, null, 2) + '\n');
    return;
  }
  const atBaseline = (path) => import(pathToFileURL(join(baselineRoot, path)).href);
  const baseline = Object.assign({}, ...await Promise.all([
    atBaseline('src/run.mjs'), atBaseline('src/brief/assemble.mjs'), atBaseline('src/index/store.mjs'),
    atBaseline('src/agenthooks/prompt.mjs'),
  ]));
  const basis = {
    baseline: await gitText(baselineRoot, ['rev-parse', 'HEAD']),
    node: process.version,
    platform: process.platform,
    suite,
    ...(corpusRepo ? { corpusRepo } : {}),
  };
  const isV4OrV5 = suite === 'v4' || suite === 'v5';
  let scaleRows = null;
  if (mode === 'all' || mode === 'scale') {
    const rows = [];
    const sizes = suite === 'v3' || isV4OrV5 ? [10_000, 50_000] : [500, 10_000];
    for (const size of sizes) rows.push(...await scaleEvaluation(baseline, output, size, { v3: suite === 'v3' || isV4OrV5, v4: isV4OrV5, suite }));
    scaleRows = rows;
    await writeFile(join(output, 'scale.json'), JSON.stringify({ ...basis, rows }, null, 2) + '\n');
  }
  if (['all', 'quality', 'structure'].includes(mode)) {
    let corpus;
    if (isV4OrV5) {
      const v4 = await loadV4Corpus({ corpusRepo });
      if (corpusRepo) {
        corpus = { tasks: v4.tasks, gold: v4.gold, fixture: { files: {}, cochanges: [] } };
      } else {
        const baseCorpus = await buildRetrievalCorpus(baselineRoot, { includeV3: true });
        const nonLex = baseCorpus.tasks.filter((t) => t.stratum !== 'lexical');
        const nonLexGold = Object.fromEntries(nonLex.map((t) => [t.id, baseCorpus.gold[t.id]]));
        corpus = {
          tasks: [...v4.tasks, ...nonLex],
          gold: { ...v4.gold, ...nonLexGold },
          fixture: baseCorpus.fixture,
        };
      }
    } else {
      corpus = await buildRetrievalCorpus(baselineRoot, { includeV3: suite === 'v3' });
    }
    if (mode === 'structure') corpus.tasks = corpus.tasks.filter(({ stratum }) => stratum === 'impact-governance');
    if (strataArg?.length) {
      const allowStrata = new Set(strataArg);
      corpus.tasks = corpus.tasks.filter(({ stratum }) => allowStrata.has(stratum));
    }
    if (taskIdsFile) {
      const allowIds = new Set(JSON.parse(await readFile(taskIdsFile, 'utf8')));
      corpus.tasks = corpus.tasks.filter(({ id }) => allowIds.has(id));
    }
    const selected = armsArg ?? (suite === 'v5'
      ? V5_RETRIEVAL_ARMS
      : suite === 'v4'
        ? V4_RETRIEVAL_ARMS
        : suite === 'v3'
          ? ['baseline-v1', 'full-v2', 'v2-candidate', '+commit-ir', '+pmi-thesaurus', '+qpp-fusion', '+sdm-constructs', '+hits-walk', '+nash-pack', 'full-v3']
          : undefined);
    const report = await corpusEvaluation(baseline, baselineRoot, output, corpus, {
      selected, suite, corpusRepo, mode, observationsOut,
    });
    if (!observationsOut) {
      await writeFile(join(output, 'quality.json'),
        JSON.stringify({ ...basis, ...report, gates: evaluateRetrievalGates(report, scaleRows) }, null, 2) + '\n');
    }
  }
  if (mode === 'hooks') {
    const rows = [];
    const prompt = 'Fix rate in src/rate.mjs, and add tests for dispatch in src/dispatch.mjs.';
    const sizes = suite === 'v3' || isV4OrV5 ? [10_000, 50_000] : [500, 10_000];
    for (const size of sizes) {
      rows.push(await hookEvaluation(size, join(output, `scale-${size}-baseline`),
        join(output, `scale-${size}-candidate`), baseline.deliverPrompt, prompt, { suite }));
    }
    await writeFile(join(output, 'hooks.json'), JSON.stringify({ ...basis, rows }, null, 2) + '\n');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main(process.argv.slice(2));
}
