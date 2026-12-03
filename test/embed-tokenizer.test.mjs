// Golden tokenizer ids for the bundled model (simt-embed-v1-int8).
//
// Shape-only assertions pass with the sequence wrapped in the ids of the tokens
// *named* "101" and "102" instead of [CLS] and [SEP], which is exactly what
// shipped. So every case here asserts ids, not lengths.

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { createTokenizer } from '../packages/embed/src/tokenizer.mjs';
import { CLS_ID as CLS, SEP_ID as SEP, usedIds as used } from './fixture.mjs';

const MODEL_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'packages', 'embed', 'models', 'simt-embed-v1-int8');
const tokenizer = createTokenizer(MODEL_DIR);

const PAD = 0;

async function stageTokenizer(t, { postProcessor = true, maxLength = 8, extraVocab = {} } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'simt-tokenizer-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = {
    version: '1.0',
    truncation: { max_length: maxLength },
    padding: { pad_id: PAD },
    normalizer: { lowercase: true, strip_accents: null, handle_chinese_chars: true, clean_text: true },
    model: {
      type: 'WordPiece',
      unk_token: '[UNK]',
      continuing_subword_prefix: '##',
      max_input_chars_per_word: 100,
      vocab: { '[PAD]': PAD, '[UNK]': 1, a: 2, b: 3, '[CLS]': 5, '[SEP]': 6, ...extraVocab },
    },
    ...(postProcessor
      ? { post_processor: { type: 'TemplateProcessing', special_tokens: { '[CLS]': { ids: [5] }, '[SEP]': { ids: [6] } } } }
      : {}),
  };
  await writeFile(join(dir, 'tokenizer.json'), JSON.stringify(config));
  return createTokenizer(dir);
}

describe('tokenizer: special tokens are ids, not vocabulary words', () => {
  it('wraps the sequence in [CLS]=101 and [SEP]=102', () => {
    const { input_ids, attention_mask } = tokenizer.tokenize('x');
    assert.equal(input_ids[0], CLS);
    assert.equal(attention_mask[0], 1);
    assert.equal(input_ids[2], SEP);
    assert.equal(attention_mask[2], 1);
    assert.equal(input_ids[3], PAD);
    // The regression: 7886 is the id of the token whose text is "101", 9402 of "102".
    assert.notEqual(input_ids[0], 7886);
    assert.notEqual(input_ids[2], 9402);
  });

  it('takes the ids from post_processor.special_tokens', async (t) => {
    const staged = await stageTokenizer(t);
    assert.deepEqual(Array.from(staged.tokenize('a b').input_ids.slice(0, 5)), [5, 2, 3, 6, PAD]);
  });

  it('falls back to the vocabulary names when post_processor is absent', async (t) => {
    const staged = await stageTokenizer(t, { postProcessor: false });
    assert.deepEqual(Array.from(staged.tokenize('a').input_ids.slice(0, 4)), [5, 2, 6, PAD]);
  });

  it('pads with the configured pad id', async (t) => {
    const staged = await stageTokenizer(t);
    const { input_ids } = staged.tokenize('a');
    assert.equal(input_ids.length, 8);
    assert.deepEqual(Array.from(input_ids.slice(3)), [PAD, PAD, PAD, PAD, PAD]);
  });
});

