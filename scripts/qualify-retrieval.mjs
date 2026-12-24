// Run with an isolated checkout of the baseline and an empty writable output directory.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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
  ALL_LEVERS, COMMIT_DENSE_LEVER, COMMIT_KEYWORDS_LEVER, KEEP_LEAD_LEVER, V4_LEVERS, V4_DEFAULT_LEVERS, V5_ONLY_LEVERS, V5_DEFAULT_LEVERS, isV4OrHigher, isV5,
} from '../src/index/retrieval-mode.mjs';
import { searchFtsBm25FBundle } from '../src/index/store.mjs';
import { fingerprint } from '../src/resolve/fingerprint.mjs';
import { run } from '../src/run.mjs';
import { git, gitText } from '../src/sys/git.mjs';
import { runForensics } from '../packages/bench/src/forensics.mjs';
import {
  buildRetrievalCorpus, composeInternalCorpus, formatV4Manifest, loadV4Corpus,
} from '../packages/bench/src/multitask-corpus.mjs';
import { sampleDeterminismTasks } from '../packages/bench/src/determinism-sample.mjs';
import { NON_RANKING_LEVERS } from '../packages/bench/src/retrieval-attribution.mjs';
import {
  V4_RETRIEVAL_ARMS, V5_RETRIEVAL_ARMS, evaluateRetrievalGates, replayRetrievalAblation, retrievalArmFeatures, runRetrievalAblation,
} from '../packages/bench/src/retrieval-ablation.mjs';
import {
  DEFAULT_EMBED_MODEL, checkoutQualificationBase, configureQualificationEmbedding, denseIndexReceipt, denseQueryReceipt, qualificationEncoder,
} from './qualify-dense.mjs';
import { commitFixture, fixtureCommit } from './qualify-fixture.mjs';
import { DEFAULT_CACHE_KEEP, pruneCacheKeys } from './qualify-cache-prune.mjs';
import { indexContentDigest, qualificationCacheKey } from './qualify-cache-key.mjs';
import { preparePackageDecisions } from './qualify-package-decisions.mjs';
import { buildQualificationIndex, preindexBaseShas, saveQualificationIndex } from './qualify-index.mjs';
import {
  ADOPTION_KEY, buildReceipt, mergeWorkerObservations, readBaseAdoption, receiptArmFeatures, writeRankings, writeReceipt,
} from './qualify-receipt.mjs';
import { hookEvaluation, scaleEvaluation } from './qualify-scale.mjs';
import { applyV3Reference, readV3Reference } from './qualify-v3-reference.mjs';

const STRATUM_REPETITIONS = 3;
const LATENCY_SAMPLES = 20;
const ALL_LEVER_NAMES = new Set(ALL_LEVERS);
const V4_LEVER_SET = new Set(V4_LEVERS);
const V5_ONLY_SET = new Set(V5_ONLY_LEVERS);
// The ledger's counterfactual needs the whole fused list of the top candidates, and the gold file's
// rank is unknown to the evaluator, so it records a window rather than only the top-1.
const CONTRIBUTION_WINDOW = 30;
const V4_RANKING_LEVERS = new Set(ALL_LEVERS.filter((l) => !NON_RANKING_LEVERS.includes(l)));
const DENSE_FEATURE = 'dense-calibrated';
const hasDense = (features) => features.includes(DENSE_FEATURE) || features.includes(COMMIT_DENSE_LEVER);
const CHANNEL_SELECTORS = new Set([DENSE_FEATURE, COMMIT_DENSE_LEVER, COMMIT_KEYWORDS_LEVER, KEEP_LEAD_LEVER]);
const channelsOf = (features) => features.filter((feature) => CHANNEL_SELECTORS.has(feature));
const digest = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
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

function rankingOptionsForArm(arm, features) {
  const retrieval = armRetrievalMode(arm);
  if (isV4OrHigher(retrieval)) {
    return {
      ...lexOptions[isV5(retrieval) ? 'full-v5' : 'full-v4'],
      ...(arm === 'full-v4-unconditional' ? { unconditional: true } : {}),
      v4Levers: features.filter((feature) => (isV5(retrieval) ? ALL_LEVER_NAMES : V4_LEVER_SET).has(feature)
        || CHANNEL_SELECTORS.has(feature)),
      embed: hasDense(features),
    };
  }
  if (lexOptions[arm]) return lexOptions[arm];
  if (arm.startsWith('full-v3+')) return { ...lexOptions['full-v3'], levers: channelsOf(features), embed: hasDense(features) };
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
  await commitFixture(root, 'Create fixture');
}

