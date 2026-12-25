import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';

import {
  CHAMPION, RANKING_STRATA, REFIT_EVERY, WARMUP_COMMITS, chooseThreshold, fitSwapGate, historySupport,
  mergeRankings, prepareTask, receiptCommits, replayGuarded, swapInputs, walkForward,
} from '../packages/bench/src/guarded-replay.mjs';
import { gradeRanking } from '../packages/bench/src/retrieval-metrics.mjs';
import { createRng } from '../src/measure/stats.mjs';
import { readReceipt } from '../scripts/qualify-receipt.mjs';
import { tempDir } from './fixture.mjs';

const exec = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../scripts/replay-guarded.mjs', import.meta.url));
const EVIDENCE = new URL('../docs/research/evidence/review-0006-rv26/', import.meta.url);

const rrOf = (list, gold) => gradeRanking(list, gold).reciprocalRank;
const pool = Array.from({ length: 60 }, (_, i) => `src/f${i}.mjs`);

function draw(rng, count, from = pool) {
  const rest = [...from];
  return Array.from({ length: count }, () => rest.splice(Math.floor(rng() * rest.length), 1)[0]);
}

test('a merge without a swap never loses 0.25 or more, at any champion rank of the correct file', () => {
  const rng = createRng(1);
  for (let trial = 0; trial < 300; trial += 1) {
    const champion = draw(rng, 20);
    const challenger = draw(rng, 20);
    const merged = mergeRankings(champion, challenger);
    assert.equal(new Set(merged).size, merged.length);
    assert.deepEqual([...merged].sort(), [...new Set([...champion, ...challenger])].sort());
    for (let rank = 0; rank < champion.length; rank += 1) {
      // Further correct files below the first can only raise the merged score.
      const gold = [champion[rank], ...draw(rng, trial % 3, champion.slice(rank + 1))];
      assert.ok(rrOf(champion, gold) - rrOf(merged, gold) < 0.25 - 1e-9, `rank ${rank + 1}, trial ${trial}`);
    }
    const unlisted = draw(rng, 1, pool.filter((file) => !champion.includes(file)));
    assert.ok(rrOf(merged, unlisted) >= 0);
  }
});

test('each row of the limits table holds against the least favourable challenger', () => {
  const champion = ['a', 'b', 'c', 'd'];
  const challenger = [...Array.from({ length: 15 }, (_, i) => `x${i}`), 'd', 'c', 'b', 'a'];
  const rank = (list, file) => list.indexOf(file) + 1;
  const plain = mergeRankings(champion, challenger);
  assert.deepEqual([rank(plain, 'a'), rank(plain, 'b'), rank(plain, 'c')], [1, 3, 11]);
  assert.equal(rank(plain, 'd'), 19);
  const swapped = mergeRankings(champion, challenger, { swap: true });
  assert.deepEqual([rank(swapped, 'x0'), rank(swapped, 'a'), rank(swapped, 'b'), rank(swapped, 'c')], [1, 2, 3, 11]);
  assert.deepEqual(mergeRankings(champion, ['a', 'b', 'c', 'd']), champion);
  assert.deepEqual(mergeRankings(champion, []), champion);
});

test('history support and the seven gate inputs read the stored lists', () => {
  assert.equal(historySupport({ bm25f: 1, commit_ir: 2, hyper_walk: 1 }), 0.75);
  assert.equal(historySupport(null), 0);
  const champion = [['src/a.mjs', 2, { bm25f: 2 }], ['docs/b.md', 1, { commit_ir: 1 }]];
  const challenger = [['docs/b.md', 4, { commit_ir: 3, bm25f: 1 }], ['src/c.mjs', 3, null]];
  assert.deepEqual(swapInputs(champion, challenger), [0, 0.75, 4, 1, 1, 0, 0.5]);
});

test('the gate needs twelve swaps that change RR, and learns which input helps', () => {
  const swaps = Array.from({ length: 12 }, (_, i) => ({ x: [i % 2], delta: i % 2 ? 0.5 : -0.5 }));
  assert.equal(fitSwapGate([...swaps.slice(1), { x: [1], delta: 0 }]), null);
  const [, slope] = fitSwapGate(swaps);
  assert.ok(slope > 0);
});

const rows = (...entries) => entries.map(([p, delta, severe, commit]) => ({ p, delta, severe, commit }));

test('the threshold keeps the training budget, stays above even odds and prefers no swap on a tie', () => {
  const severe = (count) => Array.from({ length: count }, (_, i) => [0.9 - i / 100, 1, true, i]);
  // 3 of 200 commits is exactly 1.5%; a fourth is over it, however much it would gain.
  assert.equal(chooseThreshold(rows(...severe(3)), 200), 0.5);
  assert.equal(chooseThreshold(rows(...severe(3), [0.7, 9, true, 3]), 200), 0.7);
  assert.equal(chooseThreshold(rows(...severe(3)), 199), 0.88);
  assert.equal(chooseThreshold(rows(...severe(3)), 200, [7]), 0.88);
  assert.equal(chooseThreshold(rows([0.9, 1, false, 0], [0.5, 9, false, 1]), 100), 0.5);
  assert.equal(chooseThreshold(rows([0.9, -1, false, 0]), 100), 1);
  assert.equal(chooseThreshold(rows([0.9, 1, false, 0], [0.8, 0, false, 1]), 100), 0.8);
  assert.equal(chooseThreshold([], 100), 1);
});

