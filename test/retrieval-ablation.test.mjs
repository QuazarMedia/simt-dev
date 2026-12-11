import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { runRetrievalAblation } from '../packages/bench/src/ablate.mjs';
import { git, gitText } from '../src/sys/git.mjs';
import { formatV4Manifest, loadV4Corpus } from '../packages/bench/src/multitask-corpus.mjs';
import { RETRIEVAL_ARMS, retrievalArmFeatures } from '../packages/bench/src/retrieval-ablation.mjs';
import { ensureGit, simt, tempDir } from './fixture.mjs';

function syntheticFixture() {
  const tasks = [];
  const gold = {};
  const files = {};
  for (let i = 0; i < 30; i += 1) {
    const id = `lexical-${i}`;
    const relevant = `src/route-${i}.ts`;
    tasks.push({ id, stratum: 'lexical', prompt: `Update route ${i}` });
    gold[id] = { files: [relevant] };
    files[relevant] = 'export const route = 1;\n';
  }
  return { tasks, gold, files };
}

const canonicalOrder = (files) => Object.keys(files).sort();

test('runs paired bootstrap comparisons with actual arm feature toggles and stable receipts', async () => {
  const fixture = syntheticFixture();
  const featuresPerArm = new Map();
  const evaluate = ({ arm, features, task, files }) => {
    assert.equal(Object.hasOwn(task, 'gold'), false);
    featuresPerArm.set(arm, features);
    const route = canonicalOrder(files).find((path) => path === `src/route-${task.id.slice(8)}.ts`);
    const examples = ['other.ts', route];
    if (features.includes('bm25f-ident')) {
      // Mixed deltas exercise non-degenerate seeded resampling.
      return { ranking: Number(task.id.slice(8)) < 24 ? examples.reverse() : examples };
    }
    return { ranking: examples };
  };
  const tasks = fixture.tasks.map((task) => ({ ...task, gold: fixture.gold[task.id] }));
  const options = { ...fixture, tasks, evaluate };
  const first = await runRetrievalAblation(options);
  const repeat = await runRetrievalAblation({ ...options, tasks: [...options.tasks].reverse() });
  assert.equal(JSON.stringify(first), JSON.stringify(repeat));
  assert.deepEqual(first.arms.map((arm) => arm.name), RETRIEVAL_ARMS);
  assert.deepEqual(featuresPerArm.get('baseline-v1'), []);
  assert.deepEqual(featuresPerArm.get('+cochange'), ['cochange']);
  assert.equal(featuresPerArm.get('full-v2').length, 8);
  assert.deepEqual(featuresPerArm.get('+governance'), ['governance']);
  assert.equal(first.samples, 1000);
  const bm25f = first.arms.find(({ name }) => name === '+bm25f-ident');
  const mrr = bm25f.comparisons.find(({ metric }) => metric === 'reciprocalRank');
  assert.equal(mrr.paired, 30);
  assert.equal(mrr.favorableDelta, 0.4);
  assert.ok(mrr.ci95[0] > 0 && mrr.ci95[0] < mrr.favorableDelta && mrr.ci95[1] > mrr.favorableDelta);
  assert.equal(mrr.verdict, 'improved');
  assert.equal(bm25f.comparisons.find(({ metric }) => metric === 'recallAt10').verdict, 'inconclusive');
});

test('rejects order-dependent and repeated-run output changes', async () => {
  const fixture = syntheticFixture();
  await assert.rejects(runRetrievalAblation({
    ...fixture,
    evaluate: ({ files }) => ({ ranking: Object.keys(files) }),
    selected: ['baseline-v1'],
  }), /non-deterministic retrieval: baseline-v1/);
  let calls = 0;
  await assert.rejects(runRetrievalAblation({
    ...fixture,
    evaluate: () => ({ ranking: [String(calls++)] }),
    selected: ['baseline-v1'],
  }), /non-deterministic retrieval: baseline-v1/);
});

test('marks missing pairs and does not promote inconclusive or absent arms', async () => {
  const fixture = syntheticFixture();
  const result = await runRetrievalAblation({
    ...fixture,
    selected: ['+cochange', '+symbol-bind'],
    evaluate: ({ arm, task }) => {
      if (arm === '+symbol-bind' || (arm === '+cochange' && task.id === 'lexical-0')) return null;
      return { ranking: ['irrelevant.ts'] };
    },
  });
  assert.equal(result.arms.find(({ name }) => name === '+cochange').comparisons[0].verdict, 'incomplete');
  const absent = result.arms.find(({ name }) => name === '+symbol-bind');
  assert.equal(absent.missing, 30);
  assert.deepEqual(absent.comparisons, []);
});