async function addCochangeHistory(root, pairs) {
  for (const [source, partner] of pairs) {
    const code = await readFile(join(root, source), 'utf8');
    for (let index = 0; index < 2; index += 1) {
      await writeFile(join(root, source), code + `// revision ${index}\n`);
      await writeFile(join(root, partner), JSON.stringify({ enabled: index !== 0 }) + '\n');
      await git(root, ['add', '--', source, partner]);
      await commitFixture(root, 'Update coupled files');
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
    await commitFixture(root, message);
  }
}

function armRetrievalMode(arm) {
  if (arm === 'full-v5' || arm.startsWith('full-v5+') || arm.startsWith('full-v5-no-')) return 'v5';
  if (arm.startsWith('+') && V5_ONLY_SET.has(arm.slice(1))) return 'v5';
  if (arm === 'full-v4' || arm.startsWith('full-v4+') || arm === 'full-v4-unconditional' || arm.startsWith('full-v4-no-')) return 'v4';
  if (arm.startsWith('+') && V4_LEVER_SET.has(arm.slice(1))) return 'v4';
  if (arm === 'full-v3' || arm.startsWith('full-v3+')) return 'v3';
  return 'v2';
}

const qualificationCacheRoot = (directory) => (process.env.SIMT_CACHE_DIR ? resolve(process.env.SIMT_CACHE_DIR) : join(directory, 'simt-cache'));

async function parallelShardEvaluation({
  baselinePath, corpusRepo, corpusManifest, directory, corpus, selected, suite, cacheRoot, mode, needsEmbed, embedModel, packageDecisions,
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
  const hasFixture = Object.keys(files).length > 0 && corpus.tasks.some((t) => !t.base);
  const fixtureTemplate = join(directory, 'fixture-template');
  try {
    if (hasFixture) {
      await rm(fixtureTemplate, { recursive: true, force: true });
      await stage(fixtureTemplate, files);
      await addCochangeHistory(fixtureTemplate, cochanges);
      if (commits.length) await addCommitHistory(fixtureTemplate, commits);
      await buildQualificationIndex(fixtureTemplate, needsEmbed, embedModel);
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
      const workerMode = mode === 'structure' ? 'structure' : 'quality';
      const args = [
        scriptPath, baselinePath, wDir, workerMode,
        '--suite', suite,
        '--arms', selected.join(','),
        '--embed-model', embedModel,
        '--task-ids-file', idsFile,
        '--observations-out', obsFile,
        ...(corpusRepo ? ['--corpus-repo', corpusRepo, '--corpus-manifest', corpusManifest] : []),
        ...(packageDecisions.commit ? ['--package-decisions', packageDecisions.commit] : []),
      ];
      await execFileAsync(process.execPath, args, {
        env: { ...process.env, SIMT_CACHE_DIR: cacheRoot },
        maxBuffer: 64 * 1024 * 1024,
      });
    }));
    const failed = settled.find((r) => r.status === 'rejected');
    if (failed) throw failed.reason;
    const merged = mergeWorkerObservations(await Promise.all(workerDirs.map(
      async (dir) => JSON.parse(await readFile(join(dir, 'observations.json'), 'utf8')),
    )));
    const report = await replayRetrievalAblation(
      { tasks: corpus.tasks, gold: corpus.gold, files: corpus.fixture.files, observations: merged.observations },
      { selected, suite: suite === 'v5' ? 'v5' : 'v4', baselineArm: 'full-v3' },
    );
    return { report, evidence: merged };
  } finally {
    await Promise.all([
      ...(hasFixture ? [rm(fixtureTemplate, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})] : []),
      ...workerDirs.map((w) => rm(w, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})),
    ]);
  }
}

