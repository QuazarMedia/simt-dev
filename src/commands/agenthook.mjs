// simt agent-hook <event> | agent-hooks install | agent-hooks status
//
// Three commands, one subject: the rules the tool projects, enforced while the agent is
// working rather than when git is committing. `agent-hook` is the entry point a harness
// calls; it reads one JSON payload on stdin and answers in that harness's dialect.
// `install` writes the entry into each harness's own config, and `status` reports what
// each harness will do and what still has to be trusted by hand.
//
// The entry point is on a hot path — it runs before every shell command an agent wants
// to run — so it imports the policy module, the decision, the renderer and nothing that
// walks the repository. A hook that measured the tree before answering would be exactly
// the latency the plan's acceptance criterion exists to prevent.
//
// A second event, `prompt-submit`, delivers rather than decides: it needs the manifest,
// the index and the packet assembly, so it is reached through a dynamic `import()` that
// only that event takes. A tool call therefore still pays for nothing that walks the
// repository, and the one path that does pays for it once per prompt instead of once per
// command.
//
// A denial exits 2, which is what every harness in the table reads as "block". A mistake
// in the hook's own invocation must NOT exit 2: a typo in a config would then block every
// tool call. Failures of this command exit 1, which a harness reports as a failed hook,
// and that is the right blast radius for a hook that is broken rather than refusing.

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { commitJournal } from '../journal.mjs';
import { applyPlan, change } from '../write/plan.mjs';
import { AGENT_HOOK_SHIM, renderAgentHookShim } from '../agenthooks/shim.mjs';
import { runAgentHook } from '../agenthooks/entry.mjs';
import { diffField, emitDiffs, readBefore } from '../diff.mjs';

import { EXIT, emit, emitJson, fail, isJson, note, writeMode } from '../output/index.mjs';
import { CLI, MANIFEST_FILE, MANIFEST_LEGACY } from '../name.mjs';
import { EVENTS } from '../agenthooks/policy.mjs';
import {
  adapter,
  adapters,
  hookPath,
  hookRows,
  inspectHookConfig,
  rendered,
} from '../agenthooks/render.mjs';
import { commandRoot } from '../repo-root.mjs';
import { noScopeLine, resolveHarnessScope } from '../agents/scope.mjs';

export async function agentHookCommand(args, flags) {
  return await runAgentHook(args, flags);
}

export async function agentHooksCommand(sub, args, flags, { command = null, install = 'agent-hooks install' } = {}) {
  const root = commandRoot(flags, args);
  if (sub === 'install') return installHooks(root, flags, command ?? 'agent-hooks install');
  if (sub === 'status') return hooksStatus(root, flags, command ?? 'agent-hooks status', install);
  return fail(`unknown agent-hooks subcommand ${sub}`, EXIT.USAGE, `run: ${CLI} agent-hooks status`);
}

// The label for a reader the run did not write, by the state that names why:
// `none` documents no hooks file, `other` is a reader this tool does not write,
// `skipped` was an adapter the caller did not ask for (ADR-107).
const OTHER_LABEL = { none: 'NO FILE ', other: 'NOT OURS', skipped: 'SKIPPED ' };

/**
 * The agent-hooks install, split from `installHooks` into the plan and the apply so
 * `init` can run the same writes inside its own journal (ADR-002: a second real use).
 *
 * The plan is pure: it reads each documented config, renders the entry, and returns the
 * shim the same way, so a preview and an apply describe the same set of files. A config
 * this tool cannot parse lands in `refused` with its action set to `refused`, and the
 * caller decides what that means — this command blocks on it, and `init` inherits the
 * refusal because writing the other configs while one is unreadable would leave the
 * repository in a state where the report it printed is no longer true.
 */
