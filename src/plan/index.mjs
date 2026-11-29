// Plan and tracker index.
//
// An agent resuming a long plan should read one slice, not the document. Which
// directories are read, which columns count, and which words count as done are
// the repository's template (src/plan/template.mjs). The tracker template
// delivered with the tool reads docs/plans, docs/research and docs/reviews and treats `done`
// as complete.
// A dependency may name another document (``) or one of its
// waves (` Wave 0`). Ids that follow a document prefix stay in that
// document: `, S50` is two slices of the review. A parenthetical
// is a note, not a dependency — `S47 (optional)` waits on S47, and the pack
// test named beside S01 is not a ninth wave member. The words `review` and
// `wave` are the delivered template's; another template names its own.
//
// Only a state the template marks as satisfying a dependency unblocks anything.
// In the delivered template that is `complete`, which the older tracker wrote
// as `done`. `accepted` means the slice was left open on purpose.
//
// The section is located when a slice is chosen, from headings recorded while
// the file was read. Status and dependency checks never touch it: a 1 MB
// section that belongs to a later slice is not copied into the index.

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { CLI } from '../name.mjs';
import { commitJournal, journaledWriteFile } from '../journal.mjs';
import { withWriteLock } from '../write/lock.mjs';
import { loadFormat } from './template.mjs';

function clean(cell) {
  return String(cell ?? '').replace(/\*\*/g, '').trim();
}

/**
 * A free-text cell where a dash is the template's way of writing "none".
 *
 * `—`, `-` and `n/a` sit in a table to say the column does not apply. Printing one as a
 * value - `reviewer —`, `tier —` - reads as a reviewer or a tier called dash.
 */
function optionalOf(cell, none) {
  const text = clean(cell);
  if (text === '') return '';
  return none.has(text.toLowerCase()) ? '' : text;
}

