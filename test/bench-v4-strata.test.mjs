import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  V4_MINED_STRATA,
  buildRetrievalCorpus,
  collectGoldIdentifierTokens,
  composeInternalCorpus,
  formatV4Manifest,
  kindFromSubject,
  loadV4Corpus,
  maskGoldIdentifiers,
  mineV4Corpus,
  validateV4Corpus,
} from '../packages/bench/src/multitask-corpus.mjs';
import { languageExts } from '../src/ecosystem/records.mjs';
import { git, gitText } from '../src/sys/git.mjs';
import { tokenizeIdentifiers } from '../src/text/identifiers.mjs';
import { tokenize } from '../src/text/tokens.mjs';
import { tempDir } from './fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const EXT_TO_LANG = new Map();
for (const [lang, exts] of Object.entries(languageExts())) {
  for (const ext of exts) EXT_TO_LANG.set(ext, lang);
}

test('the labeler carries the research, chore and writing kinds beside the six it had', () => {
  assert.equal(kindFromSubject('fix(gates): parallel runner aborts'), 'bugfix');
  assert.equal(kindFromSubject('feat(plan): archive scans for stale references'), 'feature');
  assert.equal(kindFromSubject('docs(plans): sync the tracker section'), 'docs');
  assert.equal(kindFromSubject('refactor(gates): single test runner'), 'refactor');
  assert.equal(kindFromSubject('test(embed): check truncation'), 'tests');
  assert.equal(kindFromSubject('build(deps): bump the parser'), 'config');
  assert.equal(kindFromSubject('chore(plan): record f04'), 'chore');
  assert.equal(kindFromSubject('Investigate how the cache expires entries'), 'research');
  assert.equal(kindFromSubject('Check whether the cache ignores writes'), 'research');
  assert.equal(kindFromSubject('Run the release script'), 'chore');
  assert.equal(kindFromSubject('Clean up the build artifacts'), 'chore');
  assert.equal(kindFromSubject('Write the migration guide for the new API'), 'writing');
  assert.equal(kindFromSubject('Draft the release announcement'), 'writing');
  assert.equal(kindFromSubject('Add a new route'), 'feature');
});