export async function planAgentHooks(root, { harness, harnesses = null } = {}) {
  // `--harness` narrows the install to one reader (ADR-107). The id is validated
  // against the same table the loop reads, so a typo fails before anything is
  // planned; the remedy names the ids the way `agent-hook` does.
  if (harness !== undefined && adapter(harness) === null) {
    return {
      error: `unknown harness \`${harness}\``,
      remedy: `--harness <id>, one of: ${adapters().map((a) => a.id).join(', ')}`,
    };
  }
  // The delivery is a second entry in the same config, and a repository asks for it by
  // declaring a `brief` key rather than by having the entry. Read through a dynamic
  // import for the same reason the hook delivers through one.
  const { promptOptIn } = await import('../agenthooks/prompt.mjs');
  const { listPromotedLessons } = await import('../memory/lessons.mjs');
  const [optIn, promotedLessons] = await Promise.all([
    promptOptIn(root),
    listPromotedLessons(root).catch(() => []),
  ]);
  const hasPost = promotedLessons.length > 0 || optIn.postEdit === true;
  // The set is resolved by the caller (ADR-141): `--harness`, or the repository's own
  // `surfaces` declaration. `harness` remains for a single-id caller.
  const wanted = harnesses ?? (harness === undefined ? null : [harness]);
  const rows = wanted === null ? adapters() : adapters().filter((r) => wanted.includes(r.id));
  const plan = [];
  for (const row of rows) {
    const path = hookPath(row.id);
    const existing = await readIfExists(join(root, path));
    const result = rendered(row, existing, { prompt: optIn.optedIn, post: hasPost });
    plan.push({
      id: row.id,
      path,
      action: result.error ? 'refused' : result.action,
      error: result.error,
      text: result.text,
      prompt: row.prompt === null || row.prompt === undefined ? null : optIn.optedIn ? 'declared' : 'not declared',
    });
  }

  // One line for the repository, not one per adapter: the opt-in is a property of the
  // repository, and someone who has not declared it is told how once.
  const promptLine = plan.some((p) => p.prompt !== null) && !optIn.optedIn
    ? [`PROMPT   not opted in (${optIn.why}); add "brief": {} to the manifest to deliver the packet on every prompt`]
    : [];

  // The readers this tool does not write an entry for, reported rather than skipped in
  // silence: a command that writes four files and says nothing about the fifth harness
  // in the repository reads as "that one is covered too". A narrowed install adds a
  // third state: an adapter that is this tool's but was not requested (ADR-107).
  const others = [];
  for (const r of hookRows()) {
    if (r.path === null) others.push({ id: r.id, path: null, state: 'none', note: r.note });
    else if (adapter(r.id) === null) others.push({ id: r.id, path: r.path, state: 'other', note: r.note });
    else if (wanted !== null && !wanted.includes(r.id)) {
      others.push({ id: r.id, path: r.path, state: 'skipped', note: 'not selected; declare it in "surfaces" or pass --harness' });
    }
  }

  const refused = plan.filter((p) => p.error);

  // The shim every harness config points at: without it the entries above name a
  // binary no harness has on PATH.
  // The pair this install can prove works: the interpreter running it and its own entry
  // point. Nothing above them resolves on a GUI harness's PATH, and a Cursor hook that
  // cannot run fails closed on every tool call, so the shim needs one locator PATH cannot
  // affect. Absent for a packaged or SEA binary, which is found on PATH or not at all.
  const entry = process.argv[1];
  const fallback =
    typeof entry === 'string' && isAbsolute(entry) && entry.endsWith('.mjs')
      ? { node: process.execPath, entry }
      : null;
  const pkgText = await readIfExists(join(root, 'package.json'));
  let packageManager = null;
  if (pkgText !== null) {
    try {
      const pkg = JSON.parse(pkgText);
      const lockfiles = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'package-lock.json']
        .filter((file) => existsSync(join(root, file)));
      const { resolveNodeRunner } = await import('../ecosystem/node-runner.mjs');
      packageManager = resolveNodeRunner({
        facts: [],
        lockfiles,
        packageManager: typeof pkg?.packageManager === 'string' ? pkg.packageManager : null,
      }).id;
    } catch {
      packageManager = 'npm';
    }
  }
  const shimText = renderAgentHookShim({ npm: pkgText !== null, packageManager, fallback });
  const shimBefore = await readBefore(join(root, AGENT_HOOK_SHIM));
  const shimAction = shimBefore === null ? 'create' : shimBefore === shimText ? 'unchanged' : 'update';
  const shim = { text: shimText, before: shimBefore, action: shimAction, row: { id: 'shim', path: AGENT_HOOK_SHIM, action: shimAction } };

  return { plan, shim, others, promptLine, refused };
}

