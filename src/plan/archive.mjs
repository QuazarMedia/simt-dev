// Archiving a finished plan or review.
//
// A tracker that stays in the directory it was written in keeps answering `plan next` and
// keeps being counted as live work; recursive Markdown discovery keeps a finished
// document counted, which is a different thing from being unfinished. Moving it via
// `plan archive` updates its status line atomically under the repository write lock.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { CLI } from '../name.mjs';
import { commitJournal, journaledRemoveFile, journaledWriteFile } from '../journal.mjs';
import { noteEvent } from '../state/events.mjs';
import { within } from '../trust/paths.mjs';
import { withWriteLock } from '../write/lock.mjs';
import { invalidatePlanCache } from './cache.mjs';
import { DEFAULT_ARCHIVE_DIRECTORY } from './config.mjs';
import { archiveDestination } from './doc-status.mjs';
import { loadPlanState, matchesDoc, parseSliceRef } from './index.mjs';
import { linkSlices, parseDocument } from './parser.mjs';

function rel(root, path) {
  return relative(root, path).split(sep).join('/');
}

function exists(path) {
  return readFile(path, 'utf8').then(() => true, () => false);
}

/** Common text extensions always scanned for path references. */
const COMMON_EXTENSIONS = new Set(['.md', '.txt']);
/** Stack-specific extensions, keyed by the stack name in simt.json. */
const STACK_EXTENSIONS = {
  node: ['.mjs', '.js', '.ts', '.json'],
  python: ['.py', '.toml'],
};

/**
 * Get the set of file extensions to scan, based on the repo's declared stack.
 */
function scanExtensions(root) {
  const exts = new Set(COMMON_EXTENSIONS);
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'simt.json'), 'utf8'));
    const stacks = Array.isArray(manifest.stack) ? manifest.stack : [];
    for (const stack of stacks) {
      for (const ext of STACK_EXTENSIONS[stack] ?? []) exts.add(ext);
    }
  } catch {
    // no simt.json or unparseable: common extensions only
  }
  return exts;
}

function extname(name) {
  const idx = name.lastIndexOf('.');
  return idx > 0 ? name.slice(idx) : '';
}

/**
 * Get all tracked files from git (respects .gitignore).
 * Returns an array of repo-relative paths.
 */
function trackedFiles(root) {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 });
    return out.split('\0').filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Scan tracked files for references to a given path (relative to root).
 * Returns an array of `{ file, line }` for each reference found.
 */
async function findPathReferences(root, oldRelPath) {
  const exts = scanExtensions(root);
  const files = trackedFiles(root).filter((f) => exts.has(extname(f)));
  const refs = [];
  for (const fileRel of files) {
    try {
      const text = await readFile(join(root, fileRel), 'utf8');
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes(oldRelPath)) {
          refs.push({ file: fileRel, line: i + 1 });
        }
      }
    } catch {
      // unreadable file, skip
    }
  }
  return refs;
}

function today(at) {
  return new Date(at).toISOString().slice(0, 10);
}

function unfinishedRows(rows, format) {
  const from = format.order.findIndex((id) => format.satisfies.has(id));
  if (from < 0) return rows;
  return rows.filter((row) => format.order.indexOf(format.readState(row.stateRaw)) < from);
}

function countsOf(rows, format) {
  const counts = new Map();
  for (const row of rows) {
    const state = format.readState(row.stateRaw);
    counts.set(state, (counts.get(state) ?? 0) + 1);
  }
  const display = new Map(format.order.map((id, index) => [id, format.stateNames[index] ?? id]));
  const parts = [];
  for (const id of format.order) {
    if (!counts.has(id)) continue;
    parts.push(`${counts.get(id)} ${display.get(id) ?? id}`);
  }
  for (const [id, count] of counts) {
    if (!display.has(id)) parts.push(`${count} ${id}`);
  }
  return { counts, text: parts.join(', ') };
}

/**
 * Put the closure on the status line the document already has, or add one under its title,
 * preserving the document's line endings (LF or CRLF).
 */
export function withStatus(text, line) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const existing = lines.findIndex((entry) => /^Status:/.test(entry));
  if (existing >= 0) {
    lines[existing] = line;
    return { text: lines.join(eol), inserted: false };
  }
  const heading = lines.findIndex((entry) => /^#\s+/.test(entry));
  if (heading < 0) {
    lines.unshift(line, '');
  } else if (lines[heading + 1] === '') {
    lines.splice(heading + 2, 0, line);
  } else {
    lines.splice(heading + 1, 0, '', line);
  }
  return { text: lines.join(eol), inserted: true };
}

