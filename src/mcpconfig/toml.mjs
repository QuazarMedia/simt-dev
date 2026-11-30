// A TOML subset: enough to read and write the tables this tool owns, nothing more.
//
// Zero runtime dependencies means no TOML library (ADR-012), and a full parser is a
// surface this tool does not need: codex's `config.toml` is a file the REPOSITORY owns,
// and this tool only reads and writes the tables under its own container. The rule that
// keeps a hand-rolled parser honest: every line this subset cannot parse is reported
// with its number, so a file that grows beyond the subset reads as unreadable - named -
// rather than silently half-read. Lines the tool does not own are preserved raw by the
// writer, which is what makes "subset" safe on a file with a full TOML life of its own.

/**
 * Parse the subset: `[table]` headers (dotted), `[[array]]` array-of-tables headers,
 * `key = value` pairs, and values of basic strings, literal strings, booleans, integers
 * and single-line arrays of those.
 *
 * @returns {{tables: Map<string, object>, arrayTables: Map<string, object[]>, errors: Array<{line: number, table: string|null, text: string}>}}
 *   `tables` maps a dotted table name to its parsed keys. `arrayTables` maps a dotted
 *   array name to an array of parsed objects. `errors` names every line the subset
 *   cannot parse; the caller decides which of them make the file unreadable - an error
 *   inside a table this tool owns does, one outside it does not.
 */
export function parseToml(text) {
  const tables = new Map();
  const arrayTables = new Map();
  const errors = [];
  let currentTable = null;
  let currentArray = null;
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    if (line.startsWith('[[')) {
      const arrHeader = line.match(/^\[\[([A-Za-z0-9_.\-]+)\]\]$/);
      if (!arrHeader) {
        errors.push({ line: index + 1, table: currentTable ?? currentArray?.name ?? null, text: line });
        currentTable = null;
        currentArray = null;
        continue;
      }
      const name = arrHeader[1];
      if (!arrayTables.has(name)) arrayTables.set(name, []);
      const item = {};
      arrayTables.get(name).push(item);
      currentTable = null;
      currentArray = { name, item, sub: null };
      continue;
    }
    const header = line.match(/^\[([A-Za-z0-9_.\-]+)\]$/);
    if (header) {
      const name = header[1];
      if (currentArray && name.startsWith(`${currentArray.name}.`)) {
        currentArray.sub = name.slice(currentArray.name.length + 1);
        ensureDotted(currentArray.item, currentArray.sub);
        currentTable = null;
      } else {
        currentArray = null;
        currentTable = name;
        if (!tables.has(currentTable)) tables.set(currentTable, {});
      }
      continue;
    }
    const owner = currentTable ?? currentArray?.name ?? null;
    const kv = line.match(/^([A-Za-z0-9_.\-]+)\s*=\s*(.+)$/);
    if (!kv) {
      errors.push({ line: index + 1, table: owner, text: line });
      continue;
    }
    const { value, ok } = parseValue(kv[2]);
    if (!ok) {
      errors.push({ line: index + 1, table: owner, text: line });
      continue;
    }
    if (currentArray) {
      const target = currentArray.sub ? ensureDotted(currentArray.item, currentArray.sub) : currentArray.item;
      setDotted(target, kv[1], value);
    } else if (currentTable !== null) {
      if (!tables.has(currentTable)) tables.set(currentTable, {});
      setDotted(tables.get(currentTable), kv[1], value);
    }
  }
  return { tables, arrayTables, errors };
}

function ensureDotted(target, dotted) {
  let node = target;
  for (const part of dotted.split('.')) {
    if (node[part] === undefined || typeof node[part] !== 'object' || Array.isArray(node[part])) node[part] = {};
    node = node[part];
  }
  return node;
}

/** Assign `a.b.c` into a nested object, creating the intermediate tables. */
function setDotted(target, dotted, value) {
  const parts = dotted.split('.');
  let node = target;
  for (const part of parts.slice(0, -1)) {
    if (node[part] === undefined || typeof node[part] !== 'object') node[part] = {};
    node = node[part];
  }
  node[parts.at(-1)] = value;
}

/**
 * One TOML value from the subset. A trailing comment after a string is legal TOML and
 * the only place one can follow, so it is checked where it can occur.
 */
function parseValue(text) {
  const t = text.trim();
  if (t.startsWith('"')) return basicString(t);
  if (t.startsWith("'")) {
    // `''` is the escaped quote inside a literal string; walk it.
    let i = 1;
    while (i < t.length) {
      if (t[i] === "'" && t[i + 1] === "'") { i += 2; continue; }
      if (t[i] === "'") break;
      i += 1;
    }
    if (i >= t.length) return { value: null, ok: false };
    const rest = t.slice(i + 1).trim();
    if (rest !== '' && !rest.startsWith('#')) return { value: null, ok: false };
    return { value: t.slice(1, i).replace(/''/g, "'"), ok: true };
  }
  if (t === 'true') return { value: true, ok: true };
  if (t === 'false') return { value: false, ok: true };
  if (/^-?\d+$/.test(t)) return { value: Number(t), ok: true };
  if (t.startsWith('[')) {
    if (!t.endsWith(']')) return { value: null, ok: false };
    const inner = t.slice(1, -1).trim();
    if (inner === '') return { value: [], ok: true };
    const items = splitArray(inner);
    if (items === null) return { value: null, ok: false };
    const out = [];
    for (const item of items) {
      const { value, ok } = parseValue(item);
      if (!ok) return { value: null, ok: false };
      out.push(value);
    }
    return { value: out, ok: true };
  }
  return { value: null, ok: false };
}

