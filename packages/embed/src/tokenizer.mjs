// WordPiece tokenizer driven by tokenizer.json. Reads its configuration
// (vocab, max_length, special tokens) from the file rather than hardcoding
// model-specific constants.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function isCJK(cp) {
  return (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf)
    || (cp >= 0x20000 && cp <= 0x2a6df) || (cp >= 0x3000 && cp <= 0x30ff)
    || (cp >= 0xac00 && cp <= 0xd7af);
}

function normalize(text, { lowercase = true, handle_chinese_chars = true } = {}) {
  let out = '';
  for (const ch of text) {
    if (handle_chinese_chars && isCJK(ch.codePointAt(0))) {
      out += ` ${ch} `;
    } else {
      out += ch;
    }
  }
  out = out.normalize('NFC');
  return lowercase ? out.toLowerCase() : out;
}

function preTokenize(text) {
  const tokens = [];
  let buf = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    const isWord = (cp >= 0x61 && cp <= 0x7a) || (cp >= 0x30 && cp <= 0x39);
    if (isWord) {
      buf += ch;
    } else {
      if (buf) { tokens.push(buf); buf = ''; }
      if (ch !== ' ') tokens.push(ch);
    }
  }
  if (buf) tokens.push(buf);
  return tokens;
}

function wordPiece(word, vocab, prefix = '##', maxChars = 100) {
  if (word.length > maxChars) return null;
  const out = [];
  let start = 0;
  while (start < word.length) {
    let end = word.length;
    let match = null;
    while (start < end) {
      const candidate = (start === 0 ? '' : prefix) + word.slice(start, end);
      if (vocab.has(candidate)) { match = candidate; break; }
      end -= 1;
    }
    if (!match) return null;
    out.push(match);
    start = end;
  }
  return out;
}

/**
 * @param {string} modelDir Path to a directory containing tokenizer.json.
 * @returns {{tokenize(text: string): {input_ids: Int32Array, attention_mask: Int32Array, token_type_ids: Int32Array}, maxLength: number}}
 */
export function createTokenizer(modelDir) {
  const cfg = JSON.parse(readFileSync(join(modelDir, 'tokenizer.json'), 'utf8'));
  const vocabMap = cfg.model.vocab;
  const vocab = new Set(Object.keys(vocabMap));
  const maxLength = cfg.truncation?.max_length ?? 128;
  const unkId = vocabMap[cfg.model.unk_token] ?? 100;
  const clsId = vocabMap[cfg.post_processor?.special_tokens?.[Object.keys(cfg.post_processor?.special_tokens ?? { '[CLS]': 1 })[0]]?.ids?.[0]] ?? 101;
  const sepId = vocabMap[cfg.post_processor?.special_tokens?.[Object.keys(cfg.post_processor?.special_tokens ?? { '[SEP]': 1 })[1]]?.ids?.[0]] ?? 102;
  const padId = cfg.padding?.pad_id ?? 0;
  const wpPrefix = cfg.model.continuing_subword_prefix ?? '##';
  const wpMaxChars = cfg.model.max_input_chars_per_word ?? 100;
  const normOpts = cfg.normalizer ?? {};

  function tokenize(text) {
    const normed = normalize(text, normOpts);
    const pre = preTokenize(normed);
    const wpTokens = [];
    for (const pt of pre) {
      if (pt.length === 1 && !/[a-z0-9]/.test(pt)) {
        wpTokens.push(vocab.has(pt) ? pt : cfg.model.unk_token);
      } else {
        const pieces = wordPiece(pt, vocab, wpPrefix, wpMaxChars);
        if (pieces) wpTokens.push(...pieces);
        else wpTokens.push(cfg.model.unk_token);
      }
    }
    const content = wpTokens.slice(0, maxLength - 2);
    const ids = [clsId, ...content.map((t) => vocabMap[t] ?? unkId), sepId];
    const input_ids = new Int32Array(maxLength).fill(padId);
    const attention_mask = new Int32Array(maxLength);
    const token_type_ids = new Int32Array(maxLength);
    for (let i = 0; i < ids.length; i++) {
      input_ids[i] = ids[i];
      attention_mask[i] = 1;
    }
    return { input_ids, attention_mask, token_type_ids };
  }

  return { tokenize, maxLength };
}