test('grades packet, impact and governance observations in their respective strata', async () => {
  const cases = [
    { id: 'split', stratum: 'composite' },
    { id: 'trace', stratum: 'impact-governance' },
  ];
  const packet = { text: 'FILES\n  target', files: ['target'], facets: { FILES: ['target'] } };
  const result = await runRetrievalAblation({
    tasks: cases,
    gold: {
      split: { subtasks: [{ files: ['target'], facets: { FILES: ['target'] } }] },
      trace: { impact: { dependents: ['caller'], hubOnly: ['hub'] }, governance: ['ADR-001'] },
    },
    selected: ['+symbol-bind'],
    evaluate({ task, features, budgets }) {
      return task.id === 'split'
        ? { packets: Object.fromEntries(budgets.map((budget) => [budget, packet])) }
        : { impact: features.includes('symbol-bind') ? ['caller'] : ['caller', 'hub'], governance: ['ADR-001'] };
    },
  });
  const [baseline, candidate] = result.arms;
  assert.equal(baseline.summary[0].metrics['facetCompleteness@2048'].value, 1);
  assert.equal(baseline.summary[1].metrics.governanceRecall.value, 1);
  const noise = candidate.comparisons.find(({ metric }) => metric === 'hubNoiseRatio');
  assert.equal(noise.favorableDelta, 0.5);
  assert.equal(noise.lowerIsBetter, true);
  assert.equal(noise.verdict, 'insufficient-tasks');
});

test('bench ablate replays a synthetic corpus offline within five seconds', async () => {
  const cwd = await tempDir('retrieval-replay-');
  const fixture = syntheticFixture();
  const observations = Object.fromEntries(
    ['baseline-v1', '+bm25f-ident'].map((arm) => [arm, Object.fromEntries(fixture.tasks.map((task) => [
      task.id, { ranking: [fixture.gold[task.id].files[0]] },
    ]))]),
  );
  const input = join(cwd, 'observations.json');
  await writeFile(input, JSON.stringify({ ...fixture, observations }));
  const args = ['bench', 'ablate', '--input', input, '--arm', '+bm25f-ident', '--json'];
  const env = { SIMT_DEV_WORKSPACE: 'off', LC_ALL: 'C' };
  const left = await simt(args, { cwd, env, timeout: 5000 });
  const right = await simt(args, { cwd, env: { ...env, LC_ALL: 'en_US.UTF-8' }, timeout: 5000 });
  assert.equal(left.code, 0, left.stderr || left.stdout);
  assert.equal(right.code, 0, right.stderr || right.stdout);
  assert.equal(left.stdout, right.stdout);
  const payload = JSON.parse(left.stdout);
  assert.equal(payload.mode, 'retrieval-replay');
  assert.equal(payload.tasks, 30);
  assert.deepEqual(payload.arms.map(({ name }) => name), ['baseline-v1', '+bm25f-ident']);
  assert.equal(payload.arms[1].comparisons[0].verdict, 'inconclusive');
});

test('dense full-stack arms add exactly one feature', () => {
  for (const [suite, mode] of [['v4', 'v4'], ['v5', 'v4'], ['v5', 'v5']]) {
    const arm = `full-${mode}`;
    assert.deepEqual(retrievalArmFeatures(suite, `${arm}+dense`),
      [...retrievalArmFeatures(suite, arm), 'dense-calibrated']);
  }
});

// A two-file repository and the frozen v4 panel pinned to its HEAD, narrowed to one lexical and one
// composite task.
async function frozenPanel() {
  const repo = await tempDir('qualify-frozen-repo-');
  const output = await tempDir('qualify-frozen-output-');
  const manifest = join(output, 'frozen.json');
  const idFile = join(output, 'ids.json');
  await writeFile(join(repo, 'invoice.mjs'), 'export function reconcileInvoice() { return "customer payment"; }');
  await writeFile(join(repo, 'session.mjs'), 'export function refreshSession() { return "expired account access"; }');
  await writeFile(join(repo, 'simt.json'), '{"id":"fixture","local":{"chat":{"model":"unchanged"}}}');
  await ensureGit(repo);
  const base = await gitText(repo, ['rev-parse', 'HEAD']);
  const frozen = await loadV4Corpus();
  const selected = ['lexical-heldout', 'real-composite'].map((stratum) => frozen.tasks.find((task) => task.stratum === stratum));
  selected[0].prompt = 'reconcile an invoice after a customer payment';
  selected[1].prompt = 'Fix customer payment reconciliation and update expired account session handling';
  for (const task of frozen.tasks) task.base = base;
  await writeFile(manifest, formatV4Manifest({ ...frozen, baseline: base, trainingCutSha: base }));
  await writeFile(idFile, JSON.stringify(selected.map(({ id }) => id)));
  return { repo, output, manifest, idFile, base, selected };
}

