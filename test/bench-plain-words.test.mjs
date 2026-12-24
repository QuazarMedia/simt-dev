import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { loadV4Corpus, mineCommitStrata, validateV4Corpus } from '../packages/bench/src/multitask-corpus.mjs';
import { listUntangledCommits } from '../packages/bench/src/mine.mjs';
import {
  buildPlainWordsPanel, exportWriterInput, rejectPlainPrompt, sharedCommits,
} from '../packages/bench/src/plain-words.mjs';
import { decidePlainWords, evaluatePlainWordsBar, runRetrievalAblation } from '../packages/bench/src/retrieval-ablation.mjs';
import { RANKINGS_FILE, readReceipt, writeRankings } from '../scripts/qualify-receipt.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

const exec = promisify(execFile);
const SCRIPT = fileURLToPath(new URL('../scripts/plain-words.mjs', import.meta.url));
const SOURCE = 'src/session-store.mjs';

let root;
let commits;
before(async () => {
  root = await tempDir('plain-words-');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, SOURCE), 'export function rotateToken() {}\n');
  await writeFile(join(root, 'src', 'map.mjs'), 'export function store() {}\n');
  await ensureGit(root);
  for (const [file, subject] of [[SOURCE, 'fix(auth): renew expired login cookie'], ['src/map.mjs', 'fix(map): keep entries sorted']]) {
    await writeFile(join(root, file), `${await readFile(join(root, file), 'utf8')}// changed\n`);
    await git(['add', '--', 'src'], { cwd: root });
    await git(['commit', '-qm', subject, '-m', 'People were signed out early while still browsing the site.'], { cwd: root });
  }
  commits = (await listUntangledCommits(root, { firstParent: true })).commits;
});

const PROMPTS = ['Visitors report the list order looks random', 'Stop throwing people out of their account while they browse'];
const rewordings = () => commits.map(({ sha }, index) => ({ sha, prompt: PROMPTS[index] }));

test('rejects one rewording per rule and accepts plain words', () => {
  const commit = { subject: 'fix(auth): renew expired login cookie', files: [SOURCE, 'src/map.mjs'] };
  const texts = { [SOURCE]: 'export function rotateToken() {}\n', 'src/map.mjs': 'export function store() {}\n' };
  const reason = (prompt) => rejectPlainPrompt(prompt, commit, texts)?.reason;
  assert.equal(reason('Look at src/session-store.mjs please'), 'gold-path');
  assert.equal(reason('Something in map.mjs is off'), 'gold-file-name');
  assert.equal(reason('The SessionStore forgets people'), 'gold-file-name');
  assert.equal(reason('Calling rotate_token fails for some'), 'gold-identifier');
  assert.equal(reason('The expired cookie bothers visitors'), 'subject-overlap');
  assert.equal(reason('of the and'), 'empty-prompt');
  assert.equal(reason('Show me a map of every store where visitors get signed out'), undefined);
});

test('the writer input holds commit messages and no paths', async () => {
  const rows = await exportWriterInput(root);
  assert.deepEqual(rows.map((row) => Object.keys(row)), [['sha', 'subject', 'body'], ['sha', 'subject', 'body']]);
  assert.ok(!JSON.stringify(rows).includes('src/'));
  assert.deepEqual(await exportWriterInput(root, { limit: 1, exclude: [[rows[0].sha]] }), [rows[1]]);
});

test('builds a small panel whose mined strata are the ones the v4 miner writes', async () => {
  const manifest = await buildPlainWordsPanel(root, rewordings());
  const plain = manifest.tasks.filter((task) => task.stratum === 'plain-words');
  assert.deepEqual(plain.map((task) => task.id).sort(), commits.map(({ sha }) => `plain-${sha}`).sort());
  for (const task of plain) {
    const commit = commits.find(({ sha }) => sha === task.sha);
    assert.equal(task.base, commit.base);
    assert.deepEqual(manifest.gold[task.id], { files: commit.files });
  }
  const mined = await mineCommitStrata(root, commits);
  assert.deepEqual(
    manifest.tasks.filter((task) => task.stratum !== 'plain-words').map(({ id }) => id).sort(),
    mined.tasks.map(({ id }) => id).sort(),
  );
  assert.equal(validateV4Corpus(manifest)['lexical-heldout'], 2);
  assert.throws(() => validateV4Corpus({ ...manifest, tasks: mined.tasks, gold: mined.gold }), /lexical-heldout undersized/);
});

test('a build fails on a rejected or ineligible rewording', async () => {
  const [first] = rewordings();
  const missing = 'f'.repeat(40);
  await assert.rejects(
    buildPlainWordsPanel(root, [{ sha: first.sha, prompt: 'Edit map.mjs' }, { sha: missing, prompt: 'anything else' }]),
    (error) => assert.deepEqual(error.rejected.map(({ reason }) => reason), ['ineligible-commit', 'gold-file-name']) ?? true,
  );
});

