// The `kind` a gate's ledger line carries (src/util/gates.mjs).
//
// The hook dispatcher, the watch loop and the focused paths all write lines for the same
// gates, and `hasTestEvidence` reads the kind as proof. These tests pin the labels and the
// one property that makes them safe: only an unscoped `test` can be full-suite evidence.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { GATES, getGate } from '../src/hooks/gates.mjs';
import { hasTestEvidence } from '../src/ledger/index.mjs';
import { gateRunKind } from '../src/util/gates.mjs';

test('a gate that checks something is labelled by what it checks', () => {
  assert.equal(gateRunKind('test', GATES.test), 'test');
  assert.equal(gateRunKind('coverage', GATES.coverage), 'test');
  assert.equal(gateRunKind('lint', GATES.lint), 'lint');
  assert.equal(gateRunKind('format', GATES.format), 'format');
  assert.equal(gateRunKind('typecheck', GATES.typecheck), 'typecheck');
});

test('every other gate is labelled by how it is dispatched', () => {
  assert.equal(gateRunKind('secret-scan', GATES['secret-scan']), 'builtin');
  assert.equal(gateRunKind('memory', GATES.memory), 'command');
  assert.equal(gateRunKind('i18n-completeness', GATES['i18n-completeness']), 'command');
});

test('a gate with no resolved definition falls back to its name instead of throwing', () => {
  assert.equal(gateRunKind('custom-check', null), 'custom-check');
  assert.equal(gateRunKind('custom-check', undefined), 'custom-check');
});

test('a repository-declared command is dispatched as a command, whatever its name', () => {
  const gate = getGate('smoke', { smoke: 'node smoke.mjs' });
  assert.equal(gateRunKind('smoke', gate), 'command');
});

test('a scoped test is never labelled test, so one scope cannot earn the skip for another', () => {
  const gate = getGate('test@go', { 'test@go': 'go test ./...' });
  assert.equal(gateRunKind('test@go', gate), 'command');

  const tree = 'a'.repeat(40);
  const line = { v: 2, tree, subjectTree: tree, gate: 'test@go', kind: gateRunKind('test@go', gate), cmd: 'go test ./...', exit: 0, outcome: 'passed' };
  assert.equal(hasTestEvidence([line], tree), false);
  assert.equal(hasTestEvidence([{ ...line, gate: 'test', kind: gateRunKind('test', GATES.test) }], tree), true);
});
