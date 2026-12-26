// Structured plan authoring (`plan new` and `plan add`).

import { open, mkdir, readdir, readFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';

import { commitJournal, journaledWriteFile, recordCreatedFile } from '../journal.mjs';
import { CLI } from '../name.mjs';
import { noteEvent } from '../state/events.mjs';
import { within } from '../trust/paths.mjs';
import { withWriteLock } from '../write/lock.mjs';
import { invalidatePlanCache } from './cache.mjs';
import { docNumber } from './documents.mjs';
import {
  clean,
  docMatchRank,
  findColumn,
  hitsFor,
  indexSlices,
  isSeparator,
  keysOf,
  parseDocument,
  resolveDependencies,
  splitRow,
} from './parser.mjs';
import { loadPlanState } from './state.mjs';
import { loadFormat } from './template.mjs';

function slugify(text) {
  const slug = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return slug || 'plan';
}

function capitalize(word) {
  const s = String(word ?? '').trim();
  if (!s) return '';
  if (s.toLowerCase() === 'id') return 'ID';
  return s[0].toUpperCase() + s.slice(1);
}

function initialSliceId(format) {
  for (const candidate of ['S01', 'P01', 'T01', 'A1', '1', '01']) {
    if (format.idRe.test(candidate)) return candidate;
  }
  for (let code = 65; code <= 90; code += 1) {
    const ch = String.fromCharCode(code);
    for (const num of ['01', '1', '001']) {
      if (format.idRe.test(`${ch}${num}`)) return `${ch}${num}`;
    }
  }
  return 'S01';
}

function initialMilestoneId(format) {
  for (const candidate of ['M1', 'M01', 'M001']) {
    if (format.idRe.test(candidate)) return candidate;
  }
  return initialSliceId(format);
}

async function maxDocNumber(dirPath) {
  let names;
  try {
    names = (await readdir(dirPath, { recursive: true })).filter((n) => n.endsWith('.md'));
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return 0;
    throw error;
  }
  let max = 0;
  for (const rel of names) {
    const num = docNumber(basename(rel));
    if (num !== null && num > max) max = num;
  }
  return max;
}

function trackerColumns({ format, id, title, idHeader, titleHeader, lanes, laneColumn, tierValue, planColumn, filesColumn = false, reviewerColumn = false, priorityColumn = false }) {
  const readyWrite = format.canonical(format.ready) ?? 'Queued';
  const columns = [
    { key: 'id', header: capitalize(idHeader), value: id },
    { key: 'title', header: capitalize(titleHeader), value: title },
  ];
  if (priorityColumn && (format.priorityHeaders?.length ?? 0) > 0) {
    columns.push({ key: 'priority', header: capitalize(format.priorityHeaders[0] ?? 'Priority'), value: 'P1' });
  }
  if (laneColumn) {
    columns.push({ key: 'lane', header: capitalize(format.laneHeaders[0] ?? 'Lane'), value: lanes[0] ?? '—' });
  }
  if ((format.tierHeaders?.length ?? 0) > 0) {
    columns.push({ key: 'tier', header: capitalize(format.tierHeaders[0] ?? 'Tier'), value: tierValue });
  }
  if (filesColumn && (format.filesHeaders?.length ?? 0) > 0) {
    columns.push({ key: 'files', header: capitalize(format.filesHeaders[0] ?? 'Files'), value: '—' });
  }
  if (planColumn && (format.planHeaders?.length ?? 0) > 0) {
    columns.push({ key: 'plan', header: capitalize(format.planHeaders[0] ?? 'Plan'), value: '—' });
  }
  if ((format.dependsHeaders?.length ?? 0) > 0) {
    columns.push({ key: 'depends', header: capitalize(format.dependsHeaders[0] ?? 'Depends on'), value: '—' });
  }
  columns.push({ key: 'state', header: capitalize(format.stateHeaders[0] ?? 'State'), value: readyWrite });
  if ((format.evidenceHeaders?.length ?? 0) > 0) {
    const rawEv = format.evidenceHeaders[0];
    columns.push({ key: 'evidence', header: rawEv === 'sha / evidence' ? 'SHA / evidence' : capitalize(rawEv), value: '—' });
  }
  if (reviewerColumn && (format.reviewerHeaders?.length ?? 0) > 0) {
    columns.push({ key: 'reviewer', header: capitalize(format.reviewerHeaders[0] ?? 'Reviewer'), value: '—' });
  }
  return columns;
}

// The prompts name the data the engine reads (ADR-303): acceptance for the
// contract, paths for leases and overlap exclusion, commands for slice verify.
// Placeholders stay prose — a backticked example path or command would be
// extracted as real scope, and slice verify would run it.
function sliceSectionLines(id) {
  return [
    `**Accept.** Define concrete acceptance criteria for ${id}.`,
    '',
    '**Files.** Name the repository paths this slice owns, each in backticks.',
    '',
    '**Verify.** Name the focused commands that prove this slice, each in backticks.',
  ];
}

function milestoneSectionLines(id) {
  return [
    '**Kind.** feature — one of feature, benchmark, test, probe, research.',
    '',
    '**Condition.** None — this milestone runs unconditionally. For conditional work, write: if <condition> then this milestone, else <another milestone or research>.',
    '',
    `**Accept.** Define the observable outcome that closes ${id}: a merged plan, a recorded benchmark, an answered question.`,
  ];
}

function reviewSectionLines(id) {
  return [
    '**Observed.** State what the review exercised and what it showed, with evidence.',
    '',
    '**Change.** State the proposed fix or the decision this finding forces.',
    '',
    ...sliceSectionLines(id),
  ];
}

// Plan and review scaffolds share one wave table: `plan add --wave` and
// `plan batch --wave` only work on a document that already carries it.
function waveSectionLines(format, id) {
  const waveLabel = capitalize(format.waveLabel[0] ?? 'Wave');
  const waveMembers = capitalize(format.waveMembers[0] ?? 'Slices');
  return [
    '## 3. Waves',
    '',
    `| ${waveLabel} | ${waveMembers} |`,
    '| --- | --- |',
    `| **0: foundation** | ${id} |`,
    '',
  ];
}

function renderPlanSkeleton({ label, title, dir, format, lanes, config }) {
  const wordTitle = capitalize(dir.word || dir.kind || 'Plan');
  const readyWrite = format.canonical(format.ready) ?? 'Queued';
  const id = initialSliceId(format);
  const sectionMarks = '#'.repeat(format.sectionDepth ?? 3);

  const columns = trackerColumns({
    format,
    id,
    title: `${title} (initial slice)`,
    idHeader: format.idHeaders[0] ?? 'ID',
    titleHeader: format.titleHeaders[0] ?? 'Slice',
    lanes,
    laneColumn: lanes.length > 0 || (format.laneHeaders?.length ?? 0) > 0,
    tierValue: 'M',
    planColumn: false,
    filesColumn: true,
    reviewerColumn: config?.slice?.reviewGate === true,
  });

  const lines = [
    `# ${wordTitle} ${label} — ${title}`,
    '',
    `Status: **${readyWrite.toLowerCase()}**`,
    '',
    '## 1. Scope',
    '',
    ...(lanes.length > 0 ? [`Lanes: ${lanes.join(', ')}`, ''] : []),
    `- Describe the scope and goals of ${title}.`,
    '- Name the files each slice owns in the Files column or its section; leases and overlap exclusion read them.',
    '',
    '## 2. Decision basis',
    '',
    '- Cite governing ADRs or architectural constraints.',
    '',
    ...waveSectionLines(format, id),
    '## 4. Tracker',
    '',
    `| ${columns.map((c) => c.header).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    `| ${columns.map((c) => c.value).join(' | ')} |`,
    '',
    `${sectionMarks} ${id} — ${title} (initial slice)`,
    '',
    ...sliceSectionLines(id),
    '',
  ];
  return lines.join('\n');
}

// A milestone document names outcomes, not steps: each row owns a plan that
// breaks it into slices, so the skeleton carries the Plan link and the section
// vocabulary (kind, condition) a milestone needs and a slice does not (ADR-302).
function renderMilestoneSkeleton({ label, title, dir, format, lanes }) {
  const wordTitle = capitalize(dir.word || dir.kind || 'Research');
  const readyWrite = format.canonical(format.ready) ?? 'Queued';
  const id = initialMilestoneId(format);
  const sectionMarks = '#'.repeat(format.sectionDepth ?? 3);
  const idHeader = format.idHeaders.find((header) => header === 'milestone') ?? format.idHeaders[0] ?? 'ID';
  const titleHeader = format.titleHeaders.find((header) => header === 'title') ?? format.titleHeaders[0] ?? 'Title';
  const planKind = format.directories[0]?.kind ?? 'plans';
  // Named only when the template has a planned state this directory may use (ADR-337).
  const plannedId = format.roleIds.get('planned') ?? null;
  const plannedWrite = plannedId !== null && format.allowsState(plannedId, dir.kind) ? format.canonical(plannedId) : null;

  const columns = trackerColumns({
    format,
    id,
    title: `${title} (first milestone)`,
    idHeader,
    titleHeader,
    lanes,
    laneColumn: false,
    tierValue: 'feature',
    planColumn: true,
  });

  const lines = [
    `# ${wordTitle} ${label} — ${title}`,
    '',
    `Status: **${readyWrite.toLowerCase()}**`,
    '',
    '## 1. Question',
    '',
    ...(lanes.length > 0 ? [`Lanes: ${lanes.join(', ')}`, ''] : []),
    '- State the question this research answers and the decision it informs.',
    '',
    '## 2. Decision basis',
    '',
    '- Cite governing ADRs or architectural constraints.',
    '',
    '## 3. Milestones',
    '',
    'Each milestone is a feature, benchmark, test, probe, or further research, and gets',
    `its own plan: \`${CLI} plan new "<milestone title>" --kind ${planKind} --yes\`. Record the`,
    'plan in the Plan column; the plan breaks the milestone into slices. A small',
    'milestone may stay a slice row in this document instead.',
    ...(plannedWrite
      ? [
          '',
          `Once the plan exists, the milestone is ${plannedWrite}, which counts as complete, and the plan`,
          `file is its evidence: \`${CLI} plan done ${id} --state ${plannedWrite.toLowerCase()} --plan <document> --yes\`.`,
        ]
      : []),
    '',
    `| ${columns.map((c) => c.header).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    `| ${columns.map((c) => c.value).join(' | ')} |`,
    '',
    `${sectionMarks} ${id} — ${title} (first milestone)`,
    '',
    ...milestoneSectionLines(id),
    '',
  ];
  return lines.join('\n');
}

// A review document ends in a verdict, so the scaffold carries the front matter
// a verdict needs — what was reviewed, at which revision — and findings that
// state what was observed and what changes (ADR-303).
function renderReviewSkeleton({ label, title, dir, format, lanes, config }) {
  const wordTitle = capitalize(dir.word || dir.kind || 'Review');
  const readyWrite = format.canonical(format.ready) ?? 'Queued';
  const id = initialSliceId(format);
  const sectionMarks = '#'.repeat(format.sectionDepth ?? 3);

  const columns = trackerColumns({
    format,
    id,
    title: `${title} (initial finding)`,
    idHeader: format.idHeaders[0] ?? 'ID',
    titleHeader: format.titleHeaders[0] ?? 'Slice',
    lanes,
    laneColumn: lanes.length > 0 || (format.laneHeaders?.length ?? 0) > 0,
    tierValue: 'M',
    planColumn: false,
    filesColumn: true,
    reviewerColumn: config?.slice?.reviewGate === true,
    priorityColumn: true,
  });

  const lines = [
    `# ${wordTitle} ${label} — ${title}`,
    '',
    `Status: **${readyWrite.toLowerCase()}**`,
    '',
    'Verdict: **pending** — record PASS or BLOCK with the reason once every row is closed.',
    '',
    'Reviewed baseline: name the commit and branch the review exercised.',
    '',
    '## 1. Scope',
    '',
    ...(lanes.length > 0 ? [`Lanes: ${lanes.join(', ')}`, ''] : []),
    `- Describe what ${title} exercised: the surface, the revision range, and the question the verdict answers.`,
    '- Priority: P0 blocks adoption or trust, P1 blocks the release, P2 is cleanup or qualification.',
    '',
    '## 2. Decision basis',
    '',
    '- Cite governing ADRs or architectural constraints.',
    '',
    ...waveSectionLines(format, id),
    '## 4. Tracker',
    '',
    `| ${columns.map((c) => c.header).join(' | ')} |`,
    `| ${columns.map(() => '---').join(' | ')} |`,
    `| ${columns.map((c) => c.value).join(' | ')} |`,
    '',
    `${sectionMarks} ${id} — ${title} (initial finding)`,
    '',
    ...reviewSectionLines(id),
    '',
  ];
  return lines.join('\n');
}

function stalePath(root, expected, actual) {
  return {
    root,
    error: actual === null
      ? `${expected} was created by someone else after the preview; refusing to overwrite it`
      : `the next free path is now ${actual}, not ${expected} that was previewed; refusing to renumber`,
    remedy: `run: ${CLI} plan new again to preview the current path`,
  };
}

export async function planNew(
  root,
  title,
  { kind = null, template = null, lanes = null, shape = null, dryRun = true, at = Date.now(), expectPath = null } = {},
) {
  const cleanTitle = String(title ?? '').trim();
  if (!cleanTitle) {
    return { root, error: 'plan new needs a document title', remedy: `run: ${CLI} plan new "<title>"` };
  }

  const loaded = template
    ? await loadFormat(root, { declaration: { template } })
    : await loadFormat(root);
  if (loaded.error) return { root, error: loaded.error, remedy: loaded.remedy };
  const { format, config } = loaded;

  const targetKind = kind ? String(kind).trim().toLowerCase() : format.directories[0]?.kind;
  const dir = format.directories.find((d) => d.kind === targetKind || d.word === targetKind);
  if (!dir) {
    return {
      root,
      error: `unknown plan kind ${targetKind}`,
      remedy: `use one of: ${format.directories.map((d) => d.kind).join(', ')}`,
    };
  }

  const laneList = lanes
    ? String(lanes).split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  // The directory's declared shape is the default; an explicit flag overrides it.
  // A template that never heard of shapes keeps the slice tracker it always had.
  const activeShape = shape ?? dir.shape ?? 'slices';
  if (activeShape !== 'slices' && activeShape !== 'milestones') {
    return { root, error: `unknown document shape ${activeShape}`, remedy: 'use one of: slices, milestones' };
  }
  const renderSkeleton = activeShape === 'milestones'
    ? renderMilestoneSkeleton
    : dir.skeleton === 'review' ? renderReviewSkeleton : renderPlanSkeleton;
  const dirAbs = join(root, dir.path);
  const slug = slugify(cleanTitle);
  // A directory named by date does not allocate a sequence number: the day the
  // document was written is its identity, so a second one that day takes a suffix
  // rather than a number no reader could have predicted.
  const dated = dir.naming === 'date';
  const day = new Date(at).toISOString().slice(0, 10);
  const currentMax = dated ? 0 : await maxDocNumber(dirAbs);
  const labelAt = (attempt) => (dated ? day : String(currentMax + 1 + attempt).padStart(4, '0'));
  // The day stays the leading token, so the directory still files by date; the
  // disambiguation a second document needs goes on the end, where a reader expects it.
  const suffixAt = (attempt) => (dated && attempt > 0 ? `-${attempt + 1}` : '');
  const identity = (label) => (dated ? { number: null, date: day } : { number: label, date: null });

  if (dryRun) {
    const label = labelAt(0);
    const file = join(dirAbs, `${label}-${slug}${suffixAt(0)}.md`);
    if (!within(root, file).ok) {
      return { root, error: `target path escapes repository: ${file}`, remedy: `check plans.directories in simt.json` };
    }
    const relPath = relative(root, file).split(sep).join('/');
    const text = renderSkeleton({ label, title: cleanTitle, dir, format, lanes: laneList, config });
    const kindOpt = kind ? ` --kind ${JSON.stringify(dir.kind)}` : '';
    const tplOpt = template ? ` --template ${JSON.stringify(template)}` : '';
    const lanesOpt = laneList.length > 0 ? ` --lanes ${JSON.stringify(laneList.join(','))}` : '';
    const shapeOpt = shape ? ` --${shape}` : '';
    return {
      root,
      kind: dir.kind,
      shape: activeShape,
      template: loaded.template.name,
      ...identity(label),
      path: relPath,
      file,
      dryRun: true,
      created: false,
      text,
      remedy: `run: ${CLI} plan new ${JSON.stringify(cleanTitle)}${kindOpt}${tplOpt}${lanesOpt}${shapeOpt} --yes`,
    };
  }

  await mkdir(dirAbs, { recursive: true });
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const label = labelAt(attempt);
    const file = join(dirAbs, `${label}-${slug}${suffixAt(attempt)}.md`);
    if (!within(root, file).ok) {
      return { root, error: `target path escapes repository: ${file}`, remedy: 'check plans.directories in simt.json' };
    }
    // The path a pre hook was shown is the path that gets written: a number taken since
    // the preview is a different document, so it is refused, never renumbered.
    const relPath = relative(root, file).split(sep).join('/');
    if (expectPath !== null && relPath !== expectPath) {
      return stalePath(root, expectPath, relPath);
    }
    const text = renderSkeleton({ label, title: cleanTitle, dir, format, lanes: laneList, config });
    let handle;
    try {
      handle = await open(file, 'wx');
    } catch (error) {
      if (error.code === 'EEXIST' && expectPath !== null) return stalePath(root, expectPath, null);
      if (error.code === 'EEXIST') continue;
      return { root, error: `cannot create ${relative(root, file)}: ${error.code ?? error.message}`, remedy: 'check directory permissions' };
    }
    try {
      await handle.writeFile(text, 'utf8');
    } finally {
      await handle.close();
    }
    const journal = [];
    recordCreatedFile(root, journal, file, text);
    await commitJournal(root, 'plan', journal);
    invalidatePlanCache(root);
    await noteEvent(root, {
      kind: 'slice.transitioned',
      subject: basename(file),
      data: { action: 'plan.new', doc: basename(file), path: relPath, kind: dir.kind, shape: activeShape },
    });
    return {
      root,
      kind: dir.kind,
      shape: activeShape,
      template: loaded.template.name,
      ...identity(label),
      path: relPath,
      file,
      dryRun: false,
      created: true,
      text,
      remedy: null,
    };
  }
  return { root, error: `could not allocate a free document number in ${dir.path}`, remedy: 'retry or inspect directory' };
}