test('panels that share a commit are reported and an excluded commit stops the build', async () => {
  const [first, second] = rewordings();
  const left = await buildPlainWordsPanel(root, [first]);
  const right = await buildPlainWordsPanel(root, [second], { exclude: [left] });
  assert.deepEqual(sharedCommits(left, right), []);
  assert.deepEqual(sharedCommits(left, [first.sha]), [first.sha]);
  await assert.rejects(buildPlainWordsPanel(root, [first, second], { exclude: [left] }), /share 1 excluded commit/);
  assert.throws(() => sharedCommits([first.sha.slice(0, 8)], left), /not a full commit sha/);
});

test('the script writes a manifest the qualification loader reads', async () => {
  const dir = await tempDir('plain-words-cli-');
  const prompts = join(dir, 'prompts.json');
  const out = join(dir, 'panel.json');
  await writeFile(prompts, JSON.stringify(rewordings()));
  await exec(process.execPath, [SCRIPT, 'build', '--repo', root, '--prompts', prompts, '--out', out]);
  const corpus = await loadV4Corpus({ corpusRepo: root, manifestUrl: out, strata: ['plain-words'] });
  assert.equal(corpus.tasks.length, 2);
});

test('the dev:ADR-318 bar needs the gain, its lower bound and the other strata', async () => {
  const tasks = [];
  const gold = {};
  for (let index = 0; index < 40; index += 1) {
    for (const stratum of ['plain-words', 'lexical-heldout']) {
      const id = `${stratum}-${index}`;
      tasks.push({ id, stratum, prompt: 'p', sha: String(index) });
      gold[id] = { files: ['a'] };
    }
  }
  const run = (heldout) => runRetrievalAblation({
    tasks, gold, suite: 'v4', selected: ['full-v4'], samples: 200,
    evaluate: ({ task, arm }) => {
      const better = arm === 'full-v4';
      if (task.stratum === 'plain-words') return { ranking: better ? ['a'] : ['b', 'a'] };
      return { ranking: better ? heldout : ['a'] };
    },
  });
  assert.equal(evaluatePlainWordsBar(await run(['a']), 'full-v4').cleared, true);
  const worse = evaluatePlainWordsBar(await run(['b', 'a']), 'full-v4');
  assert.deepEqual(
    worse.gates.filter(({ verdict }) => verdict !== 'pass').map(({ gate }) => gate),
    ['non-inferior lexical-heldout', 'severe-loss commits <= 3%'],
  );
});

test('the decision pools runs, needs every control beaten, and leaves a split to the owner', async () => {
  const arms = {
    candidate: 'full-v3+commit-dense+dense', loose: 'full-v3+commit-keywords', held: 'full-v3+commit-keywords+keep-lead', shipped: 'full-v3+dense',
  };
  const run = (name, places) => {
    const tasks = Array.from({ length: 30 }, (_, index) => ({ id: `${name}-${index}`, stratum: 'plain-words', prompt: 'p', sha: `${name}${index}` }));
    const at = (place) => [...Array.from({ length: place - 1 }, (_, i) => `other${i}`), 'a'];
    return {
      suite: 'v5',
      tasks,
      gold: Object.fromEntries(tasks.map(({ id }) => [id, { files: ['a'] }])),
      observations: Object.fromEntries(Object.entries(places)
        .map(([arm, place]) => [arm, Object.fromEntries(tasks.map(({ id }) => [id, { ranking: at(place), contributions: {} }]))])),
    };
  };
  const places = (over = {}) => ({ 'full-v3': 4, [arms.shipped]: 3, [arms.loose]: 3, [arms.held]: 3, [arms.candidate]: 2, ...over });
  const decide = (over) => decidePlainWords([run('one', places(over)), run('two', places(over))], {
    suite: 'v5', candidate: arms.candidate, controls: [arms.loose, arms.held], shipped: arms.shipped,
  });
  const go = await decide();
  assert.equal(go.verdict, 'go');
  assert.equal(go.report.tasks, 60);
  assert.equal((await decide({ [arms.loose]: 2 })).verdict, 'owner-decides');
  assert.equal((await decide({ [arms.loose]: 1, [arms.held]: 2 })).verdict, 'no-go');
  assert.equal((await decide({ [arms.shipped]: 1 })).verdict, 'no-go');
  assert.equal((await decide({ [arms.candidate]: 4 })).verdict, 'no-go');
  await assert.rejects(decidePlainWords([run('one', places()), run('one', places())], { suite: 'v5' }), /share a task/);

  const dirs = await Promise.all(['one', 'two'].map(async (name) => {
    const dir = await tempDir(`rankings-${name}-`);
    await writeRankings(dir, run(name, places()));
    return dir;
  }));
  assert.deepEqual((await readReceipt(join(dirs[0], RANKINGS_FILE))).observations['full-v3']['one-0'], { ranking: ['other0', 'other1', 'other2', 'a'] });
  const { stdout } = await exec(process.execPath, [SCRIPT, 'verdict', ...dirs, '--candidate', arms.candidate,
    '--control', arms.loose, '--control', arms.held, '--shipped', arms.shipped], { maxBuffer: 16 * 1024 * 1024 });
  assert.equal(JSON.parse(stdout).verdict, 'go');
});
