// The one frontmatter block: an opening `---` line, a body, a closing `---` line,
// at the top of a document.
//
// Eleven call sites carried their own copy of the regex, and the copies disagreed
// about CRLF: two tolerated `\r\n`, nine assumed `\n`, so a document checked out
// with CRLF line endings parsed in one command and came back with the block glued
// to the body in another. The shape here is the superset: it tolerates CRLF, and it
// fixes what "the block" is, so a caller that asks for the block, the body or the
// stripped document gets all three from one match.
//
// The closing `---` is a whole line. A closing delimiter that was only "`---` at the
// start of a line" ended the block at `----` or `---x`, and an empty block (`---` then
// `---`) was not a block at all, so the first rule in the document's body closed it and
// the text between them was read as frontmatter. The empty interior is tried before the
// lazy one for the same reason.

const CLOSE = '---[ \\t]*(?=\\r?\\n|$)';

/** The block as written: the two `---` lines and what is between them. The line
 *  ending after the closing `---` is NOT part of the block, because a caller that
 *  swaps the block in place must leave that newline where the file had it. */
const BLOCK = new RegExp(`^---\\r?\\n(?:${CLOSE}|([\\s\\S]*?)\\r?\\n${CLOSE})`);
const STRIP = new RegExp(`${BLOCK.source}(?:\\r?\\n)*`);

/**
 * Split a leading frontmatter block from its document.
 *
 * @param {string} text
 * @returns {{front: string|null, body: string, block: string|null}}
 *   `front` is the interior between the `---` lines, `block` is the block as written,
 *   and `body` is the document after the block and the one line ending that follows
 *   it. All three are null-or-unchanged when the document carries no block.
 */
export function parseFrontmatter(text) {
  const raw = String(text ?? '');
  const m = BLOCK.exec(raw);
  if (!m) return { front: null, body: raw, block: null };
  const rest = raw.slice(m[0].length);
  const body = rest.startsWith('\r\n') ? rest.slice(2) : rest.startsWith('\n') ? rest.slice(1) : rest;
  return { front: m[1] ?? '', body, block: m[0] };
}

/** The block as written, or null when the document carries none. */
export function frontmatterBlock(text) {
  const m = BLOCK.exec(String(text ?? ''));
  return m ? m[0] : null;
}

/**
 * The document without its block, and without the line endings that followed it.
 *
 * The trailing-newline swallow lives here rather than in BLOCK on purpose: a strip
 * that left the blank lines in place would send a following `^`-anchored strip (the
 * H1 a region renderer drops) at a bare newline, and it would silently match nothing.
 */
export function stripFrontmatter(text) {
  return String(text ?? '').replace(STRIP, '');
}

// ---------------------------------------------------------------------------------------
// The fields of a skill's frontmatter, read as the YAML they are.
//
// A skill's description is the one string a client matches on, and every spelling YAML
// allows for a long one is in use: a plain scalar over several lines, a quoted one, a
// folded or literal block. A reader that took each line alone returned the first line of
// all of them, truncated at a `#` inside quotes, and stopped a folded scalar at its first
// blank line - and what it returned was projected into every adopter's AGENTS.md. This
// reads the subset a frontmatter block uses: a mapping of keys to scalars, one nested
// mapping (`metadata`), and collections kept as the text they were written as.
//
// It is lenient where YAML is strict, because a lint that refuses a file it cannot parse
// reports nothing about the rest of it: a quote that never closes, or text after the
// closing quote, or a `: ` inside a plain scalar reads as the text written. Anchors, tags
// and aliases are not interpreted.

/** A key at the start of a mapping entry. `key:value` with no space is a plain scalar in
 *  YAML, not an entry, so it is not one here. */
