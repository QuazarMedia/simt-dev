// WordPiece tokenizer driven by tokenizer.json. Reads its configuration
// (vocab, max_length, special tokens) from the file rather than hardcoding
// model-specific constants.
//
// The special-token ids come from `post_processor.special_tokens[name].ids`, which
// are ids. Looking one up in `vocabMap` (token text -> id) answers a different
// question: bert-base-uncased has tokens literally named "101" and "102", so the
// sequence was wrapped in their ids (7886 and 9402) instead of [CLS] and [SEP].

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const { ranges: controlRanges } = JSON.parse(readFileSync(new URL('./bert-controls.json', import.meta.url), 'utf8'));
const codePointEscape = (value) => `\\u{${value.toString(16)}}`;
const controlClass = controlRanges.map(([start, end]) => (start === end
  ? codePointEscape(start) : `${codePointEscape(start)}-${codePointEscape(end)}`)).join('');
const CONTROL = new RegExp(`[${controlClass}]`, 'gu');
const NON_ASCII = /[^\x20-\x7e]/u;
const ASTRAL = /[\u{10000}-\u{10ffff}]/u;
const WHITESPACE = /[ \t\n\r\p{Zs}\u2028\u2029]/u;
const PUNCTUATION = /[\x21-\x2f\x3a-\x40\x5b-\x60\x7b-\x7e\p{P}]/gu;

// The slow BERT reference isolates these Han blocks before lowercasing.
const HAN = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u{20000}-\u{2A6DF}\u{2A700}-\u{2B73F}\u{2B740}-\u{2B81F}\u{2B820}-\u{2CEAF}\u{2F800}-\u{2FA1F}]/u;

function* basicWord(text, { lowercase, stripAccents, clean }) {
  let word = text;
  if (NON_ASCII.test(word)) {
    if (clean) word = word.replace(CONTROL, '');
    word = word.normalize('NFC');
    if (lowercase) word = word.toLowerCase();
    if (stripAccents) word = word.normalize('NFD').replace(/\p{Mn}/gu, '');
  } else if (lowercase) {
    word = word.toLowerCase();
  }

  let start = 0;
  for (const match of word.matchAll(PUNCTUATION)) {
    if (match.index > start) yield word.slice(start, match.index);
    yield match[0];
    start = match.index + match[0].length;
  }
  if (start < word.length) yield word.slice(start);
}

function* basicTokens(text, boundaries, addedTokenIds, options) {
  let start = 0;
  for (const match of text.matchAll(boundaries)) {
    if (match.index > start) yield* basicWord(text.slice(start, match.index), options);
    if (match.groups.added) yield addedTokenIds.get(match[0]);
    else if (match.groups.han) yield* basicWord(match[0], options);
    start = match.index + match[0].length;
  }
  if (start < text.length) yield* basicWord(text.slice(start), options);
}

function wordPiece(word, vocab, prefix, maxChars) {
  let offsets = null;
  if (ASTRAL.test(word)) {
    offsets = [0];
    for (const character of word) {
      if (offsets.length > maxChars) return null;
      offsets.push(offsets[offsets.length - 1] + character.length);
    }
  }
  const length = offsets ? offsets.length - 1 : word.length;
  if (length > maxChars) return null;

  const out = [];
  let start = 0;
  while (start < length) {
    let end = length;
    let match = null;
    while (start < end) {
      const piece = offsets ? word.slice(offsets[start], offsets[end]) : word.slice(start, end);
      const candidate = (start === 0 ? '' : prefix) + piece;
      if (vocab.has(candidate)) { match = candidate; break; }
      end -= 1;
    }
    if (!match) return null;
    out.push(match);
    start = end;
  }
  return out;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function specialTokenId(cfg, vocabMap, name, fallback) {
  const declared = cfg.post_processor?.special_tokens?.[name]?.ids?.[0];
  if (Number.isInteger(declared)) return declared;
  const byName = vocabMap[name];
  if (Number.isInteger(byName)) return byName;
  return fallback;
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
  const unkToken = cfg.model.unk_token;
  const unkId = vocabMap[unkToken] ?? 100;
  const clsId = specialTokenId(cfg, vocabMap, '[CLS]', 101);
  const sepId = specialTokenId(cfg, vocabMap, '[SEP]', 102);
  const padId = Number.isInteger(cfg.padding?.pad_id) ? cfg.padding.pad_id : (vocabMap['[PAD]'] ?? 0);
  const wpPrefix = cfg.model.continuing_subword_prefix ?? '##';
  const wpMaxChars = cfg.model.max_input_chars_per_word ?? 100;
  const normalizer = cfg.normalizer ?? {};
  const lowercase = normalizer.lowercase ?? true;
  const clean = normalizer.clean_text !== false;
  const options = { lowercase, clean, stripAccents: normalizer.strip_accents ?? lowercase };
  // PreTrainedTokenizer splits on every added token (`no_split_token` is the whole
  // added-token map, not only the special ones), so the file's list is the source of
  // truth. A tokenizer.json without one still needs the BERT names it wraps sequences
  // in; those ids come from the same places as the endpoints above.
  const addedTokenIds = new Map();
  for (const token of cfg.added_tokens ?? []) {
    if (typeof token?.content === 'string' && Number.isInteger(token.id)) addedTokenIds.set(token.content, token.id);
  }
  for (const [name, id] of [['[PAD]', padId], ['[UNK]', unkId], ['[CLS]', clsId], ['[SEP]', sepId]]) {
    if (!addedTokenIds.has(name) && Number.isInteger(id)) addedTokenIds.set(name, id);
  }
  if (!addedTokenIds.has('[MASK]') && Number.isInteger(vocabMap['[MASK]'])) addedTokenIds.set('[MASK]', vocabMap['[MASK]']);
  const added = [...addedTokenIds.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|');
  const hanClass = clean ? `[${HAN.source}&&[^${controlClass}]]` : HAN.source;
  const han = normalizer.handle_chinese_chars !== false ? `|(?<han>${hanClass})` : '';
  const boundaries = new RegExp(`(?<added>${added})|${WHITESPACE.source}${han}`, 'gv');
  const contentLimit = maxLength - 2;

  function tokenize(text) {
    const content = [];
    if (contentLimit > 0) {
      for (const token of basicTokens(String(text ?? ''), boundaries, addedTokenIds, options)) {
        if (typeof token === 'number') {
          content.push(token);
        } else {
          const pieces = wordPiece(token, vocab, wpPrefix, wpMaxChars);
          if (!pieces) content.push(unkId);
          else for (const piece of pieces.slice(0, contentLimit - content.length)) content.push(vocabMap[piece] ?? unkId);
        }
        if (content.length >= contentLimit) break;
      }
    }
    const ids = [clsId, ...content, sepId];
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