function findWaveTable(lines, format) {
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (!lines[i].trim().startsWith('|') || !isSeparator(lines[i + 1])) continue;
    const cols = splitRow(lines[i]).map((c) => clean(c).toLowerCase().replace(/\s+/g, ' '));
    const waveIdx = findColumn(cols, format.waveLabel);
    const membersIdx = findColumn(cols, format.waveMembers);
    if (waveIdx < 0 || membersIdx < 0) continue;
    let end = i + 2;
    while (end < lines.length && lines[end].trim().startsWith('|')) end += 1;
    return { start: i, end, waveIdx, membersIdx, columnCount: cols.length };
  }
  return null;
}

function updateWaveLines(lines, format, wave, id, eol) {
  const table = findWaveTable(lines, format);
  if (!table) return null;
  const wantKeys = keysOf(wave);
  for (let i = table.start + 2; i < table.end; i += 1) {
    const cells = splitRow(lines[i]);
    if (cells.length !== table.columnCount) continue;
    const rowKeys = keysOf(cells[table.waveIdx] ?? '');
    if (rowKeys.some((k) => wantKeys.includes(k))) {
      const existing = clean(cells[table.membersIdx] ?? '');
      const updated = !existing || format.empty.has(existing.toLowerCase()) ? id : `${existing}, ${id}`;
      cells[table.membersIdx] = updated;
      lines[i] = `| ${cells.join(' | ')} |${eol}`;
      return true;
    }
  }
  const newCells = Array.from({ length: table.columnCount }, () => '—');
  newCells[table.waveIdx] = `**${wave}**`;
  newCells[table.membersIdx] = id;
  lines.splice(table.end, 0, `| ${newCells.join(' | ')} |${eol}`);
  return true;
}