const KEY = /^([A-Za-z0-9_.-]+)[ \t]*:(?:[ \t]+(.*)|[ \t]*)$/;
const SEQUENCE_ITEM = /^-(?:[ \t]|$)/;
/** `|` or `>` with a chomping indicator and an indentation indicator in either order. */
const BLOCK_HEADER = /^([|>])(?:([1-9])([-+]?)|([-+])([1-9]?))?(?:[ \t]+#.*)?$/;
const NUMBER = /^(?:[-+]?(?:[0-9]+|\.[0-9]+|[0-9]+\.[0-9]*)(?:[eE][-+]?[0-9]+)?|0o[0-7]+|0x[0-9a-fA-F]+|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;

const indentOf = (line) => /^[ \t]*/.exec(line)[0].length;
const isBlank = (line) => line.trim() === '';

/**
 * Read the fields of a document's frontmatter.
 *
 * Values are strings whatever their YAML type, because the callers print, measure and
 * re-serialise them; the type is returned beside them so a check that cares (`metadata`
 * is a map of strings, `name` is not a number) can ask.
 *
 * @param {string} text the whole document
 * @returns {{meta: Record<string, any>, present: string[], body: string,
 *            kinds: Record<string, string>, metadataKinds: Record<string, string>}}
 *   `kinds` maps each key to `string`, `number`, `boolean`, `null`, `mapping` or
 *   `collection`; `meta.metadata` is an object whenever the key is present.
 */
export function readFrontmatter(text) {
  const { front, body } = parseFrontmatter(String(text ?? '').replace(/^﻿/, ''));
  const meta = {};
  const present = [];
  const kinds = {};
  let metadataKinds = {};
  if (front === null) return { meta, present, body, kinds, metadataKinds };

  const lines = front.split(/\r?\n/);
  for (const entry of readMapping(lines, 0, lines.length, 0)) {
    if (!present.includes(entry.key)) present.push(entry.key);
    meta[entry.key] = entry.value;
    kinds[entry.key] = entry.kind;
    if (entry.key === 'metadata') {
      const nested = entry.entries ?? [];
      meta.metadata = Object.fromEntries(nested.map((e) => [e.key, e.value]));
      metadataKinds = Object.fromEntries(nested.map((e) => [e.key, e.kind]));
    }
  }
  return { meta, present, body, kinds, metadataKinds };
}

/** The entries of the mapping whose keys sit at `indent`, within lines [from, to). */
function readMapping(lines, from, to, indent) {
  const entries = [];
  for (let i = from; i < to; i += 1) {
    if (indentOf(lines[i]) !== indent) continue;
    const field = KEY.exec(lines[i].slice(indent));
    if (field === null) continue;
    const { entry, end } = readValue(lines, i, to, indent, field[2] ?? '');
    entries.push({ key: field[1], ...entry });
    i = end;
  }
  return entries;
}

/**
 * The value of the entry on `lines[at]`, whose key sits at `indent` and whose text after
 * the colon is `rest`. `end` is the last line the value occupies.
 */
function readValue(lines, at, to, indent, rest) {
  const text = rest.trim();
  if (text === '' || text.startsWith('#')) return readNested(lines, at, to, indent);
  const header = BLOCK_HEADER.exec(text);
  if (header !== null) return readBlockScalar(lines, at, to, indent, header);
  const read =
    text[0] === '"' || text[0] === "'"
      ? readQuoted(lines, at, to, text)
      : text[0] === '[' || text[0] === '{'
        ? readFlow(lines, at, to, text)
        : null;
  return read ?? readPlain(lines, at, to, indent, text);
}

/** A value that starts on the lines after its key: a sequence, a mapping or a scalar. */
function readNested(lines, at, to, indent) {
  let last = -1;
  let first = -1;
  for (let i = at + 1; i < to; i += 1) {
    const line = lines[i];
    if (isBlank(line) || line.trim().startsWith('#')) continue;
    const here = indentOf(line);
    // A sequence may sit at the key's own indent, which a mapping may not.
    if (here > indent || (here === indent && SEQUENCE_ITEM.test(line.slice(here)))) {
      if (first < 0) first = i;
      last = i;
    } else {
      break;
    }
  }
  if (first < 0) return { entry: { value: '', kind: 'null' }, end: at };

  const head = lines[first];
  const here = indentOf(head);
  const raw = lines
    .slice(first, last + 1)
    .map((line) => line.slice(Math.min(here, indentOf(line))))
    .join('\n')
    .trim();
  if (SEQUENCE_ITEM.test(head.slice(here))) return { entry: { value: raw, kind: 'collection' }, end: last };
  if (KEY.test(head.slice(here))) {
    return { entry: { value: raw, kind: 'mapping', entries: readMapping(lines, first, last + 1, here) }, end: last };
  }
  return readValue(lines, first, to, indent, head.trim());
}

function plainKind(value) {
  if (value === '' || /^(?:~|null|Null|NULL)$/.test(value)) return 'null';
  if (/^(?:true|True|TRUE|false|False|FALSE)$/.test(value)) return 'boolean';
  return NUMBER.test(value) ? 'number' : 'string';
}

/** The text before a comment, and whether a comment ended it. A `#` starts one only after
 *  whitespace, which is what keeps `C#` and a URL fragment in the value. */
function cutComment(text) {
  const at = /(?:^|[ \t])#/.exec(text);
  return at === null ? { text: text.trim(), commented: false } : { text: text.slice(0, at.index).trim(), commented: true };
}

function readPlain(lines, at, to, indent, text) {
  const first = cutComment(text);
  let value = first.text;
  let commented = first.commented;
  let end = at;
  let blanks = 0;
  for (let i = at + 1; i < to && !commented; i += 1) {
    const line = lines[i];
    if (isBlank(line)) {
      blanks += 1;
      continue;
    }
    if (indentOf(line) <= indent || line.trim().startsWith('#')) break;
    const next = cutComment(line.trim());
    value += (blanks === 0 ? ' ' : '\n'.repeat(blanks)) + next.text;
    commented = next.commented;
    blanks = 0;
    end = i;
  }
  return { entry: { value, kind: plainKind(value) }, end };
}

const SIMPLE_ESCAPES = {
  0: '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\v', f: '\f', r: '\r', e: '\x1b',
  ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\u0085', _: ' ', L: ' ', P: ' ',
};
const HEX_ESCAPES = { x: 2, u: 4, U: 8 };

/** The escape whose letter is `line[at]`, and how many characters after the backslash it used. */
function decodeEscape(line, at) {
  const letter = line[at];
  if (Object.hasOwn(SIMPLE_ESCAPES, letter)) return { text: SIMPLE_ESCAPES[letter], used: 1 };
  const digits = Object.hasOwn(HEX_ESCAPES, letter) ? HEX_ESCAPES[letter] : 0;
  const hex = line.slice(at + 1, at + 1 + digits);
  if (digits > 0 && hex.length === digits && /^[0-9a-fA-F]+$/.test(hex) && Number.parseInt(hex, 16) <= 0x10ffff) {
    return { text: String.fromCodePoint(Number.parseInt(hex, 16)), used: 1 + digits };
  }
  return { text: `\\${letter}`, used: 1 };
}

/**
 * A quoted scalar, which may run over several lines. A line break folds to a space, a
 * blank line to a newline, and whitespace around the break is not part of the value. Null
 * when the quote never closes or is followed by anything but a comment, so the caller reads
 * the line as written.
 */
function readQuoted(lines, at, to, text) {
  const quote = text[0];
  let value = '';
  let escaped = 0;
  let line = text.slice(1);
  for (let i = at; ; ) {
    let escapedBreak = false;
    for (let j = 0; j < line.length; j += 1) {
      const c = line[j];
      if (c === quote && quote === "'" && line[j + 1] === "'") {
        value += "'";
        escaped = value.length;
        j += 1;
      } else if (c === quote) {
        const tail = line.slice(j + 1).trim();
        if (tail !== '' && !tail.startsWith('#')) return null;
        return { entry: { value, kind: 'string' }, end: i };
      } else if (c === '\\' && quote === '"') {
        if (j + 1 === line.length) {
          escapedBreak = true;
        } else {
          const decoded = decodeEscape(line, j + 1);
          value += decoded.text;
          escaped = value.length;
          j += decoded.used;
        }
      } else {
        value += c;
      }
    }
    if (!escapedBreak) {
      let keep = value.length;
      while (keep > escaped && /[ \t]/.test(value[keep - 1])) keep -= 1;
      value = value.slice(0, keep);
    }
    let next = i + 1;
    while (next < to && isBlank(lines[next])) next += 1;
    if (next >= to) return null;
    const blanks = next - i - 1;
    value += blanks > 0 ? '\n'.repeat(blanks) : escapedBreak ? '' : ' ';
    i = next;
    line = lines[i].replace(/^[ \t]+/, '');
  }
}

/** Fold the lines of a `>` scalar: a break between two ordinary lines is a space, blank
 *  lines are newlines, and a more-indented line keeps the breaks around it. */
function foldLines(content) {
  let value = '';
  let previous = null;
  let blanks = 0;
  for (const line of content) {
    if (line === '') {
      blanks += 1;
      continue;
    }
    const more = /^[ \t]/.test(line);
    if (previous === null) value += '\n'.repeat(blanks) + line;
    else if (!more && previous === 'text') value += (blanks === 0 ? ' ' : '\n'.repeat(blanks)) + line;
    else value += '\n'.repeat(blanks + 1) + line;
    previous = more ? 'more' : 'text';
    blanks = 0;
  }
  return value;
}

function readBlockScalar(lines, at, to, indent, header) {
  const folded = header[1] === '>';
  const digit = header[2] ?? header[5] ?? '';
  const chomp = header[3] || header[4] || '';
  let blockIndent = digit === '' ? null : indent + Number(digit);
  const content = [];
  let end = at;
  for (let i = at + 1; i < to; i += 1) {
    const line = lines[i];
    if (isBlank(line)) {
      content.push('');
    } else {
      const here = indentOf(line);
      if (blockIndent === null) {
        if (here <= indent) break;
        blockIndent = here;
      } else if (here < blockIndent) {
        break;
      }
      content.push(line.slice(blockIndent));
    }
    end = i;
  }
  let trailing = 0;
  while (content.length > 0 && content[content.length - 1] === '') {
    content.pop();
    trailing += 1;
  }
  const text = folded ? foldLines(content) : content.join('\n');
  let value = '';
  if (content.length === 0) value = chomp === '+' ? '\n'.repeat(trailing) : '';
  else if (chomp === '-') value = text;
  else value = `${text}\n${chomp === '+' ? '\n'.repeat(trailing) : ''}`;
  return { entry: { value, kind: 'string' }, end };
}

/** Where the bracket that opens `text` closes, or -1 when it does not. */
function flowEnd(text) {
  let depth = 0;
  let quote = null;
  for (let j = 0; j < text.length; j += 1) {
    const c = text[j];
    if (quote !== null) {
      if (c === '\\' && quote === '"') j += 1;
      else if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '[' || c === '{') {
      depth += 1;
    } else if ((c === ']' || c === '}') && --depth === 0) {
      return j + 1;
    }
  }
  return -1;
}

/** The entries of a flow mapping of scalars, or null when it holds anything else. */
function flowEntries(value) {
  const pieces = [];
  let piece = '';
  let quote = null;
  for (const c of value.slice(1, -1)) {
    if (quote !== null) {
      if (c === quote) quote = null;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '[' || c === '{') {
      return null;
    } else if (c === ',') {
      pieces.push(piece);
      piece = '';
      continue;
    }
    piece += c;
  }
  if (piece.trim() !== '') pieces.push(piece);
  const entries = [];
  for (const raw of pieces) {
    const text = raw.trim();
    const key = /^(?:"([^"]*)"|'([^']*)'|([A-Za-z0-9_.-]+))[ \t]*:(?:[ \t]+(.*))?$/.exec(text);
    if (key === null) return null;
    const rest = (key[4] ?? '').trim();
    const read = rest[0] === '"' || rest[0] === "'" ? readQuoted([rest], 0, 1, rest) : null;
    const entry = read?.entry ?? { value: rest, kind: plainKind(rest) };
    entries.push({ key: key[1] ?? key[2] ?? key[3], value: entry.value, kind: entry.kind });
  }
  return entries;
}

/** A `[...]` or `{...}` value, kept as written; a mapping of scalars also yields its entries. */
function readFlow(lines, at, to, text) {
  let joined = text;
  let i = at;
  while (flowEnd(joined) < 0) {
    i += 1;
    if (i >= to) return null;
    joined += ` ${lines[i].trim()}`;
  }
  const stop = flowEnd(joined);
  const tail = joined.slice(stop).trim();
  if (tail !== '' && !tail.startsWith('#')) return null;
  const value = joined.slice(0, stop);
  const entries = value[0] === '{' ? flowEntries(value) : null;
  return { entry: entries === null ? { value, kind: 'collection' } : { value, kind: 'mapping', entries }, end: i };
}