describe('tokenizer: normalisation', () => {
  it('strips accents to the vocabulary word instead of emitting [UNK]', () => {
    assert.deepEqual(used(tokenizer.tokenize('café')), [CLS, 7668, SEP]);
    assert.deepEqual(used(tokenizer.tokenize('CAFÉ')), [CLS, 7668, SEP]);
    assert.deepEqual(used(tokenizer.tokenize('naïve')), [CLS, 15743, SEP]);
  });

  it('wordpieces an accent-stripped word the way the vocabulary splits it', () => {
    assert.deepEqual(used(tokenizer.tokenize('données')), [CLS, 2123, 24045, 2015, SEP]);
    assert.deepEqual(used(tokenizer.tokenize('Ölçüm')), [CLS, 19330, 24894, SEP]);
  });

  it('splits ASCII symbols as punctuation, not as continuation pieces', () => {
    // `+ < = > | ~ ^ $` are Unicode symbols, not punctuation; left in the word they
    // became `##=`-style continuations and the letter after them lost its word start.
    assert.deepEqual(used(tokenizer.tokenize('a+b')), [CLS, 1037, 1009, 1038, SEP]);
    assert.deepEqual(used(tokenizer.tokenize('x=1')), [CLS, 1060, 1027, 1015, SEP]);
    assert.deepEqual(used(tokenizer.tokenize('a===b')), [CLS, 1037, 1027, 1027, 1027, 1038, SEP]);
    assert.deepEqual(used(tokenizer.tokenize('a||b')), [CLS, 1037, 1064, 1064, 1038, SEP]);
    assert.deepEqual(used(tokenizer.tokenize('x!==null')), [CLS, 1060, 999, 1027, 1027, 19701, SEP]);
  });

  it('passes added tokens embedded in text through by id, as the reference does', () => {
    // The reference splits on its added tokens before the basic tokenizer runs, so a
    // comment that quotes `[CLS]` or `[SEP]` carries the id, not `[`, `cls`, `]`.
    assert.deepEqual(used(tokenizer.tokenize('see [CLS] and [SEP].')), [CLS, 2156, 101, 1998, 102, 1012, SEP]);
    assert.deepEqual(used(tokenizer.tokenize('[PAD] [MASK]')), [CLS, PAD, 103, SEP]);
    // Adjacency survives because the split happens before the word is tokenized.
    assert.deepEqual(used(tokenizer.tokenize('a[MASK]b')), [CLS, 1037, 103, 1038, SEP]);
  });

  it('splits added tokens through the fallback when the file lists none', async (t) => {
    const staged = await stageTokenizer(t, { postProcessor: false });
    assert.deepEqual(Array.from(staged.tokenize('a [CLS] b').input_ids.slice(0, 5)), [5, 2, 5, 3, 6]);
  });

  it('splits Han per character and keeps kana as one word', () => {
    // BertTokenizer._is_chinese_char covers Han only; kana reach WordPiece as a word,
    // so the second piece is a continuation rather than its own character.
    assert.deepEqual(used(tokenizer.tokenize('日本')), [CLS, 1864, 1876, SEP]);
    assert.deepEqual(used(tokenizer.tokenize('あい')), [CLS, 1646, 30173, SEP]);
  });

  it('keeps an ASCII path whole and splits only its punctuation', () => {
    const ids = used(tokenizer.tokenize('src/index/store.mjs'));
    assert.equal(ids[0], CLS);
    assert.equal(ids.at(-1), SEP);
    assert.ok(!ids.includes(100), 'an ASCII path must not produce [UNK]');
    assert.deepEqual(ids, [CLS, 5034, 2278, 1013, 5950, 1013, 3573, 1012, 1049, 22578, SEP]);
  });

  it('uses [CLS] [SEP] for empty and whitespace-only text', () => {
    for (const text of ['', '   ', '\n\t']) {
      const { input_ids, attention_mask } = tokenizer.tokenize(text);
      assert.deepEqual(Array.from(input_ids.slice(0, 3)), [CLS, SEP, PAD]);
      assert.deepEqual(Array.from(attention_mask.slice(0, 3)), [1, 1, 0]);
    }
  });

  it('emits [UNK] for a word longer than max_input_chars_per_word', () => {
    assert.deepEqual(used(tokenizer.tokenize('a'.repeat(101))), [CLS, 100, SEP]);
  });

  it('counts and slices astral characters as code points in WordPiece', async (t) => {
    const letter = '𐐨';
    const staged = await stageTokenizer(t, {
      maxLength: 128,
      extraVocab: { [letter]: 7, [`##${letter}`]: 8 },
    });
    assert.deepEqual(used(staged.tokenize(letter.repeat(100))), [5, 7, ...Array(99).fill(8), 6]);
    assert.deepEqual(used(staged.tokenize(letter.repeat(101))), [5, 1, 6]);
  });
});

describe('tokenizer: truncation and padding', () => {
  it('reads max_length from the file and pads every array to it', () => {
    assert.equal(tokenizer.maxLength, 128);
    const { input_ids, attention_mask, token_type_ids } = tokenizer.tokenize('a '.repeat(400));
    assert.equal(input_ids.length, 128);
    assert.equal(attention_mask.length, 128);
    assert.equal(token_type_ids.length, 128);
    assert.equal(attention_mask.reduce((sum, bit) => sum + bit, 0), 128);
    assert.equal(input_ids[0], CLS);
    assert.equal(input_ids[127], SEP);
  });
});