function applyAddToText(text, format, { id, title, depends, tier, lane, reviewer, wave, skeleton = 'plan' }) {
  const eol = text.includes('\r\n') ? '\r' : '';
  const parsed = parseDocument(format, text);
  if (parsed.rows.some((r) => r.id === id)) {
    return { error: `duplicate slice id ${id}` };
  }
  if (parsed.trackers.length === 0 || parsed.rows.length === 0) {
    return { error: 'document has no tracker table with existing rows to match' };
  }
  const lastRow = parsed.rows[parsed.rows.length - 1];
  const columns = parsed.trackers[lastRow.tableIndex];
  const readyWrite = format.canonical(format.ready) ?? 'Queued';

  const idIdx = findColumn(columns, format.idHeaders);
  const stateIdx = findColumn(columns, format.stateHeaders);
  const depsIdx = findColumn(columns, format.dependsHeaders);
  const titleIdx = findColumn(columns, format.titleHeaders);
  const evidenceIdx = findColumn(columns, format.evidenceHeaders);
  const tierIdx = findColumn(columns, format.tierHeaders);
  const laneIdx = findColumn(columns, format.laneHeaders);
  const reviewerIdx = findColumn(columns, format.reviewerHeaders);

  const cells = Array.from({ length: columns.length }, () => '—');
  if (idIdx >= 0) cells[idIdx] = id;
  if (titleIdx >= 0 && titleIdx !== idIdx) cells[titleIdx] = title;
  if (stateIdx >= 0) cells[stateIdx] = readyWrite;
  if (depsIdx >= 0 && depends) cells[depsIdx] = depends;
  if (tierIdx >= 0 && tier) cells[tierIdx] = tier;
  if (laneIdx >= 0 && lane) cells[laneIdx] = lane;
  if (reviewerIdx >= 0 && reviewer) cells[reviewerIdx] = reviewer;
  if (evidenceIdx >= 0) cells[evidenceIdx] = '—';

  const lines = text.split('\n');
  const rowLineText = `| ${cells.join(' | ')} |${eol}`;
  const insertAt = lastRow.line;
  lines.splice(insertAt, 0, rowLineText);

  if (wave) {
    updateWaveLines(lines, format, wave, id, eol);
  }

  const sectionMarks = '#'.repeat(format.sectionDepth ?? 3);
  const body = lines.join('\n').replace(/\s+$/, '');
  // The section keeps the vocabulary of the table it extends: a milestone row
  // carries Kind and Condition, a slice row carries Files and Verify (ADR-303).
  const idHeader = idIdx >= 0 ? clean(columns[idIdx]).toLowerCase() : '';
  const sectionLines = idHeader === 'milestone'
    ? milestoneSectionLines(id)
    : skeleton === 'review' ? reviewSectionLines(id) : sliceSectionLines(id);
  const sectionBlock = [
    '',
    `${sectionMarks} ${id} — ${title}`,
    '',
    ...sectionLines,
    '',
  ].join(eol ? '\r\n' : '\n');

  return {
    after: `${body}${eol ? '\r\n' : '\n'}${sectionBlock}`,
    rowLine: insertAt + 1,
    rowText: rowLineText.replace(/\r$/, ''),
  };
}

