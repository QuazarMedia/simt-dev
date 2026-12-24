// The fine-tune export's contract: the temporal split must be provably leak-free, the
// export must be deterministic, and the manifest must say which cutoff produced it.
//
// The split logic is tested as a pure function over synthetic commit records, because the
// leakage claims are about the split's shape, not about git. One end-to-end case runs the
// command against a staged repository to prove the git walk, the cutoff resolution and the
// report agree end to end.

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import {
  FINETUNE_SCHEMA_VERSION,
  buildDataset,
  dedupePairs,
  leakageReport,
  serializeDataset,
  splitByCutoff,
  toPairs,
} from '../src/finetune/dataset.mjs';
import { git, simt, tempDir } from './fixture.mjs';

const sha = (letter) => letter.repeat(40);

const commit = (over) => ({
  sha: sha(over.letter ?? 'a'),
  authorDate: over.authorDate ?? 100,
  subject: over.subject ?? 'change something',
  files: over.files ?? ['src/thing.mjs'],
});

test('toPairs keeps source files, drops test files and subject-less commits', () => {
  const pairs = toPairs([
    commit({ letter: 'a', files: ['src/parser.mjs', 'test/parser.test.mjs'], subject: 'add parser' }),
    commit({ letter: 'b', subject: '   ' }),
    commit({ letter: 'c', files: ['test/only.test.mjs'], subject: 'test only' }),
  ]);
  assert.equal(pairs.length, 1, 'only the source-bearing, subject-bearing commit is a pair');
  assert.deepEqual(pairs[0].positives, ['src/parser.mjs'], 'the test file is not a positive');
  assert.equal(pairs[0].query, 'add parser\n', 'the message as the index embeds it');
});

test('splitByCutoff puts the past in train and the future in eval', () => {
  const pairs = [100, 200, 300, 400, 500].map((d, i) => ({
    query: `q${i}`,
    positives: [`src/f${i}.mjs`],
    sourceCommit: sha(String(i)),
    authorDate: d,
  }));
  const { train, eval: evalSide } = splitByCutoff(pairs, 250);
  assert.deepEqual(train.map((p) => p.authorDate), [100, 200], 'at or before the cutoff trains');
  assert.deepEqual(evalSide.map((p) => p.authorDate), [300, 400, 500], 'after the cutoff evaluates');
});

test('the split is leak-free: no eval source commit in train, no pair crosses the boundary', () => {
  const commits = [
    commit({ letter: 'a', authorDate: 100, subject: 'add parser', files: ['src/parser.mjs'] }),
    commit({ letter: 'b', authorDate: 200, subject: 'fix lexer', files: ['src/lexer.mjs'] }),
    commit({ letter: 'c', authorDate: 300, subject: 'add cache', files: ['src/cache.mjs'] }),
    commit({ letter: 'd', authorDate: 400, subject: 'tweak docs', files: ['docs/guide.md'] }),
  ];
  const { manifest } = buildDataset({ commits, cutoff: { value: '250', kind: 'date', timestamp: 250, source: 'flag' } });
  assert.equal(manifest.leakage.leakFree, true);
  assert.deepEqual(manifest.leakage.evalSourceShasInTrain, []);
  assert.deepEqual(manifest.leakage.duplicatePairsAcrossSplit, []);
});

test('dedupePairs collapses a query+gold pair that straddles the cutoff onto its earliest side', () => {
  // The same task written twice: one copy before the cutoff, one after. Without dedup it
  // would appear on both sides and the evaluation would read a trained pair.
  const pairs = [
    { query: 'same task', positives: ['src/x.mjs'], sourceCommit: sha('y'), authorDate: 300 },
    { query: 'same task', positives: ['src/x.mjs'], sourceCommit: sha('x'), authorDate: 100 },
  ];
  const { pairs: kept, removed } = dedupePairs(pairs);
  assert.equal(removed, 1, 'the duplicate is removed');
  assert.equal(kept.length, 1);
  assert.equal(kept[0].authorDate, 100, 'the earliest representative is kept');

  const { train, eval: evalSide } = splitByCutoff(kept, 200);
  assert.equal(train.length, 1, 'the kept pair is on the past side');
  assert.equal(evalSide.length, 0, 'the future side does not carry the duplicated pair');
});

test('leakageReport is not vacuous: it flags a split that does overlap', () => {
  const shared = { query: 'q', positives: ['src/a.mjs'], sourceCommit: sha('a'), authorDate: 100 };
  const report = leakageReport({
    train: [shared],
    eval: [{ ...shared, authorDate: 300 }],
    cutoffTs: 200,
  });
  assert.equal(report.leakFree, false, 'an overlapping split is reported, not waved through');
  assert.deepEqual(report.evalSourceShasInTrain, [sha('a')]);
  assert.deepEqual(report.duplicatePairsAcrossSplit, [sha('a')]);
});

test('the frozen panel partitions into leaked, clean and unresolved by the cutoff', () => {
  const panel = [
    { id: 't-old', sourceCommit: sha('a'), authorDate: 100 },
    { id: 't-new', sourceCommit: sha('b'), authorDate: 400 },
    { id: 't-unknown', sourceCommit: sha('c'), authorDate: null },
  ];
  const { manifest } = buildDataset({
    commits: [commit({ letter: 'a', authorDate: 100 })],
    cutoff: { value: '250', kind: 'date', timestamp: 250, source: 'flag' },
    panel,
  });
  assert.equal(manifest.leakage.panel.available, true);
  assert.deepEqual(manifest.leakage.panel.leaked, ['t-old'], 'a task mined from the past was trained on');
  assert.deepEqual(manifest.leakage.panel.clean, ['t-new'], 'a task mined from the future was not');
  assert.deepEqual(manifest.leakage.panel.unresolved, ['t-unknown'], 'an unresolvable source is disclosed, not guessed');
});

