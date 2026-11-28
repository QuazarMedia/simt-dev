// `simt decide` — scaffold an ADR with the next free number, a Status: line,
// a rulings skeleton, and structured `simt-affects` + `simt-supersedes` frontmatter

import { EXIT, emit, emitJson, fail, isJson, note, writeMode } from '../output/index.mjs';
import { CLI } from '../name.mjs';
import { lintDecisionCorpus, scaffoldDecision } from '../memory/decide.mjs';
import { commitJournal } from '../journal.mjs';
import { diffField, emitDiffs } from '../diff.mjs';
import { parsePathList } from '../argv.mjs';
import { commandRoot } from '../repo-root.mjs';

export async function decideCommand(args, flags) {
  const root = commandRoot(flags);

  if (flags.check === true) {
    const res = await lintDecisionCorpus(root);

    if (isJson(flags)) {
      emitJson({
        ok: res.ok,
        command: 'decide lint',
        root,
        findings: res.findings,
      });
      return res.ok ? EXIT.OK : EXIT.FAIL;
    }

    if (res.findings.length === 0) {
      emit('decisions  ok');
      return EXIT.OK;
    }

    emit(
      res.findings
        .flatMap((f) => [
          `${f.status.toUpperCase()}  ${f.file}  ${f.detail}`,
          ...(f.remedy ? [`  remedy: ${f.remedy}`] : []),
        ])
        .join('\n'),
    );
    return res.ok ? EXIT.OK : EXIT.FAIL;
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
  } else if (flags.dryRun === true) {
    note('dry-run  no files written');
  }

  // A scaffold always creates: the number is free by construction, so the
  // before side is empty and the pair is the whole file .
  const diffs = flags.diff === true ? [{ path: res.relPath, before: null, after: res.text }] : [];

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