function pickDoc(docs, ref) {
  let best = Infinity;
  let hits = [];
  for (const d of docs) {
    const rank = docMatchRank(d.name, ref, d.path);
    if (rank < 0) continue;
    if (rank < best) {
      best = rank;
      hits = [d];
    } else if (rank === best) {
      hits.push(d);
    }
  }
  return hits;
}

export async function planAdd(
  root,
  docRef,
  id,
  title,
  { depends = null, tier = null, lane = null, reviewer = null, wave = null, force = false, dryRun = true, expectAfter = null } = {},
) {
  const cleanId = String(id ?? '').trim();
  const cleanTitle = String(title ?? '').trim();
  if (!cleanId || !cleanTitle) {
    return {
      root,
      error: 'plan add needs <doc> <id> "<title>"',
      remedy: `run: ${CLI} plan add <doc> <id> "<title>"`,
    };
  }
  const loaded = await loadPlanState(root);
  if (loaded.error) return loaded;
  const { docs, slices, format } = loaded;

  if (!format.idRe.test(cleanId)) {
    return {
      root,
      error: `slice id "${cleanId}" does not match template pattern ${format.idRe}`,
      remedy: `use an ID matching ${format.idRe}`,
    };
  }

  const activeDocs = docs.filter((d) => !d.archived);
  let hits = pickDoc(activeDocs, docRef);
  if (hits.length === 0) {
    const archHits = pickDoc(docs.filter((d) => d.archived), docRef);
    if (archHits.length > 0) {
      return {
        root,
        error: `${archHits[0].name} is archived; cannot add slice ${cleanId}`,
        remedy: `choose an active plan document via: ${CLI} plan list`,
      };
    }
    return { root, error: `no tracked document matching ${docRef}`, remedy: `run: ${CLI} plan list` };
  }
  if (hits.length > 1) {
    return {
      root,
      error: `${docRef} matches ${hits.length} documents: ${hits.map((h) => h.name).join(', ')}`,
      remedy: `name one document explicitly`,
    };
  }
  const targetDoc = hits[0];
  if (targetDoc.rows.some((r) => r.id === cleanId)) {
    return {
      root,
      error: `duplicate slice id ${cleanId} in ${targetDoc.name}`,
      remedy: `choose a free slice id in ${targetDoc.name}`,
    };
  }

  if (depends && !force) {
    // The same resolver the linker reads, so a dependency `plan add` accepts is one `plan lint`
    // accepts: a unique id in another document, a qualified id, a wave, a range.
    const { unknown } = resolveDependencies(format, targetDoc, depends, docs, indexSlices(slices));
    for (const token of unknown) {
      const competing = hitsFor(slices, token, null, { includeArchived: true });
      if (competing.length > 1) {
        return {
          root,
          error: `ambiguous dependency "${token}" matches ${competing.map((h) => h.docName).join(', ')}`,
          remedy: `qualify as <doc>:${token} or pass --force`,
        };
      }
      return {
        root,
        error: `unknown dependency "${token}"`,
        remedy: `add "${token}" first, fix the dependency, or pass --force`,
      };
    }
  }

  const targetDir = format.directories.find((d) => d.kind === targetDoc.kind);
  const opts = { id: cleanId, title: cleanTitle, depends, tier, lane, reviewer, wave, skeleton: targetDir?.skeleton ?? 'plan' };
  const preview = applyAddToText(targetDoc.text, format, opts);
  if (preview.error) return { root, error: preview.error, remedy: `run: ${CLI} plan status` };

  let finalResult = preview;
  if (!dryRun) {
    const locked = await withWriteLock(root, async () => {
      let current;
      try {
        current = await readFile(targetDoc.path, 'utf8');
      } catch (error) {
        return { error: `cannot re-read ${targetDoc.name}: ${error.code ?? error.message}`, remedy: `run: ${CLI} plan status` };
      }
      const fresh = applyAddToText(current, format, opts);
      if (fresh.error) return { error: fresh.error, remedy: `run: ${CLI} plan status` };
      if (expectAfter !== null && fresh.after !== expectAfter) {
        return {
          error: `${targetDoc.name} changed since the preview; refusing to add ${cleanId} to a document the pre hook did not see`,
          remedy: `run: ${CLI} plan add again to preview the current document`,
        };
      }
      const journal = [];
      await journaledWriteFile(root, journal, targetDoc.path, fresh.after, { record: true });
      await commitJournal(root, 'plan', journal);
      invalidatePlanCache(root);
      finalResult = fresh;
      return null;
    });
    if (locked) return { root, ...locked };
    await noteEvent(root, {
      kind: 'slice.transitioned',
      subject: `${targetDoc.name}:${cleanId}`,
      data: { action: 'plan.add', id: cleanId, doc: targetDoc.name, title: cleanTitle, lane: lane ?? null, tier: tier ?? null, wave: wave ?? null },
    });
  }

  const depOpt = depends ? ` --depends ${JSON.stringify(depends)}` : '';
  const tierOpt = tier ? ` --tier ${JSON.stringify(tier)}` : '';
  const laneOpt = lane ? ` --lane ${JSON.stringify(lane)}` : '';
  const revOpt = reviewer ? ` --reviewer ${JSON.stringify(reviewer)}` : '';
  const waveOpt = wave ? ` --wave ${JSON.stringify(wave)}` : '';
  const forceOpt = force ? ' --force' : '';
  return {
    root,
    id: cleanId,
    doc: targetDoc.name,
    path: targetDoc.relativePath,
    file: targetDoc.path,
    rowLine: finalResult.rowLine,
    rowText: finalResult.rowText,
    before: targetDoc.text,
    after: finalResult.after,
    dryRun,
    changed: !dryRun,
    remedy: dryRun
      ? `run: ${CLI} plan add ${JSON.stringify(targetDoc.name)} ${cleanId} ${JSON.stringify(cleanTitle)}${depOpt}${tierOpt}${laneOpt}${revOpt}${waveOpt}${forceOpt} --yes`
      : null,
  };
}