/**
 * Write the planned agent-hooks entries and the shim into the caller's journal. Nothing
 * is committed here: the caller commits its own journal under its own label, which is
 * what separates this command's run (a standalone `agent-hooks install`) from `init`'s
 * absorbed one (part of the adoption, committed with the rest of it).
 */
export async function applyAgentHooks(root, journal, { plan, shim, owner }) {
  const written = [];
  const hookChanges = [];
  for (const p of plan.filter((x) => x.action !== 'unchanged')) {
    const path = join(root, p.path);
    hookChanges.push(change({ path, before: await readBefore(path), after: p.text, owner, reason: p.action }));
    written.push(p);
  }
  // The shim is a file like the configs: unchanged installs leave it alone, and a
  // changed one is journaled so `undo` removes or restores it with the configs.
  let shimWritten = false;
  if (shim.action !== 'unchanged') {
    const shimPath = join(root, AGENT_HOOK_SHIM);
    hookChanges.push(change({ path: shimPath, before: await readBefore(shimPath), after: shim.text, owner, reason: shim.action, mode: 0o755 }));
    shimWritten = true;
  }
  await applyPlan(root, hookChanges, { mode: { apply: true }, journal, commit: false });
  return { written, shimWritten };
}

async function installHooks(root, flags, command = 'agent-hooks install') {
  const mode = writeMode(flags);
  const scope = await resolveHarnessScope(root, flags, { known: adapters().map((r) => r.id) });
  if (scope.error) return fail(scope.error, EXIT.USAGE, scope.remedy);
  if (scope.ids.length === 0) {
    if (isJson(flags)) {
      emitJson({ ok: true, command, root, harnesses: [], filesWritten: false, remedy: scope.remedy });
      return EXIT.OK;
    }
    emit(noScopeLine(root, command));
    return EXIT.OK;
  }
  const planned = await planAgentHooks(root, { harnesses: scope.ids });
  if (planned.error) {
    return fail(planned.error, EXIT.USAGE, planned.remedy);
  }
  const { plan, shim, others, promptLine, refused } = planned;

  // The `--diff` pairs, read before anything is written so the before side is
  // true in preview and in apply alike .
  const diffs =
    flags.diff === true
      ? await Promise.all(
        plan
          .filter((p) => p.action !== 'unchanged')
          .map(async (p) => ({ path: p.path, before: await readBefore(join(root, p.path)), after: p.text }))
          .concat(shim.action === 'unchanged' ? [] : [{ path: AGENT_HOOK_SHIM, before: shim.before, after: shim.text }]),
      )
      : [];

  if (!mode.apply) {
    if (isJson(flags)) {
      emitJson({
        ok: refused.length === 0,
        command,
        root,
        dryRun: true,
        plan: plan.map(({ text, ...rest }) => rest),
        shim: shim.row,
        notWritten: others,
        filesWritten: false,
        ...diffField(diffs, flags),
      });
      return refused.length > 0 ? EXIT.FAIL : EXIT.OK;
    }
    emit(
      [
        `repo     ${root}`,
        ...plan.map((p) => `${p.action.toUpperCase().padEnd(9)} ${p.id.padEnd(12)} ${p.path}${p.error ? `  (${p.error})` : ''}`),
        `${shim.action.toUpperCase().padEnd(9)} shim         ${AGENT_HOOK_SHIM}`,
        ...others.map((o) => `${OTHER_LABEL[o.state]} ${o.id.padEnd(12)} ${o.path ?? '(no hooks file is documented)'}`),
        ...promptLine,
        '',
        refused.length > 0
          ? `REFUSED  ${refused.length} config file(s) could not be read; nothing written`
          :        `PLAN     nothing written; apply with: ${CLI} ${command} --yes`,
      ].join('\n'),
    );
    // After the report: the report says what, the diff shows it .
    emitDiffs(diffs, flags);
    return refused.length > 0 ? EXIT.FAIL : EXIT.OK;
  }

  // Refused beats partial: a config this tool cannot parse is one it must not rewrite,
  // and writing the other three while one is unreadable leaves the repository in a state
  // where the report it just printed is no longer true.
  if (refused.length > 0) {
    return fail(`refused to write ${refused.map((p) => `${p.path} (${p.error})`).join('; ')}`, EXIT.FAIL);
  }

  // Journaled so `undo` restores this run .
  const journal = [];
  const { written, shimWritten } = await applyAgentHooks(root, journal, { plan, shim, owner: 'agent-hooks install' });
  await commitJournal(root, 'agent-hooks install', journal);

  const notes = [];
  for (const p of written) {
    const trust = adapter(p.id).trust;
    if (trust) notes.push(`${p.id}: ${trust}`);
  }
  if (written.length === 0) notes.push('every documented hooks file already carried this tool’s entry');

  if (isJson(flags)) {
    emitJson({
      ok: true,
      command,
      root,
      plan: plan.map(({ text, ...rest }) => rest),
      shim: { ...shim.row, written: shimWritten },
      notWritten: others,
      written: written.map((p) => p.path),
      filesWritten: true,
      notes,
      ...diffField(diffs, flags),
    });
    return EXIT.OK;
  }
  emit(
    [
      `repo     ${root}`,
      ...plan.map((p) => `${p.action.toUpperCase().padEnd(9)} ${p.id.padEnd(12)} ${p.path}`),
      `${shim.action.toUpperCase().padEnd(9)} shim         ${AGENT_HOOK_SHIM}`,
      ...others.map((o) => `${OTHER_LABEL[o.state]} ${o.id.padEnd(12)} ${o.path ?? '(no hooks file is documented)'}`),
      ...promptLine,
      '',
      `WROTE    ${written.length} hooks file(s)${shimWritten ? ' and the shim' : ''}; each one runs the ${AGENT_HOOK_SHIM} shim before the tool call`,
    ].join('\n'),
  );
  // After the report: the report says what, the diff shows it .
  emitDiffs(diffs, flags);
  for (const o of others) note(`note     ${o.id}: not written - ${o.note}`);
  for (const n of notes) note(`note     ${n}`);
  note(`note     never committed or pushed (ADR-001); review, then commit yourself`);
  return EXIT.OK;
}

