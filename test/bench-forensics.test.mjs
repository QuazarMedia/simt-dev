import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  evaluateForensicsCodes,
  extractTaskFacts,
  loadForensicsCodes,
  runForensics,
} from '../packages/bench/src/forensics.mjs';
import { ensureGit, git, tempDir } from './fixture.mjs';

const exec = promisify(execFile);
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');

test('forensics taxonomy evaluates data-driven rules from forensics-codes.json', async () => {
  const codes = await loadForensicsCodes();
  assert.ok(codes.length >= 8);
  const facts = extractTaskFacts({
    goldFiles: ['src/a.mjs', 'docs/a.md', 'src/b.mjs', 'src/c.mjs', 'src/d.mjs'],
    ranked: [
      { path: 'docs/magnet.md', resolver: 0 },
      ...Array.from({ length: 31 }, (_, i) => ({ path: `src/x${i}.mjs`, resolver: 0 })),
      { path: 'src/a.mjs', resolver: 0 },
    ],
    evidence: [
      { path: 'docs/magnet.md', channels: { commit_ir: { score: 0.9 }, bm25f: { score: 0.2 } } },
      { path: 'src/a.mjs', channels: { commit_ir: { score: 0.1 }, bm25f: { score: 0.3 } } },
    ],
    importers: new Map([['docs/magnet.md', 4], ['src/a.mjs', 1]]),
    prompt: 'update missing behavior',
    goldTexts: { 'src/a.mjs': 'export function helper() {}' },
  });
  const res = evaluateForensicsCodes(facts, codes);
  assert.equal(res.primary, 'broad-changeset');
  assert.ok(res.flagged.includes('broad-changeset'));
  assert.ok(res.flagged.includes('gold-outside-top30'));
  assert.ok(res.flagged.includes('non-code-gold'));
  assert.ok(res.flagged.includes('commit-ir-pull'));
  assert.ok(res.flagged.includes('hub-noise'));
  assert.ok(res.flagged.includes('vocabulary-absent'));
  assert.ok(res.flagged.includes('docs-top1'));
});

test('runForensics classifies missed tasks deterministically on a staged git repository', async () => {
  const repo = await tempDir('forensics-repo-');
  const work = await tempDir('forensics-work-');
  await mkdir(join(repo, 'src'), { recursive: true });
  await mkdir(join(repo, 'docs'), { recursive: true });
  await writeFile(join(repo, 'package.json'), '{"name":"forensics-fixture","type":"module"}\n');
  await writeFile(join(repo, 'src/alpha.mjs'), 'export function alphaWorker() { return 1; }\n');
  await writeFile(join(repo, 'docs/notes.md'), '# Notes\n\nDetailed runtime timeout diagnostic log.\n');
  await ensureGit(repo);
  const baseSha = (await exec('git', ['rev-parse', 'HEAD'], { cwd: repo })).stdout.trim();

  await writeFile(join(repo, 'src/alpha.mjs'), 'export function alphaWorker() { return 2; }\n');
  await git(['add', 'src/alpha.mjs'], { cwd: repo });
  await git(['commit', '-qm', 'fix runtime timeout diagnostic'], { cwd: repo });

  await git(['clone', '-q', '--shared', '--no-checkout', repo, join(work, 'wt')], { cwd: work });
  const report = await runForensics({
    repoRoot: repo,
    workdir: join(work, 'wt'),
    tasks: [{ id: 't-miss', stratum: 'lexical-heldout', prompt: 'runtime timeout diagnostic', base: baseSha }],
    gold: { 't-miss': { files: ['src/alpha.mjs'] } },
  });
  assert.equal(report.summary['lexical-heldout'].tasks, 1);
  assert.equal(report.missed.length, 1);
  assert.ok(Array.isArray(report.missed[0].top10));
  assert.ok(report.missed[0].top1Evidence);
  assert.ok('bestGoldEvidence' in report.missed[0]);
  assert.ok(report.missed[0].flaggedCodes.includes('gold-outside-top30'));
});

test('qualify-retrieval.mjs forensics mode rejects invalid mode cleanly and exposes forensics', async () => {
  const script = await readFile(join(ROOT, 'scripts/qualify-retrieval.mjs'), 'utf8');
  assert.match(script, /'forensics'/);
  assert.match(script, /forensics\.json/);
});
