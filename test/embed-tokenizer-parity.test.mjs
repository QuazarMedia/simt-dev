// Broader tokenizer parity: every case is a real line from this repository, encoded by
// Hugging Face's reference BertTokenizer (slow) with the bundled model's own vocabulary.
// The fixture is a snapshot - it does not follow later edits to the sampled files - so a
// tokenizer change is checked against the reference, not only against the golden ids
// already thought of.
//
// Regenerate with scripts/generate-embed-tokenizer-parity.py (needs `transformers`); that
// script's header names the exact command. Do not hand-edit the fixture.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createTokenizer } from '../packages/embed/src/tokenizer.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MODEL_DIR = resolve(HERE, '..', 'packages', 'embed', 'models', 'simt-embed-v1-int8');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'embed-tokenizer-parity.json'), 'utf8'));

const CLS = 101;
const SEP = 102;

describe('tokenizer parity with the reference BertTokenizer', () => {
  it('is a reference snapshot for this model and this truncation length', () => {
    assert.match(FIXTURE.reference.tokenizer, /^transformers\.BertTokenizer/);
    assert.equal(FIXTURE.reference.do_lower_case, true);
    assert.equal(FIXTURE.reference.strip_accents, true);
    assert.ok(FIXTURE.cases.length >= 200, `expected a broad fixture, got ${FIXTURE.cases.length}`);
    assert.equal(createTokenizer(MODEL_DIR).maxLength, FIXTURE.reference.max_length);
    for (const { text, ids } of FIXTURE.cases) {
      assert.equal(ids[0], CLS, `case does not start with [CLS]: ${text}`);
      assert.equal(ids[ids.length - 1], SEP, `case does not end with [SEP]: ${text}`);
    }
  });

  it('tokenizes every sampled source line exactly as the reference does', () => {
    const tokenizer = createTokenizer(MODEL_DIR);
    const mismatches = [];
    for (const { text, ids } of FIXTURE.cases) {
      const result = tokenizer.tokenize(text);
      let used = 0;
      for (const bit of result.attention_mask) used += bit;
      const got = Array.from(result.input_ids.slice(0, used));
      if (got.length !== ids.length || got.some((id, index) => id !== ids[index])) {
        mismatches.push({ text, expected: ids, got });
      }
    }
    assert.deepEqual(
      mismatches.slice(0, 5),
      [],
      `${mismatches.length} of ${FIXTURE.cases.length} lines diverge from the reference`,
    );
  });
});
