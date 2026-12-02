import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

import { conformalPredictionSet, fitConformalThreshold } from '../src/brief/conformal.mjs';
import { fitMonotoneNonIncreasingPav } from '../src/index/calibrate.mjs';
import { completeChangeSet, mineChangeGrammar } from '../src/index/change-grammar.mjs';
import { COMMIT_CSR_FILE } from '../src/index/commit-walk.mjs';
import { computeAnchorTerms } from '../src/index/doc-expansion.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { computeHistoricalPrecisionPriors, fitMonotoneGam } from '../src/index/ranker.mjs';
import { buildTrainingSet } from '../src/index/training.mjs';
import { fitTranslationModel } from '../src/index/translation.mjs';
import { git, simt as simtCli, tempDir } from './fixture.mjs';

function dumpV8Tables(root) {
  const db = new DatabaseSync(join(root, SQLITE_FILE), { readOnly: true });
  const has = (name) => Boolean(db.prepare("select 1 from sqlite_master where type = 'table' and name = ?").get(name));
  try {
    return {
      translation_model: db.prepare('select prose_term, code_term, p from translation_model order by prose_term, code_term').all(),
      commit_graph: db.prepare('select commit_idx, sha, age, file_count, files_json, edge_weight from commit_graph order by commit_idx').all(),
      change_grammar: db.prepare('select lhs, rhs, support, confidence, lift from change_grammar order by lhs, rhs').all(),
      learning_state: has('learning_state') ? db.prepare('select key, value from learning_state order by key').all() : [],
      doc_expansion_state: db.prepare(
        `select s.path, d.history_terms, d.anchor_terms
         from doc_expansion_state d join sources s on s.id = d.source_id
         order by s.path`,
      ).all(),
      fts_expansion: db.prepare(
        `select substr(n.key, 6) as ref, f.history_terms, f.anchor_terms
         from fts f join nodes n on n.id = f.node_id
         where f.history_terms != '' or f.anchor_terms != ''
         order by f.kind, ref, f.history_terms, f.anchor_terms`,
      ).all(),
    };
  } finally {
    db.close();
  }
}

async function stageHistoryRepo() {
  const root = await tempDir('v4-determinism-');
  const files = {
    'package.json': JSON.stringify({ name: 'v4-det-fixture', type: 'module' }) + '\n',
    'src/auth/session.mjs': 'export function refreshSession(id) { return { id, active: true }; }\n',
    'src/auth/token.mjs': 'import { refreshSession } from "./session.mjs";\nexport function issueToken(id) { return refreshSession(id); }\n',
    'src/billing/invoice.mjs': 'export function computeInvoice(cents) { return cents + 100; }\n',
    'src/billing/ledger.mjs': 'import { computeInvoice } from "./invoice.mjs";\nexport function postLedger(c) { return computeInvoice(c); }\n',
    'test/session.test.mjs': 'import { refreshSession } from "../src/auth/session.mjs";\nif (!refreshSession(1).active) throw new Error("fail");\n',
    'test/invoice.test.mjs': 'import { computeInvoice } from "../src/billing/invoice.mjs";\nif (computeInvoice(1) !== 101) throw new Error("fail");\n',
  };
  for (const [rel, text] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, text, 'utf8');
  }
  const baseTime = Date.UTC(2026, 1, 1, 0, 0, 0) / 1000;
  const envAt = (step) => {
    const stamp = `${baseTime + step * 60} +0000`;
    return { GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp };
  };
  await git(['init', '-q'], { cwd: root });
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'chore: initial fixture'], { cwd: root, env: envAt(0) });

  const edits = [
    ['fix(auth): keep session active on token refresh', 'src/auth/session.mjs', (s) => s + '// step 1\n'],
    ['feat(auth): propagate session id through token issuer', 'src/auth/token.mjs', (s) => s + '// step 2\n'],
    ['fix(billing): round invoice total to integer cents', 'src/billing/invoice.mjs', (s) => s + '// step 3\n'],
    ['feat(billing): append ledger entry from invoice', 'src/billing/ledger.mjs', (s) => s + '// step 4\n'],
    ['test(auth): cover session refresh active flag', 'test/session.test.mjs', (s) => s + '// step 5\n'],
    ['test(billing): assert invoice cent rounding', 'test/invoice.test.mjs', (s) => s + '// step 6\n'],
  ];
  for (let i = 0; i < edits.length; i += 1) {
    const [msg, rel, fn] = edits[i];
    files[rel] = fn(files[rel]);
    await writeFile(join(root, rel), files[rel], 'utf8');
    await git(['add', rel], { cwd: root });
    await git(['commit', '-qm', msg], { cwd: root, env: envAt(i + 1) });
  }
  return root;
}