async function isAncestor(repo, ancestor, descendant) {
  try {
    await git(repo, ['merge-base', '--is-ancestor', ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

test('loadV4Corpus validates pinned v4-tasks.json strata counts, masking and temporal separation', async () => {
  const corpus = await loadV4Corpus();
  const counts = validateV4Corpus(corpus, { requireLegacy: true });
  assert.deepEqual(Object.keys(counts), [...V4_MINED_STRATA]);
  assert.equal(counts['lexical-legacy-30'], 30);
  assert.equal(counts['lexical-120'], 120);
  assert.ok(counts['lexical-heldout'] >= 200);
  assert.ok(counts['identifier-masked'] >= 100);
  assert.ok(counts['verbose-body'] >= 100);
  assert.ok(counts['real-composite'] >= 30);

  for (const task of corpus.tasks) {
    if (task.stratum === 'identifier-masked') {
      const goldFiles = corpus.gold[task.id].files;
      const pathTokens = collectGoldIdentifierTokens(goldFiles);
      for (const tok of tokenize(task.prompt)) {
        assert.equal(pathTokens.has(tok), false, `${task.id} leaked path token ${tok}`);
      }
      for (const { token } of tokenizeIdentifiers(task.prompt)) {
        assert.equal(pathTokens.has(token), false, `${task.id} leaked identifier token ${token}`);
      }
      assert.ok(tokenize(task.prompt).length >= 2);
    }
  }

  if (existsSync(join(ROOT, '.git'))) {
    // Verify leakage-freedom on a deterministic sample across heldout, masked, verbose, and composite.
    const sample = [
      ...corpus.tasks.filter((t) => t.stratum === 'lexical-heldout').slice(0, 20),
      ...corpus.tasks.filter((t) => t.stratum === 'identifier-masked').slice(0, 20),
      ...corpus.tasks.filter((t) => t.stratum === 'verbose-body').slice(0, 15),
      ...corpus.tasks.filter((t) => t.stratum === 'real-composite').slice(0, 10),
    ];
    for (const task of sample) {
      if (task.sha) {
        assert.equal(await isAncestor(ROOT, task.sha, task.base), false, `${task.id} sha leaked into base`);
      }
      if (task.stratum === 'lexical-heldout') {
        assert.equal(
          await isAncestor(ROOT, corpus.trainingCutSha, task.base),
          true,
          `${task.id} base predates training cut`,
        );
      }
      if (task.stratum === 'identifier-masked') {
        const texts = {};
        for (const file of corpus.gold[task.id].files) {
          if (!EXT_TO_LANG.has(extname(file))) continue;
          const body = await gitText(ROOT, ['show', `${task.base}:${file}`], { allowFailure: true });
          if (typeof body === 'string') texts[file] = body;
        }
        const goldTokens = collectGoldIdentifierTokens(corpus.gold[task.id].files, texts);
        for (const tok of tokenize(task.prompt)) {
          assert.equal(goldTokens.has(tok), false, `${task.id} leaked symbol token ${tok}`);
        }
        for (const { token } of tokenizeIdentifiers(task.prompt)) {
          assert.equal(goldTokens.has(token), false, `${task.id} leaked symbol identifier ${token}`);
        }
      }
    }
  }
});

test('maskGoldIdentifiers removes path and symbol tokens cleanly', () => {
  const masked = maskGoldIdentifiers(
    'fix(session): prevent extendSession from dropping active cookie on refresh',
    ['src/auth/session.mjs'],
    { 'src/auth/session.mjs': 'export function extendSession(ttl) { return ttl + 1; }\n' },
  );
  assert.equal(masked.prompt, 'prevent from dropping active cookie on refresh');
  assert.equal(masked.goldTokens.has('session'), true);
  assert.equal(masked.goldTokens.has('extendsession'), true);
  assert.equal(masked.goldTokens.has('extend'), true);
  assert.ok(masked.tokenCount >= 6);
});

async function fastImportCommits(repo, count, subsystems) {
  const lines = [];
  let mark = 1;
  for (let i = 0; i < count; i += 1) {
    const [path, sym, symptom] = subsystems[i % subsystems.length];
    const body = `export function ${sym}(v) { return v + ${i + 1}; }\n`;
    const msg = `fix: ${symptom} in ${sym} iteration ${i + 1}\n\nDetailed incident trace for iteration ${i + 1} showing repeated failures across workers and timers.\n`;
    const ts = 1700000000 + i * 60;
    const msgBuf = Buffer.from(msg, 'utf8');
    const bodyBuf = Buffer.from(body, 'utf8');
    lines.push(`commit refs/heads/main`);
    lines.push(`mark :${mark}`);
    lines.push(`committer simt-dev tests <tests@simt.invalid> ${ts} +0000`);
    lines.push(`data ${msgBuf.length}`);
    lines.push(msg);
    if (i === 0) {
      const pkg = '{"name":"v4-strata-fixture","type":"module"}\n';
      lines.push(`M 100644 inline package.json`);
      lines.push(`data ${Buffer.byteLength(pkg)}`);
      lines.push(pkg);
      for (const [p, s] of subsystems) {
        if (p === path) continue;
        const initBody = `export function ${s}(v) { return v; }\n`;
        lines.push(`M 100644 inline ${p}`);
        lines.push(`data ${Buffer.byteLength(initBody)}`);
        lines.push(initBody);
      }
    } else {
      lines.push(`from :${mark - 1}`);
    }
    lines.push(`M 100644 inline ${path}`);
    lines.push(`data ${bodyBuf.length}`);
    lines.push(body);
    mark += 1;
  }
  const { spawn } = await import('node:child_process');
  await new Promise((resolvePromise, rejectPromise) => {
    const child = spawn('git', ['fast-import', '--quiet'], { cwd: repo, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('close', (code) => (code === 0 ? resolvePromise() : rejectPromise(new Error(`fast-import ${code}: ${stderr}`))));
    child.stdin.end(lines.join('\n') + '\n');
  });
  await git(repo, ['checkout', '-q', 'main']);
}

test('mineV4Corpus mines deterministic, leakage-free strata on a staged multi-subsystem repository', async () => {
  const repo = await tempDir('v4-strata-fixture-');
  const subsystems = [
    ['src/auth/session.mjs', 'extendSession', 'prevent premature timeout during browsing'],
    ['src/billing/invoice.mjs', 'reconcileInvoice', 'avoid rounding penny drift across ledger'],
    ['src/cache/evict.mjs', 'evictThumbnail', 'drop stale avatar entries after upload'],
    ['src/queue/retry.mjs', 'scheduleBackoff', 'damp thundering upstream retry storms'],
  ];
  await git(repo, ['init', '-q', '-b', 'main']);
  await fastImportCommits(repo, 260, subsystems);

  const first = await mineV4Corpus(repo, { heldoutCount: 205, trainWindow: 50, maskedCount: 80, verboseCount: 80, compositeCount: 25 });
  const second = await mineV4Corpus(repo, { heldoutCount: 205, trainWindow: 50, maskedCount: 80, verboseCount: 80, compositeCount: 25 });
  assert.equal(formatV4Manifest(first), formatV4Manifest(second));

  const counts = validateV4Corpus(first, { requireLegacy: false });
  assert.equal(counts['lexical-heldout'], 205);
  assert.equal(counts['identifier-masked'], 80);
  assert.equal(counts['verbose-body'], 80);
  assert.equal(counts['real-composite'], 25);

  // Temporal cut & non-leakage on all held-out tasks.
  for (const task of first.tasks.filter((t) => t.stratum === 'lexical-heldout').slice(0, 30)) {
    assert.equal(await isAncestor(repo, task.sha, task.base), false);
    assert.equal(await isAncestor(repo, first.trainingCutSha, task.base), true);
  }

  const viaLoader = await loadV4Corpus({ corpusRepo: repo });
  const loadedCounts = validateV4Corpus(viaLoader, { requireLegacy: false });
  assert.ok(loadedCounts['lexical-heldout'] >= 200);
  assert.ok(loadedCounts['identifier-masked'] >= 50);
  assert.ok(loadedCounts['verbose-body'] >= 50);
  assert.ok(loadedCounts['real-composite'] >= 20);
});

test('composeInternalCorpus archives the 876-task suite an internal run evaluates', async () => {
  const frozen = await loadV4Corpus();
  const generated = await buildRetrievalCorpus(ROOT, { includeV3: true });
  const baseline = await gitText(ROOT, ['rev-parse', 'HEAD']);
  const { corpus, manifest } = composeInternalCorpus({ frozen, generated, baseline });

  assert.equal(corpus.tasks.length, 876);
  assert.equal(manifest.baseline, baseline);
  assert.equal(new Set(corpus.tasks.map(({ id }) => id)).size, 876);
  assert.equal(Object.keys(corpus.gold).length, 876);
  assert.equal(corpus.tasks.filter(({ stratum }) => stratum === 'lexical').length, 0);

  const strata = new Map();
  for (const { stratum } of corpus.tasks) strata.set(stratum, (strata.get(stratum) ?? 0) + 1);
  assert.deepEqual(Object.fromEntries([...strata].sort()), {
    composite: 30,
    'error-literal': 30,
    'identifier-masked': 150,
    'impact-governance': 30,
    'lexical-120': 120,
    'lexical-heldout': 210,
    'lexical-legacy-30': 30,
    'real-composite': 36,
    'scale-50k': 30,
    'verbose-body': 150,
    'vocabulary-gap': 30,
    'zero-overlap-symptom': 30,
  });

  const archive = join(await tempDir('v4-internal-archive-'), 'corpus-manifest.json');
  await writeFile(archive, formatV4Manifest(manifest));
  const reparsed = JSON.parse(await readFile(archive, 'utf8'));
  assert.equal(reparsed.baseline, baseline);
  assert.equal(reparsed.tasks.length, 876);
  assert.ok(reparsed.tasks.every(({ gold }) => gold));
});