const entry = (rr, paths, channels) => ({ rr, top: paths.map((path, i) => [path, (paths.length - i) / paths.length, channels?.[i] ?? { bm25f: 1 }]) });

/** Commits whose challenger proposes a document, right when its history support says so. */
function commits(count, seed = 3) {
  const rng = createRng(seed);
  return Array.from({ length: count }, (_, c) => {
    const helps = rng() < 0.7;
    const gold = [helps ? 'docs/a.md' : 'src/b.mjs'];
    const channels = [helps ? { commit_ir: 1 } : { bm25f: 1 }];
    return {
      sha: String(c).padStart(40, '0'),
      tasks: RANKING_STRATA.map((stratum) => ({
        sha: String(c).padStart(40, '0'),
        stratum,
        gold,
        arms: {
          [CHAMPION]: entry(rrOf(['src/b.mjs', 'docs/a.md'], gold), ['src/b.mjs', 'docs/a.md']),
          challenger: entry(rrOf(['docs/a.md', 'src/b.mjs'], gold), ['docs/a.md', 'src/b.mjs'], channels),
          'full-v5': entry(rrOf(['src/b.mjs', 'docs/a.md'], gold), ['src/b.mjs', 'docs/a.md']),
        },
      })),
    };
  });
}

const prepared = (list) => list.map(({ tasks }) => tasks.map((task) => prepareTask(task, 'challenger')));

test('walk-forward scores only later commits, and no decision reads a later one', () => {
  const all = prepared(commits(180));
  const scored = walkForward(all);
  assert.equal(scored.length, 180 - WARMUP_COMMITS);
  assert.ok(scored.flat().some(({ swap }) => swap));
  const changed = [...all.slice(0, WARMUP_COMMITS + REFIT_EVERY), ...prepared(commits(60, 9))];
  const decisions = (result) => result.slice(0, REFIT_EVERY).flat().map(({ swap }) => swap);
  assert.deepEqual(decisions(walkForward(changed)), decisions(scored));
  assert.deepEqual(decisions(walkForward(all.slice(0, WARMUP_COMMITS + REFIT_EVERY))), decisions(scored));
});

test('the report repeats byte for byte and applies the three go conditions', () => {
  const options = { challengers: ['challenger'], shipped: ['full-v5'] };
  const run = () => replayGuarded([{ name: 'one', commits: commits(200) }], options);
  const report = run();
  assert.equal(JSON.stringify(run()), JSON.stringify(report));
  assert.equal(report.pooled.scored, 100);
  assert.equal(report.conditions.challenger.aboveRival, true);
  assert.equal(report.pooled.challengers.challenger.unswappedSevereCommits, 0);
  assert.equal(report.verdict, report.conditions.challenger.go ? 'go' : 'stop');
  assert.throws(() => replayGuarded([], { challengers: [], shipped: ['full-v4'] }), /full-v5/);
});

test('verdict reads a receipt with an order file', async () => {
  const dir = await tempDir('guarded-replay-');
  const list = commits(130);
  const tasks = Object.fromEntries(list.flatMap(({ tasks: rowsOf }) => rowsOf)
    .map((task, i) => [`t${i}`, { sha: task.sha, stratum: task.stratum, arms: task.arms }]));
  await writeFile(join(dir, 'order.json'), JSON.stringify(list.map(({ sha, tasks: [task] }) => ({ sha, files: task.gold }))));
  await writeFile(join(dir, 'receipt.json.gz'), gzipSync(JSON.stringify({ tasks })));
  const argv = [
    SCRIPT, 'verdict', '--run', `one=${join(dir, 'order.json')}=${join(dir, 'receipt.json.gz')}`,
    '--challenger', 'challenger', '--shipped', 'full-v5',
  ];
  const { stdout } = await exec(process.execPath, argv);
  assert.equal(JSON.parse(stdout).repositories.one.scored, 30);
  assert.equal((await exec(process.execPath, argv)).stdout, stdout);
});

// The receipt records no commit order and the checkout cannot supply it, so only the facts that hold
// in any order are pinned here.
test('the archived receipt agrees with the replay wherever order does not matter', async () => {
  const receipt = await readReceipt(fileURLToPath(new URL('receipt-simt-social.json.gz', EVIDENCE)));
  const panel = JSON.parse(gunzipSync(await readFile(new URL('panel-simt-social.json.gz', EVIDENCE))));
  const gold = new Map(panel.tasks.filter((task) => task.gold.files).map((task) => [task.sha, task.gold.files]));
  const list = receiptCommits(receipt, [...gold].map(([sha, files]) => ({ sha, files })));
  assert.equal(list.length, 425);

  for (const task of list.flatMap(({ tasks }) => tasks)) {
    for (const arm of [CHAMPION, 'full-v4', 'full-v5']) {
      const recomputed = rrOf(task.arms[arm].top.map(([path]) => path), task.gold);
      if (recomputed > 0) assert.ok(Math.abs(recomputed - task.arms[arm].rr) < 1e-6);
    }
    const { reference, plain } = prepareTask(task, 'full-v4');
    assert.ok(reference - plain < 0.25 - 1e-6);
  }
  const severe = (arm) => list.filter(({ tasks }) => tasks.some(({ arms }) => arms[CHAMPION].rr - arms[arm].rr >= 0.25 - 1e-6)).length;
  assert.deepEqual([severe('full-v5'), severe('full-v4')], [44, 53]);
});