function normHeader(cell) {
  return clean(cell).toLowerCase().replace(/\s+/g, ' ');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Drop parenthetical notes, repeatedly, so a note that itself contains a note goes too. */
function stripNotes(value) {
  let text = clean(value);
  let previous;
  do {
    previous = text;
    text = text.replace(/\s*\([^()]*\)/g, ' ');
  } while (text !== previous);
  return text.replace(/\s+/g, ' ').trim();
}

function splitList(text, separators) {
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

function tokensOf(fmt, cell) {
  const stripped = fmt.notes ? stripNotes(cell) : clean(cell);
  if (stripped === '' || fmt.empty.has(stripped.toLowerCase())) return [];
  return splitList(stripped, fmt.separators);
}

function keysOf(label) {
  const plain = clean(label).toLowerCase();
  const keys = new Set();
  for (const digits of plain.match(/\d+/g) ?? []) keys.add(digits);
  const flat = plain.replace(/[^a-z0-9]+/g, '');
  if (flat) keys.add(flat);
  return [...keys];
}

function idsOf(fmt, cell) {
  const stripped = fmt.notes ? stripNotes(cell) : clean(cell);
  return splitList(stripped, fmt.separators).filter((part) => fmt.idRe.test(part));
}

function docNumber(name) {
  const match = name.match(/(\d+)/);
  return match ? Number(match[1]) : null;
}

/**
 * The capability class a slice is tagged with (review: tiers).
 *
 * A cell may read "S (L)" - a primary tier and the reviewer's - and may carry a note.
 * The tag is the first word of the cell without notes, lowercased: a filter is about
 * which class does the work, and the reviewer is a second fact, not the first.
 */
function keyOf(cell, none = null) {
  const plain = stripNotes(cell);
  if (plain === '') return '';
  // A dash in a tier or a lane column is the same statement the dependency column makes
  // with one: none. Without this it becomes a class named "—", counted beside the real ones.
  if (none !== null && none.has(plain.toLowerCase())) return '';
  return plain.split(/\s+/)[0].toLowerCase();
}

/** The wave labels a slice belongs to, from the wave tables the template names. */
function wavesOf(doc, id) {
  const keys = new Set();
  for (const wave of doc.waves) {
    if (!wave.ids.includes(id)) continue;
    for (const key of wave.keys) keys.add(key);
  }
  return [...keys];
}

function sliceKey(path, id) {
  return `${path}\0${id}`;
}

/**
 * Split a markdown table row.
 *
 * A leading empty cell is the pipe that opens the row. Exactly one trailing
 * empty cell is the pipe that closes it. A further empty cell is real: the
 * evidence column is often blank, and stripping every trailing empty would
 * delete it and shift the state into the wrong column.
 *
 * A pipe inside a code span is content, not a separator: an evidence cell may
 * carry a command line with a pipe in it, and splitting there shifts every
 * later cell left by one. Backticks toggle the span; a
 * `\|` escape is content in either mode.
 */
function splitRow(line) {
  const cells = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];
    if (char === '\\' && i + 1 < line.length) {
      current += char + line[i + 1];
      i += 1;
      continue;
    }
    if (char === '`') {
      inCode = !inCode;
      current += char;
      continue;
    }
    if (char === '|' && !inCode) {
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

function isSeparator(line) {
  const trimmed = line.trim();
  return trimmed.startsWith('|') && trimmed.endsWith('|') && /^[\s|:-]+$/.test(trimmed) && trimmed.includes('---');
}

function findColumn(columns, names, fallback) {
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
    if (fmt.idRe.test(clean(row.cells[idIdx] ?? ''))) ids += 1;
    if (fmt.known.has(fmt.readState(row.cells[stateIdx] ?? ''))) states += 1;
  }
  const need = Math.min(2, table.rows.length);
  // Both thresholds, so a prose table that happens to contain one id-shaped
  // cell and the word "done" is not an index. One row is a tracker only when
  // that row is an id in a known state.
  return ids >= need && states >= need;
}

function trackerRows(fmt, table) {
  const columns = table.columns;
  const idIdx = findColumn(columns, fmt.idHeaders);
  const stateIdx = findColumn(columns, fmt.stateHeaders);
  const depsIdx = findColumn(columns, fmt.dependsHeaders);
  const titleIdx = findColumn(columns, fmt.titleHeaders);
  const evidenceIdx = findColumn(columns, fmt.evidenceHeaders);
  const tierIdx = findColumn(columns, fmt.tierHeaders);
  const laneIdx = findColumn(columns, fmt.laneHeaders);
  const reviewerIdx = findColumn(columns, fmt.reviewerHeaders);
  const rows = [];
  for (const row of table.rows) {
    const id = clean(row.cells[idIdx] ?? '');
    if (!fmt.idRe.test(id)) continue;
    rows.push({
      id,
      line: row.line,
      idIdx,
      stateIdx,
      depsIdx,
      tierIdx,
      laneIdx,
      reviewerIdx,
      titleIdx: titleIdx === idIdx ? -1 : titleIdx,
      evidenceIdx,
      columnCount: columns.length,
      cells: row.cells,
    });
  }
  return rows;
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

function parseDocument(fmt, text) {
  const lines = text.split('\n');
  const headings = [];
  const tables = [];
  let offset = 0;
  let fence = false;
  let pending = null;
  const flush = () => {
    if (pending?.length) tables.push(buildTable(pending));
    pending = null;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      fence = !fence;
      flush();
    } else if (!fence && trimmed.startsWith('|')) {
      (pending ??= []).push({ line, no: i + 1 });
    } else if (!fence) {
      flush();
      const heading = fmt.headingRe.exec(line);
      if (heading) headings.push({ depth: heading[1].length, text: heading[2], pos: offset });
    }
    offset += line.length + 1;
  }
  flush();
  const rows = [];
  const waves = [];
  const trackers = [];
  for (const table of tables) {
    if (isTracker(fmt, table)) {
      rows.push(...trackerRows(fmt, table));
      // The header row, kept for `plan labels`: which column a key matched is a
      // fact about this document, and every other caller works from the cells.
      trackers.push(table.columns);
    } else {
      waves.push(...waveRows(fmt, table));
    }
  }
  return { headings, rows, waves, trackers };
}

function sectionFor(doc, id) {
  // A heading that starts with the id is the slice. A later mention of the same
  // id (`Phase 1` while the id is `1`) is only a fallback, and only when nothing
  // starts with it — otherwise the earlier heading wins and the section is the
  // wrong one.
  const word = new RegExp(`\\b${escapeRegExp(id)}\\b`);
  let best = null;
  for (const heading of doc.headings) {
    const stripped = heading.text.replace(/^\d+[.)]\s+/, '');
    const starts = stripped === id
      || stripped.startsWith(`${id} `)
      || stripped.startsWith(`${id}—`)
      || stripped.startsWith(`${id}–`)
      || stripped.startsWith(`${id}-`)
      || stripped.startsWith(`${id}:`);
    const rank = starts ? 0 : word.test(heading.text) ? 1 : 2;
    if (rank === 2) continue;
    if (!best || rank < best.rank || (rank === best.rank && heading.pos < best.pos)) {
      best = { ...heading, rank };
    }
  }
  if (!best) return null;
  const next = doc.headings.find((heading) => heading.pos > best.pos && heading.depth <= best.depth);
  return doc.text.slice(best.pos, next ? next.pos : doc.text.length).replace(/\s+$/, '');
}

async function readKind(root, dir, fmt) {
  let names;
  try {
    // Recursive: a finished plan or review lives in `archive/`, and a tracker that stops
    // reading it reports a smaller repository rather than a finished one (ADR-136).
    names = (await readdir(join(root, dir.path), { recursive: true })).filter((name) => name.endsWith('.md')).sort();
  } catch {
    return [];
  }
  const loaded = await Promise.all(names.map(async (name) => {
    try {
      return [name, await readFile(join(root, dir.path, name), 'utf8')];
    } catch {
      return null;
    }
  }));
  const docs = [];
  for (const entry of loaded) {
    if (!entry) continue;
    const [rel, text] = entry;
    const name = rel.split('/').pop();
    const parsed = parseDocument(fmt, text);
    if (parsed.rows.length === 0) continue;
    docs.push({
      kind: dir.kind,
      name,
      path: join(root, dir.path, rel),
      number: docNumber(name),
      text,
      ...parsed,
    });
  }
  return docs;
}

async function readDocs(root, fmt) {
  const groups = await Promise.all(fmt.directories.map((dir) => readKind(root, dir, fmt)));
  return groups.flat();
}

function findDoc(docs, word, number, fmt) {
  const kind = fmt.byWord.get(word.toLowerCase());
  if (!kind) return null;
  const hits = docs.filter((doc) => doc.kind === kind && doc.number === number);
  // Two documents with the same number would make `` a guess.
  // Missing is an unknown dependency, which blocks, and a guess would unblock
  // a slice against the wrong tracker.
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
    if (byKey.has(sliceKey(doc.path, id))) targets.push({ id, doc: doc.name, path: doc.path });
    else unknown.push(id);
  }
}

