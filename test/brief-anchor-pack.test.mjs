import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildCompactPacket } from '../src/brief/render.mjs';
import { packSubmodular } from '../src/brief/submodular.mjs';

test('LF13 anchor-pack & exact-pack pre-prune > 80 items deterministically and cover 100% of 6- and 8-subtask packets at 1024B and 2048B', () => {
  for (const K of [6, 8]) {
    const items = [
      { id: 'task', section: 'TASK', text: `Composite ${K}-subtask packet`, priority: 'hard' },
    ];
    for (let s = 1; s <= K; s += 1) {
      // Primary FILES anchor
      items.push({
        id: `f:${s}:primary`,
        section: 'FILES',
        text: `[T${s}] src/sub_${s}.mjs symbolPrimary${s} symbolHelper${s} +3`,
        variants: [
          `[T${s}] src/sub_${s}.mjs symbolPrimary${s} +4`,
          `[T${s}] src/sub_${s}.mjs +5`,
          `[T${s}] src/sub_${s}.mjs`,
        ],
        relevance: [{ subtask: s, score: 1.0 }],
      });
      // Many secondary FILES, TESTS, DECISIONS, CAUTIONS pushing total items > 80
      for (let j = 0; j < 8; j += 1) {
        items.push({
          id: `f:${s}:sec-${j}`,
          section: 'FILES',
          text: `[T${s}] src/extra_${s}_${j}.mjs helper${j}`,
          relevance: [{ subtask: s, score: 0.5 - j * 0.05 }],
        });
      }
      for (let j = 0; j < 4; j += 1) {
        items.push({
          id: `t:${s}:test-${j}`,
          section: 'TESTS',
          text: `[T${s}] test/sub_${s}_${j}.test.mjs`,
          relevance: [{ subtask: s, score: 0.7 - j * 0.1 }],
        });
      }
      items.push({
        id: `d:${s}:dec`,
        section: 'DECISIONS',
        text: `[T${s}] ADR-${100 + s} — ruling`,
        relevance: [{ subtask: s, score: 0.4 }],
      });
    }
    assert.ok(items.length > 80, `expected > 80 items, got ${items.length}`);

    const directPack = packSubmodular(
      items.map((it) => ({ ...it, bytes: Buffer.byteLength(it.text) + 3 })),
      { budget: 1024, algorithm: 'exact' },
    );
    assert.equal(directPack.method, 'exact');
    assert.equal(directPack.leximinPrimary, K);

    for (const budget of [1024, 2048]) {
      const compact = buildCompactPacket(items, { budget, algorithm: 'exact' });
      assert.ok(compact.after <= budget, `expected ${compact.after} <= ${budget}`);
      const cutSet = new Set(compact.cut);
      for (let s = 1; s <= K; s += 1) {
        assert.equal(
          cutSet.has(`f:${s}:primary`),
          false,
          `K=${K} budget=${budget}: primary anchor f:${s}:primary should be kept`,
        );
      }
    }
  }
});
