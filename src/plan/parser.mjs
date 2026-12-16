// Markdown tracker parser, tokenizer, and dependency linker.

export function unwrapLinks(value) {
  return String(value ?? '').replace(/\[([^\]]+)\]\((?:[^()\\]|\\.|\([^()]*\))*\)/g, '$1');
}

export function clean(cell) {
  return unwrapLinks(cell).replace(/\*\*/g, '').trim();
}

export function cleanToken(cell) {
  return unwrapLinks(cell).replace(/\*\*|__|`/g, '').trim();
}

export function optionalOf(cell, none) {
  const text = clean(cell);
  if (text === '') return '';
  return none.has(text.toLowerCase()) ? '' : text;
}

export function normHeader(cell) {
  return cleanToken(cell).toLowerCase().replace(/\s+/g, ' ');
}

export function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Drop parenthetical notes, repeatedly, after unwrapping markdown links so link targets are not mistaken for notes. */
export function stripNotes(value) {
  let text = unwrapLinks(value).replace(/\*\*/g, '').trim();
  let previous;
  do {
    previous = text;
    text = text.replace(/\s*\([^()]*\)/g, ' ');
  } while (text !== previous);
  return text.replace(/\s+/g, ' ').trim();
}

function splitList(text, separators) {
  if (separators === '') return text.trim() ? [text.trim()] : [];
  const parts = [];
  let current = '';
  for (const char of text) {
    if (separators.includes(char)) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

export function splitDepClauses(fmt, cell) {
  const raw = fmt.notes ? stripNotes(cell) : clean(cell);
  const stripped = cleanToken(raw);
  if (stripped === '' || fmt.empty.has(stripped.toLowerCase())) return [];
  const hasSemi = fmt.separators.includes(';');
  const clauses = hasSemi ? splitList(stripped, ';') : [stripped];
  const restSep = hasSemi ? fmt.separators.replace(/;/g, '') : fmt.separators;
  return clauses
    .map((clause) => splitList(clause, restSep).map((part) => cleanToken(part)).filter(Boolean))
    .filter((clause) => clause.length > 0);
}

export function keysOf(label) {
  const plain = cleanToken(label).toLowerCase();
  if (!plain) return [];
  const primary = plain.split(/\s*(?::|—|–|\s-\s)\s*/)[0].trim();
  const keys = new Set();
  for (const digits of primary.match(/\d+/g) ?? []) keys.add(digits);
  const primaryFlat = primary.replace(/[^a-z0-9]+/g, '');
  if (primaryFlat) keys.add(primaryFlat);
  const flat = plain.replace(/[^a-z0-9]+/g, '');
  if (flat) keys.add(flat);
  return [...keys];
}

function idsOf(fmt, cell) {
  const raw = fmt.notes ? stripNotes(cell) : clean(cell);
  return splitList(raw, fmt.separators)
    .map((part) => cleanToken(part))
    .filter((part) => fmt.idRe.test(part));
}

/**
 * The capability class or lane a slice is tagged with.
 *
 * A cell may read "S (L)" - a primary tier and the reviewer's - and may carry a note.
 * The tag is the first word of the cell without notes, lowercased.
 */
export function keyOf(cell, none = null) {
  const plain = cleanToken(stripNotes(cell));
  if (plain === '') return '';
  if (none !== null && none.has(plain.toLowerCase())) return '';
  return plain.split(/\s+/)[0].toLowerCase();
}

export function sliceKey(path, id) {
  return `${path}\0${id}`;
}

function countTicks(line, index) {
  let count = 0;
  while (index + count < line.length && line[index + count] === '`') count += 1;
  return count;
}

function hasClosingTicks(line, start, len) {
  for (let i = start; i < line.length; i += 1) {
    if (line[i] !== '`') continue;
    const run = countTicks(line, i);
    if (run === len) return true;
    i += run - 1;
  }
  return false;
}

/**
 * Split a markdown table row according to GFM rules:
 * - Multi-backtick code spans open and close only on matching backtick run lengths.
 * - Backslashes do not escape characters inside code spans.
 * - Outside code spans, `\|` escapes the pipe as cell content.
 * - Unclosed backtick runs are literal text.
 */
export function splitRow(line) {
  const cells = [];
  let current = '';
  let codeTicks = 0;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (codeTicks > 0) {
      if (char === '`') {
        const run = countTicks(line, i);
        current += line.slice(i, i + run);
        if (run === codeTicks) codeTicks = 0;
        i += run - 1;
        continue;
      }
      current += char;
      continue;
    }
    if (char === '\\' && i + 1 < line.length) {
      current += char + line[i + 1];
      i += 1;
      continue;
    }
    if (char === '`') {
      const run = countTicks(line, i);
      if (hasClosingTicks(line, i + run, run)) codeTicks = run;
      current += line.slice(i, i + run);
      i += run - 1;
      continue;
    }
    if (char === '|') {
      cells.push(current);
      current = '';
      continue;
    }
    current += char;
  }
  if (line.trim()) cells.push(current);
  let out = cells.map((cell) => cell.trim());
  if (out[0] === '') out = out.slice(1);
  if (out.length > 1 && out[out.length - 1] === '') out = out.slice(0, -1);
  return out;
}

