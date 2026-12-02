import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { deliverPrompt } from '../src/agenthooks/prompt.mjs';
import { adapter } from '../src/agenthooks/render.mjs';
import { assembleBrief } from '../src/brief/assemble.mjs';
import { BM25F_FIELDS, V3_BM25F_FIELDS } from '../src/index/bm25f.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { reindex, searchFtsBm25FBundle } from '../src/index/store.mjs';
import { run } from '../src/run.mjs';
import { git } from '../src/sys/git.mjs';
import { scaleFiles50k } from '../packages/bench/src/multitask-corpus.mjs';
import { measureMapPhases, summarizeLatency } from '../packages/bench/src/retrieval-metrics.mjs';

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

export async function hookEvaluation(count, prior, next, baseline, prompt, { suite = 'v2', latencySamples = 20 } = {}) {
  const roots = prior ? [prior, next] : [next];
  for (const root of roots) {
    const candidateConfig = suite === 'v5' ? { brief: { retrieval: 'v5' } } : { brief: { retrieval: 'v2' } };
    const baselineConfig = suite === 'v5' || suite === 'v4' ? { brief: { retrieval: 'v3' } } : { brief: {} };
    await writeFile(join(root, 'simt.json'), JSON.stringify(root === next ? candidateConfig : baselineConfig));
  }
  const calls = prior ? [baseline, deliverPrompt] : [deliverPrompt];
  const row = adapter('claude');
  const durations = roots.map(() => []);
  for (let sample = -1; sample < latencySamples; sample += 1) {
    const order = roots.length === 2 ? (sample % 2 === 0 ? [0, 1] : [1, 0]) : [0];
    for (const index of order) {
      const root = roots[index];
      const start = performance.now();
      const result = await calls[index](row, { prompt, cwd: root }, { root });
      if (sample >= 0) durations[index].push(performance.now() - start);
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

export async function scaleEvaluation(baseline, directory, count, {
  v3 = false, v4 = false, suite = 'v2', stage, document, fixtureCommit, latencySamples = 20,
} = {}) {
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
    for (let index = -1; index < latencySamples; index += 1) {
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
  const timeMode = async (mode, ftsFields, baseMapCmd, baseBriefCmd) => {
    process.stderr.write(`qualify ${count} files map-${mode} / brief-${mode}\n`);
    const mapTimes = [];
    const briefTimes = [];
    for (let index = -1; index < latencySamples; index += 1) {
      let start = performance.now();
      const [loaded, preloadedBundle] = await Promise.all([
        loadLiveGraph(next, { fielded: true, nativeLexical: true, binding: true, cochange: true }),
        searchFtsBm25FBundle(next, prompt, { fields: ftsFields }).catch(() => null),
      ]);
      await rankMapV2(next, loaded, prompt, {
        preloadedBundle: loaded.nativeLexical && preloadedBundle && !preloadedBundle.error ? preloadedBundle : null,
        commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval: mode,
      });
      if (index >= 0) mapTimes.push(performance.now() - start);
      start = performance.now();
      await assembleBrief({
        root: next, task: prompt, budget: 2048, build: false, federate: false,
        retrieval: mode, nash: true, scopeSpans: true,
      });
      if (index >= 0) briefTimes.push(performance.now() - start);
    }
    rows.push({
      count,
      command: `map-${mode}`,
      baseline: rows.find(({ command }) => command === baseMapCmd).candidate ?? rows.find(({ command }) => command === baseMapCmd).baseline,
      candidate: summarizeLatency(mapTimes),
    });
    rows.push({
      count,
      command: `brief-${mode}`,
      baseline: rows.find(({ command }) => command === baseBriefCmd).candidate ?? rows.find(({ command }) => command === baseBriefCmd).baseline,
      candidate: summarizeLatency(briefTimes),
    });
  };
  if (v3 || v4) {
    process.stderr.write(`qualify ${count} files map-v3 / brief-v3\n`);
    const v3Map = [];
    const v3Brief = [];
    for (let index = -1; index < latencySamples; index += 1) {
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
  if (v4) await timeMode('v4', BM25F_FIELDS, 'map-v3', 'brief-v3');
  if (suite === 'v5') await timeMode('v5', BM25F_FIELDS, 'map-v3', 'brief-v3');

  const graph = await loadLiveGraph(next, { fielded: true, nativeLexical: true, binding: true, cochange: true });
  const phaseSamples = { ftsMs: [], entityMs: [], graphMs: [], couplingMs: [], packMs: [] };
  for (let index = 0; index < latencySamples; index += 1) {
    const phases = await measureMapPhases({ root: next, graph, task: prompt });
    for (const [name, samples] of Object.entries(phaseSamples)) samples.push(phases[name]);
  }
  rows.find(({ command }) => command === 'map').candidate.phases = Object.fromEntries(
    Object.entries(phaseSamples).map(([name, samples]) => [name, summarizeLatency(samples)]));
  return [...rows, await hookEvaluation(count, paired ? prior : null, next, baseline.deliverPrompt, prompt, { suite, latencySamples })];
}