function resolveDeps(doc, cell, docs, byKey, fmt) {
  const targets = [];
  const unknown = [];
  let scope = null;
  for (const token of tokensOf(fmt, cell)) {
    const cross = fmt.crossRe.exec(token);
    if (cross) {
      const target = findDoc(docs, cross[1], Number(cross[2]), fmt);
      const rest = cross[3].trim();
      if (!target) {
        unknown.push(token);
        scope = null;
        continue;
      }
      scope = target;
      const wave = fmt.groupRe.exec(rest);
      if (wave) {
        const ids = wavesByLabel(target, wave[1]);
        if (ids) pushWave(ids, target, byKey, targets, unknown);
        else unknown.push(token);
      } else if (byKey.has(sliceKey(target.path, rest))) {
        targets.push({ id: rest, doc: target.name, path: target.path });
      } else {
        unknown.push(rest);
      }
      continue;
    }
    const wave = fmt.groupRe.exec(token);
    const home = scope ?? doc;
    if (wave) {
      const ids = wavesByLabel(home, wave[1]);
      if (ids) pushWave(ids, home, byKey, targets, unknown);
      else unknown.push(token);
      continue;
    }
    if (byKey.has(sliceKey(home.path, token))) {
      targets.push({ id: token, doc: home.name, path: home.path });
    } else if (scope && byKey.has(sliceKey(doc.path, token))) {
      targets.push({ id: token, doc: doc.name, path: doc.path });
    } else {
      unknown.push(token);
    }
  }
  return { targets, unknown };
}

