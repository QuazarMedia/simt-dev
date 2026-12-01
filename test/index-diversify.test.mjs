import assert from 'node:assert/strict';
import { test } from 'node:test';

import { diversifyRankedList, diversifyXquad } from '../src/index/diversify.mjs';

test('diversifyRankedList keeps ranks 1-3 fixed (MRR unchanged) and lifts uncovered multi-file aspects into top 10', () => {
  // Ranks 1..3 cover subsystem `src/auth` and concept `session`.
  // Ranks 4..12 are near-duplicate `src/auth` files covering only `session`.
  // Ranks 13..15 cover distinct subsystems (`src/billing`, `docs/guides`) and uncovered key concepts (`invoice`, `webhook`).
  const ranked = [
    { path: 'src/auth/session.mjs', rank: 10.0 },
    { path: 'src/auth/token.mjs', rank: 9.5 },
    { path: 'src/auth/cookie.mjs', rank: 9.0 },
    ...Array.from({ length: 9 }, (_, i) => ({
      path: `src/auth/helper-${i}.mjs`,
      rank: 6.0 - i * 0.05,
    })),
    { path: 'src/billing/invoice.mjs', rank: 5.4 },
    { path: 'docs/guides/webhook.md', rank: 5.3 },
    { path: 'src/cli/dispatch.mjs', rank: 5.2 },
  ];

  const docTokensByPath = new Map([
    ['src/auth/session.mjs', new Set(['session'])],
    ['src/auth/token.mjs', new Set(['session'])],
    ['src/auth/cookie.mjs', new Set(['session'])],
    ...Array.from({ length: 9 }, (_, i) => [`src/auth/helper-${i}.mjs`, new Set(['session'])]),
    ['src/billing/invoice.mjs', new Set(['invoice'])],
    ['docs/guides/webhook.md', new Set(['webhook'])],
    ['src/cli/dispatch.mjs', new Set(['dispatch'])],
  ]);

  const termWeights = new Map([['session', 0.4], ['invoice', 0.95], ['webhook', 0.9], ['dispatch', 0.85]]);
  const res = diversifyRankedList(ranked, {
    queryTerms: ['session', 'invoice', 'webhook', 'dispatch'],
    termWeights,
    docTokensByPath,
  });

  // Protected head: ranks 1..3 exact identity
  assert.deepEqual(res.ranked.slice(0, 3), ranked.slice(0, 3));

  // Uncovered concepts/subsystems must climb into top 10
  const top10Paths = new Set(res.ranked.slice(0, 10).map((r) => r.path));
  assert.ok(top10Paths.has('src/billing/invoice.mjs'));
  assert.ok(top10Paths.has('docs/guides/webhook.md'));
  assert.ok(top10Paths.has('src/cli/dispatch.mjs'));

  // Determinism check
  const res2 = diversifyRankedList(ranked, {
    queryTerms: ['session', 'invoice', 'webhook', 'dispatch'],
    termWeights,
    docTokensByPath,
  });
  assert.deepEqual(res2, res);
});

test('diversifyRankedList leaves lists with <= 4 items unchanged and preserves items past rank 30', () => {
  const short = [
    { path: 'a.mjs', rank: 3 },
    { path: 'b.mjs', rank: 2 },
    { path: 'c.mjs', rank: 1 },
  ];
  assert.deepEqual(diversifyRankedList(short).ranked, short);

  const long = Array.from({ length: 35 }, (_, i) => ({
    path: `src/sub-${i % 4}/f-${i}.mjs`,
    rank: 50 - i,
  }));
  const out = diversifyRankedList(long, { queryTerms: [], docTokensByPath: new Map() });
  assert.deepEqual(out.ranked.slice(0, 3), long.slice(0, 3));
  assert.deepEqual(out.ranked.slice(30), long.slice(30));
});

test('X11 VRisker CVaR promotes uncovered doc/config roles and orthogonal evidence families into ranks 4..6', () => {
  const ranked = [
    { path: 'src/a/one.mjs', rank: 10.0 },
    { path: 'src/a/two.mjs', rank: 9.5 },
    { path: 'src/a/three.mjs', rank: 9.0 },
    ...Array.from({ length: 8 }, (_, i) => ({
      path: `src/a/dup-${i}.mjs`,
      rank: 6.5 - i * 0.05,
    })),
    { path: 'docs/guide.md', rank: 5.9 },
    { path: 'src/b/handler.mjs', rank: 5.8 },
    { path: 'config/flags.json', rank: 5.7 },
  ];

  const lists = [
    {
      id: 'bm25f',
      items: ranked.slice(0, 11).map((r) => ({ path: r.path, score: r.rank })),
    },
    {
      id: 'code_lsa',
      items: [{ path: 'src/b/handler.mjs', score: 0.92 }],
    },
    {
      id: 'commit_walk',
      items: [{ path: 'docs/guide.md', score: 0.85 }, { path: 'config/flags.json', score: 0.7 }],
    },
  ];

  const res = diversifyRankedList(ranked, {
    queryTerms: ['guide', 'handler', 'flags'],
    docTokensByPath: new Map([
      ['docs/guide.md', new Set(['guide'])],
      ['src/b/handler.mjs', new Set(['handler'])],
      ['config/flags.json', new Set(['flags'])],
    ]),
    lists,
  });

  // Ranks 1..3 strictly preserved
  assert.deepEqual(res.ranked.slice(0, 3), ranked.slice(0, 3));
  const top6 = new Set(res.ranked.slice(0, 6).map((r) => r.path));
  assert.ok(top6.has('docs/guide.md'), 'uncovered doc role should promote into ranks 4..6');
  assert.ok(top6.has('src/b/handler.mjs'), 'uncovered src/b + code_lsa family should promote into ranks 4..6');

  // With config intent, config/flags.json promotes ahead of lower-ranked duplicates into top 10
  const resCfg = diversifyRankedList(ranked, {
    queryTerms: ['guide', 'handler', 'flags'],
    docTokensByPath: new Map([
      ['docs/guide.md', new Set(['guide'])],
      ['src/b/handler.mjs', new Set(['handler'])],
      ['config/flags.json', new Set(['flags'])],
    ]),
    lists,
    intent: 'config',
  });
  const top10Cfg = new Set(resCfg.ranked.slice(0, 10).map((r) => r.path));
  assert.ok(top10Cfg.has('config/flags.json'), 'config role promotes under config intent');
});

test('diversifyXquad preserves ranks 1..3 and gently lifts uncovered aspects in ranks 4..20', () => {
  const ranked = [
    { path: 'src/auth/session.mjs', rank: 10.0 },
    { path: 'src/auth/token.mjs', rank: 9.5 },
    { path: 'src/auth/cookie.mjs', rank: 9.0 },
    ...Array.from({ length: 8 }, (_, i) => ({ path: `src/auth/dup-${i}.mjs`, rank: 6.5 - i * 0.05 })),
    { path: 'src/billing/invoice.mjs', rank: 6.0 },
  ];
  const out = diversifyXquad(ranked, {
    queryTerms: ['session', 'invoice'],
    docTokensByPath: new Map([
      ['src/auth/session.mjs', new Set(['session'])],
      ['src/auth/token.mjs', new Set(['session'])],
      ['src/auth/cookie.mjs', new Set(['session'])],
      ['src/billing/invoice.mjs', new Set(['invoice'])],
    ]),
  });
  assert.deepEqual(out.ranked.slice(0, 3), ranked.slice(0, 3));
  assert.ok(out.ranked.slice(3, 8).some((r) => r.path === 'src/billing/invoice.mjs'));
});
