// Real prompts this repository's work ran through the classifier, and the kind each must
// keep.
//
// A pattern change is easy to check against the sentence in front of you and hard to check
// against every sentence that came before it. This fixture is that memory: a commit subject
// or a task phrasing that once classified as a kind stays that kind unless someone changes
// the expectation on purpose, in a diff a reviewer can read.
//
// The expectations are the ones the repository already accepted, not a fresh opinion. The
// two mined plan prompts that used to read as `docs` are here as `feature`; `update the
// documents` is here as `docs`, so tightening the noun cannot silently take the real docs
// task with it. Every kind must appear, because a fixture that drifted to one label would
// still pass and would prove nothing.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import { classifyTask } from '../src/brief/kind.mjs';

const FIXTURE = new URL('./fixtures/brief-kinds/real-prompts.json', import.meta.url);
const KINDS = ['bugfix', 'feature', 'refactor', 'docs', 'research', 'chore', 'writing'];

test('every real prompt keeps its kind', async () => {
  const fixture = JSON.parse(await readFile(FIXTURE, 'utf8'));
  assert.equal(fixture.version, 1, 'the fixture has a schema version');
  assert.ok(Array.isArray(fixture.prompts), 'the fixture lists prompts');
  assert.ok(fixture.prompts.length >= 30, `the fixture kept ${fixture.prompts.length} prompts`);

  const seen = new Set();
  const failures = [];
  for (const entry of fixture.prompts) {
    const { prompt, kind, origin } = entry ?? {};
    assert.equal(typeof prompt, 'string', `${JSON.stringify(entry)} has no prompt`);
    assert.ok(KINDS.includes(kind), `${prompt}: ${JSON.stringify(kind)} is not a kind`);
    assert.ok(['commit', 'task'].includes(origin), `${prompt}: origin ${JSON.stringify(origin)} is not commit or task`);
    assert.equal(seen.has(prompt), false, `duplicate prompt: ${prompt}`);
    seen.add(prompt);
    const actual = classifyTask(prompt).kind;
    if (actual !== kind) failures.push(`expected ${kind}, got ${actual}: ${prompt}`);
  }
  assert.deepEqual(failures, [], `\n${failures.join('\n')}\n`);

  const covered = [...new Set(fixture.prompts.map((entry) => entry.kind))].sort();
  assert.deepEqual(covered, [...KINDS].sort(), 'the fixture covers every kind');
});
