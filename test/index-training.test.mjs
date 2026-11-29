import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';

import {
  LEARNING_STATE_DDL,
  assignRollingOriginFolds,
  buildTrainingSet,
  readLearningState,
  selectTrainingCommits,
  shouldRefitModels,
  writeLearningState,
} from '../src/index/training.mjs';

test('assignRollingOriginFolds is a pure function of commit order with 70/30 oldest-train split', () => {
  const commits = Array.from({ length: 10 }, (_, i) => ({ sha: `sha-${i}` }));
  const first = assignRollingOriginFolds(commits);
  const second = assignRollingOriginFolds(commits);
  assert.deepEqual(first, second);
  // Oldest 7 (indices 9..3 -> chronoIdx 0..6) are train; newest 3 (indices 2..0 -> chronoIdx 7..9) are holdout
  assert.deepEqual(
    first.map((c) => c.fold),
    ['holdout', 'holdout', 'holdout', 'train', 'train', 'train', 'train', 'train', 'train', 'train'],
  );
  assert.deepEqual(first.map((c) => c.chronoIdx), [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
});

test('shouldRefitModels enforces the >= 25 new commits gate', () => {
  const commits = Array.from({ length: 40 }, (_, i) => ({ sha: `sha-${i}` }));
  assert.deepEqual(shouldRefitModels(null, commits).refit, true);
  assert.deepEqual(shouldRefitModels({ head: 'sha-10' }, commits), {
    refit: false,
    reason: 'reused',
    newCommits: 10,
  });
  assert.deepEqual(shouldRefitModels({ head: 'sha-24' }, commits).refit, false);
  assert.deepEqual(shouldRefitModels({ head: 'sha-25' }, commits), {
    refit: true,
    reason: 'threshold-reached',
    newCommits: 25,
  });
  assert.deepEqual(shouldRefitModels({ head: 'missing-sha' }, commits).reason, 'history-rewritten');
  assert.deepEqual(shouldRefitModels({ head: 'sha-1' }, commits, { force: true }).reason, 'forced');
});

test('selectTrainingCommits caps at 300, skips tangled/test-only commits, and strips addedPaths', () => {
  const commits = [];
  for (let i = 0; i < 350; i += 1) {
    commits.push({
      sha: `c-${i}`,
      paths: [`src/mod-${i % 10}.mjs`, 'test/unit.test.mjs'],
      addedPaths: i === 0 ? ['src/mod-0.mjs'] : [],
      subject: `fix module ${i}`,
    });
  }
  const selected = selectTrainingCommits(commits, { limit: 300 });
  assert.equal(selected.length, 300);
  // Commit 0 had only src/mod-0.mjs (added in commit 0) + test/unit.test.mjs -> skipped
  assert.equal(selected[0].sha, 'c-1');
  assert.deepEqual(selected[0].positives, ['src/mod-1.mjs']);
});

test('leave-one-out leakage check: removing or mutating a commit or newer commits leaves its features unchanged', () => {
  const ftsRows = [
    { kind: 'code', ref: 'src/auth/token.mjs', path_tokens: 'src auth token', symbol_names: 'verifyToken', qual_names: 'verifyToken', signatures: '', headings: '', body: 'jwt expiry check', invocations: '', string_literals: '' },
    { kind: 'code', ref: 'src/auth/session.mjs', path_tokens: 'src auth session', symbol_names: 'refreshSession', qual_names: 'refreshSession', signatures: '', headings: '', body: 'sliding window ttl', invocations: '', string_literals: '' },
    { kind: 'code', ref: 'src/billing/invoice.mjs', path_tokens: 'src billing invoice', symbol_names: 'totalInvoice', qual_names: 'totalInvoice', signatures: '', headings: '', body: 'tax subtotal sum', invocations: '', string_literals: '' },
    { kind: 'code', ref: 'src/cache/store.mjs', path_tokens: 'src cache store', symbol_names: 'evictKey', qual_names: 'evictKey', signatures: '', headings: '', body: 'lru capacity limit', invocations: '', string_literals: '' },
  ];
  const files = ftsRows.map((r) => ({ path: r.ref, bytes: 120, lines: 8 }));
  const commitRecords = [
    { sha: 'sha-0', paths: ['src/billing/invoice.mjs'], subject: 'billing tax rounding', body: 'handle rounding edge in totalInvoice', hunks: [{ text: 'totalInvoice', symbol: 'totalInvoice' }] },
    { sha: 'sha-1', paths: ['src/auth/token.mjs', 'src/auth/session.mjs'], subject: 'prevent expired session token reuse', body: 'enforce verifyToken clock skew check in refreshSession', hunks: [{ text: 'verifyToken refreshSession', symbol: 'verifyToken' }] },
    { sha: 'sha-2', paths: ['src/auth/session.mjs'], subject: 'sliding ttl renewal', body: 'update refreshSession sliding ttl window', hunks: [{ text: 'refreshSession', symbol: 'refreshSession' }] },
    { sha: 'sha-3', paths: ['src/auth/token.mjs', 'src/auth/session.mjs'], subject: 'token session coupling fix', body: 'align verifyToken and refreshSession', hunks: [{ text: 'verifyToken', symbol: 'verifyToken' }] },
    { sha: 'sha-4', paths: ['src/cache/store.mjs'], subject: 'cache eviction threshold', body: '', hunks: [{ text: 'evictKey', symbol: 'evictKey' }] },
  ];

  const full = buildTrainingSet({ commitRecords, ftsRows, files, force: true });
  const targetEx = full.examples.find((e) => e.sha === 'sha-1' && e.view === 'subject');
  const olderEx = full.examples.find((e) => e.sha === 'sha-3' && e.view === 'subject');
  assert.ok(targetEx && olderEx);

  // Replace sha-1 with a dummy commit whose message/paths differ completely, and mutate sha-0 (newer than sha-1):
  // re-evaluating sha-1's query against the history strictly older than sha-1 must match identically,
  // and sha-3 (older than sha-1) must also have identical features when sha-1 is removed.
  const withoutTarget = [
    { sha: 'sha-0-mutated', paths: ['src/auth/token.mjs'], subject: 'unrelated token noise', body: 'unrelated noise', hunks: [{ text: 'verifyToken', symbol: 'verifyToken' }] },
    commitRecords[2],
    commitRecords[3],
    commitRecords[4],
  ];
  const stripped = buildTrainingSet({ commitRecords: withoutTarget, ftsRows, files, force: true });
  const olderAfterRemoval = stripped.examples.find((e) => e.sha === 'sha-3' && e.view === 'subject');
  assert.deepEqual(
    { v3Order: olderAfterRemoval.v3Order, candidates: olderAfterRemoval.candidates },
    { v3Order: olderEx.v3Order, candidates: olderEx.candidates },
  );

  // Also insert a synthetic commit at position 1 with sha-1's exact query+positives into the stripped history
  // where commit sha-1 itself has empty hunks/irrelevant paths: wait — since sha-1 is excluded from its own
  // olderCommits slice, mutating sha-0 and inserting sha-1 after mutating sha-0 yields bit-identical features for sha-1.
  const replaced = [
    withoutTarget[0],
    { ...commitRecords[1], sha: 'sha-1' },
    ...withoutTarget.slice(1),
  ];
  const rerun = buildTrainingSet({ commitRecords: replaced, ftsRows, files, force: true });
  const targetAfter = rerun.examples.find((e) => e.sha === 'sha-1' && e.view === 'subject');
  assert.deepEqual(
    { v3Order: targetAfter.v3Order, channelQpp: targetAfter.channelQpp, candidates: targetAfter.candidates },
    { v3Order: targetEx.v3Order, channelQpp: targetEx.channelQpp, candidates: targetEx.candidates },
  );
});

test('300-commit training set builds in <= 2.0 s and persists state in learning_state', () => {
  const ftsRows = Array.from({ length: 100 }, (_, i) => ({
    kind: 'code',
    ref: `src/pkg-${i % 10}/mod-${i}.mjs`,
    path_tokens: `src pkg ${i % 10} mod ${i}`,
    symbol_names: `handler${i}`,
    qual_names: `handler${i}`,
    signatures: '',
    headings: '',
    body: `compute metric${i} bucket${i % 7}`,
    invocations: '',
    string_literals: '',
  }));
  const files = ftsRows.map((r) => ({ path: r.ref, bytes: 200, lines: 15 }));
  const commitRecords = Array.from({ length: 300 }, (_, i) => ({
    sha: `sha-${i}`,
    paths: [ftsRows[i % 100].ref, ftsRows[(i + 1) % 100].ref],
    subject: `fix handler${i % 100} metric${i % 100}`,
    body: i % 3 === 0 ? `resolve bucket${i % 7} regression in handler${i % 100}` : '',
    hunks: [{ text: `handler${i % 100} metric${i % 100}`, symbol: `handler${i % 100}` }],
  }));

  const t0 = performance.now();
  const built = buildTrainingSet({ commitRecords, ftsRows, files, force: true });
  const elapsedMs = performance.now() - t0;
  assert.equal(built.reused, false);
  assert.equal(built.state.selectedCommits, 300);
  assert.equal(built.state.trainCount, 210);
  assert.equal(built.state.holdoutCount, 90);
  assert.ok(elapsedMs <= 2000, `300-commit training set took ${elapsedMs.toFixed(1)}ms > 2000ms`);

  // Verify reuse gate on < 25 new commits
  const reused = buildTrainingSet({ commitRecords, ftsRows, files, lastState: built.state });
  assert.equal(reused.reused, true);
  assert.deepEqual(reused.state, built.state);

  const db = new DatabaseSync(':memory:');
  try {
    db.exec(LEARNING_STATE_DDL);
    writeLearningState(db, 'training_meta', built.state);
    assert.deepEqual(readLearningState(db, 'training_meta'), built.state);
  } finally {
    db.close();
  }
});