function linkSlices(docs, fmt) {
  const slices = [];
  const byKey = new Map();
  for (const doc of docs) {
    for (const row of doc.rows) {
      const stateRaw = row.stateIdx >= 0 ? clean(row.cells[row.stateIdx] ?? '') : '';
      const slice = {
        id: row.id,
        docName: doc.name,
        docPath: doc.path,
        line: row.line,
        title: row.titleIdx >= 0 ? clean(row.cells[row.titleIdx] ?? '') : '',
        stateRaw,
        state: fmt.readState(stateRaw),
        dependsOn: row.depsIdx >= 0 ? clean(row.cells[row.depsIdx] ?? '') : '',
        tier: row.tierIdx >= 0 ? optionalOf(row.cells[row.tierIdx] ?? '', fmt.empty) : '',
        tierKey: row.tierIdx >= 0 ? keyOf(row.cells[row.tierIdx] ?? '', fmt.empty) : '',
        lane: row.laneIdx >= 0 ? optionalOf(row.cells[row.laneIdx] ?? '', fmt.empty) : '',
        laneKey: row.laneIdx >= 0 ? keyOf(row.cells[row.laneIdx] ?? '', fmt.empty) : '',
        reviewer: row.reviewerIdx >= 0 ? optionalOf(row.cells[row.reviewerIdx] ?? '', fmt.empty) : '',
        waves: wavesOf(doc, row.id),
        idIdx: row.idIdx,
        stateIdx: row.stateIdx,
        evidenceIdx: row.evidenceIdx,
        columnCount: row.columnCount,
        prefix: (row.id.match(/^[A-Za-z]+/) ?? [''])[0],
        number: Number((row.id.match(/\d+/) ?? ['0'])[0]),
        doc,
      };
      slices.push(slice);
      const key = sliceKey(doc.path, slice.id);
      if (!byKey.has(key)) byKey.set(key, slice);
    }
  }
  for (const slice of slices) {
    const { targets, unknown } = resolveDeps(slice.doc, slice.dependsOn, docs, byKey, fmt);
    slice.resolvedDeps = targets;
    slice.unknownDeps = unknown;
    slice.depsComplete = unknown.length === 0 && targets.every((dep) => fmt.satisfies.has(byKey.get(sliceKey(dep.path, dep.id))?.state));
    slice.ready = slice.state === fmt.ready && slice.depsComplete;
  }
  return slices;
}