test('the export is deterministic: two builds serialise byte-identically', () => {
  const commits = [
    commit({ letter: 'a', authorDate: 100, subject: 'add parser', files: ['src/parser.mjs'] }),
    commit({ letter: 'b', authorDate: 300, subject: 'add cache', files: ['src/cache.mjs'] }),
  ];
  const cutoff = { value: '200', kind: 'date', timestamp: 200, source: 'flag' };
  const first = serializeDataset(buildDataset({ commits, cutoff }));
  const second = serializeDataset(buildDataset({ commits, cutoff }));
  assert.equal(first.trainText, second.trainText);
  assert.equal(first.evalText, second.evalText);
  assert.equal(first.manifestText, second.manifestText, 'the manifest carries no timestamp, so it is reproducible');
});

test('the manifest records the cutoff actually used and the counts on each side', () => {
  const commits = [
    commit({ letter: 'a', authorDate: 100, subject: 'add parser', files: ['src/parser.mjs'] }),
    commit({ letter: 'b', authorDate: 200, subject: 'fix lexer', files: ['src/lexer.mjs'] }),
    commit({ letter: 'c', authorDate: 300, subject: 'add cache', files: ['src/cache.mjs'] }),
  ];
  const cutoff = { value: 'abc1234', kind: 'sha', timestamp: 250, source: 'flag' };
  const documents = new Map(commits.map((c) => [`${c.sha}\0${c.files[0]}`, `${c.files[0]}\ntext`]));
  const { manifest } = buildDataset({ commits, cutoff, documents });
  assert.equal(manifest.schemaVersion, FINETUNE_SCHEMA_VERSION);
  assert.equal(manifest.cutoff.value, 'abc1234');
  assert.equal(manifest.cutoff.kind, 'sha');
  assert.equal(manifest.cutoff.timestamp, 250);
  assert.equal(manifest.counts.commits, 3);
  assert.equal(manifest.counts.train, 2);
  assert.equal(manifest.counts.eval, 1);
});

async function stageRepo() {
  const root = await tempDir('simt-finetune-');
  await git(['init', '-q'], { cwd: root });
  const write = async (rel, body, date, subject) => {
    const path = join(root, rel);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
    await git(['add', '-A'], { cwd: root });
    await git(['commit', '-qm', subject], {
      cwd: root,
      env: { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
  };
  // Two commits add the files and neither is mined: the root is excluded by
  // --min-parents=1, and "add module b" adds a file, which the MDT filter does not
  // read as a positive (a commit that only adds paths teaches the model to retrieve
  // something the corpus never held). The three later commits each MODIFY an existing
  // file, so all three are mined.
  await write('src/a.mjs', 'export const a = 1;\n', '2026-01-01T00:00:00+00:00', 'initial modules');
  await write('src/b.mjs', 'export const b = 1;\n', '2026-01-02T00:00:00+00:00', 'add module b');
  await write('src/a.mjs', 'export const a = 2;\n', '2026-02-01T00:00:00+00:00', 'tune module a');
  await write('src/b.mjs', 'export const b = 2;\n', '2026-03-01T00:00:00+00:00', 'tune module b');
  await write('src/a.mjs', 'export const a = 3;\n', '2026-04-01T00:00:00+00:00', 'rework module a');
  return root;
}

test('finetune export runs end to end against a staged repository', async () => {
  const root = await stageRepo();
  const env = { SIMT_DEV_WORKSPACE: 'off' };

  const dry = await simt(['finetune', 'export', '--root', root, '--cutoff', '2026-03-15', '--json'], { cwd: root, env });
  assert.equal(dry.code, 0, dry.stderr);
  const doc = JSON.parse(dry.stdout);
  assert.equal(doc.ok, true);
  assert.equal(doc.cutoff.kind, 'date');
  assert.equal(doc.counts.commits, 3, 'the root commit is excluded, three modifications are mined');
  assert.equal(doc.counts.train, 2, 'February and March train on a mid-March cutoff');
  assert.equal(doc.counts.eval, 1, 'April evaluates');
  assert.equal(doc.leakage.leakFree, true);
  assert.equal(doc.written, false, 'a dry run writes nothing');

  // Determinism at the command level: the same history and cutoff answer identically.
  const again = await simt(['finetune', 'export', '--root', root, '--cutoff', '2026-03-15', '--json'], { cwd: root, env });
  assert.equal(again.stdout, dry.stdout, 'two runs at the same cutoff are byte-identical');

  const outDir = join(root, 'out');
  const applied = await simt(
    ['finetune', 'export', '--root', root, '--cutoff', '2026-03-15', '--out', outDir, '--yes', '--json'],
    { cwd: root, env },
  );
  assert.equal(applied.code, 0, applied.stderr);
  assert.equal(JSON.parse(applied.stdout).written, true);

  const train = await readFile(join(outDir, 'train.jsonl'), 'utf8');
  const evalText = await readFile(join(outDir, 'eval.jsonl'), 'utf8');
  const manifest = JSON.parse(await readFile(join(outDir, 'manifest.json'), 'utf8'));
  assert.equal(train.trim().split('\n').length, 2);
  assert.equal(evalText.trim().split('\n').length, 1);
  assert.equal(manifest.schemaVersion, FINETUNE_SCHEMA_VERSION);
  assert.equal(manifest.leakage.leakFree, true);

  const firstPair = JSON.parse(train.trim().split('\n')[0]);
  assert.ok(Array.isArray(firstPair.positives) && firstPair.positives.length > 0);
  assert.equal(typeof firstPair.query, 'string');
});
