import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2, selectiveExpansionWeights } from '../src/index/map-v2.mjs';
import { reindex } from '../src/index/store.mjs';
import { ensureGit, tempDir } from './fixture.mjs';

test('selectiveExpansionWeights maps NQC and P_hat monotonically to [0, w_max]', () => {
  const low = selectiveExpansionWeights(0.0);
  const mid = selectiveExpansionWeights(0.375);
  const high = selectiveExpansionWeights(0.9);
  assert.equal(low.pTop1, 0);
  assert.equal(low.prfWeight, 0.3);
  assert.equal(low.conceptWeight, 0.35);
  assert.equal(mid.pTop1, 0.5);
  assert.equal(mid.prfWeight, 0.15);
  assert.equal(mid.conceptWeight, 0.175);
  assert.equal(high.pTop1, 1);
  assert.equal(high.prfWeight, 0);
  assert.equal(high.conceptWeight, 0);

  const calibrated = selectiveExpansionWeights(0.0, { top1Probability: 0.8 });
  assert.equal(calibrated.pTop1, 0.8);
  assert.ok(Math.abs(calibrated.prfWeight - 0.06) < 1e-6);
  assert.ok(Math.abs(calibrated.conceptWeight - 0.07) < 1e-6);

  const marginBlocked = selectiveExpansionWeights(0.42, { top1Margin: 0.30 });
  assert.equal(marginBlocked.prfWeight, 0);
  assert.equal(marginBlocked.conceptWeight, 0);

  const scopeBlocked = selectiveExpansionWeights(0.0, { hasScope: true });
  assert.equal(scopeBlocked.prfWeight, 0);
  assert.equal(scopeBlocked.conceptWeight, 0);

  const lexAtten = selectiveExpansionWeights(0.0, { top1Probability: 0.1, directLexMatch: true });
  assert.ok(Math.abs(lexAtten.prfWeight - (0.3 * 0.9 * 0.25)) < 1e-6);
  assert.ok(Math.abs(lexAtten.conceptWeight - (0.35 * 0.9 * 0.25)) < 1e-6);
});

test('v4 graded expansion reaches PRF and concept map on unscoped directLexMatch with 0.25x attenuation while hasScope and exact anchors block', async () => {
  const root = await tempDir('selective-exp-');
  const files = {
    'package.json': '{"name":"selective-fixture","type":"module"}\n',
    '.gitignore': '.simt/\n',
    'src/auth/login_timeout.mjs': '// login timeout login timeout jwt ttl\nexport function checkLoginTimeout() { return true; }\n',
    'src/auth/session_probe.mjs': '// login timeout login timeout jwt ttl\nexport function probeSession() { return true; }\n',
    'src/auth/renew.mjs': 'export function rotateTtlJwt() { return true; }\n',
    'src/auth/noise_a.mjs': '// login timeout filler unrelated placeholder\n',
    'src/auth/noise_b.mjs': '// login timeout filler unrelated placeholder\n',
  };
  for (let i = 0; i < 12; i += 1) files[`src/neutral_${i}.mjs`] = '// isolated notes\n';
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, content);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });
  const graph = await loadLiveGraph(root, {
    fielded: true,
    nativeLexical: true,
    binding: true,
    cochange: true,
    conceptMap: true,
  });

  const conceptRows = [
    { prose_term: 'login', code_term: 'jwt', ppmi: 2.1, support: 3 },
    { prose_term: 'timeout', code_term: 'ttl', ppmi: 1.9, support: 3 },
  ];
  const scopedTask = 'fix(auth): login timeout renewal';
  const task = 'login timeout renewal';

  const v3Result = await rankMapV2(root, graph, scopedTask, {
    commitIr: true,
    conceptMap: true,
    conceptRows,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
  });
  assert.equal(v3Result.feedback.reason, 'direct-lexical');
  assert.equal(v3Result.feedback.conceptExpansions.length, 0);

  const v4Scoped = await rankMapV2(root, graph, scopedTask, {
    commitIr: true,
    conceptMap: true,
    conceptRows,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    retrieval: 'v4',
    top1Probability: 0.1,
  });
  assert.equal(v4Scoped.feedback.expansion.length, 0);
  assert.equal(v4Scoped.feedback.conceptExpansions.length, 0);

  const v4Uncertain = await rankMapV2(root, graph, task, {
    commitIr: true,
    conceptMap: true,
    conceptRows,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    retrieval: 'v4',
    top1Probability: 0.1,
  });
  assert.ok(v4Uncertain.feedback.conceptExpansions.length > 0);
  assert.ok(v4Uncertain.feedback.expansion.length > 0);
  const weightSumUncertain = v4Uncertain.feedback.expansion.reduce((s, e) => s + e.weight, 0);
  assert.ok(Math.abs(weightSumUncertain - 0.0675) < 1e-4);

  const v4Confident = await rankMapV2(root, graph, task, {
    commitIr: true,
    conceptMap: true,
    conceptRows,
    qppFusion: true,
    sdm: true,
    hitsWalk: true,
    retrieval: 'v4',
    top1Probability: 0.8,
  });
  const weightSumConfident = v4Confident.feedback.expansion.reduce((s, e) => s + e.weight, 0);
  assert.ok(weightSumConfident < weightSumUncertain);
  assert.ok(Math.abs(weightSumConfident - 0.015) < 1e-4);

  // Exact anchors (path, quoted entity) still block expansion completely under v4.
  for (const anchored of ['update src/auth/renew.mjs for timeout', 'fix `checkLoginTimeout` renewal']) {
    const blocked = await rankMapV2(root, graph, anchored, {
      commitIr: true,
      conceptMap: true,
      conceptRows,
      qppFusion: true,
      sdm: true,
      hitsWalk: true,
      retrieval: 'v4',
      top1Probability: 0.1,
    });
    assert.equal(blocked.feedback.reason, 'exact-anchor');
    assert.equal(blocked.feedback.expansion.length, 0);
    assert.equal(blocked.feedback.conceptExpansions.length, 0);
  }
});