/** Split an array body on commas that are not inside a string. */
function splitArray(inner) {
  const items = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote !== null) {
      current += ch;
      if (ch === '\\' && quote === '"') { current += inner[i + 1] ?? ''; i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === ',') {
      items.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (quote !== null) return null;
  const last = current.trim();
  if (last !== '') items.push(last);
  return items;
}

/**
 * Render a subset value to TOML text. The inverse of `parseValue`: strings, booleans,
 * integers and arrays of those - the same set the parser reads, so a written file is
 * always one this tool can read back.
 */
export function renderTomlValue(value) {
  if (typeof value === 'string') return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\t/g, '\\t')}"`;
  if (typeof value === 'boolean' || typeof value === 'number') return String(value);
  if (Array.isArray(value)) return `[${value.map((item) => renderTomlValue(item)).join(', ')}]`;
  throw new Error(`not in the TOML subset this tool writes: ${JSON.stringify(value)}`);
}

/**
 * Replace every table under `container` with `entries`; every other line stays byte for
 * byte, in its place. This is what makes the subset safe on a file with a full TOML life
 * of its own: the rewrite touches only the blocks this tool owns, and the second run over
 * a file it wrote produces identical bytes, which is what makes install idempotent.
 */
export function replaceOwnedTables(text, container, entries) {
  const ownedHeader = (line) => line === `[${container}]` || line.startsWith(`[${container}.`);
  const kept = [];
  let dropping = false;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      dropping = ownedHeader(line);
      if (!dropping) kept.push(raw);
      continue;
    }
    if (dropping) continue;
    kept.push(raw);
  }
  while (kept.length > 0 && kept.at(-1).trim() === '') kept.pop();
  for (const [name, obj] of Object.entries(entries)) {
    kept.push('');
    kept.push(`[${container}.${name}]`);
    for (const [key, value] of Object.entries(obj)) kept.push(`${key} = ${renderTomlValue(value)}`);
  }
  return `${kept.join('\n')}\n`;
}

/**
 * Replace `[[container]]` blocks matching `isOwned(parsedObj)` with `entries`,
 * preserving every other line and every non-owned `[[container]]` block byte for byte.
 */
export function replaceOwnedArrayTables(text, container, entries, isOwned) {
  const arrLine = `[[${container}]]`;
  const subPrefix = `[${container}.`;
  const blocks = [];
  let current = { ownedCandidate: false, lines: [] };

  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      if (current.ownedCandidate && !line.startsWith('[[') && line.startsWith(subPrefix)) {
        current.lines.push(raw);
        continue;
      }
      blocks.push(current);
      current = { ownedCandidate: line === arrLine, lines: [raw] };
      continue;
    }
    current.lines.push(raw);
  }
  blocks.push(current);

  const kept = [];
  for (const block of blocks) {
    if (block.ownedCandidate) {
      const parsed = parseToml(block.lines.join('\n'));
      const obj = parsed.arrayTables.get(container)?.[0] ?? null;
      if (obj && isOwned(obj)) continue;
    }
    kept.push(...block.lines);
  }

  while (kept.length > 0 && kept.at(-1).trim() === '') kept.pop();
  for (const obj of entries) {
    if (kept.length > 0) kept.push('');
    kept.push(arrLine);
    const subtables = [];
    for (const [key, value] of Object.entries(obj)) {
      if (value === undefined || value === null) continue;
      if (typeof value === 'object' && !Array.isArray(value)) {
        subtables.push([key, value]);
        continue;
      }
      kept.push(`${key} = ${renderTomlValue(value)}`);
    }
    for (const [subKey, subObj] of subtables) {
      kept.push(`[${container}.${subKey}]`);
      for (const [k, v] of Object.entries(subObj)) {
        if (v !== undefined && v !== null) kept.push(`${k} = ${renderTomlValue(v)}`);
      }
    }
  }
  return kept.length === 0 ? '' : `${kept.join('\n')}\n`;
}

/** A basic string with escapes, and the check that only a comment may follow it. */
function basicString(t) {
  let out = '';
  let i = 1;
  while (i < t.length) {
    const ch = t[i];
    if (ch === '\\') {
      const next = t[i + 1];
      const escapes = { n: '\n', t: '\t', r: '\r', '"': '"', '\\': '\\' };
      if (!(next in escapes)) return { value: null, ok: false };
      out += escapes[next];
      i += 2;
      continue;
    }
    if (ch === '"') {
      const rest = t.slice(i + 1).trim();
      if (rest !== '' && !rest.startsWith('#')) return { value: null, ok: false };
      return { value: out, ok: true };
    }
    out += ch;
    i += 1;
  }
  return { value: null, ok: false };
}
