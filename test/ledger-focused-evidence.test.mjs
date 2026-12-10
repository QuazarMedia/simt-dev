// ADR-258 (plan 0010, PT04): the focused pre-push run records `kind: 'test-focused'`
// and must not count as FULL-suite evidence. ADR-120's skip is earned by a run of the
// full suite, `kind: 'test'`; a focused pass proves the selected files passed, not that
// the rest of the suite did. `hasTestEvidence` answers that question and nothing else.
// What a claim, a status line or a slice acceptance asks is whether ANY test run passed
// on the tree, and `hasPassingTestRun` answers it (ADR-313).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { git, keepTemp } from './fixture.mjs';
import { hasFocusedTestEvidence, hasPassingTestRun, hasTestEvidence, readLedger, recordRun } from '../src/ledger/index.mjs';

const TREE = 'e'.repeat(40);

test('a passing test-focused line is not test evidence', () => {
  const focused = { v: 2, tree: TREE, exit: 0, gate: 'test', kind: 'test-focused', cmd: 'node --test a.test.mjs', outcome: 'passed' };
  assert.equal(hasTestEvidence([focused], TREE), false);
});

test('a passing test line on the same tree is evidence', () => {
  const full = { v: 2, tree: TREE, exit: 0, gate: 'test', kind: 'test', cmd: 'npm test', outcome: 'passed' };
  assert.equal(hasTestEvidence([full], TREE), true);
});

test('a focused run recorded by the tool reads back as no evidence, until a full suite runs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'simt-ledger-evidence-'));
  keepTemp(root);
  await git(['init', '-q', '.'], { cwd: root });
  await git(['commit', '-qm', 'base', '--allow-empty'], { cwd: root });

  await recordRun(root, { cmd: 'node --test a.test.mjs', exit: 0, ms: 100, output: '1 pass', gate: 'test', kind: 'test-focused' });
  const afterFocused = await readLedger(root);
  assert.equal(hasTestEvidence(afterFocused.entries, afterFocused.entries[0].tree), false);

  await recordRun(root, { cmd: 'npm test', exit: 0, ms: 120, output: '10 pass', gate: 'test', kind: 'test' });
  const afterFull = await readLedger(root);
  assert.equal(hasTestEvidence(afterFull.entries, afterFull.entries[0].tree), true);
});

const focusedLine = (over = {}) => ({
  v: 2, tree: TREE, exit: 0, gate: 'test-focused', kind: 'test-focused', cmd: 'node --test a.test.mjs', outcome: 'passed', ...over,
});
const fullLine = (over = {}) => ({ v: 2, tree: TREE, exit: 0, gate: 'test', kind: 'test', cmd: 'npm test', outcome: 'passed', ...over });

test('a passing focused run is a test run, though not the full suite', () => {
  assert.equal(hasPassingTestRun([focusedLine()], TREE), true);
  assert.equal(hasTestEvidence([focusedLine()], TREE), false);
});

test('a full-suite pass is a test run, and covers any focused question', () => {
  assert.equal(hasPassingTestRun([fullLine()], TREE), true);
  assert.equal(hasFocusedTestEvidence([fullLine()], TREE, { gateConfigDigest: 'sha256-x' }), true);
});

test('a test run that failed, timed out or was cancelled is not one that passed', () => {
  for (const over of [{ exit: 1 }, { outcome: 'timeout' }, { outcome: 'cancelled' }]) {
    assert.equal(hasPassingTestRun([focusedLine(over)], TREE), false, JSON.stringify(over));
  }
});

test('the latest run of an identity decides, so a later focused failure cancels its earlier pass', () => {
  assert.equal(hasPassingTestRun([focusedLine(), focusedLine({ exit: 1, outcome: 'failed' })], TREE), false);
});

test('a run on another tree, and a line that is no test run, prove nothing', () => {
  assert.equal(hasPassingTestRun([focusedLine({ tree: 'f'.repeat(40) })], TREE), false);
  assert.equal(hasPassingTestRun([{ v: 2, tree: TREE, exit: 0, gate: 'lint', kind: 'lint', cmd: 'npm run lint' }], TREE), false);
});

test('the index basis reads the tree the run recorded for the index', () => {
  const line = focusedLine({ tree: 'f'.repeat(40), subjectTree: 'f'.repeat(40), indexTree: TREE });
  assert.equal(hasPassingTestRun([line], TREE, { basis: 'index' }), true);
  assert.equal(hasPassingTestRun([line], TREE), false);
});
