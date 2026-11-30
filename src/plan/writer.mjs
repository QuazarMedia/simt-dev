// Tracker row writer (`plan done`).

import { readFile } from 'node:fs/promises';

import { CLI } from '../name.mjs';
import { commitJournal, journaledWriteFile } from '../journal.mjs';
import { withWriteLock } from '../write/lock.mjs';
import { clean, cleanToken, hitsFor, parseSliceRef, splitRow } from './parser.mjs';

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
    return cleanToken(splitRow(line)[slice.idIdx] ?? '');
  };
  if (idAt(slice.line - 1) === slice.id) return { lines, index: slice.line - 1 };
  for (let i = 0; i < lines.length; i += 1) {
    if (idAt(i) === slice.id) return { lines, index: i };
  }
  return null;
}

export async function planDone(root, id, { sha = null, test = null, state = null, doc = null, dryRun = false, includeArchived = false } = {}, loadPlanStateFn) {
  if (!id) return { root, error: 'plan done needs a slice id', remedy: `run: ${CLI} plan next` };
  const shaError = badCell(sha, 'sha');
  if (shaError) return { root, id, error: shaError, remedy: `run: ${CLI} plan done ${id} --yes` };
  const testError = badCell(test, 'test');
  if (testError) return { root, id, error: testError, remedy: `run: ${CLI} plan done ${id} --yes` };
  if (sha && !/^[0-9a-f]{3,40}$/i.test(sha)) {
    return { root, id, error: `${sha} is not a commit sha`, remedy: `pass the commit's own id, e.g. run: ${CLI} plan done ${id} $(git rev-parse HEAD) --yes` };
  }

  const loaded = await loadPlanStateFn(root);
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
  const ref = parseSliceRef(id, doc);
  const hits = hitsFor(slices, id, doc, { includeArchived });
  if (hits.length === 0) {
    return { root, id, error: `no tracked slice named ${ref.id}${ref.doc ? ` in ${ref.doc}` : ''}`, remedy: `run: ${CLI} plan status` };
  }
  const sameDoc = new Set(hits.map((hit) => hit.docPath));
  if (sameDoc.size === 1 && hits.length > 1) {
    const lines = hits.map((hit) => hit.line).join(', ');
    return {
      root,
      id: hits[0].id,
      doc: hits[0].docName,
      error: `duplicate slice id ${hits[0].id} in ${hits[0].docName} (lines ${lines})`,
      remedy: `remove or rename the duplicate row in ${hits[0].docName} before writing`,
    };
  }
  if (hits.length > 1) {
    const names = hits.map((hit) => hit.docName).join(', ');
    return {
      root,
      id: ref.id,
      error: `${ref.id} appears in ${hits.length} documents: ${names}`,
      remedy: `run: ${CLI} plan status`,
      candidates: hits.map((hit) => hit.docName),
    };
  }
  const slice = hits[0];
  if (slice.duplicate) {
    return {
      root,
      id: slice.id,
      doc: slice.docName,
      error: `duplicate slice id ${slice.id} in ${slice.docName}`,
      remedy: `remove or rename the duplicate row in ${slice.docName} before writing`,
    };
  }
  const found = locate(slice.doc.text, slice);
  if (!found) {
    return { root, id: slice.id, error: `${slice.id} is no longer on line ${slice.line} of ${slice.docName}`, remedy: `run: ${CLI} plan status` };
  }

  const original = found.lines[found.index];
  const cells = splitRow(original);
  if (cells.length !== slice.columnCount) {
    return {
      root,
      id: slice.id,
      error: `the row for ${slice.id} has ${cells.length} cells; the table declares ${slice.columnCount}`,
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

  const eol = original.endsWith('\r') ? '\r' : '';
  const rebuilt = `| ${cells.join(' | ')} |${eol}`;
  const changedCells = splitRow(original).join('\0') !== cells.join('\0');
  const newLine = changedCells ? rebuilt : original;
  const wouldChange = newLine !== original;
  if (wouldChange && !dryRun) {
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
          return { error: `${slice.id} disappeared from ${slice.docName} while this ran`, remedy: `run: ${CLI} plan status` };
        }
        if (again.lines[again.index] !== original) {
          return {
            error: `${slice.id} changed in ${slice.docName} while this ran; refusing to overwrite it`,
            remedy: `re-read the row, then run: ${CLI} plan done ${slice.id} --yes`,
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
    if (failure) return { root, id: slice.id, ...failure };
  }

  const apply = `run: ${CLI} plan done ${slice.id}${sha ? ` ${sha}` : ''}${display === format.doneWrite ? '' : ` --state ${JSON.stringify(display)}`}${test ? ` --test ${JSON.stringify(test)}` : ''} --yes`;
  return {
    root,
    key: slice.key,
    id: slice.id,
    doc: slice.docName,
    file: slice.docPath,
    line: found.index + 1,
    from,
    to: cells[slice.stateIdx],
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
