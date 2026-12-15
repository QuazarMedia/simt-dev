// `hooks run <lifecycle-event>`: run what a repository declared for one slice or plan event,
// outside the command that raises it (ADR-336). It exists for the rerun after a post hook
// failed, so it rebuilds the context from the repository's own records instead of from the
// action that is already over; a field no record can supply stays null rather than invented.

import { existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

import { archiveDestination } from '../plan/doc-status.mjs';
import { DEFAULT_ARCHIVE_DIRECTORY } from '../plan/config.mjs';
import { loadFormat } from '../plan/template.mjs';
import { declaredHooks, hookRefusal, lifecycleEvent, lifecycleLines, outcomeSummary, postHookFailure, runLifecycle } from '../hooks/lifecycle.mjs';
import { CLI, MANIFEST_FILE, cmd } from '../name.mjs';
import { EXIT, emit, emitJson, fail, isJson } from '../output/index.mjs';
import {
  loadHookManifest,
  loadSliceConfig,
  mainCheckout,
  places,
  readSliceRecord,
  resolveSlice,
  sliceHookValues,
  sliceSession,
  validateSliceId,
} from './slice-shared.mjs';

// plan.new and plan.archive act on a document, so they are the only events a path selects.
const PLAN_SELECTED = new Set(['plan.new', 'plan.archive']);

const posix = (path) => path.split(sep).join('/');
const selectorFlag = (row) => (PLAN_SELECTED.has(row.action) ? 'plan' : 'slice');

function selectorError(row, flags) {
  const flag = selectorFlag(row);
  const other = flag === 'plan' ? 'slice' : 'plan';
  const given = flags[flag];
  if (typeof given === 'string' && given !== '' && flags[other] === undefined) return null;
  const why = flags[other] === undefined ? `${row.event} needs --${flag}` : `${row.event} takes --${flag}, not --${other}`;
  const example = flag === 'plan' ? '--plan <document>' : '--slice <id>';
  return { error: why, remedy: `run: ${cmd('hooks', 'run', row.event, example)}` };
}

async function sliceValues(main, manifest, row, id, flags) {
  const valid = validateSliceId(id);
  if (valid?.error) return valid;
  const record = await readSliceRecord(main, id);
  const { branch, worktree } = places(main, id, await loadSliceConfig(main));
  let slice = null;
  let title = record?.title ?? id;
  if (record?.kind !== 'prompt') {
    const resolved = await resolveSlice(main, id, flags.doc ?? null);
    if (resolved.error) return resolved;
    slice = resolved.slice;
    title = slice.title;
  }
  const state = slice?.state ?? null;
  const all = sliceHookValues({ main, manifest, id, slice, title, branch, worktree, session: sliceSession(flags), to: state });
  if (row.action.startsWith('slice.')) return { values: all, worktree, dir: existsSync(worktree) ? worktree : main };

  // The plan events name the tracker, not a worktree; their `slice.doc` is the document's
  // name, as the plan commands send it.
  const values = {
    root: main,
    repo: manifest?.id ?? null,
    'plan.path': slice === null ? null : posix(relative(main, slice.path)),
    'slice.id': all['slice.id'],
    'slice.title': title,
    'slice.lane': all['slice.lane'],
    'slice.tier': all['slice.tier'],
    'slice.wave': all['slice.wave'],
    'slice.doc': slice?.doc ?? null,
    'slice.to': state,
  };
  return { values: Object.fromEntries(Object.entries(values).filter(([name]) => name === 'root' || name === 'repo' || row.fields.includes(name))), dir: main };
}

async function archiveDirectory(main) {
  const loaded = await loadFormat(main).catch(() => null);
  return loaded?.config?.archiveDirectory ?? DEFAULT_ARCHIVE_DIRECTORY;
}

async function planValues(main, manifest, row, given) {
  const abs = isAbsolute(given) ? given : resolve(main, given);
  if (!existsSync(abs)) {
    return { error: `no document at ${given}`, remedy: `name an existing document: ${cmd('hooks', 'run', row.event, '--plan <document>')}` };
  }
  const path = posix(relative(main, abs));
  const values = { root: main, repo: manifest?.id ?? null, 'plan.path': path };
  if (row.action === 'plan.archive') {
    const dir = await archiveDirectory(main);
    // The archived copy is the only file that exists after the action, so a post event is
    // handed that path; the original is named only when the directory layout makes it certain.
    if (basename(dirname(abs)) === dir) {
      values['plan.to'] = path;
      values['plan.path'] = posix(relative(main, join(dirname(dirname(abs)), basename(abs))));
    } else {
      values['plan.to'] = posix(relative(main, archiveDestination(abs, dir)));
    }
  }
  return { values, dir: main };
}

function report(flags, event, selector, outcome, extra = {}) {
  if (isJson(flags)) {
    emitJson({ ok: extra.ok ?? true, command: 'hooks run', event, selector, ran: outcome.ran, hooks: outcomeSummary(outcome), ...extra.body });
  }
}

/** `hooks run <lifecycle-event> --slice <id> | --plan <document>` */
export async function runLifecycleHook(event, root, flags) {
  const row = lifecycleEvent(event);
  const bad = selectorError(row, flags);
  if (bad) return fail(bad.error, EXIT.USAGE, bad.remedy);
  const flag = selectorFlag(row);
  const given = flags[flag];
  const selector = { [flag]: given };

  const main = await mainCheckout(root);
  const loaded = await loadHookManifest(main);
  if (loaded.error) return fail(loaded.error, EXIT.CONFIG, loaded.remedy);
  const { manifest } = loaded;

  const declared = declaredHooks(manifest, row.action)[row.phase];
  if (declared.names.length === 0) {
    const outcome = { event: row.event, proceed: true, ran: false, run: null, reason: null };
    if (isJson(flags)) report(flags, event, selector, outcome);
    else emit(`nothing declared for ${row.event}; add gate names to gates.${row.key} in ${MANIFEST_FILE}`);
    return EXIT.OK;
  }

  const built = flag === 'plan' ? await planValues(main, manifest, row, given) : await sliceValues(main, manifest, row, given, flags);
  if (built.error) return fail(built.error, EXIT.USAGE, built.remedy ?? `run: ${CLI} plan status`);

  if (flags.dryRun === true) {
    const line = `hooks    ${row.event}: ${declared.names.join(', ')}`;
    if (isJson(flags)) emitJson({ ok: true, command: 'hooks run', event, selector, ran: false, dryRun: true, hooks: { declared } });
    else emit(`${line}\ndry-run  nothing was run`);
    return EXIT.OK;
  }

  const outcome = await runLifecycle(row.event, { root: main, base: built.dir, manifest, values: built.values });
  const refused = row.phase === 'pre' && !outcome.proceed;
  const failedPost = row.phase === 'post' && outcome.reason !== null;
  const problem = refused ? hookRefusal(outcome) : failedPost ? postHookFailure(outcome, { target: `--${flag} ${given}` }) : null;
  if (isJson(flags)) {
    report(flags, event, selector, outcome, { ok: problem === null, body: problem ?? {} });
    return problem === null ? EXIT.OK : EXIT.FAIL;
  }
  emit([`event    ${row.event}  (${flag} ${given})`, ...lifecycleLines(outcome)].join('\n'));
  return problem === null ? EXIT.OK : fail(problem.error, EXIT.FAIL, problem.remedy);
}