test('two simt index runs on the same history produce byte-identical v8 tables and CSR', async () => {
  const root = await stageHistoryRepo();
  const env = { SIMT_DEV_WORKSPACE: 'off', LC_ALL: 'C' };

  const first = await simtCli(['index', '--json'], { cwd: root, env });
  assert.equal(first.code, 0, first.stderr || first.stdout);
  const tables1 = dumpV8Tables(root);
  const csr1 = await readFile(join(root, COMMIT_CSR_FILE));

  await rm(join(root, '.simt'), { recursive: true, force: true });

  const second = await simtCli(['index', '--json'], { cwd: root, env });
  assert.equal(second.code, 0, second.stderr || second.stdout);
  const tables2 = dumpV8Tables(root);
  const csr2 = await readFile(join(root, COMMIT_CSR_FILE));

  assert.equal(JSON.stringify(tables1), JSON.stringify(tables2));
  assert.equal(Buffer.compare(csr1, csr2), 0);
  assert.ok(tables1.commit_graph.length > 0);
  assert.ok(tables1.translation_model.length > 0);
});

test('reversed-order file, anchor, and training inputs produce identical v8 learned artefacts', async () => {
  const root = await stageHistoryRepo();
  const env = { SIMT_DEV_WORKSPACE: 'off', LC_ALL: 'C' };
  const idx = await simtCli(['index', '--json'], { cwd: root, env });
  assert.equal(idx.code, 0, idx.stderr || idx.stdout);

  const db = new DatabaseSync(join(root, SQLITE_FILE), { readOnly: true });
  let ftsRows;
  let files;
  let symbols;
  let edges;
  try {
    ftsRows = db.prepare(
      `select f.kind, substr(n.key, 6) as ref, f.path_tokens, f.symbol_names, f.qual_names, f.signatures, f.headings, f.body
       from fts f join nodes n on n.id = f.node_id order by f.kind, ref`,
    ).all();
    files = db.prepare("select path, bytes, json_extract(props, '$.lines') as lines from sources where kind = 'blob' order by path").all();
    symbols = db.prepare(
      `select s.path, n.name, n.line from nodes n join sources s on s.id = n.source_id
       where s.kind = 'blob' and n.kind = 'symbol' order by s.path, n.line, n.name`,
    ).all();
    edges = db.prepare(
      `select substr(ns.key, 6) as src, e.dst_key as dst, e.kind, e.weight
       from edges e join nodes ns on ns.id = e.src_id order by src, e.kind, e.dst_key`,
    ).all();
  } finally {
    db.close();
  }

  const trainForward = await buildTrainingSet(root, { ftsRows, files, symbols, edges });
  const trainReverse = await buildTrainingSet(root, {
    ftsRows: [...ftsRows].reverse(),
    files: [...files].reverse(),
    symbols: [...symbols].reverse(),
    edges: [...edges].reverse(),
  });
  assert.equal(JSON.stringify(trainForward.examples), JSON.stringify(trainReverse.examples));

  const priorsForward = computeHistoricalPrecisionPriors(trainForward.examples);
  const priorsReverse = computeHistoricalPrecisionPriors([...trainForward.examples].reverse());
  assert.equal(JSON.stringify(priorsForward), JSON.stringify(priorsReverse));

  // Anchor terms with >64 candidate tokens must not depend on edge/link input order,
  // while high-indegree import hubs (>= 8 importers) are deterministically damped (LF03).
  const manyEdges = Array.from({ length: 80 }, (_, i) => ({
    src: `src/caller${String(i).padStart(2, '0')}.mjs`,
    dst: 'src/target.mjs',
  }));
  const forwardHubAnchors = computeAnchorTerms({ importEdges: manyEdges });
  const reverseHubAnchors = computeAnchorTerms({ importEdges: [...manyEdges].reverse() });
  assert.equal(forwardHubAnchors.get('src/target.mjs'), undefined);
  assert.equal(forwardHubAnchors.get('src/target.mjs'), reverseHubAnchors.get('src/target.mjs'));

  const manyLinks = Array.from({ length: 80 }, (_, i) => ({
    src: 'docs/guide.md',
    target: 'src/target.mjs',
    text: `caller${String(i).padStart(2, '0')}link`,
  }));
  const forwardAnchors = computeAnchorTerms({ docLinks: manyLinks });
  const reverseAnchors = computeAnchorTerms({ docLinks: [...manyLinks].reverse() });
  assert.equal(forwardAnchors.get('src/target.mjs'), reverseAnchors.get('src/target.mjs'));
  assert.equal(forwardAnchors.get('src/target.mjs').split(' ').length, 16);
});