function pickDocHits(slices, docs, id, docFilter) {
  const ref = parseSliceRef(id, docFilter);
  const byRow = slices.filter((slice) => slice.id === ref.id && (!ref.doc || matchesDoc(slice, ref.doc)));
  const byName = docs.filter((d) => {
    if (ref.doc && !matchesDoc(d, ref.doc)) return false;
    return d.name === ref.id || d.name.replace(/\.md$/i, '') === ref.id || d.name.startsWith(`${ref.id}-`);
  });
  const activeRows = byRow.filter((slice) => !slice.archived);
  const activeDocs = byName.filter((d) => !d.archived);
  if (activeRows.length > 0) return activeRows;
  if (activeDocs.length > 0) return activeDocs;
  if (byRow.length > 0) return byRow;
  return byName;
}

/**
 * Archive one document by a row it tracks, or by its own file name.
 *
 * @param {string} root
 * @param {string} id a row id, `<doc>:<id>`, or the document's name
 * @param {{dryRun?: boolean, force?: boolean, doc?: string|null, at?: number}} [options]
 */
export async function planArchive(root, id, { dryRun = true, force = false, doc: docFilter = null, at = Date.now() } = {}) {
  if (!id) return { root, error: 'plan archive needs a slice id or a document name', remedy: `run: ${CLI} plan status` };
  const loaded = await loadPlanState(root);
  if (loaded.error) return { root, error: loaded.error, remedy: loaded.remedy };
  const { slices, docs, format, config } = loaded;
  const archivableKinds = config?.archivableKinds ?? ['plans', 'reviews'];
  const archiveDirectory = config?.archiveDirectory ?? DEFAULT_ARCHIVE_DIRECTORY;

  const hits = pickDocHits(slices, docs, id, docFilter);
  if (hits.length === 0) {
    return { root, id, error: `no tracked document or slice named ${id}`, remedy: `run: ${CLI} plan status` };
  }
  const docPaths = new Set(hits.map((hit) => hit.doc?.path ?? hit.path));
  if (docPaths.size > 1) {
    const names = [...new Set(hits.map((hit) => hit.doc?.name ?? hit.name))];
    return {
      root,
      id,
      error: `${id} names ${docPaths.size} documents: ${names.join(', ')}`,
      remedy: `pass --doc <name>: run: ${CLI} plan status`,
    };
  }
  const targetDoc = hits[0].doc ?? hits[0];

  if (targetDoc.archived) {
    return {
      root,
      id,
      doc: targetDoc.name,
      error: `${targetDoc.name} is already in an archive directory (${archiveDirectory}/)`,
      remedy: 'nothing to do: an archived document is already closed',
    };
  }
  if (!archivableKinds.includes(targetDoc.kind)) {
    const defaultNote = targetDoc.kind === 'research'
      ? 'neither a plan nor a review'
      : `kind ${targetDoc.kind} is not in archivableKinds (${archivableKinds.join(', ')})`;
    return {
      root,
      id,
      doc: targetDoc.name,
      error: `${targetDoc.name} is ${defaultNote} (title: ${targetDoc.heading || '(none)'})`,
      remedy: `archivableKinds: ${archivableKinds.join(', ')}; configure plans.archivableKinds if this kind should archive`,
    };
  }

  const computePlan = (docObj, docSlices) => {
    const unfinished = unfinishedRows(docSlices, format);
    if (unfinished.length > 0 && !force) {
      return {
        error: `${docObj.name} has ${unfinished.length} unfinished row(s): ${unfinished.slice(0, 6).map((row) => row.id).join(', ')}`,
        remedy: `finish them, or archive anyway with: ${CLI} plan archive ${id}${docFilter ? ` --doc ${JSON.stringify(docFilter)}` : ''} --force --yes`,
        unfinished: unfinished.length,
      };
    }
    const summary = countsOf(docSlices, format);
    const status = `Status: **closed** — ${docSlices.length} row(s): ${summary.text || 'no rows'} · ${today(at)}`;
    const rewritten = withStatus(docObj.text, status);
    return { unfinished: unfinished.length, summary, status, rewritten };
  };

  const initialRows = slices.filter((slice) => slice.docPath === targetDoc.path);
  const initialPlan = computePlan(targetDoc, initialRows);
  if (initialPlan.error) {
    return { root, id, doc: targetDoc.name, ...initialPlan };
  }

  const target = archiveDestination(targetDoc.path, archiveDirectory);
  // The name is one validated segment, so the join stays in the document's own directory;
  // what it cannot rule out is a link already on disk (the directory, or one above it)
  // that carries the write out of the repository. The journal refuses such a write too, but
  // as an exception from inside the write lock and after `mkdir` has run, so a dry run
  // would have reported a destination the apply could not reach.
  const contained = within(root, target);
  if (!contained.ok) {
    return {
      root,
      id,
      doc: targetDoc.name,
      error: `cannot archive into ${rel(root, dirname(target))}: ${contained.reason}`,
      remedy: `replace the link with a directory inside the repository, or choose another name: ${CLI} conf set plans.archiveDirectory <name> --yes`,
    };
  }
  if (await exists(target)) {
    return {
      root,
      id,
      doc: targetDoc.name,
      error: `${rel(root, target)} already exists`,
      remedy: 'nothing to do: an archived copy of this document is already there',
    };
  }

  let finalPlan = initialPlan;
  let finalRowCount = initialRows.length;
  if (!dryRun) {
    const locked = await withWriteLock(root, async () => {
      if (await exists(target)) {
        return {
          error: `${rel(root, target)} already exists`,
          remedy: 'nothing to do: an archived copy of this document is already there',
        };
      }
      let currentText;
      try {
        currentText = await readFile(targetDoc.path, 'utf8');
      } catch (error) {
        return {
          error: `cannot re-read ${targetDoc.name}: ${error.code ?? error.message}`,
          remedy: `run: ${CLI} plan status`,
        };
      }
      const reparsed = parseDocument(format, currentText);
      const freshDoc = { ...targetDoc, text: currentText, ...reparsed };
      const { slices: freshSlices } = linkSlices([freshDoc], format);
      const lockedPlan = computePlan(freshDoc, freshSlices);
      if (lockedPlan.error) return lockedPlan;

      finalPlan = lockedPlan;
      finalRowCount = freshSlices.length;
      const journal = [];
      await mkdir(dirname(target), { recursive: true });
      await journaledWriteFile(root, journal, target, lockedPlan.rewritten.text, { record: true });
      await journaledRemoveFile(root, journal, targetDoc.path, { record: true });
      await commitJournal(root, 'plan', journal);
      invalidatePlanCache(root);
      return null;
    });
    if (locked) return { root, id, doc: targetDoc.name, ...locked };
    await noteEvent(root, {
      kind: 'slice.transitioned',
      subject: targetDoc.name,
      data: {
        action: 'plan.archive',
        doc: targetDoc.name,
        from: rel(root, targetDoc.path),
        to: rel(root, target),
        rows: finalRowCount,
      },
    });
  }

  const docOpt = docFilter ? ` --doc ${JSON.stringify(docFilter)}` : '';
  const forceOpt = force ? ' --force' : '';
  const fromRel = rel(root, targetDoc.path);
  const toRel = rel(root, target);

  // After archiving, scan for files that still reference the old path.
  let references = null;
  if (!dryRun) {
    references = await findPathReferences(root, fromRel);
  }

  let remedy;
  if (dryRun) {
    remedy = `run: ${CLI} plan archive ${id}${docOpt}${forceOpt} --yes`;
  } else if (references && references.length > 0) {
    const fileList = references.map((r) => `  ${r.file}:${r.line}`).join('\n');
    remedy = `${references.length} file(s) still reference the old path ${fromRel}. Update them to use ${toRel}:\n${fileList}`;
  } else {
    remedy = null;
  }

  return {
    root,
    id,
    doc: targetDoc.name,
    from: fromRel,
    to: toRel,
    rows: finalRowCount,
    counts: Object.fromEntries([...finalPlan.summary.counts].map(([state, count]) => [state, count])),
    unfinished: finalPlan.unfinished,
    status: finalPlan.status,
    statusInserted: finalPlan.rewritten.inserted,
    dryRun,
    changed: !dryRun,
    references,
    remedy,
  };
}