export function isSeparator(line) {
  const trimmed = String(line ?? '').trim();
  if (!trimmed.includes('|')) return false;
  const cells = splitRow(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

export function findColumn(columns, names, fallback) {
  for (const name of names) {
    const index = columns.indexOf(name);
    if (index >= 0) return index;
  }
  if (!fallback) return -1;
  return columns.findIndex((column) => fallback.test(column));
}

function buildTable(pending) {
  const columns = splitRow(pending[0].line).map(normHeader);
  const rows = [];
  for (let i = 1; i < pending.length; i += 1) {
    if (isSeparator(pending[i].line)) continue;
    const cells = splitRow(pending[i].line);
    if (cells.every((cell) => cell === '')) continue;
    rows.push({ cells, line: pending[i].no });
  }
  return { columns, rows };
}

function isTracker(fmt, table) {
  const idIdx = findColumn(table.columns, fmt.idHeaders);
  const stateIdx = findColumn(table.columns, fmt.stateHeaders);
  if (idIdx < 0 || stateIdx < 0 || table.rows.length === 0) return false;
  let ids = 0;
  let states = 0;
  for (const row of table.rows) {
    if (fmt.idRe.test(cleanToken(row.cells[idIdx] ?? ''))) ids += 1;
    if (fmt.known.has(fmt.readState(row.cells[stateIdx] ?? ''))) states += 1;
  }
  const need = Math.min(2, table.rows.length);
  return ids >= need && states >= need;
}

function trackerRows(fmt, table, tableIndex) {
  const columns = table.columns;
  const idIdx = findColumn(columns, fmt.idHeaders);
  const stateIdx = findColumn(columns, fmt.stateHeaders);
  const depsIdx = findColumn(columns, fmt.dependsHeaders);
  const titleIdx = findColumn(columns, fmt.titleHeaders);
  const evidenceIdx = findColumn(columns, fmt.evidenceHeaders);
  const tierIdx = findColumn(columns, fmt.tierHeaders);
  const laneIdx = findColumn(columns, fmt.laneHeaders);
  const reviewerIdx = findColumn(columns, fmt.reviewerHeaders);
  const filesIdx = findColumn(columns, fmt.filesHeaders ?? []);
  const priorityIdx = findColumn(columns, fmt.priorityHeaders ?? []);
  const planIdx = findColumn(columns, fmt.planHeaders ?? []);
  const rows = [];
  const malformed = [];
  for (const row of table.rows) {
    const id = cleanToken(row.cells[idIdx] ?? '');
    const state = fmt.readState(row.cells[stateIdx] ?? '');
    if (row.cells.length !== columns.length) {
      malformed.push({
        line: row.line,
        id: fmt.idRe.test(id) ? id : null,
        tableIndex,
        reason: `expected ${columns.length} column(s), found ${row.cells.length}`,
      });
    } else if (!fmt.idRe.test(id)) {
      malformed.push({
        line: row.line,
        id: null,
        tableIndex,
        reason: `invalid slice id "${clean(row.cells[idIdx] ?? '')}"`,
      });
    } else if (!fmt.known.has(state)) {
      malformed.push({
        line: row.line,
        id,
        tableIndex,
        reason: `unknown state "${clean(row.cells[stateIdx] ?? '')}"`,
      });
    }
    if (!fmt.idRe.test(id)) continue;
    rows.push({
      id,
      line: row.line,
      tableIndex,
      idIdx,
      stateIdx,
      depsIdx,
      tierIdx,
      laneIdx,
      reviewerIdx,
      filesIdx,
      priorityIdx,
      planIdx,
      titleIdx: titleIdx === idIdx ? -1 : titleIdx,
      evidenceIdx,
      columnCount: columns.length,
      cells: row.cells,
    });
  }
  return { rows, malformed };
}

function waveRows(fmt, table) {
  const waveIdx = findColumn(table.columns, fmt.waveLabel);
  const slicesIdx = findColumn(table.columns, fmt.waveMembers);
  if (waveIdx < 0 || slicesIdx < 0) return [];
  return table.rows.map((row) => ({
    keys: keysOf(row.cells[waveIdx] ?? ''),
    ids: idsOf(fmt, row.cells[slicesIdx] ?? ''),
  }));
}

const ANY_HEADING_RE = /^(#{1,6})\s+(.*\S)\s*$/;

export function parseDocument(fmt, text) {
  const lines = text.split('\n');
  const allHeadings = [];
  const headings = [];
  const tables = [];
  let offset = 0;
  let fence = null;
  let pending = null;
  let pendingOuterPipe = true;
  const flush = () => {
    if (pending?.length) tables.push(buildTable(pending));
    pending = null;
    pendingOuterPipe = true;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (fence !== null) {
      const close = /^(`{3,}|~{3,})\s*$/.exec(trimmed);
      if (close && close[1][0] === fence.char && close[1].length >= fence.len) {
        fence = null;
        flush();
      }
      offset += line.length + 1;
      continue;
    }
    const openFence = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (openFence && !(openFence[1][0] === '`' && openFence[2].includes('`'))) {
      fence = { char: openFence[1][0], len: openFence[1].length };
      flush();
      offset += line.length + 1;
      continue;
    }
    if (trimmed.startsWith('|')) {
      if (!pending) pendingOuterPipe = true;
      (pending ??= []).push({ line, no: i + 1 });
    } else if (pending !== null && !pendingOuterPipe && trimmed !== '' && trimmed.includes('|')) {
      pending.push({ line, no: i + 1 });
    } else if (pending === null && trimmed.includes('|') && i + 1 < lines.length && isSeparator(lines[i + 1])) {
      pendingOuterPipe = false;
      pending = [{ line, no: i + 1 }];
    } else {
      flush();
      const heading = ANY_HEADING_RE.exec(line);
      if (heading) {
        const cleanHeadingText = heading[2].replace(/\s+#+\s*$/, '').trim();
        const entry = { depth: heading[1].length, text: cleanHeadingText, pos: offset };
        allHeadings.push(entry);
        if (entry.depth <= (fmt.sectionDepth ?? 3)) headings.push(entry);
      }
    }
    offset += line.length + 1;
  }
  flush();
  const rows = [];
  const malformedRows = [];
  const waves = [];
  const trackers = [];
  for (const table of tables) {
    if (isTracker(fmt, table)) {
      const tableIndex = trackers.length;
      const parsedTable = trackerRows(fmt, table, tableIndex);
      rows.push(...parsedTable.rows);
      malformedRows.push(...parsedTable.malformed);
      trackers.push(table.columns);
    } else {
      waves.push(...waveRows(fmt, table));
    }
  }
  return { headings, allHeadings, rows, malformedRows, waves, trackers };
}

function bestHeading(headings, id) {
  const word = new RegExp(`\\b${escapeRegExp(id)}\\b`);
  let best = null;
  for (const heading of headings) {
    const plain = cleanToken(heading.text);
    const stripped = plain.replace(/^\d+[.)]\s+/, '');
    const starts = stripped === id
      || stripped.startsWith(`${id} `)
      || stripped.startsWith(`${id}—`)
      || stripped.startsWith(`${id}–`)
      || stripped.startsWith(`${id}-`)
      || stripped.startsWith(`${id}:`);
    const rank = starts ? 0 : word.test(plain) ? 1 : 2;
    if (rank === 2) continue;
    if (!best || rank < best.rank || (rank === best.rank && heading.pos < best.pos)) {
      best = { ...heading, rank };
    }
  }
  return best;
}

export function sectionFor(doc, id) {
  const primary = bestHeading(doc.headings ?? [], id);
  const fallback = primary ? null : bestHeading(doc.allHeadings ?? [], id);
  const best = primary ?? fallback;
  if (!best) return null;
  const scopeHeadings = doc.allHeadings ?? doc.headings ?? [];
  const next = scopeHeadings.find((heading) => heading.pos > best.pos && heading.depth <= best.depth);
  return doc.text.slice(best.pos, next ? next.pos : doc.text.length).replace(/\s+$/, '');
}

function wavesOf(doc, id) {
  const keys = new Set();
  for (const wave of doc.waves) {
    if (!wave.ids.includes(id)) continue;
    for (const key of wave.keys) keys.add(key);
  }
  return [...keys];
}

function findDoc(docs, word, number, fmt) {
  const kind = fmt.byWord.get(word.toLowerCase());
  if (!kind) return null;
  const hits = docs.filter((doc) => doc.kind === kind && doc.number === number);
  return hits.length === 1 ? hits[0] : null;
}

function wavesByLabel(doc, label) {
  const want = new Set(keysOf(label));
  const ids = [];
  const seen = new Set();
  let hit = false;
  for (const wave of doc.waves) {
    if (!wave.keys.some((key) => want.has(key))) continue;
    hit = true;
    for (const id of wave.ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
  }
  return hit ? ids : null;
}

function pushWave(ids, doc, byKey, targets, unknown) {
  for (const id of ids) {
    if (byKey.has(sliceKey(doc.path, id))) targets.push({ id, doc: doc.name, path: doc.path, key: `${doc.name}:${id}` });
    else unknown.push(id);
  }
}

/**
 * How well a user's document reference names a document: 0 exact file name, 1 file name without
 * `.md`, 2 prefix up to a `-` or `.`, 3 any prefix, -1 no match, 4 no reference at all.
 *
 * A reference may be written the way `plan list` prints it: with or without `.md`, and as a
 * repository-relative or absolute path. The directory part is checked against `docPath` (which
 * the loader sets absolute) when the caller has it, so a path into `docs/plans/` does not select
 * a same-named file in `docs/reviews/`.
 */
export function docMatchRank(docName, want, docPath = null) {
  if (!want) return 4;
  const slash = want.lastIndexOf('/');
  const dir = slash >= 0 ? want.slice(0, slash).replace(/^(\.\/)+/, '').replace(/\/+$/, '') : '';
  const base = want.slice(slash + 1);
  if (!base) return -1;
  if (dir && docPath != null) {
    const docDir = docPath.includes('/') ? docPath.slice(0, docPath.lastIndexOf('/')) : '';
    const sameDir = dir === docDir || docDir.endsWith(`/${dir}`) || (docDir !== '' && dir.endsWith(`/${docDir}`));
    if (!sameDir) return -1;
  }
  if (docName === base) return 0;
  const stem = docName.replace(/\.md$/i, '');
  const wantStem = base.replace(/\.md$/i, '');
  if (stem === wantStem) return 1;
  if (stem.startsWith(`${wantStem}-`) || stem.startsWith(`${wantStem}.`)) return 2;
  if (stem.startsWith(wantStem)) return 3;
  return -1;
}

export function matchesDoc(sliceOrDoc, doc) {
  const want = doc == null ? '' : String(doc).trim();
  if (!want) return true;
  const name = sliceOrDoc.docName ?? sliceOrDoc.name ?? '';
  return docMatchRank(name, want, sliceOrDoc.docPath ?? sliceOrDoc.path ?? null) >= 0;
}

function findDocsByRef(docs, ref) {
  let bestRank = Infinity;
  let hits = [];
  for (const d of docs) {
    const rank = docMatchRank(d.name, ref, d.path);
    if (rank < 0) continue;
    if (rank < bestRank) {
      bestRank = rank;
      hits = [d];
    } else if (rank === bestRank) {
      hits.push(d);
    }
  }
  return hits;
}

const targetOf = (slice) => ({ id: slice.id, doc: slice.docName, path: slice.docPath, key: slice.key });

/**
 * The tracked document a `--plan` argument names: `<word> <number>` as a dependency writes it
 * (`plan 24`), or the document the way `plan list` prints it, with or without `.md` or as a path.
 *
 * @returns {{doc: object}|{error: string, candidates?: string[]}}
 */
export function resolveDocumentRef(fmt, docs, ref) {
  const want = String(ref ?? '').trim();
  if (want === '') return { error: 'no document named' };
  const numbered = /^([a-z][a-z0-9-]*?)s?\s+0*(\d+)$/i.exec(want);
  if (numbered && fmt.byWord.has(numbered[1].toLowerCase())) {
    const doc = findDoc(docs, numbered[1], Number(numbered[2]), fmt);
    return doc ? { doc } : { error: `no single tracked document is ${want}` };
  }
  const hits = findDocsByRef(docs, want);
  if (hits.length === 1) return { doc: hits[0] };
  if (hits.length === 0) return { error: `no tracked document is ${want}` };
  return { error: `${want} names ${hits.length} documents`, candidates: hits.map((doc) => doc.relativePath ?? doc.name) };
}

/**
 * The tracked document a row's cells name as its plan (ADR-337): its repository path, its file
 * name, or `<word> <number>`. The row's own document never counts, so a research row cannot
 * prove itself planned by naming the research it sits in.
 *
 * @returns {object|null} the first document named, or null
 */
export function namedDocument(fmt, docs, cells, own) {
  const text = cells.filter(Boolean).join(' ');
  if (text === '') return null;
  for (const doc of docs) {
    if (doc.path === own) continue;
    if (doc.relativePath && containsWhole(text, doc.relativePath)) return doc;
    // The bare file name may follow any directory, so a relative Markdown link still names it.
    if (containsWhole(text, doc.name, true)) return doc;
    if (doc.number != null) {
      const word = fmt.directories.find((dir) => dir.kind === doc.kind)?.word;
      if (word && new RegExp(`(?:^|[^A-Za-z0-9-])${escapeRegExp(word)}s?\\s+0*${doc.number}(?![0-9])`, 'i').test(text)) return doc;
    }
  }
  return null;
}

// A path names a file only as a whole: `0024-x.md` inside `old-0024-x.md` is another file.
function containsWhole(text, needle, afterDirectory = false) {
  const before = afterDirectory ? '[^A-Za-z0-9._-]' : '[^A-Za-z0-9._/-]';
  return new RegExp(`(?:^|${before})${escapeRegExp(needle)}(?![A-Za-z0-9._/-])`).test(text);
}

/**
 * The lookups a dependency cell is resolved against, built once per set of slices.
 *
 * `byKey` holds the first row of each `<document, id>`; `byId` groups those rows by id across
 * documents, so "does this bare id name exactly one row anywhere" is a map read, not a scan
 * of every slice per reference; `byDoc` keeps each document's rows in row order for ranges.
 */
export function indexSlices(slices) {
  const byKey = new Map();
  for (const slice of slices) {
    const key = sliceKey(slice.docPath, slice.id);
    if (!byKey.has(key)) byKey.set(key, slice);
  }
  const byId = new Map();
  const byDoc = new Map();
  for (const slice of byKey.values()) {
    if (!byId.has(slice.id)) byId.set(slice.id, new Map());
    byId.get(slice.id).set(slice.docPath, slice);
    if (!byDoc.has(slice.docPath)) byDoc.set(slice.docPath, []);
    byDoc.get(slice.docPath).push(slice);
  }
  return { byKey, byId, byDoc };
}

/**
 * The one row a bare id names from `home`: the row of that id in `home` itself, or, when the
 * caller did not name a document, the only row of that id in any document (ADR-279).
 * Two documents holding the id is ambiguous and resolves to nothing, so the lint can say
 * which documents compete instead of the linker picking one.
 */
function locate(id, home, index, anywhere) {
  const own = index.byKey.get(sliceKey(home.path, id));
  if (own) return own;
  if (!anywhere) return null;
  const hits = index.byId.get(id);
  return hits?.size === 1 ? hits.values().next().value : null;
}

/** Ways a tracker writes "every row from here to there". `-` is last so `U02–U16` and `A-1–A-5` split at the dash that separates ids. */
const RANGE_OPERATOR = /\s*(?:–|—|…|\.{2,3}|\bto\b|-)\s*/g;

function rangeEnds(token, fmt) {
  const ends = [];
  for (const operator of token.matchAll(RANGE_OPERATOR)) {
    const left = token.slice(0, operator.index).trim();
    const right = token.slice(operator.index + operator[0].length).trim();
    if (fmt.idRe.test(left) && fmt.idRe.test(right)) ends.push({ left, right });
  }
  return ends;
}

/**
 * `U02–U16`: every row of that prefix between the two ids, in the document that holds them.
 *
 * The endpoints must exist, and a reversed or mixed-prefix range is refused rather than
 * guessed at, but a gap between them is not an error: the range names the rows that are
 * there. Returns null when the token is not shaped like a range at all.
 */
function expandRange(token, home, index, fmt, anywhere) {
  const ends = rangeEnds(token, fmt);
  for (const { left, right } of ends) {
    const from = locate(left, home, index, anywhere);
    if (!from) continue;
    const to = index.byKey.get(sliceKey(from.docPath, right));
    if (!to) return { targets: [], unknown: [right] };
    if (from.prefix !== to.prefix || from.number > to.number) return { targets: [], unknown: [token] };
    const members = index.byDoc.get(from.docPath)
      .filter((slice) => slice.prefix === from.prefix && slice.number >= from.number && slice.number <= to.number);
    return { targets: members.map(targetOf), unknown: [] };
  }
  return ends.length > 0 ? { targets: [], unknown: [ends[0].left] } : null;
}

function lookup(token, home, index, fmt, anywhere) {
  const hit = locate(token, home, index, anywhere);
  if (hit) return { targets: [targetOf(hit)], unknown: [] };
  return expandRange(token, home, index, fmt, anywhere);
}

/**
 * Resolve one Depends-on cell to the rows it names.
 *
 * Every consumer reads this: the linker (readiness), the lint (unknown and ambiguous
 * dependencies) and `plan add` (refusing a dependency that names nothing), so a reference
 * one accepts is a reference all three accept.
 *
 * @returns {{targets: object[], unknown: string[]}}
 */
export function resolveDependencies(fmt, doc, cell, docs, index) {
  const targets = [];
  const unknown = [];
  const take = (found) => {
    targets.push(...found.targets);
    unknown.push(...found.unknown);
  };
  for (const clause of splitDepClauses(fmt, cell)) {
    let scope = null;
    for (const token of clause) {
      const cross = fmt.crossRe.exec(token);
      if (cross) {
        const target = findDoc(docs, cross[1], Number(cross[2]), fmt);
        const rest = cleanToken(cross[3]);
        if (!target) {
          unknown.push(token);
          scope = null;
          continue;
        }
        scope = target;
        const wave = fmt.groupRe.exec(rest);
        if (wave) {
          const ids = wavesByLabel(target, wave[1]);
          if (ids) pushWave(ids, target, index.byKey, targets, unknown);
          else unknown.push(token);
          continue;
        }
        const found = lookup(rest, target, index, fmt, false);
        if (found) take(found);
        else unknown.push(rest);
        continue;
      }
      const wave = fmt.groupRe.exec(token);
      const home = scope ?? doc;
      if (wave) {
        const ids = wavesByLabel(home, wave[1]);
        if (ids) pushWave(ids, home, index.byKey, targets, unknown);
        else unknown.push(token);
        continue;
      }
      // A clause that named a document keeps to it; a bare id with no document named may
      // live in any one document, provided it lives in only one.
      const found = lookup(token, home, index, fmt, scope === null);
      if (found) {
        take(found);
      } else if (token.includes(':')) {
        const colon = token.indexOf(':');
        const docRef = token.slice(0, colon).trim();
        const sliceId = token.slice(colon + 1).trim();
        const matching = docRef && sliceId ? findDocsByRef(docs, docRef) : [];
        const qualified = matching.length === 1 ? lookup(sliceId, matching[0], index, fmt, false) : null;
        if (qualified) {
          scope = matching[0];
          take(qualified);
        } else {
          unknown.push(token);
        }
      } else {
        const own = scope ? lookup(token, doc, index, fmt, false) : null;
        if (own) take(own);
        else unknown.push(token);
      }
    }
  }
  return { targets, unknown };
}

export function linkSlices(docs, fmt) {
  const slices = [];
  const byKey = new Map();
  const duplicateMap = new Map();
  for (const doc of docs) {
    doc.diagnostics = [];
    for (const row of doc.rows) {
      const stateRaw = row.stateIdx >= 0 ? clean(row.cells[row.stateIdx] ?? '') : '';
      const slice = {
        key: `${doc.name}:${row.id}`,
        id: row.id,
        docName: doc.name,
        docPath: doc.path,
        archived: Boolean(doc.archived),
        line: row.line,
        tableIndex: row.tableIndex,
        title: row.titleIdx >= 0 ? clean(row.cells[row.titleIdx] ?? '') : '',
        stateRaw,
        state: fmt.readState(stateRaw),
        dependsOn: row.depsIdx >= 0 ? clean(row.cells[row.depsIdx] ?? '') : '',
        tier: row.tierIdx >= 0 ? optionalOf(row.cells[row.tierIdx] ?? '', fmt.empty) : '',
        tierKey: row.tierIdx >= 0 ? keyOf(row.cells[row.tierIdx] ?? '', fmt.empty) : '',
        lane: row.laneIdx >= 0 ? optionalOf(row.cells[row.laneIdx] ?? '', fmt.empty) : '',
        laneKey: row.laneIdx >= 0 ? keyOf(row.cells[row.laneIdx] ?? '', fmt.empty) : '',
        reviewer: row.reviewerIdx >= 0 ? optionalOf(row.cells[row.reviewerIdx] ?? '', fmt.empty) : '',
        files: row.filesIdx >= 0 ? optionalOf(row.cells[row.filesIdx] ?? '', fmt.empty) : '',
        priority: row.priorityIdx >= 0 ? optionalOf(row.cells[row.priorityIdx] ?? '', fmt.empty) : '',
        plan: row.planIdx >= 0 ? optionalOf(row.cells[row.planIdx] ?? '', fmt.empty) : '',
        evidence: row.evidenceIdx >= 0 ? optionalOf(row.cells[row.evidenceIdx] ?? '', fmt.empty) : '',
        waves: wavesOf(doc, row.id),
        idIdx: row.idIdx,
        stateIdx: row.stateIdx,
        evidenceIdx: row.evidenceIdx,
        planIdx: row.planIdx,
        columnCount: row.columnCount,
        prefix: (row.id.match(/^[A-Za-z]+/) ?? [''])[0],
        number: Number((row.id.match(/\d+/) ?? ['0'])[0]),
        duplicate: false,
        doc,
      };
      slices.push(slice);
      const key = sliceKey(doc.path, slice.id);
      if (byKey.has(key)) {
        const first = byKey.get(key);
        first.duplicate = true;
        slice.duplicate = true;
        let diag = duplicateMap.get(key);
        if (!diag) {
          diag = {
            code: 'duplicate-slice-id',
            severity: 'error',
            doc: doc.name,
            path: doc.path,
            id: slice.id,
            lines: [first.line],
            message: '',
          };
          duplicateMap.set(key, diag);
          doc.diagnostics.push(diag);
        }
        diag.lines.push(slice.line);
        diag.message = `duplicate slice id ${slice.id} in ${doc.name} (lines ${diag.lines.join(', ')})`;
      } else {
        byKey.set(key, slice);
      }
    }
  }
  const diagnostics = [...duplicateMap.values()];
  const index = indexSlices(slices);
  for (const slice of slices) {
    const { targets, unknown } = resolveDependencies(fmt, slice.doc, slice.dependsOn, docs, index);
    slice.resolvedDeps = targets;
    slice.unknownDeps = unknown;
    slice.depsComplete = unknown.length === 0 && targets.every((dep) => fmt.satisfies.has(index.byKey.get(sliceKey(dep.path, dep.id))?.state));
    slice.ready = !slice.duplicate && slice.state === fmt.ready && slice.depsComplete;
  }
  return { slices, diagnostics };
}

export function parseSliceRef(rawId, doc = null) {
  const idStr = rawId == null ? '' : String(rawId).trim();
  const explicitDoc = doc == null ? '' : String(doc).trim();
  const colon = idStr.indexOf(':');
  if (colon > 0 && colon < idStr.length - 1) {
    const docRef = idStr.slice(0, colon).trim();
    const sliceId = idStr.slice(colon + 1).trim();
    return {
      rawId: idStr,
      id: sliceId,
      doc: explicitDoc || docRef,
      refDoc: docRef,
      explicitDoc: true,
      hasColon: true,
    };
  }
  return {
    rawId: idStr,
    id: idStr,
    doc: explicitDoc || null,
    refDoc: null,
    explicitDoc: explicitDoc !== '',
    hasColon: false,
  };
}

function filterByDoc(list, want) {
  let bestRank = Infinity;
  let hits = [];
  for (const slice of list) {
    const rank = docMatchRank(slice.docName, want, slice.docPath);
    if (rank < 0) continue;
    if (rank < bestRank) {
      bestRank = rank;
      hits = [slice];
    } else if (rank === bestRank) {
      hits.push(slice);
    }
  }
  return hits;
}

export function hitsFor(slices, rawId, doc = null, { includeArchived = false } = {}) {
  const ref = parseSliceRef(rawId, doc);
  if (ref.hasColon && !slices.some((slice) => slice.id === ref.rawId)) {
    // When both `<doc>:<id>` and `--doc` are provided and disagree, return empty so caller reports mismatch.
    if (doc && ref.refDoc && docMatchRank(ref.refDoc, doc) < 0 && docMatchRank(doc, ref.refDoc) < 0) {
      const sameDoc = slices.filter((s) => s.id === ref.id && matchesDoc(s, ref.refDoc) && matchesDoc(s, doc));
      if (sameDoc.length === 0) return [];
    }
  }
  const literalMatches = slices.filter((slice) => slice.id === ref.rawId);
  const targetId = literalMatches.length > 0 ? ref.rawId : ref.id;
  const targetDoc = literalMatches.length > 0 ? (doc == null ? null : String(doc).trim() || null) : ref.doc;
  const explicitDoc = literalMatches.length > 0 ? (doc != null && String(doc).trim() !== '') : ref.explicitDoc;

  const byId = slices.filter((slice) => slice.id === targetId);
  const active = byId.filter((slice) => !slice.archived);
  const pool = includeArchived
    ? byId
    : explicitDoc
      ? (active.some((s) => !targetDoc || docMatchRank(s.docName, targetDoc, s.docPath) >= 0) ? active : byId)
      : active;
  if (!targetDoc) return pool;
  return filterByDoc(pool, targetDoc);
}

export function compareSlice(a, b) {
  if (a.docName !== b.docName) return a.docName < b.docName ? -1 : 1;
  if (a.prefix !== b.prefix) return a.prefix < b.prefix ? -1 : 1;
  if (a.number !== b.number) return a.number - b.number;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