test('quantisation boundaries hold at 1e-6, 1e-4, and conformal rounding edges', () => {
  // 1. Translation minP = 0.01 boundary with round6 (1e-6)
  const commits = Array.from({ length: 200 }, (_, i) => ({
    sha: `c${String(i).padStart(3, '0')}`,
    proseTokens: ['rareterm'],
    codeTokens: i === 0 ? ['kepttoken'] : Array.from({ length: 200 }, (_, j) => `noise${j}`),
  }));
  const tModel = fitTranslationModel(commits, { minP: 0.01, topK: 16 });
  for (const entry of tModel) {
    assert.ok(entry.p >= 0.01, `expected p >= 0.01, got ${entry.p}`);
    assert.equal(entry.p, Math.round(entry.p * 1e6) / 1e6);
  }

  // 2. Change grammar confidence >= 0.4, lift >= 2.0, and weight < 5e-7 drop edge
  const grammar = mineChangeGrammar([
    { paths: ['src/auth/session.mjs', 'test/session.test.mjs'] },
    { paths: ['src/billing/invoice.mjs', 'test/invoice.test.mjs'] },
  ]);
  for (const rule of grammar) {
    assert.ok(rule.confidence >= 0.4);
    assert.ok(rule.lift >= 2.0);
    assert.equal(rule.confidence, Math.round(rule.confidence * 1e6) / 1e6);
    assert.equal(rule.lift, Math.round(rule.lift * 1e6) / 1e6);
  }
  const tiny = completeChangeSet(
    [{ path: 'src/auth/session.mjs', probability: 1e-7 }],
    [{ lhs: 'src/auth/{x}.mjs', rhs: 'test/{x}.test.mjs', confidence: 0.4, lift: 2.0, support: 2 }],
    new Set(['src/auth/session.mjs', 'test/session.test.mjs']),
  );
  assert.equal(tiny.length, 0, 'weight < 5e-7 must round to 0 and be dropped');

  // 3. Calibration PAV monotonicity + [1e-4, 1 - 1e-4] clamp
  const pav = fitMonotoneNonIncreasingPav([0, 100000], [100000, 100000]);
  assert.equal(pav[0], 0.5);
  assert.equal(pav[1], 0.5);
  const extremes = fitMonotoneNonIncreasingPav([100000, 0], [100000, 100000]);
  assert.ok(extremes[0] <= 0.9999);
  assert.ok(extremes[1] >= 0.0001);

  // 4. GAM ranker round4 tables and [-8, 8] clamp
  const gam = fitMonotoneGam([
    { positives: ['a.mjs'], v3Order: ['a.mjs', 'b.mjs'], candidates: [{ path: 'a.mjs', calLogOdds: 2, depth: 1, lines: 10, hitsAuth: 0.8 }, { path: 'b.mjs', calLogOdds: -2, depth: 3, lines: 500, hitsAuth: 0.1 }] },
  ]);
  for (const table of Object.values(gam.tables)) {
    for (const v of table) {
      assert.ok(v >= -8 && v <= 8);
      assert.equal(v, Math.round(v * 1e4) / 1e4);
    }
  }

  // 5. Conformal round6 threshold vs round4 probability boundary
  const conf = fitConformalThreshold(
    [0.9, 0.8, 0.7, 0.6, 0.5].map((p) => ({
      positives: ['a.mjs'],
      candidates: [{ path: 'a.mjs', prob: p }],
    })),
    { alpha: 0.1 },
  );
  assert.equal(conf.threshold, Math.round(conf.threshold * 1e6) / 1e6);
  const pred = conformalPredictionSet([
    { path: 'exact.mjs', prob: conf.threshold },
    { path: 'below.mjs', prob: Math.max(0, conf.threshold - 0.0002) },
  ], conf);
  assert.ok(pred.set.some((f) => f.path === 'exact.mjs'));
  assert.ok(!pred.set.some((f) => f.path === 'below.mjs'));
});