test('qualification replays pinned historical tasks with independent sparse and dense caches', async () => {
  const { repo, output, manifest, idFile, base, selected } = await frozenPanel();
  // HEAD moves after the panel is frozen. The evaluator must still check out the named base.
  await git(repo, ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'Advance HEAD']);
  const checkout = fileURLToPath(new URL('../', import.meta.url));
  const execute = promisify(execFile);
  async function qualify(name, arms, cache) {
    const dir = join(output, name);
    await execute(process.execPath, [
      join(checkout, 'scripts/qualify-retrieval.mjs'), checkout, dir, 'quality', '--suite', 'v5',
      '--corpus-repo', repo, '--corpus-manifest', manifest, '--arms', arms, '--task-ids-file', idFile,
    ], { cwd: checkout, env: { ...process.env, SIMT_CACHE_DIR: join(output, cache) } });
    assert.equal(JSON.parse(await readFile(join(dir, 'corpus-manifest.json'), 'utf8')).baseline, base);
    return JSON.parse(await readFile(join(dir, 'quality.json'), 'utf8'));
  }
  const sparse = await qualify('sparse', 'full-v4,full-v5', 'mixed-cache');
  const arms = 'full-v4,full-v4+dense,full-v5,full-v5+dense';
  const warm = await qualify('warm', arms, 'mixed-cache');
  const cold = await qualify('cold', arms, 'empty-cache');
  assert.deepEqual(warm.arms, cold.arms);
  for (const arm of sparse.arms) assert.deepEqual(warm.arms.find(({ name }) => name === arm.name), arm);
  for (const name of ['full-v4+dense', 'full-v5+dense']) {
    const arm = warm.arms.find((row) => row.name === name);
    assert.equal(arm.missing, 0);
    for (const { id, stratum } of selected) {
      const receipt = arm.denseByTask[id];
      assert.equal(receipt.status, 'measured', stratum);
      assert.equal(receipt.nonzero, receipt.eligible, stratum);
      assert.ok(receipt.attempted > 0, stratum);
      assert.equal(receipt.succeeded, receipt.attempted, stratum);
      assert.ok(receipt.hits > 0, stratum);
      // Two hits are always exactly two scan sigmas apart, which dev:ADR-304 weighs at zero; a
      // query dense was not gated out of must reach fusion.
      if (receipt.gated < receipt.attempted) assert.ok(receipt.candidates > 0 && receipt.contributions.length > 0, stratum);
    }
  }
  const workerManifest = JSON.parse(await readFile(join(output, 'warm', 'history-candidate', 'simt.json'), 'utf8'));
  assert.equal(workerManifest.id, 'fixture');
  assert.equal(workerManifest.local.chat.model, 'unchanged');
  assert.equal(workerManifest.local.embed.mode, 'builtin');
});

test('RV38: a shard worker leaves other cache keys alone', async () => {
  const { repo, output, manifest, idFile } = await frozenPanel();
  const cache = join(output, 'cache');
  const others = ['a', 'b', 'c'].map((digit) => join(cache, digit.repeat(64)));
  await Promise.all(others.map((dir) => mkdir(dir, { recursive: true })));
  const checkout = fileURLToPath(new URL('../', import.meta.url));
  await promisify(execFile)(process.execPath, [
    join(checkout, 'scripts/qualify-retrieval.mjs'), checkout, join(output, 'worker'), 'quality', '--suite', 'v5',
    '--corpus-repo', repo, '--corpus-manifest', manifest, '--arms', 'full-v4', '--task-ids-file', idFile,
    '--observations-out', join(output, 'observations.json'),
  ], { cwd: checkout, env: { ...process.env, SIMT_CACHE_DIR: cache } });
  for (const dir of others) assert.ok(existsSync(dir), `${dir} was pruned by a worker`);
});

