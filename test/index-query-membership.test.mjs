import assert from 'node:assert/strict';
import { test } from 'node:test';

import { BM25F_FIELDS, fieldQueryTerms, fieldTokens, V3_BM25F_FIELDS } from '../src/index/bm25f.mjs';
import { queryTermMembership } from '../src/index/map-v2.mjs';
import { queryTokenScanner } from '../src/index/query-terms.mjs';

// The sets v5 built before membership was narrowed: every token of every row, per path.
function fullTokenSets(rows, fields) {
  const byPath = new Map();
  for (const r of rows) {
    const p = r.ref ?? r.path;
    if (!p) continue;
    let set = byPath.get(p);
    if (!set) byPath.set(p, set = new Set());
    for (const f of fields) {
      if (!r[f]) continue;
      for (const t of r[f].split(' ')) if (t) set.add(t);
    }
  }
  return byPath;
}

// The probe's old per-row term counting: split on whitespace, keep each query term once.
function splitScan(text, terms) {
  const seen = new Set();
  for (const tok of text.split(/\s+/)) if (tok && terms.has(tok)) seen.add(tok);
  return [...seen];
}

const fieldedRow = (path, fields) => ({ path, ...Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, fieldTokens(v)])) });

const ROWS = [
  fieldedRow('src/session/lease.mjs', { path_tokens: 'src/session/lease.mjs', symbol_names: 'refreshLease keepAlive', body: 'Keep the session active when the cookie lease refreshes' }),
  fieldedRow('src/gate/skip.mjs', { path_tokens: 'src/gate/skip.mjs', symbol_names: 'skipRerun', body: 'rerun skipped; evidence passed, runs=3 run' }),
  fieldedRow('docs/empty.md', { path_tokens: 'docs/empty.md' }),
  { ref: 'src/overlay.mjs', path_tokens: 'overlay', body: 'run runner rerun' },
  { path: 'src/overlay.mjs', symbol_names: 'runs', body: 'Run' },
  { path: '', body: 'run' },
];

for (const [name, fields] of [['v3 fields', V3_BM25F_FIELDS], ['all fields', BM25F_FIELDS]]) {
  test(`queryTermMembership flags the same query terms as the full token sets (${name})`, () => {
    const full = fullTokenSets(ROWS, fields);
    const queries = [
      'keep session active when cookie lease refreshes',
      'run runs rerun runner',
      'Run EVIDENCE passed',
      'refreshLease skipRerun',
      'nothing matches here',
    ];
    for (const task of queries) {
      const terms = new Set(fieldQueryTerms(task));
      const narrowed = queryTermMembership(ROWS, fields, terms);
      for (const [path, tokens] of full) {
        for (const term of terms) {
          assert.equal(narrowed.get(path)?.has(term), tokens.has(term), `${task} :: ${path} :: ${term}`);
        }
      }
      assert.equal(narrowed.get('src/absent.mjs'), undefined);
    }
  });
}

test('queryTermMembership keeps a term out of a path whose only match is a longer or cased token', () => {
  const rows = [{ path: 'a', body: 'runs rerun Run RUN' }];
  const narrowed = queryTermMembership(rows, ['body'], new Set(['run']));
  assert.equal(narrowed.get('a').has('run'), false);
  assert.equal(narrowed.get('a').size, 0);
});

test('queryTermMembership tokenises a path once and merges rows that share it', () => {
  const rows = [{ path: 'a', body: 'alpha' }, { ref: 'a', body: 'beta' }];
  const narrowed = queryTermMembership(rows, ['body'], new Set(['alpha', 'beta']));
  assert.deepEqual([...narrowed.get('a')].sort(), ['alpha', 'beta']);
  assert.equal(narrowed.get('a'), narrowed.get('a'));
});

test('queryTokenScanner finds exactly the query terms the whitespace split finds, in the same order', () => {
  const terms = new Set(['run', 'a.b', 'c++', 'x|y', 'adr-120', 'zeta']);
  const texts = [
    'run runs rerun',
    'prefix run',
    'run',
    'runs\trun\nzeta',
    'a.b axb a.bc xa.b a.b',
    'c++ c+ c+++ c++',
    'x|y x y',
    'see ADR-120 and adr-120.',
    '  zeta  run  ',
    'zetazeta zeta',
    '',
  ];
  const scan = queryTokenScanner(terms);
  for (const text of texts) {
    assert.deepEqual([...scan(text)], splitScan(text, terms), JSON.stringify(text));
  }
});

test('queryTokenScanner is reusable across texts and ignores unusable terms', () => {
  const scan = queryTokenScanner(['run', '', 'two words']);
  assert.deepEqual([...scan('run')], ['run']);
  assert.deepEqual([...scan('run')], ['run']);
  assert.deepEqual([...scan('two words')], []);
  assert.deepEqual([...queryTokenScanner([])('run')], []);
});