async function hooksStatus(root, flags, command = 'agent-hooks status', install = 'agent-hooks install') {
  const rows = [];
  const problems = [];
  const scope = await resolveHarnessScope(root, flags, { known: adapters().map((r) => r.id) });
  if (scope.error) return fail(scope.error, EXIT.USAGE, scope.remedy);
  // The plugin file this tool owns whole is compared against what `install` would write
  // right now, so status reads the same opt-in and lesson state install reads: a file
  // that matches the preview is present, anything else is drift an install will rewrite.
  const { promptOptIn } = await import('../agenthooks/prompt.mjs');
  const { readAgentHooksConfig, summarizeAgentHooksConfig } = await import('../agenthooks/custom.mjs');
  const { listPromotedLessons } = await import('../memory/lessons.mjs');
  const [optIn, promotedLessons] = await Promise.all([
    promptOptIn(root),
    listPromotedLessons(root).catch(() => []),
  ]);
  const hasPost = promotedLessons.length > 0 || optIn.postEdit === true;
  const agentHooks = summarizeAgentHooksConfig(readAgentHooksConfig(root));
  const policyOverrides = Object.entries(agentHooks.policies).filter(([, mode]) => mode !== 'deny');

  for (const row of adapters()) {
    if (!scope.ids.includes(row.id)) continue;
    const path = hookPath(row.id);
    const existing = await readIfExists(join(root, path));
    const inspected = inspectHookConfig(row, existing, {
      prompt: optIn.optedIn,
      post: hasPost,
      install,
    });
    if (inspected.problem) problems.push(`${path} ${inspected.problem}`);
    rows.push({
      id: row.id,
      path,
      state: inspected.state,
      entries: inspected.entries,
      prompt: inspected.prompt,
      note: inspected.note,
    });
  }

  // The readers whose hooks are not a file this tool can write — plugins, or a vendor
  // page that documents none — are reported from the same table that documents them,
  // rather than from a second list of the harnesses this command happens to know.
  for (const r of hookRows()) {
    if (r.path === null) rows.push({ id: r.id, path: null, state: 'none', entries: 0, note: r.note });
    else if (adapter(r.id) === null) rows.push({ id: r.id, path: r.path, state: 'other', entries: 0, note: r.note });
    else if (!scope.ids.includes(r.id)) rows.push({ id: r.id, path: r.path, state: 'skipped', entries: 0, note: 'not selected; declare it in "surfaces" or pass --harness' });
  }

  if (isJson(flags)) {
    emitJson({
      ok: problems.length === 0,
      command,
      root,
      harnesses: rows,
      problems,
      policyOverrides: Object.fromEntries(policyOverrides),
      customRules: {
        protectedPaths: agentHooks.protectedPaths.length,
        blockedCommands: agentHooks.blockedCommands.length,
      },
    });
    return problems.length === 0 ? EXIT.OK : EXIT.FAIL;
  }

  const lines = [`repo     ${root}`, `scope    ${scope.source === 'flag' ? `--harness ${scope.ids[0]}` : scope.source === 'surfaces' ? `"surfaces" (${scope.ids.join(', ')})` : 'none selected'}`];
  if (scope.ids.length === 0) {
    lines.push('NO SCOPE  no harness is selected, so nothing is reported as installed or absent here');
    lines.push(`remedy   ${scope.remedy}`);
    emit(lines.join('\n'));
    return EXIT.OK;
  }
  for (const r of rows) {
    const state = { present: 'PRESENT ', absent: 'ABSENT  ', unreadable: 'INVALID ', drift: 'DRIFT   ', none: 'NO FILE ', other: 'NOT OURS', skipped: 'SKIPPED ' }[r.state];
    lines.push(`${state} ${r.id.padEnd(12)} ${r.path ?? '(no hooks file is documented)'}`);
    if (r.state === 'absent') lines.push(`          ${' '.repeat(12)} install: ${CLI} ${install} --yes`);
    // The second event is a separate answer to a separate question: a harness can carry
    // the tool hook and not the delivery, and a reader who is told "PRESENT" would
    // otherwise conclude the packet arrives on every prompt.
    if (r.prompt) lines.push(`          ${' '.repeat(12)} prompt-submit: ${r.prompt}`);
    if (r.note) lines.push(`          ${' '.repeat(12)} ${r.note}`);
  }
  if (policyOverrides.length > 0) {
    for (const [id, mode] of policyOverrides) {
      lines.push(`POLICY   ${id.padEnd(12)} ${mode}`);
    }
  }
  if (agentHooks.protectedPaths.length > 0 || agentHooks.blockedCommands.length > 0) {
    lines.push(`CUSTOM   ${agentHooks.protectedPaths.length} protectedPaths, ${agentHooks.blockedCommands.length} blockedCommands`);
  }
  if (problems.length > 0) {
    lines.push('', 'problems:');
    for (const p of problems) lines.push(`  ${p}`);
  }
  emit(lines.join('\n'));
  return problems.length === 0 ? EXIT.OK : EXIT.FAIL;
}

async function readIfExists(path) {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Read the one payload the harness has already written to stdin.
 *
 * A terminal on stdin means a person ran this by hand, and reading would hang until they
 * pressed Ctrl-D — so the isTTY check is the difference between a diagnostic and a
 * command that looks like it has frozen.
 */
async function readPayload() {
  if (process.stdin.isTTY) return { payload: {}, empty: true };
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') return { payload: {}, empty: true };
  try {
    return { payload: JSON.parse(text) };
  } catch (e) {
    return { payload: {}, error: e.message };
  }
}
