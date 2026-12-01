import assert from 'node:assert/strict';
import { test } from 'node:test';

import { DIVERSIFY_DEFAULTS, diversifyRankedList } from '../src/index/diversify.mjs';

test('VRisker normalizes cvarGain into [0, 1], uses lambda=0.20 and windowEnd=20, and locks ranks 1..3', () => {
  assert.equal(DIVERSIFY_DEFAULTS.lambda, 0.20);
  assert.equal(DIVERSIFY_DEFAULTS.windowEnd, 20);

  const ranked = [
    { path: 'src/auth/a.mjs', rank: 10 },
    { path: 'src/auth/b.mjs', rank: 9 },
    { path: 'src/auth/c.mjs', rank: 8 },
    ...Array.from({ length: 22 }, (_, i) => ({
      path: `src/auth/d-${i}.mjs`,
      rank: 7 - i * 0.2,
    })),
  ];

  const out = diversifyRankedList(ranked, {
    queryTerms: ['auth', 'token'],
    docTokensByPath: new Map([
      ['src/auth/a.mjs', new Set(['auth'])],
      ['src/auth/d-5.mjs', new Set(['token'])],
    ]),
  });

  assert.deepEqual(out.ranked.slice(0, 3), ranked.slice(0, 3));
  assert.deepEqual(out.ranked.slice(20), ranked.slice(20));
  for (const row of out.diversified) {
    assert.ok(row.cvarGain >= 0 && row.cvarGain <= 1, `expected cvarGain in [0, 1], got ${row.cvarGain}`);
  }
});

test('VRisker prevents stray rank-25 meta-doc or config files from displacing rank-4..10 code files on code queries', () => {
  const ranked = [
    { path: 'src/core/one.mjs', rank: 10.0 },
    { path: 'src/core/two.mjs', rank: 9.5 },
    { path: 'src/core/three.mjs', rank: 9.0 },
    ...Array.from({ length: 14 }, (_, i) => ({
      path: `src/core/code-${i}.mjs`,
      rank: 6.5 - i * 0.1,
    })),
    { path: 'docs/plans/0099-stray.md', rank: 1.5 },
    { path: 'config/unused.json', rank: 1.4 },
    ...Array.from({ length: 6 }, (_, i) => ({
      path: `src/other/tail-${i}.mjs`,
      rank: 1.2 - i * 0.1,
    })),
  ];

  const out = diversifyRankedList(ranked, {
    queryTerms: ['core'],
    docTokensByPath: new Map([
      ['src/core/one.mjs', new Set(['core'])],
      ...Array.from({ length: 14 }, (_, i) => [`src/core/code-${i}.mjs`, new Set(['core'])]),
    ]),
    intent: 'bugfix',
  });

  assert.deepEqual(out.ranked.slice(0, 3), ranked.slice(0, 3));
  const top10 = new Set(out.ranked.slice(0, 10).map((r) => r.path));
  assert.equal(top10.has('docs/plans/0099-stray.md'), false);
  assert.equal(top10.has('config/unused.json'), false);
});
