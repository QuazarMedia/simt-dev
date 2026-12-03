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

const MARK = /\p{M}/u;
const CONTROL = /\p{C}/u;
const PUNCTUATION = /\p{P}/u;

// BertTokenizer._is_chinese_char: Han ranges only. Kana and Hangul are not CJK to the
// reference tokenizer, so they stay in one word and WordPiece answers [UNK] for the run.
const CJK = /[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF\u{20000}-\u{2A6DF}\u{2A700}-\u{2B73F}\u{2B740}-\u{2B81F}\u{2B920}-\u{2CEAF}\u{2F800}-\u{2FA1F}]/u;

function isCJK(cp) {
  return CJK.test(String.fromCodePoint(cp));
}

// BertTokenizer._is_punctuation: the ASCII symbol ranges are punctuation even though
// Unicode classes them as symbols (S*) rather than punctuation (P*). Left inside the
// word they became a continuation piece (`a`, `##=`, `##b`), so operator-dense code
// tokenized as fragments instead of the tokens the model was trained on.
function isPunctuation(ch) {
  const cp = ch.codePointAt(0);
  if ((cp >= 33 && cp <= 47) || (cp >= 58 && cp <= 64) || (cp >= 91 && cp <= 96) || (cp >= 123 && cp <= 126)) return true;
  return PUNCTUATION.test(ch);
}

function isWhitespace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || /\p{Zs}/u.test(ch);
}

// BertNormalizer clean_text: whitespace becomes one space, and the control
// characters a file can carry (tabs are already whitespace) are dropped before
// they reach WordPiece and become [UNK] for no reason.
function cleanText(text) {
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp === 0 || cp === 0xfffd) continue;
    if (isWhitespace(ch)) out += ' ';
    else if (!CONTROL.test(ch)) out += ch;
  }
  return out;
}

function spaceChinese(text) {
  let out = '';
  for (const ch of text) {
    if (isCJK(ch.codePointAt(0))) out += ` ${ch} `;
    else out += ch;
  }
  return out;
}

// BertNormalizer strips accents for uncased vocabularies (`strip_accents: null`
// means "follow lowercase"), and the vocabulary proves it: bert-base-uncased has
// no accented token, but it does hold `cafe`. Without this, `café` becomes
// `caf` + [UNK] instead of the single token the model was trained on.
function stripAccents(text) {
  let out = '';
  for (const ch of text.normalize('NFD')) {
    if (!MARK.test(ch)) out += ch;
  }
  return out;
}

function normalize(text, { lowercase = true, strip_accents = null, handle_chinese_chars = true, clean_text = true } = {}) {
  let out = String(text ?? '');
  if (clean_text !== false) out = cleanText(out);
  if (handle_chinese_chars !== false) out = spaceChinese(out);
  if (lowercase) out = out.toLowerCase();
  const strip = strip_accents === null || strip_accents === undefined ? Boolean(lowercase) : strip_accents === true;
  return strip ? stripAccents(out) : out;
}

// BertBasicTokenizer: CJK characters stand alone, whitespace and punctuation
// split, and everything else - letters and digits in any script - stays in the
// word. The ASCII-only word class split `café` at the `é` and every non-Latin
// token became a fragment.
function preTokenize(text) {
  const tokens = [];
  let buf = '';
  const flush = () => {
    if (buf) { tokens.push(buf); buf = ''; }
  };
  for (const ch of text) {
    if (isCJK(ch.codePointAt(0))) {
      flush();
      tokens.push(ch);
    } else if (isWhitespace(ch)) {
      flush();
    } else if (isPunctuation(ch)) {
      flush();
      tokens.push(ch);
    } else if (!CONTROL.test(ch)) {
      buf += ch;
    }
  }
  flush();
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

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// PreTrainedTokenizer.tokenize splits on every added token before the basic tokenizer
// runs, and passes each one through by id. Without this, a source line that quotes
// `[CLS]` or `[SEP]` (this repository's own comments do) became `[`, `cls`, `]` instead
// of the single id the reference produces.
function splitAddedTokens(text, pattern, ids) {
  const parts = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    if (match.index > last) parts.push({ text: text.slice(last, match.index), id: null });
    parts.push({ text: match[0], id: ids.get(match[0]) });
    last = match.index + match[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), id: null });
  return parts;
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
  const normOpts = cfg.normalizer ?? {};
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
  const addedTokenPattern = new RegExp(
    `(${[...addedTokenIds.keys()].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|')})`,
    'g',
  );

  function tokenize(text) {
    const content = [];
    for (const part of splitAddedTokens(String(text ?? ''), addedTokenPattern, addedTokenIds)) {
      if (part.id !== null) {
        content.push(part.id);
        continue;
      }
      for (const pt of preTokenize(normalize(part.text, normOpts))) {
        const pieces = wordPiece(pt, vocab, wpPrefix, wpMaxChars);
        if (!pieces) content.push(unkId);
        else for (const piece of pieces) content.push(vocabMap[piece] ?? unkId);
      }
    }
    const ids = [clsId, ...content.slice(0, maxLength - 2), sepId];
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
