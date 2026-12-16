// Tracker row writer (`plan done`).

import { readFile } from 'node:fs/promises';

import { CLI } from '../name.mjs';
import { commitJournal, journaledWriteFile } from '../journal.mjs';
import { noteEvent } from '../state/events.mjs';
import { git } from '../sys/git.mjs';
import { withWriteLock } from '../write/lock.mjs';
import { invalidatePlanCache } from './cache.mjs';
import { DEFAULT_ARCHIVE_DIRECTORY } from './config.mjs';
import { archiveHint, syncDocStatus } from './doc-status.mjs';
import { clean, cleanToken, escapeRegExp, hitsFor, parseDocument, parseSliceRef, resolveDocumentRef, splitRow } from './parser.mjs';

export function replaceState(cell, display, fmt = null) {
  const trimmed = String(cell ?? '').trim();
  if (trimmed === '') return display;

  const fullBold = trimmed.startsWith('**') && trimmed.endsWith('**') && trimmed.length > 4 && !trimmed.slice(2, -2).includes('**');
  const inner = fullBold ? trimmed.slice(2, -2).trim() : trimmed;

  const noteMatch = /^(\*\*)?([\s\S]*?)(\*\*)?(\s*(?:\(|—|–|:|\s-\s)[\s\S]*)$/.exec(inner);
  let tail = '';
  let head = inner;
  if (noteMatch) {
    const candidateHead = `${noteMatch[1] ?? ''}${noteMatch[2]}${noteMatch[3] ?? ''}`.trim();
    const candidatePlain = cleanToken(candidateHead).toLowerCase();
    const validHead = fmt ? fmt.readState(candidateHead) !== 'unknown' : candidatePlain !== '';
    if (validHead) {
      head = candidateHead;
      tail = noteMatch[4];
    }
  }

  if (fullBold) return `**${display}${tail}**`;
  const headBold = head.startsWith('**') && head.endsWith('**') && head.length > 4;
  return `${headBold ? '**' : ''}${display}${headBold ? '**' : ''}${tail}`;
}

export function evidenceValue(fmt, existing, sha, test, note = null) {
  const tokens = [];
  let recorded = false;
  let resultNote = null;

  if (sha) {
    const shaWord = new RegExp(`\\b${escapeRegExp(sha)}\\b`, 'i');
    if (shaWord.test(existing)) {
      resultNote = 'already recorded';
    } else {
      const parts = [sha];
      if (test) parts.push(`test: ${test}`);
      if (note) parts.push(note);
      tokens.push(parts.join(' · '));
      recorded = true;
    }
  } else {
    const parts = [];
    if (test && !existing.includes(`test: ${test}`)) parts.push(`test: ${test}`);
    if (note && !existing.includes(note)) parts.push(note);
    if (parts.length > 0) {
      tokens.push(parts.join(' · '));
      recorded = true;
    } else if (test || note) {
      resultNote = 'already recorded';
    }
  }

  if (tokens.length === 0) return { value: existing, recorded, note: resultNote };
  const addition = tokens.join(' — ');
  const plain = clean(existing).toLowerCase();
  const blank = plain === '' || fmt.empty.has(plain);
  return { value: blank ? addition : `${existing} — ${addition}`, recorded: true, note: null };
}

function blankCell(fmt, value) {
  const plain = clean(value ?? '').toLowerCase();
  return plain === '' || fmt.empty.has(plain);
}

/**
 * The checks a state's own template data asks of a row before it may be written (ADR-337):
 * a state scoped by `kinds` is refused in a directory of another kind, and the state with the
 * `planned` role needs the tracked document that now carries the row's work.
 *
 * @returns {{doc: object|null}|{error: string, remedy: string}}
 */
function plannedEvidence(docs, format, slice, display, plan) {
  const stateId = format.readState(display);
  const kind = slice.doc.kind;
  if (!format.allowsState(stateId, kind)) {
    const allowed = format.stateNames.filter((_, i) => format.allowsState(format.order[i], kind));
    return {
      error: `${display} is a state of ${[...format.stateKinds.get(stateId)].join(', ')} documents, and ${slice.docName} is in ${kind}`,
      remedy: `use a state of ${kind} documents: ${allowed.join(', ')}`,
    };
  }
  const plannedId = format.roleIds.get('planned') ?? null;
  const plannedDisplay = plannedId === null ? null : format.canonical(plannedId);
  if (plannedId === null || stateId !== plannedId) {
    if (!plan) return { doc: null };
    return {
      error: plannedDisplay
        ? `--plan records the plan behind the ${plannedDisplay} state, and the target state is ${display}`
        : '--plan records the plan behind a planned state, and this template has no state with the planned role',
      remedy: plannedDisplay
        ? `run: ${CLI} plan done ${slice.id} --state ${JSON.stringify(plannedDisplay)} --plan ${JSON.stringify(plan)} --yes`
        : `run: ${CLI} plan done ${slice.id} --yes`,
    };
  }
  const retry = (ref) => `${CLI} plan done ${slice.id} --doc ${JSON.stringify(slice.docName)} --state ${JSON.stringify(plannedDisplay)} --plan ${ref} --yes`;
  if (!plan) {
    return {
      error: `${slice.key} is ${plannedDisplay} only with the plan that carries it, and no --plan was given`,
      remedy: `run: ${retry('<document>')}, naming the plan as plan list prints it`,
    };
  }
  if (slice.evidenceIdx < 0 && slice.planIdx < 0) {
    return {
      error: `${slice.docName} has neither an evidence nor a Plan column, so the plan behind ${slice.id} cannot be recorded`,
      remedy: `add a ${format.evidenceHeaders[0] ?? 'evidence'} column to the tracker in ${slice.docName}`,
    };
  }
  const resolved = resolveDocumentRef(format, docs, plan);
  if (resolved.error) {
    return {
      error: resolved.error,
      remedy: resolved.candidates ? `run: ${retry(`<one of ${resolved.candidates.join(', ')}>`)}` : `run: ${CLI} plan list, then ${retry('<document>')}`,
    };
  }
  if (resolved.doc.path === slice.docPath) {
    return {
      error: `${slice.key} cannot be planned by the document it sits in`,
      remedy: `run: ${retry('<document>')}, naming the plan that implements ${slice.id}`,
    };
  }
  return { doc: resolved.doc };
}

function badCell(value, name) {
  if (value == null || value === '') return null;
  if (/[|\n\r]/.test(value)) return `${name} cannot contain a pipe or a newline`;
  return null;
}

function locate(text, slice, fmt = null) {
  const lines = text.split('\n');
  const idAt = (index) => {
    const line = lines[index];
    if (!line?.trim().startsWith('|')) return null;
    return cleanToken(splitRow(line)[slice.idIdx] ?? '');
  };
  if (idAt(slice.line - 1) === slice.id) return { lines, index: slice.line - 1 };
  if (fmt) {
    const parsed = parseDocument(fmt, text);
    const sameTable = parsed.rows.find((row) => row.id === slice.id && row.tableIndex === slice.tableIndex);
    const anyRow = sameTable ?? parsed.rows.find((row) => row.id === slice.id);
    if (anyRow) return { lines, index: anyRow.line - 1 };
    return null;
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (idAt(i) === slice.id) return { lines, index: i };
  }
  return null;
}

export async function planDone(
  root,
  id,
  { sha = null, test = null, note = null, plan = null, state = null, doc = null, dryRun = false, includeArchived = false, verifySha = false, expectLine = null } = {},
  loadPlanStateFn,
) {
  if (!id) return { root, error: 'plan done needs a slice id', remedy: `run: ${CLI} plan next` };
  const shaError = badCell(sha, 'sha');
  if (shaError) return { root, id, error: shaError, remedy: `run: ${CLI} plan done ${id} --yes` };
  const testError = badCell(test, 'test');
  if (testError) return { root, id, error: testError, remedy: `run: ${CLI} plan done ${id} --yes` };
  const noteError = badCell(note, 'note');
  if (noteError) return { root, id, error: noteError, remedy: `run: ${CLI} plan done ${id} --yes` };
  const planError = badCell(plan, 'plan');
  if (planError) return { root, id, error: planError, remedy: `run: ${CLI} plan done ${id} --yes` };

  if (sha && !/^[0-9a-f]{7,64}$/i.test(sha)) {
    return {
      root,
      id,
      error: `${sha} is not a commit sha`,
      remedy: `pass the commit's own id (7-64 hex chars), e.g. run: ${CLI} plan done ${id} $(git rev-parse HEAD) --yes`,
    };
  }
  if (verifySha && !sha) {
    return {
      root,
      id,
      error: '--verify-sha requires a commit sha',
      remedy: `pass a commit sha: run: ${CLI} plan done ${id} $(git rev-parse HEAD) --verify-sha --yes`,
    };
  }
  if (verifySha && sha) {
    const verified = await git(root, ['rev-parse', '--verify', '--quiet', `${sha}^{commit}`], { allowFailure: true });
    if (verified === null) {
      return {
        root,
        id,
        error: `commit ${sha} does not exist in git at ${root}`,
        remedy: `check the sha with git log -n 5, then rerun: ${CLI} plan done ${id} <sha> --yes`,
      };
    }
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
  const planned = plannedEvidence(loaded.docs, format, slice, display, plan);
  if (planned.error) return { root, id: slice.id, doc: slice.docName, error: planned.error, remedy: planned.remedy };
  const planDoc = planned.doc;
  const found = locate(slice.doc.text, slice, format);
  if (!found) {
    return { root, id: slice.id, error: `${slice.id} is no longer on line ${slice.line} of ${slice.docName}`, remedy: `run: ${CLI} plan status` };
  }

  const original = found.lines[found.index];
  if (expectLine !== null && original !== expectLine) {
    return {
      root,
      id: slice.id,
      error: `${slice.id} changed in ${slice.docName} since the preview; refusing to write a row the pre hook did not see`,
      remedy: `re-read the row, then run: ${CLI} plan done ${slice.id} --yes`,
    };
  }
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
  cells[slice.stateIdx] = replaceState(from, display, format);

  // A planned row's evidence is the plan file itself (ADR-337): its path goes in the evidence
  // cell, where `plan archive` keeps it true when the plan moves, and in a blank Plan cell.
  const planPath = planDoc?.relativePath ?? null;
  if (planPath && slice.planIdx >= 0 && blankCell(format, cells[slice.planIdx])) cells[slice.planIdx] = planPath;
  const recordNote = [planPath, note].filter(Boolean).join(' · ') || null;

  let evidenceRecorded = false;
  let evidenceNote = null;
  if ((sha || test || recordNote) && slice.evidenceIdx >= 0) {
    const next = evidenceValue(format, cells[slice.evidenceIdx] ?? '', sha, test, recordNote);
    cells[slice.evidenceIdx] = next.value;
    evidenceRecorded = next.recorded;
    evidenceNote = next.note;
  } else if (sha || test || note) {
    evidenceNote = sha
      ? 'no evidence column in this tracker; the sha was not recorded'
      : 'no evidence column in this tracker; the note was not recorded';
  }

  const eol = original.endsWith('\r') ? '\r' : '';
  const rebuilt = `| ${cells.join(' | ')} |${eol}`;
  const changedCells = splitRow(original).join('\0') !== cells.join('\0');
  const newLine = changedCells ? rebuilt : original;
  const wouldChange = newLine !== original;

  // The document's own status follows its rows, in the same write as the row.
  const withRow = (lines, index) => {
    const next = [...lines];
    next[index] = newLine;
    return syncDocStatus(format, next.join('\n'));
  };
  let synced = wouldChange ? withRow(found.lines, found.index) : null;
  if (wouldChange && !dryRun) {
    const failure = await withWriteLock(root, async () => {
      let current;
      try {
        current = await readFile(slice.docPath, 'utf8');
      } catch (error) {
        return { error: `cannot re-read ${slice.docName}: ${error.code ?? error.message}`, remedy: `run: ${CLI} plan status` };
      }
      if (current === found.lines.join('\n')) {
        synced = withRow(found.lines, found.index);
      } else {
        const again = locate(current, slice, format);
        if (!again) {
          return { error: `${slice.id} disappeared from ${slice.docName} while this ran`, remedy: `run: ${CLI} plan status` };
        }
        if (again.lines[again.index] !== original) {
          return {
            error: `${slice.id} changed in ${slice.docName} while this ran; refusing to overwrite it`,
            remedy: `re-read the row, then run: ${CLI} plan done ${slice.id} --yes`,
          };
        }
        synced = withRow(again.lines, again.index);
      }
      const journal = [];
      await journaledWriteFile(root, journal, slice.docPath, synced.text, { record: true });
      await commitJournal(root, 'plan', journal);
      invalidatePlanCache(root);
      return null;
    });
    if (failure) return { root, id: slice.id, ...failure };
    await noteEvent(root, {
      kind: 'slice.transitioned',
      subject: slice.key,
      data: {
        action: 'plan.done',
        id: slice.id,
        doc: slice.docName,
        from,
        to: cells[slice.stateIdx],
        sha: sha || null,
        test: test || null,
        ...(synced.status?.changed ? { docStatus: { from: synced.status.from, to: synced.status.to } } : {}),
      },
    });
  }

  const archiveDirectory = loaded.config?.archiveDirectory ?? DEFAULT_ARCHIVE_DIRECTORY;
  const archivable = (loaded.config?.archivableKinds ?? ['plans', 'reviews']).includes(slice.doc.kind);
  const completes = synced?.derived != null && format.satisfies.has(synced.derived);
  const docStatus = synced?.status
    ? {
        ...synced.status,
        hint: completes && archivable && !slice.archived && !dryRun ? archiveHint(root, slice.doc, archiveDirectory) : null,
      }
    : null;

  const docOpt = doc ? ` --doc ${JSON.stringify(doc)}` : ref.hasColon ? ` --doc ${JSON.stringify(slice.docName)}` : '';
  const stateOpt = display === format.doneWrite && (state == null || state === '') ? '' : ` --state ${JSON.stringify(display)}`;
  const testOpt = test ? ` --test ${JSON.stringify(test)}` : '';
  const noteOpt = note ? ` --note ${JSON.stringify(note)}` : '';
  const planOpt = planPath ? ` --plan ${JSON.stringify(planPath)}` : '';
  const verifyOpt = verifySha ? ' --verify-sha' : '';
  const apply = `run: ${CLI} plan done ${slice.id}${sha ? ` ${sha}` : ''}${docOpt}${stateOpt}${planOpt}${testOpt}${noteOpt}${verifyOpt} --yes`;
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
    note: note || null,
    plan: planPath,
    docStatus,
    remedy: wouldChange && dryRun ? apply : null,
  };
}