function compareSlice(a, b) {
  if (a.docName !== b.docName) return a.docName < b.docName ? -1 : 1;
  if (a.prefix !== b.prefix) return a.prefix < b.prefix ? -1 : 1;
  if (a.number !== b.number) return a.number - b.number;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function rankCounts(counts, order) {
  return Object.keys(counts).sort((a, b) => {
    const ai = order.indexOf(a);
    const bi = order.indexOf(b);
    if (ai !== -1 || bi !== -1) return (ai === -1 ? order.length : ai) - (bi === -1 ? order.length : bi);
    return a < b ? -1 : 1;
  });
}

export async function loadPlanState(root) {
  const loaded = await loadFormat(root);
  if (loaded.error) return { root, error: loaded.error, remedy: loaded.remedy };
  const docs = await readDocs(root, loaded.format);
  const slices = linkSlices(docs, loaded.format);
  return { root, docs, slices, format: loaded.format };
}

function matchesDoc(slice, doc) {
  if (doc === null || doc === undefined || String(doc).trim() === '') return true;
  const want = String(doc).trim();
  return slice.docName === want || slice.docName.startsWith(want);
}

function hitsFor(slices, id, doc = null) {
  const byId = slices.filter((slice) => slice.id === id);
  if (doc === null || doc === undefined || String(doc).trim() === '') return byId;
  const want = String(doc).trim();
  const exact = byId.filter((slice) => slice.docName === want);
  if (exact.length > 0) return exact;
  return byId.filter((slice) => slice.docName.startsWith(want));
}

function missing(id, doc = null) {
  const where = doc ? ` in ${doc}` : '';
  return { error: `no tracked slice named ${id}${where}`, remedy: `run: ${CLI} plan status` };
}

function ambiguous(id, hits) {
  const names = hits.map((hit) => hit.docName).join(', ');
  return {
    error: `${id} appears in ${hits.length} documents: ${names}`,
    remedy: `run: ${CLI} plan status`,
    candidates: hits.map((hit) => hit.docName),
  };
}

/**
 * Which header each tracker column matched, and what this repository configured.
 *
 * The question it answers: a tracker with a `Sizing` column and no `plans` key reports no
 * tier for any slice, and `plan next --tier L` then answers "no queued slices in tier L" —
 * exactly what a tracker with no L slices answers. Those two states are indistinguishable
 * from the result, and only one of them is fixable by naming the column in `simt.json`.
 * This report names the unmatched column and the key it could be given, so an agent that
 * cannot make the tool read a table can fix the config instead of the code.
 */
export async function planLabels(root) {
  const loaded = await loadPlanState(root);
  if (loaded.error) return loaded;
  const { docs, format } = loaded;
  const known = {
    id: format.idHeaders,
    tier: format.tierHeaders,
    lane: format.laneHeaders,
    reviewer: format.reviewerHeaders,
    state: format.stateHeaders,
    depends: format.dependsHeaders,
    title: format.titleHeaders,
    evidence: format.evidenceHeaders,
  };
  const documents = docs.map((doc) => {
    const columns = doc.trackers[0] ?? [];
    const matched = {};
    const used = new Set();
    for (const [key, headers] of Object.entries(known)) {
      const index = findColumn(columns, headers);
      matched[key] = index >= 0 ? columns[index] : null;
      if (index >= 0) used.add(index);
    }
    return {
      name: doc.name,
      path: doc.path,
      columns,
      matched,
      unmatched: columns.filter((_, index) => !used.has(index)),
    };
  });
  return {
    root,
    template: format.name,
    source: format.source,
    configured: format.source.endsWith(' plans'),
    directories: format.directories.map((dir) => dir.path),
    columns: known,
    wave: { label: format.waveLabel, members: format.waveMembers },
    states: format.stateNames,
    documents,
  };
}

/**
 * How much of a tracker is done, from the states the tracker declares.
 *
 * Done is a position, not a list of names: everything at or after the first state that
 * satisfies a dependency counts. In the shipped template that is Complete and Accepted,
 * so a slice accepted without a separate row saying complete is not reported as
 * outstanding work - and a tracker that renames its states still measures itself.
 */
function progressOf(counts, format) {
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  const from = format.order.findIndex((id) => format.satisfies.has(id));
  let done = 0;
  for (const [state, count] of Object.entries(counts)) {
    if (from >= 0 && format.order.indexOf(state) >= from) done += count;
  }
  return {
    total,
    done,
    remaining: total - done,
    // A tracker with no rows has no share to report; `null` rather than a flattering 100.
    percent: total === 0 ? null : Math.round((done / total) * 100),
  };
}

export async function planStatus(root) {
  const loaded = await loadPlanState(root);
  if (loaded.error) return loaded;
  const { slices, docs, format } = loaded;
  const documents = docs.map((doc) => {
    const own = slices.filter((slice) => slice.docPath === doc.path);
    const counts = {};
    for (const slice of own) counts[slice.state] = (counts[slice.state] ?? 0) + 1;
    // A tier counts under the tag the tracker wrote, so `L (S)` is one L slice and the
    // line reads against the table without the reader translating case.
    const tiers = {};
    const labels = new Map();
    let untagged = 0;
    for (const slice of own) {
      if (slice.tierKey === '') {
        untagged += 1;
        continue;
      }
      // Grouped by the class, shown as the author wrote it once: `S (L)` and `S` are the
      // same class, and reporting them apart would split one tier into two counts.
      if (!labels.has(slice.tierKey)) {
        labels.set(slice.tierKey, slice.tier.trim().split(/\s+/)[0] || slice.tierKey);
      }
      const label = labels.get(slice.tierKey);
      tiers[label] = (tiers[label] ?? 0) + 1;
    }
    // A wave row counts the slices it names that this tracker actually tracks: a table may
    // name an id that was renamed, and an untracked name is not a slice.
    const tracked = new Set(own.map((slice) => slice.id));
    const waves = {};
    for (const wave of doc.waves) {
      // One row is one wave. Its label yields several keys (`0` and `0foundation`), which
      // is what `--wave` matches against; counting under each would report the row twice.
      const key = wave.keys[0];
      if (key === undefined) continue;
      const hits = wave.ids.filter((id) => tracked.has(id)).length;
      if (hits > 0) waves[key] = (waves[key] ?? 0) + hits;
    }
    // Lanes count the same way tiers do, and are read the same way: a lane is a
    // subsystem, so the count answers "how much work does this file set own".
    const lanes = {};
    const laneLabels = new Map();
    let unlaned = 0;
    for (const slice of own) {
      if (slice.laneKey === '') {
        unlaned += 1;
        continue;
      }
      if (!laneLabels.has(slice.laneKey)) {
        laneLabels.set(slice.laneKey, slice.lane.trim().split(/\s+/)[0] || slice.laneKey);
      }
      const label = laneLabels.get(slice.laneKey);
      lanes[label] = (lanes[label] ?? 0) + 1;
    }
    return {
      name: doc.name,
      path: doc.path,
      kind: doc.kind,
      number: doc.number,
      slices: own.length,
      counts,
      progress: progressOf(counts, format),
      tiers,
      untagged,
      waves,
      lanes,
      unlaned,
    };
  });
  const totals = {};
  const tierTotals = {};
  const waveTotals = {};
  const laneTotals = {};
  for (const doc of documents) {
    for (const [state, count] of Object.entries(doc.counts)) totals[state] = (totals[state] ?? 0) + count;
    for (const [tier, count] of Object.entries(doc.tiers)) tierTotals[tier] = (tierTotals[tier] ?? 0) + count;
    for (const [wave, count] of Object.entries(doc.waves)) waveTotals[wave] = (waveTotals[wave] ?? 0) + count;
    for (const [lane, count] of Object.entries(doc.lanes)) laneTotals[lane] = (laneTotals[lane] ?? 0) + count;
  }
  return {
    root,
    template: format.name,
    directories: format.directories.map((dir) => dir.path),
    stateOrder: format.order,
    documents,
    totals,
    progress: progressOf(totals, format),
    tiers: tierTotals,
    untagged: documents.reduce((sum, doc) => sum + doc.untagged, 0),
    waves: waveTotals,
    lanes: laneTotals,
    unlaned: documents.reduce((sum, doc) => sum + doc.unlaned, 0),
    ready: slices.filter((slice) => slice.ready).length,
  };
}

function publicSlice(slice) {
  const section = sectionFor(slice.doc, slice.id);
  return {
    id: slice.id,
    doc: slice.docName,
    path: slice.docPath,
    title: slice.title,
    state: slice.state,
    tier: slice.tier === '' ? null : slice.tier,
    lane: slice.lane === '' ? null : slice.lane,
    reviewer: slice.reviewer === '' ? null : slice.reviewer,
    waves: slice.waves,
    dependsOn: slice.dependsOn,
    unknownDependencies: slice.unknownDeps,
    section,
    sectionBytes: Buffer.byteLength(section ?? '', 'utf8'),
  };
}

/** Every tracker row in board shape, without the section body. */
export async function planBoardSlices(root) {
  const loaded = await loadPlanState(root);
  if (loaded.error) return loaded;
  return loaded.slices.map((slice) => {
    const row = publicSlice(slice);
    delete row.section;
    return row;
  });
}

function inTier(slice, tier) {
  if (tier === null || tier === undefined || String(tier).trim() === '') return true;
  const want = keyOf(String(tier));
  return want !== '' && slice.tierKey === want;
}

/**
 * A lane is a subsystem with a file set of its own, so two slices in different lanes can
 * run at once: the filter exists to hand one agent a lane without handing it a conflict.
 */
function inLane(slice, lane) {
  if (lane === null || lane === undefined || String(lane).trim() === '') return true;
  const want = keyOf(String(lane));
  return want !== '' && slice.laneKey === want;
}

function inWave(slice, wave) {
  if (wave === null || wave === undefined || String(wave).trim() === '') return true;
  const want = keysOf(String(wave));
  return slice.waves.some((key) => want.includes(key));
}

function scopeNote({ tier, wave, lane, doc }) {
  const parts = [];
  if (tier !== null && tier !== undefined && String(tier).trim() !== '') parts.push(`tier ${tier}`);
  if (wave !== null && wave !== undefined && String(wave).trim() !== '') parts.push(`wave ${wave}`);
  if (lane !== null && lane !== undefined && String(lane).trim() !== '') parts.push(`lane ${lane}`);
  if (doc !== null && doc !== undefined && String(doc).trim() !== '') parts.push(`doc ${doc}`);
  return parts.length === 0 ? '' : ` in ${parts.join(' and ')}`;
}

export async function planNext(root, id = null, { tier = null, wave = null, lane = null, doc = null } = {}) {
  const loaded = await loadPlanState(root);
  if (loaded.error) return loaded;
  const { slices, format } = loaded;
  if (id) {
    const hits = hitsFor(slices, id, doc);
    if (hits.length === 0) return { root, ...missing(id, doc) };
    if (hits.length > 1) return { root, ...ambiguous(id, hits) };
    return { root, next: publicSlice(hits[0]), reason: null };
  }
  const scope = (slice) => inTier(slice, tier) && inWave(slice, wave) && inLane(slice, lane) && matchesDoc(slice, doc);
  // Slices whose implementation is finished and whose review is not: not ready work, and
  // not complete either - which is why a slice depending on one stays blocked. Reported
  // beside the answer, because "nothing ready" and "nothing ready, one waiting on a
  // reviewer" are different states for the reader deciding what to do next.
  const reviewState = format.roleIds.get('review') ?? null;
  const awaiting = reviewState === null ? [] : slices.filter((slice) => slice.state === reviewState && scope(slice));
  const awaitingReview = () => awaiting.map((slice) => ({
    id: slice.id,
    doc: slice.docName,
    reviewer: slice.reviewer === '' ? null : slice.reviewer,
  }));
  const ready = slices.filter((slice) => slice.ready && scope(slice)).sort(compareSlice);
  if (ready.length > 0) return { root, next: publicSlice(ready[0]), reason: null, awaitingReview: awaitingReview() };
  const waiting = slices.filter((slice) => slice.state === format.ready && scope(slice)).sort(compareSlice);
  const label = (format.stateNames[format.order.indexOf(format.ready)] ?? format.ready).toLowerCase();
  const where = scopeNote({ tier, wave, lane, doc });
  const reason = waiting.length === 0 ? `no ${label} slices${where}` : `no ${label} slice has its dependencies complete${where}`;
  return {
    root,
    next: null,
    reason,
    tier: tier ?? null,
    wave: wave ?? null,
    lane: lane ?? null,
    awaitingReview: awaitingReview(),
    blocked: waiting.map((slice) => ({
      id: slice.id,
      doc: slice.docName,
      dependsOn: slice.dependsOn,
      unknownDependencies: slice.unknownDeps,
    })),
  };
}

function replaceState(cell, display) {
  const trimmed = String(cell ?? '').trim();
  if (trimmed === '') return display;
  const paren = trimmed.indexOf(' (');
  const head = paren >= 0 ? trimmed.slice(0, paren) : trimmed;
  const tail = paren >= 0 ? trimmed.slice(paren) : '';
  const bold = head.startsWith('**');
  return `${bold ? '**' : ''}${display}${bold ? '**' : ''}${tail}`;
}

function evidenceValue(fmt, existing, sha, test) {
  if (existing.includes(sha)) return { value: existing, recorded: false, note: 'already recorded' };
  const addition = test ? `${sha} · test: ${test}` : sha;
  const plain = clean(existing).toLowerCase();
  const blank = plain === '' || fmt.empty.has(plain);
  return { value: blank ? addition : `${existing} — ${addition}`, recorded: true, note: null };
}

function badCell(value, name) {
  if (value == null || value === '') return null;
  if (/[|\n\r]/.test(value)) return `${name} cannot contain a pipe or a newline`;
  return null;
}

function locate(text, slice) {
  const lines = text.split('\n');
  const idAt = (index) => {
    const line = lines[index];
    if (!line?.trim().startsWith('|')) return null;
    return clean(splitRow(line)[slice.idIdx] ?? '');
  };
  if (idAt(slice.line - 1) === slice.id) return { lines, index: slice.line - 1 };
  for (let i = 0; i < lines.length; i += 1) {
    if (idAt(i) === slice.id) return { lines, index: i };
  }
  return null;
}

export async function planDone(root, id, { sha = null, test = null, state = null, doc = null, dryRun = false } = {}) {
  if (!id) return { root, error: 'plan done needs a slice id', remedy: `run: ${CLI} plan next` };
  const shaError = badCell(sha, 'sha');
  if (shaError) return { root, id, error: shaError, remedy: `run: ${CLI} plan done ${id} --yes` };
  const testError = badCell(test, 'test');
  if (testError) return { root, id, error: testError, remedy: `run: ${CLI} plan done ${id} --yes` };
  // The evidence column is read as a commit id by `plan next` and by the review that
  // follows. A free-form sentence there is not evidence, it is a claim about evidence;
  // the format check is the boundary that keeps the two apart.
  if (sha && !/^[0-9a-f]{3,40}$/i.test(sha)) {
    return { root, id, error: `${sha} is not a commit sha`, remedy: `pass the commit's own id, e.g. run: ${CLI} plan done ${id} $(git rev-parse HEAD) --yes` };
  }

  const loaded = await loadPlanState(root);
  if (loaded.error) return { root, id, error: loaded.error, remedy: loaded.remedy };
  const { slices, format } = loaded;
  const display = state == null || state === '' ? format.doneWrite : format.canonical(state);
  if (!display) {
    return {
      root,
      id,
      error: `unknown state ${state}`,
      remedy: `states: ${format.stateNames.join(', ')}`,
    };
  }
  const hits = hitsFor(slices, id, doc);
  if (hits.length === 0) return { root, id, ...missing(id, doc) };
  if (hits.length > 1) return { root, id, ...ambiguous(id, hits) };
  const slice = hits[0];
  const found = locate(slice.doc.text, slice);
  if (!found) {
    return { root, id, error: `${id} is no longer on line ${slice.line} of ${slice.docName}`, remedy: `run: ${CLI} plan status` };
  }

  const original = found.lines[found.index];
  const cells = splitRow(original);
  if (cells.length !== slice.columnCount) {
    return {
      root,
      id,
      error: `the row for ${id} has ${cells.length} cells; the table declares ${slice.columnCount}`,
      remedy: `fix the row in ${slice.docName} — an unescaped pipe splits it — and retry`,
    };
  }
  const from = cells[slice.stateIdx] ?? '';
  cells[slice.stateIdx] = replaceState(from, display);

  let evidenceRecorded = false;
  let evidenceNote = null;
  if (sha && slice.evidenceIdx >= 0) {
    const next = evidenceValue(format, cells[slice.evidenceIdx] ?? '', sha, test);
    cells[slice.evidenceIdx] = next.value;
    evidenceRecorded = next.recorded;
    evidenceNote = next.note;
  } else if (sha) {
    evidenceNote = 'no evidence column in this tracker; the sha was not recorded';
  }

  // The rebuilt line keeps the original's ending: a CRLF file must not gain
  // one LF-terminated line among its CRLF lines.
  const eol = original.endsWith('\r') ? '\r' : '';
  const rebuilt = `| ${cells.join(' | ')} |${eol}`;
  const changedCells = splitRow(original).join('\0') !== cells.join('\0');
  const newLine = changedCells ? rebuilt : original;
  const wouldChange = newLine !== original;
  if (wouldChange && !dryRun) {
    // Read, rebase and write under the repository's write lock. Without it two `plan done`
    // calls read the same snapshot and each wrote back its own copy, so the second
    // completion reverted the first. The re-read stays inside the lock
    // for the same reason: the bytes checked are the bytes rebuilt.
    const failure = await withWriteLock(root, async () => {
      let current;
      try {
        current = await readFile(slice.docPath, 'utf8');
      } catch (error) {
        return { error: `cannot re-read ${slice.docName}: ${error.code ?? error.message}`, remedy: `run: ${CLI} plan status` };
      }
      const snapshot = found.lines.join('\n');
      let lines = found.lines;
      if (current !== snapshot) {
        const again = locate(current, slice);
        if (!again) {
          return { error: `${id} disappeared from ${slice.docName} while this ran`, remedy: `run: ${CLI} plan status` };
        }
        // A row that changed under us is refused rather than overwritten: two answers to
        // one question cannot be merged by guessing which is newer.
        if (again.lines[again.index] !== original) {
          return {
            error: `${id} changed in ${slice.docName} while this ran; refusing to overwrite it`,
            remedy: `re-read the row, then run: ${CLI} plan done ${id} --yes`,
          };
        }
        lines = again.lines;
        lines[again.index] = newLine;
      } else {
        found.lines[found.index] = newLine;
      }
      const journal = [];
      await journaledWriteFile(root, journal, slice.docPath, lines.join('\n'));
      await commitJournal(root, 'plan', journal);
      return null;
    });
    if (failure) return { root, id, ...failure };
  }

  const apply = `run: ${CLI} plan done ${id}${sha ? ` ${sha}` : ''}${display === format.doneWrite ? '' : ` --state ${JSON.stringify(display)}`}${test ? ` --test ${JSON.stringify(test)}` : ''} --yes`;
  return {
    root,
    id,
    doc: slice.docName,
    file: slice.docPath,
    line: found.index + 1,
    from,
    to: cells[slice.stateIdx],
    // The `--diff` sides for the one changed row. The full file
    // is not carried: one table row is the whole write, and a context-less hunk
    // over the row says exactly what changed. Captured pre-write, so the diff
    // is true in preview and in apply alike.
    beforeLine: original,
    afterLine: newLine,
    state: format.readState(display),
    wouldChange,
    changed: wouldChange && !dryRun,
    dryRun,
    evidenceRecorded,
    evidenceNote,
    sha: sha || null,
    test: test || null,
    remedy: wouldChange && dryRun ? apply : null,
  };
}

// Reading a tracker cell this module does not map to a named field — an ADR reference, a
// success metric — needs the same pipe and code-span rules the parser uses, and a second
// splitter would disagree with this one the first time a cell contained a pipe.
export { splitRow, findColumn };

export function formatCounts(counts, order = []) {
  const keys = rankCounts(counts, order);
  return keys.map((key) => `${key}=${counts[key]}`).join(' ');
}