async function corpusEvaluation(baseline, baselinePath, directory, corpus, {
  selected, suite = 'v2', corpusRepo = null, corpusManifest = null, mode = 'quality', observationsOut = null, receipts, embedModel = DEFAULT_EMBED_MODEL,
  determinismIds = null, cacheKeep = DEFAULT_CACHE_KEEP,
} = {}) {
  const { packageDecisions } = receipts;
  const isV4Suite = suite === 'v4' || suite === 'v5';
  const needsEmbed = selected?.some((arm) => hasDense(retrievalArmFeatures(isV4Suite ? suite : 'v2', arm))) ?? false;
  const cacheRoot = qualificationCacheRoot(directory);
  const encoder = needsEmbed ? digest(receipts.encoder) : null;
  const cacheKey = qualificationCacheKey({ evaluatorContent: receipts.evaluatorContent, encoder });
  const simtCacheDir = join(cacheRoot, cacheKey);
  // A shard worker leaves the cache to its parent, which pruned it before spawning: workers are
  // not passed --cache-keep, and pruning at the default deleted keys the parent kept (RV38).
  const pruned = observationsOut ? [] : await pruneCacheKeys(cacheRoot, cacheKey, cacheKeep);
  if (pruned.length) process.stderr.write(`cache: removed ${pruned.length} old key(s)\n`);
  const preindexedBases = corpus.tasks.some(({ base }) => base) && isV4Suite
    ? await preindexBaseShas(corpusRepo ?? baselinePath, directory, simtCacheDir, corpus.tasks.map((t) => t.base), {
      needsEmbed, embedModel, packageDecisionsRoot: packageDecisions.root,
    })
    : new Set();
  if (!observationsOut && isV4Suite && corpus.tasks.length >= 64) {
    return parallelShardEvaluation({
      baselinePath, corpusRepo, corpusManifest, directory, corpus, selected, suite, cacheRoot, mode, needsEmbed, embedModel, packageDecisions,
    });
  }
  const before = join(directory, 'fixture-baseline');
  const after = join(directory, 'fixture-candidate');
  const lexicalBefore = join(directory, 'history-baseline');
  const lexicalAfter = join(directory, 'history-candidate');
  const { files, cochanges, commits = [] } = corpus.fixture;
  const hasFixture = Object.keys(files).length > 0 && corpus.tasks.some((t) => !t.base);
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
      ...(fixtureReady ? [] : [buildQualificationIndex(after, needsEmbed, embedModel)]),
    ]);
  }

  let current;
  let currentBase = null;
  const graphs = new Map();
  const compositeInputs = new Map();
  const indexReceipts = new Map();
  let cachedBundleV3 = null;
  let cachedBundleV4 = null;
  const reusable = new Map();
  const cachedBases = new Set(preindexedBases);
  const cachedBaseMeta = new Map();
  const collectedObs = observationsOut || isV4Suite ? {} : null;
  const collectedAdoption = collectedObs ? {} : null;
  const report = await runRetrievalAblation({
    tasks: corpus.tasks,
    gold: corpus.gold,
    files,
    selected,
    suite: isV4Suite ? suite : 'v2',
    determinismIds,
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
    await writeFile(observationsOut, JSON.stringify({ ...collectedObs, [ADOPTION_KEY]: collectedAdoption }));
  }
  return { report, evidence: isV4Suite ? { observations: collectedObs, adoption: collectedAdoption } : null };

  function graphFor(root, embed) {
    if (!graphs.has(embed)) {
      if (embed) indexReceipts.set(root, denseIndexReceipt(root, embedModel));
      graphs.set(embed, loadLiveGraph(root, {
        fielded: true, nativeLexical: true, binding: true, cochange: true, commitIr: true, conceptMap: true, hits: true, embed,
      }));
    }
    return graphs.get(embed);
  }

  async function evaluateInner({ task, arm, features, budgets }) {
      if (current !== task.id) {
        current = task.id;
        reusable.clear();
        cachedBundleV3 = null;
        cachedBundleV4 = null;
        if (task.base && task.base !== currentBase) {
          currentBase = task.base;
          await Promise.all(histories.map((path) =>
            checkoutQualificationBase(path, task.base)));
          if (needsLegacyCheckout) await baseline.reindex(lexicalBefore);
          const cachedSimt = join(simtCacheDir, task.base);
          const targetSimt = join(lexicalAfter, '.simt');
          await rm(targetSimt, { recursive: true, force: true });
          if (cachedBases.has(task.base) || existsSync(join(cachedSimt, '.done'))) {
            await cp(cachedSimt, targetSimt, { recursive: true });
            await rm(join(targetSimt, '.done'), { force: true });
            cachedBases.add(task.base);
          } else {
            await buildQualificationIndex(lexicalAfter, needsEmbed, embedModel);
            await saveQualificationIndex(lexicalAfter, cachedSimt);
            cachedBases.add(task.base);
          }
          if (needsEmbed) await configureQualificationEmbedding(lexicalAfter, embedModel);
          graphs.clear();
          compositeInputs.clear();
          indexReceipts.clear();
        } else if (!task.base) {
          if (currentBase !== null) {
            graphs.clear();
            compositeInputs.clear();
            indexReceipts.clear();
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
        'plain-words', 'vocabulary-gap', 'zero-overlap-symptom', 'error-literal', 'scale-50k'].includes(task.stratum)) {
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
        const embed = hasDense(features);
        const rankKey = `rank:${embed ? encoder : 'off'}:${channelsOf(features).join(',')}:${effectiveRetrieval}:${Boolean(options.unconditional)}:${rankingLevers.join(',')}:${Boolean(options.commitIr)}:${Boolean(options.conceptMap)}:${Boolean(options.qppFusion)}:${Boolean(options.sdm)}:${Boolean(options.hitsWalk)}:${options.feedbackEnabled ?? true}:${options.directional ?? true}:${options.coupling ?? true}`;
        return replay(rankKey, async () => {
          const graph = await graphFor(fresh, embed);
          const stateMode = isV5(effectiveRetrieval) ? 'v5' : 'v4';
          const cacheKey = `${task.base ?? 'fixture'}:${stateMode}`;
          let meta = cachedBaseMeta.get(cacheKey);
          if (!meta) {
            const [calibration, ranker, grammarRows] = await Promise.all([
              readCalibrationState(fresh, { mode: stateMode }),
              readRankerState(fresh, { mode: stateMode }),
              readChangeGrammar(fresh),
            ]);
            meta = { calibration, ranker, grammarRows };
            cachedBaseMeta.set(cacheKey, meta);
            if (collectedAdoption) {
              const adoption = await readBaseAdoption(fresh, stateMode);
              if (adoption) (collectedAdoption[task.base ?? 'fixture'] ??= {})[stateMode] = adoption;
            }
          }
          const useV4Fields = isV4OrHigher(effectiveRetrieval) && rankingLevers.includes('doc-expansion');
          const preloadedBundle = useV4Fields
            ? (cachedBundleV4 ??= await searchFtsBm25FBundle(fresh, task.prompt, { fields: BM25F_FIELDS }))
            : (cachedBundleV3 ??= await searchFtsBm25FBundle(fresh, task.prompt, { fields: V3_BM25F_FIELDS }));
          const effectiveOpts = effectiveRetrieval === 'v3' && isV4OrHigher(options.retrieval)
            ? { ...options, retrieval: 'v3', v4Levers: null }
            : options;
          const calArg = options.unconditional && meta.calibration
            ? { ...meta.calibration, adopted: true }
            : meta.calibration;
          const rankerArg = options.unconditional && meta.ranker
            ? { ...meta.ranker, adopted: true }
            : meta.ranker;
          const denseQueries = [];
          const mapRes = await rankMapV2(fresh, graph, task.prompt, {
            ...effectiveOpts,
            preloadedBundle,
            calibration: calArg,
            ranker: rankerArg,
            grammarRows: meta.grammarRows,
            ...(isV4Suite ? { explain: true } : {}),
            ...(embed ? { onDense: (query) => denseQueries.push(query) } : {}),
          });
          const ranking = mapRes.ranked.map(({ path }) => path);
          if (!isV4Suite) return { ranking };
          const byPath = {};
          for (const { path } of mapRes.ranked.slice(0, CONTRIBUTION_WINDOW)) {
            const channels = mapRes.fused?.byPath[path];
            if (!channels) continue;
            byPath[path] = Object.fromEntries(Object.entries(channels)
              .filter(([, value]) => Number.isFinite(value) && value !== 0)
              .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
              .map(([id, value]) => [id, Math.round(value * 1e6) / 1e6]));
          }
          const dense = embed ? denseQueryReceipt(indexReceipts.get(fresh), denseQueries) : null;
          if (dense && !dense.attempted) throw new Error(`dense qualification ranking bypassed query embedding for ${task.id}`);
          const { feedback } = mapRes;
          const guards = {
            feedback: feedback?.reason ?? null,
            ...(feedback?.ccaeMode ? { ccaeMode: feedback.ccaeMode, ccaeBlocked: feedback.ccaeBlocked ?? null } : {}),
            ...(mapRes.stage1Count === undefined ? {} : { stage1Count: mapRes.stage1Count }),
          };
          return {
            ranking, guards, ...(mapRes.fused ? { contributions: { unit: mapRes.fused.unit, byPath } } : {}), ...(dense ? { dense } : {}),
          };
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
          ? features.filter((f) => (isV5(retrieval) ? ALL_LEVER_NAMES.has(f) : V4_LEVER_SET.has(f)) || CHANNEL_SELECTORS.has(f))
          : (arm.startsWith('full-v3+') ? channelsOf(features) : null);
        const defaultCompLevers = isV5(retrieval) ? V5_DEFAULT_LEVERS : V4_DEFAULT_LEVERS;
        const activeCompLevers = v4Levers ?? (isV4OrHigher(retrieval) ? defaultCompLevers : []);
        const effectiveCompRetrieval = isV4OrHigher(retrieval) && activeCompLevers.length === 0 ? 'v3' : retrieval;
        const useExactPack = isV4OrHigher(effectiveCompRetrieval) && (!v4Levers || v4Levers.includes('exact-pack') || v4Levers.includes('anchor-pack'));
        const embed = hasDense(features);
        const compositeKey = `composite:${effectiveCompRetrieval}:${channelsOf(features).join(',')}:${activeCompLevers.join(',')}:${split}:${repack}:${nash}:${scopeSpans}:${embed ? encoder : 'off'}`;
        return replay(compositeKey, async () => {
          const packets = {};
          const denseQueries = [];
          if (repack) {
            const args = { root: split ? targetRoot : before, task: task.prompt, budget: 0, build: false, federate: false, recordSeen: false };
            const result = split ? await assembleBrief({ ...args, retrieval: effectiveCompRetrieval }) : await baseline.assembleBrief(args);
            const pack = split ? buildPacket : buildCompactPacket;
            for (const budget of budgets) packets[budget] = observation(result.items, pack(result.items, { budget }));
          } else {
            if (!compositeInputs.has(embed)) {
              const [graph, repo, registry, lessons] = await Promise.all([
                graphFor(targetRoot, embed),
                fingerprint(targetRoot),
                loadRegistry(null, { root: targetRoot }),
                lessonScopes(targetRoot),
              ]);
              compositeInputs.set(embed, { graph, repo, registry, lessons });
            }
            const flags = {
              ...(v4Levers ? { v4Levers } : {}),
              ...(embed ? { embed: true, onDense: (query) => denseQueries.push(query) } : {}),
              _preloaded: compositeInputs.get(embed),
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
          const dense = embed ? denseQueryReceipt(indexReceipts.get(targetRoot), denseQueries) : null;
          return { packets, ...(dense ? { dense } : {}) };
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

async function main(argv) {
  let suite = 'v2';
  let corpusRepo = null;
  let corpusManifest = null;
  let strataArg = null;
  let armsArg = null;
  let taskIdsFile = null;
  let observationsOut = null;
  let saveRankings = false;
  let v3Reference = null;
  let packageDecisionsArg = null;
  let embedModel = DEFAULT_EMBED_MODEL;
  let cacheKeep = DEFAULT_CACHE_KEEP;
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
    } else if (argv[i] === '--corpus-manifest' && argv[i + 1]) {
      corpusManifest = resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i].startsWith('--corpus-manifest=')) {
      corpusManifest = resolve(argv[i].slice('--corpus-manifest='.length));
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
    } else if (argv[i] === '--save-rankings') {
      saveRankings = true;
    } else if (argv[i] === '--v3-reference' && argv[i + 1]) {
      v3Reference = resolve(argv[i + 1]);
      i += 1;
    } else if (argv[i].startsWith('--v3-reference=')) {
      v3Reference = resolve(argv[i].slice('--v3-reference='.length));
    } else if (argv[i] === '--package-decisions' && argv[i + 1]) {
      packageDecisionsArg = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--package-decisions=')) {
      packageDecisionsArg = argv[i].slice('--package-decisions='.length);
    } else if (argv[i] === '--embed-model' && argv[i + 1]) {
      embedModel = argv[i + 1];
      i += 1;
    } else if (argv[i].startsWith('--embed-model=')) {
      embedModel = argv[i].slice('--embed-model='.length);
    } else if (argv[i] === '--cache-keep' && argv[i + 1]) {
      cacheKeep = Number(argv[++i]);
    } else {
      positional.push(argv[i]);
    }
  }
  const [baselinePath, directory, mode = 'all'] = positional;
  if (!baselinePath || !directory || !['all', 'quality', 'structure', 'scale', 'hooks', 'forensics'].includes(mode) || !['v2', 'v3', 'v4', 'v5'].includes(suite)) {
    throw new Error('usage: node scripts/qualify-retrieval.mjs <baseline-checkout> <empty-output-dir> [quality|structure|scale|hooks|forensics] [--suite v2|v3|v4|v5] [--corpus-repo <path> [--corpus-manifest <file>]] [--strata <csv>] [--arms <csv>] [--v3-reference <receipt.json.gz>] [--package-decisions <commit>] [--embed-model <name>] [--cache-keep <n>] [--save-rankings]  (--save-rankings: also write rankings.json.gz, the input of plain-words.mjs verdict; --package-decisions: index every base with the package decisions frozen at this commit of the evaluator checkout, default the commit the --v3-reference receipt records; --cache-keep: preindexed-base cache keys retained under the cache root, most recently used first; default 2)');
  }
  if (corpusManifest && (!corpusRepo || (suite !== 'v4' && suite !== 'v5'))) {
    throw new Error('--corpus-manifest requires --corpus-repo and a v4 or v5 suite');
  }
  if (saveRankings && (mode !== 'quality' || (suite !== 'v4' && suite !== 'v5'))) {
    throw new Error('--save-rankings requires quality mode and a v4 or v5 suite');
  }
  if (v3Reference && (mode !== 'quality' || (suite !== 'v4' && suite !== 'v5'))) {
    throw new Error('--v3-reference requires quality mode and a v4 or v5 suite');
  }
  if (packageDecisionsArg && (mode !== 'quality' || (suite !== 'v4' && suite !== 'v5'))) {
    throw new Error('--package-decisions requires quality mode and a v4 or v5 suite');
  }
  const pinnedV3 = v3Reference ? await readV3Reference(v3Reference) : null;
  const baselineRoot = resolve(baselinePath);
  const output = resolve(directory);
  await mkdir(output, { recursive: true });
  process.env.SIMT_DEV_WORKSPACE = 'off';
  if (mode === 'forensics') {
    const targetRepo = corpusRepo ?? baselineRoot;
    const defaultStrata = corpusRepo ? ['lexical-heldout'] : ['lexical-legacy-30', 'lexical-120'];
    const strata = strataArg ?? defaultStrata;
    const corpus = await loadV4Corpus({ corpusRepo, strata, manifestUrl: corpusManifest });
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
  const evaluatorRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  // Before anything indexes or ranks: the parent, and every worker it spawns, must read the same decisions.
  const packageDecisions = await preparePackageDecisions({
    evaluatorRoot,
    commitish: packageDecisionsArg ?? pinnedV3?.receipt.packageDecisions?.commit ?? null,
    cacheRoot: qualificationCacheRoot(output),
  });
  const basis = {
    baseline: await gitText(baselineRoot, ['rev-parse', 'HEAD']),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    evaluator: await gitText(evaluatorRoot, ['rev-parse', 'HEAD']),
    suite,
    ...(corpusRepo ? { corpusRepo } : {}),
  };
  const isV4OrV5 = suite === 'v4' || suite === 'v5';
  let scaleRows = null;
  if (mode === 'all' || mode === 'scale') {
    const rows = [];
    const sizes = suite === 'v3' || isV4OrV5 ? [10_000, 50_000] : [500, 10_000];
    for (const size of sizes) {
      rows.push(...await scaleEvaluation(baseline, output, size, {
        v3: suite === 'v3' || isV4OrV5, v4: isV4OrV5, suite, stage, document, fixtureCommit, latencySamples: LATENCY_SAMPLES,
      }));
    }
    scaleRows = rows;
    await writeFile(join(output, 'scale.json'), JSON.stringify({ ...basis, rows }, null, 2) + '\n');
  }
  if (['all', 'quality', 'structure'].includes(mode)) {
    let corpus;
    const archive = join(output, 'corpus-manifest.json');
    if (isV4OrV5) {
      const v4 = await loadV4Corpus({ corpusRepo, manifestUrl: corpusManifest });
      if (corpusRepo) {
        await writeFile(archive, formatV4Manifest(v4));
        corpusManifest = archive;
        corpus = { tasks: v4.tasks, gold: v4.gold, fixture: { files: {}, cochanges: [] } };
      } else {
        const internal = composeInternalCorpus({
          frozen: v4,
          generated: await buildRetrievalCorpus(baselineRoot, { includeV3: true }),
          baseline: basis.baseline,
        });
        corpus = internal.corpus;
        await writeFile(archive, formatV4Manifest(internal.manifest));
      }
    } else {
      corpus = await buildRetrievalCorpus(baselineRoot, { includeV3: suite === 'v3' });
    }
    const corpusDigest = digest(corpus);
    if (mode === 'structure') corpus.tasks = corpus.tasks.filter(({ stratum }) => stratum === 'impact-governance');
    if (strataArg?.length) {
      const allowStrata = new Set(strataArg);
      corpus.tasks = corpus.tasks.filter(({ stratum }) => allowStrata.has(stratum));
    }
    // Drawn before the shard filter: every worker must see the panel's one sample, not its own slice's.
    const determinismIds = isV4OrV5 ? sampleDeterminismTasks(corpus.tasks) : null;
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
    const receipts = {
      corpus: corpusDigest,
      evaluator: basis.evaluator,
      evaluatorContent: await indexContentDigest(evaluatorRoot, {
        dense: selected?.some((arm) => hasDense(retrievalArmFeatures(isV4OrV5 ? suite : 'v2', arm))) ?? false,
        frozenPackageDigest: packageDecisions.commit ? packageDecisions.digest : null,
      }),
      packageDecisions: { commit: packageDecisions.commit, digest: packageDecisions.digest, root: packageDecisions.root },
      encoder: selected?.some((arm) => hasDense(retrievalArmFeatures(isV4OrV5 ? suite : 'v2', arm)))
        ? await qualificationEncoder(embedModel) : null,
    };
    const { report, evidence } = await corpusEvaluation(baseline, baselineRoot, output, corpus, {
      selected, suite, corpusRepo, corpusManifest, mode, observationsOut, receipts, embedModel, determinismIds, cacheKeep,
    });
    if (!observationsOut) {
      const built = evidence && buildReceipt({
        suite, tasks: corpus.tasks, gold: corpus.gold, ...evidence,
        armFeatures: receiptArmFeatures(suite),
        packageDecisions: { commit: packageDecisions.commit, digest: packageDecisions.digest },
      });
      const receipt = built && await writeReceipt(output, built);
      if (saveRankings) await writeRankings(output, { suite, tasks: corpus.tasks, gold: corpus.gold, observations: evidence.observations });
      const gated = { gates: evaluateRetrievalGates(report, scaleRows) };
      if (pinnedV3) Object.assign(gated, applyV3Reference(gated.gates, built, pinnedV3));
      await writeFile(join(output, 'quality.json'),
        JSON.stringify({
          ...basis, inputs: { ...receipts, packageDecisions: { commit: packageDecisions.commit, digest: packageDecisions.digest } }, ...report, ...gated, ...(receipt ? { receipt } : {}),
        }, null, 2) + '\n');
    }
  }
  if (mode === 'hooks') {
    const rows = [];
    const prompt = 'Fix rate in src/rate.mjs, and add tests for dispatch in src/dispatch.mjs.';
    const sizes = suite === 'v3' || isV4OrV5 ? [10_000, 50_000] : [500, 10_000];
    for (const size of sizes) {
      rows.push(await hookEvaluation(size, join(output, `scale-${size}-baseline`),
        join(output, `scale-${size}-candidate`), baseline.deliverPrompt, prompt, { suite, latencySamples: LATENCY_SAMPLES }));
    }
    await writeFile(join(output, 'hooks.json'), JSON.stringify({ ...basis, rows }, null, 2) + '\n');
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main(process.argv.slice(2));
}
