// `simt decide` — scaffold an ADR with the next free number, a Status: line,
// a rulings skeleton, and structured `simt-affects` + `simt-supersedes` frontmatter,
// and bring the generated decisions index current in the same run

import { EXIT, emit, emitJson, fail, isJson, note, writeMode } from '../output/index.mjs';
import { CLI } from '../name.mjs';
import { lintDecisionCorpus, scaffoldDecision } from '../memory/decide.mjs';
import { refreshRepositoryIndex, repositoryIndexState } from '../decisions/index-doc.mjs';
import { commitJournal } from '../journal.mjs';
import { diffField, emitDiffs } from '../diff.mjs';
import { parsePathList } from '../argv.mjs';
import { commandRoot } from '../repo-root.mjs';
import { emitReport, widen } from '../report.mjs';

export async function decideCommand(args, flags) {
  const root = commandRoot(flags);

  if (flags.check === true) {
    const res = await lintDecisionCorpus(root);
    // `file` is absent for a finding about a key rather than a file, which the text report
    // has always printed as `null`; `subject` is the one place a reader finds what the
    // finding is about.
    const findings = res.findings.map((f) => widen(f, { subject: f.file ?? f.key ?? f.source ?? null, detail: f.detail }));

    return emitReport({
      command: 'decide lint',
      findings,
      flags,
      payload: { command: 'decide lint', root },
      render: () =>
        findings.length === 0
          ? 'decisions  ok'
          : findings
              .flatMap((f) => [
                `${f.status.toUpperCase()}  ${f.file}  ${f.detail}`,
                ...(f.remedy ? [`  remedy: ${f.remedy}`] : []),
              ])
              .join('\n'),
    });
  }

  const mode = writeMode(flags);
  const title = args.join(' ').trim() || flags.task || 'Untitled decision';
  const parsedPaths = parsePathList(flags.paths);
  const explicitPaths = flags.paths !== undefined ? parsedPaths : undefined;

  // Journaled so `undo` restores the scaffold ; committed only when the
  // run actually wrote, which commitJournal already guarantees.
  const journal = [];
  const res = await scaffoldDecision(root, {
    title,
    source: flags.source,
    affects: explicitPaths,
    supersedes: flags.supersedes,
    write: mode.apply,
    journal: mode.apply ? journal : undefined,
  });
  // The record and the table that lists it are one change: filed together, committed to the
  // journal together, so `undo` takes both back. A failed refresh is a note, never a failed
  // decide - the record is on disk and the remedy is one command.
  const index = res.ok ? await indexOutcome(root, mode.apply, journal) : null;
  if (mode.apply && res.ok) await commitJournal(root, 'decide', journal);

  if (!res.ok) {
    return fail(
      res.errors[0],
      EXIT.USAGE,
      `usage: ${CLI} decide "<title>" [--source <id>] [--supersedes [source:]ADR-NNN[:ruling[:kind]]] [--yes]`,
    );
  }

  if (mode.apply) {
    note(`wrote    ${res.relPath}`);
    if (index?.written) note(`wrote    ${index.path}`);
  } else if (flags.dryRun === true) {
    note('dry-run  no files written');
  }

  // A scaffold always creates: the number is free by construction, so the
  // before side is empty and the pair is the whole file .
  // The index diff exists only once the record does: a rehearsal has no record to list.
  const diffs = flags.diff === true
    ? [{ path: res.relPath, before: null, after: res.text }, ...(index?.diff ? [index.diff] : [])]
    : [];

  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'decide',
      root,
      id: res.id,
      number: res.number,
      title: res.title,
      source: res.source,
      profile: res.profile,
      template: res.template,
      file: res.file,
      path: res.relPath,
      affects: res.affects,
      supersedes: res.supersedes,
      written: res.written,
      index: index ? { path: index.path, written: index.written } : null,
      dryRun: !mode.apply,
      ...diffField(diffs, flags),
    });
    return EXIT.OK;
  }
  const supersedesLabel =
    res.supersedes.length > 0
      ? res.supersedes
          .map((s) => {
            const target = s.source ? `${s.source}:${s.adr}` : s.adr;
            return s.ruling !== null ? `${target} ruling ${s.ruling} (${s.kind})` : `${target} (${s.kind})`;
          })
          .join('; ')
      : '(none)';

  const lines = [
    `id          ${res.id}`,
    `source      ${res.source}`,
    `profile     ${res.profile}`,
    `template    ${res.template ?? '(built-in)'}`,
    `title       ${res.title}`,
    `file        ${res.relPath}`,
    `affects     ${res.affects.length > 0 ? res.affects.join(', ') : '(none)'}`,
    `supersedes  ${supersedesLabel}`,
    ...(index ? [`index       ${index.path} (${index.written ? 'refreshed' : 'refreshed on --yes'})`] : []),
    '',
    res.text.trimEnd(),
    '',
    mode.apply
      ? `wrote ${res.relPath}`
      : flags.dryRun === true
        ? 'dry-run; nothing written'
        : `would write ${res.relPath}; apply with: ${CLI} decide ${JSON.stringify(res.title)} --yes`,
  ];

  emit(lines.join('\n'));
  // After the report: the report says what, the diff shows it .
  emitDiffs(diffs, flags);
  return EXIT.OK;
}

/**
 * What `decide` does to the generated index: the file refreshed, or - in a rehearsal -
 * the file it would refresh. Null when no index applies.
 */
async function indexOutcome(root, apply, journal) {
  if (!apply) {
    const state = await repositoryIndexState(root, null);
    return state.inUse ? { path: state.relPath, written: false } : null;
  }
  try {
    const refreshed = await refreshRepositoryIndex(root, {
      journal,
      owner: 'decide',
      reason: 'the index lists the record just filed',
      label: 'decide',
    });
    if (refreshed === null) return null;
    return {
      path: refreshed.relPath,
      written: true,
      diff: { path: refreshed.relPath, before: refreshed.before, after: refreshed.after },
    };
  } catch (error) {
    note(`index    not refreshed (${error.message}); run: ${CLI} rules decisions --yes`);
    return null;
  }
}
