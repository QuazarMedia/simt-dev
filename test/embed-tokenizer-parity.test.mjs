// Source samples and edge cases encoded by the slow reference BertTokenizer
// with the bundled model's own vocabulary.
// `cases` are short lines; `full` carries the max-length shape for padding, the exact
// fit/truncate boundary, and inputs past the window. The fixture is a snapshot - it
// does not follow later edits to the sampled files - so a tokenizer change is checked
// against the reference, not only against the golden ids already thought of.
//
// Regenerate with scripts/generate-embed-tokenizer-parity.py (needs `transformers`); that
// script's header names the exact command. Do not hand-edit the fixture.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createTokenizer } from '../packages/embed/src/tokenizer.mjs';
import { CLS_ID as CLS, SEP_ID as SEP } from './fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MODEL_DIR = resolve(HERE, '..', 'packages', 'embed', 'models', 'simt-embed-v1-int8');
const FIXTURE = JSON.parse(readFileSync(join(HERE, 'fixtures', 'embed-tokenizer-parity.json'), 'utf8'));
const tokenizer = createTokenizer(MODEL_DIR);
const TENSORS = ['input_ids', 'attention_mask', 'token_type_ids'];

describe('tokenizer parity with the reference BertTokenizer', () => {
  it('is a reference snapshot for this model and this truncation length', () => {
    assert.match(FIXTURE.reference.tokenizer, /^transformers\.BertTokenizer/);
    assert.equal(FIXTURE.reference.transformers, '4.44.2');
    assert.equal(FIXTURE.reference.unicode_version, '13.0.0');
    assert.equal(FIXTURE.reference.do_lower_case, true);
    assert.equal(FIXTURE.reference.strip_accents, true);
    assert.ok(FIXTURE.cases.length >= 200, `expected a broad fixture, got ${FIXTURE.cases.length}`);
    assert.equal(tokenizer.maxLength, FIXTURE.reference.max_length);
    for (const { text, ids } of FIXTURE.cases) {
      assert.equal(ids[0], CLS, `case does not start with [CLS]: ${text}`);
      assert.equal(ids[ids.length - 1], SEP, `case does not end with [SEP]: ${text}`);
    }
  });

  it('pads short inputs and truncates long ones exactly as the reference does', () => {
    const full = FIXTURE.full;
    assert.ok(Array.isArray(full) && full.length >= 10, `expected full-shape cases, got ${full?.length}`);
    const window = FIXTURE.reference.max_length;
    const mismatches = [];
    const paddingLengths = new Set();
    let truncated = 0;
    let boundaries = 0;
    for (const entry of full) {
      const { text, kind, untruncated_tokens: before } = entry;
      const result = tokenizer.tokenize(text);
      const gotMask = Array.from(result.attention_mask);
      const used = gotMask.reduce((sum, bit) => sum + bit, 0);
      const expectedKind = before > window ? 'truncation' : before === window ? 'boundary' : 'padding';
      if (kind !== expectedKind) mismatches.push({ text, why: `kind ${kind}, expected ${expectedKind}` });
      const firstPad = gotMask.indexOf(0);
      if (kind === 'truncation') {
        truncated += 1;
        if (used !== window) mismatches.push({ text, why: `expected a full window, got ${used} tokens` });
      } else if (kind === 'boundary') {
        boundaries += 1;
        if (used !== window) mismatches.push({ text, why: `expected exactly ${window} tokens, got ${used}` });
        if (firstPad !== -1) mismatches.push({ text, why: `boundary case has ${window - used} pad entries` });
      } else {
        paddingLengths.add(before);
        if (used !== before) mismatches.push({ text, why: `expected ${before} tokens, got ${used}` });
        if (firstPad !== before) mismatches.push({ text, why: `first pad at ${firstPad}, expected ${before}` });
      }
      for (const field of TENSORS) {
        const actual = result[field];
        const expected = entry[field];
        const at = actual.findIndex((value, index) => value !== expected[index]);
        if (actual.length !== expected.length || at !== -1) {
          mismatches.push({ text, why: `${field} differs at ${at === -1 ? actual.length : at}` });
        }
      }
    }
    assert.ok(truncated >= 3, `fixture must contain inputs past the window, got ${truncated}`);
    assert.ok(boundaries >= 1, `fixture must contain a window of exactly ${window} tokens, got ${boundaries}`);
    assert.ok(paddingLengths.size >= 2, `padding must be checked at more than one offset, got ${[...paddingLengths]}`);
    assert.deepEqual(mismatches.slice(0, 5), [], `${mismatches.length} full-shape cases diverge from the reference`);
  });

  it('tokenizes every sampled source line exactly as the reference does', () => {
    const mismatches = [];
    for (const { text, ids, attention_mask: mask, token_type_ids: types } of FIXTURE.cases) {
      const result = tokenizer.tokenize(text);
      const pad = tokenizer.maxLength - ids.length;
      const zeros = Array(pad).fill(0);
      const expected = { input_ids: [...ids, ...zeros], attention_mask: [...mask, ...zeros], token_type_ids: [...types, ...zeros] };
      for (const field of TENSORS) {
        if (result[field].length !== expected[field].length
            || result[field].some((value, index) => value !== expected[field][index])) {
          mismatches.push({ text, field, expected: expected[field], got: Array.from(result[field]) });
        }
      }
    }
    assert.deepEqual(
      mismatches.slice(0, 5),
      [],
      `${mismatches.length} of ${FIXTURE.cases.length} lines diverge from the reference`,
    );
  });

  it('matches every tensor on Unicode, operator and added-token boundaries', () => {
    for (const entry of FIXTURE.edge_cases) {
      const got = tokenizer.tokenize(entry.text);
      for (const field of TENSORS) assert.deepEqual(Array.from(got[field]), entry[field], `${entry.name} ${field}`);
    }
  });
});
