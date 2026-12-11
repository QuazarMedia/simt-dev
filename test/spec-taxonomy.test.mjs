// Review 0003 Q81: the taxonomy's invariants, held over the spec rather than a fixture.
//
// These are the properties the merge can break silently: a tier, a stability marker or a
// merged spelling that drifts still parses. The alias and group-default invariants are
// held once, in `spec.test.mjs`, where the stricter form of each lives.

import test from 'node:test';
import assert from 'node:assert/strict';

import { ALIASES, GROUP_DEFAULTS, SPEC, SPEC_PATHS, tierOf } from '../src/commands/spec.mjs';

test('a command whose work needs a corpus is advanced even when its group is core', () => {
  assert.equal(tierOf('skills find'), 'core');
  assert.equal(tierOf('skills compile'), 'advanced');
  assert.equal(tierOf('skills eval'), 'advanced');
  assert.equal(tierOf('gate'), 'core');
  assert.equal(tierOf('pack new'), 'advanced');
});

test('every pack row is marked experimental, and nothing else is (Q84)', () => {
  // The marker is the surface half of ADR-130: it is what a reader sees before scaffolding
  // a pack, and it is only true while it covers the whole group and nothing else.
  const pack = SPEC.filter((row) => row.path.startsWith('pack '));
  assert.ok(pack.length >= 3, 'the pack group lost its rows');
  for (const row of pack) assert.equal(row.stability, 'experimental', `${row.path} is not marked experimental`);
  const other = SPEC.filter((row) => !row.path.startsWith('pack ') && row.stability !== undefined);
  assert.deepEqual(other.map((row) => row.path), [], 'a stability marker spread beyond packs');
});

test('the tests command declares the gate spelling it now answers', () => {
  const row = SPEC.find((entry) => entry.path === 'tests');
  assert.ok(row.flags.includes('run'), 'tests does not declare --run');
  assert.ok(row.flags.includes('changed'), 'tests --run cannot reach the gate without --changed');
  assert.match(row.usage, /--run/);
  assert.equal(GROUP_DEFAULTS.has('tests'), false, 'tests is not a group and gained no default');
});

test('the merged spellings stay one command each', () => {
  assert.equal(ALIASES.get('evidence show'), 'evidence');
  // The four that answer "why" keep their own paths; the merge lives in the handler.
  for (const path of ['why', 'rules why', 'skills why', 'explain']) {
    assert.ok(SPEC_PATHS.includes(path), `${path} is no longer dispatchable`);
  }
});
