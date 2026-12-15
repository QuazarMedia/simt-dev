// The `hooks status` report: what git runs now, what would run, and every problem
// between the two. Extracted from the command so the installer and the report do not
// share a file they do not share a question with.

import { readAgentHooksConfig, summarizeAgentHooksConfig } from '../agenthooks/custom.mjs';
import { repoContext } from '../context.mjs';
import { EXIT, emit, emitJson, fail, isJson } from '../output/index.mjs';
import { HOOKS_DIR } from '../hooks/shim.mjs';
import { readHooksState, wantsShim } from '../compare/hooksstate.mjs';
import { gateNames, getGate } from '../hooks/gates.mjs';
import { readLedgerTail } from '../ledger/index.mjs';
import { CLI } from '../name.mjs';
import { MANIFEST_FILE } from '../name.mjs';
import { LIFECYCLE_EVENTS } from '../hooks/lifecycle-events.mjs';
import { lifecycleHookProblems } from '../manifest/lifecycle.mjs';
import { watchStatusFacts } from '../watch/status.mjs';

// One row per lifecycle event, declared or not, so a caller never has to know the table.
// The problems come from the same check `simt check` runs, narrowed to this one key.
function lifecycleStatus(manifest) {
  const commands = manifest?.gates?.commands;
  return LIFECYCLE_EVENTS.map((row) => {
    const list = manifest?.gates?.[row.key];
    const names = Array.isArray(list) ? list.filter((name) => typeof name === 'string') : [];
    const problems = names.length === 0 ? [] : lifecycleHookProblems({ gates: { commands, [row.key]: names } });
    return { event: row.event, key: row.key, action: row.action, phase: row.phase, names, problems };
  });
}

async function hooksStatus(root, flags, ctx = repoContext(root)) {
  const { manifest, exists, error } = await ctx.manifest();
  if (error) return fail(`${MANIFEST_FILE}: ${error}`, EXIT.CONFIG);

  const [state, watch, ledger] = await Promise.all([
    readHooksState(root, { declaresGate: (e) => wantsShim(manifest, exists, e) }),
    watchStatusFacts(root),
    readLedgerTail(root, { entries: 200, bytes: 64 * 1024 }).catch(() => ({ entries: [] })),
  ]);
  const current = state.current;
  const installed = state.installed;
  const commands = exists ? (manifest?.gates?.commands ?? {}) : {};
  const agentHooksSummary = summarizeAgentHooksConfig(readAgentHooksConfig(root));
  const recentEntries = ledger.entries ?? [];
  const watchPrewarms = recentEntries.filter((e) => e?.phase === 'watch').length;
  const cacheSummary = {
    preCommitCache: manifest?.gates?.preCommitCache !== false,
    recentEntries: recentEntries.length,
    watchPrewarms,
  };

  // Collected before the JSON branch so both surfaces answer the same question.
  // This used to be computed only for the text report, and the JSON branch wrote
  // `ok: true` and returned EXIT.OK regardless: a `--json` caller asking whether
  // its hooks are wired up was told yes while the same command in a terminal
  // exited 1. Under `--json` the document IS the report, so a problem that the
  // text path lists has to be in the document and has to move the exit code.
  const problems = collectProblems({ exists, current, installed, manifest, foreign: state.foreign });
  const lifecycle = lifecycleStatus(exists ? manifest : null);
  problems.push(...lifecycle.flatMap((e) => e.problems));
  const code = problems.length > 0 ? EXIT.FAIL : EXIT.OK;

  if (isJson(flags)) {
    emitJson({
      ok: code === EXIT.OK,
      command: 'hooks status',
      root,
      hooksPath: current,
      expectedHooksPath: HOOKS_DIR,
      manifestPresent: exists,
      installed,
      // The machine-readable surface has to carry this too. An agent reading the
      // JSON never sees the text block, and a fact that exists only in prose is a
      // fact the tool did not actually report.
      hooksDir: state.liveDir,
      foreign: state.foreign,
      gates: exists
        ? {
            preCommit: manifest?.gates?.preCommit ?? [],
            prePush: manifest?.gates?.prePush ?? [],
            commands,
          }
        : null,
      watch: {
        running: watch.running,
        pid: watch.pid,
        socket: watch.socket,
        failingGates: watch.failingGates,
        diagnosticFiles: watch.diagnosticFiles,
      },
      lifecycle,
      agentHooks: agentHooksSummary,
      cache: cacheSummary,
      problems,
    });
    return code;
  }

  const lines = [
    `repo     ${root}`,
    `hooks    ${current ?? '(unset)'}  ${current === HOOKS_DIR ? '(simt-dev)' : current === null ? `(git default: ${state.liveDir})` : '(another routing)'}`,
    `manifest ${exists ? `${MANIFEST_FILE} present` : `${MANIFEST_FILE} MISSING - run: ${CLI} init`}`,
    `watch    ${watch.running ? `running (pid ${watch.pid})` : 'stopped'}  socket=${watch.socket ? 'active' : 'inactive'}  failing=${watch.failingGates.length}`,
    `policies protected=${agentHooksSummary.protectedPaths.length} customRules=${agentHooksSummary.blockedCommands.length} overrides=${Object.keys(agentHooksSummary.policies ?? {}).length}`,
    `cache    preCommitCache=${cacheSummary.preCommitCache ? 'on' : 'off'}  recent=${cacheSummary.recentEntries}  watchPrewarms=${cacheSummary.watchPrewarms}`,
    '',
  ];
  for (const i of installed) {
    lines.push(`${(i.present ? 'PRESENT ' : 'ABSENT  ')} ${i.event.padEnd(12)} ${i.present ? `executable=${i.executable}` : 'not installed'}${i.stale ? '  STALE (content differs from this simt-dev)' : ''}`);
  }
  // An unset core.hooksPath means git falls back to .git/hooks, so "not
  // installed" above can sit next to a hook git is running right now. Say both.
  if (state.foreign.length > 0) {
    lines.push('', 'git runs these, and simt-dev did not write them:');
    for (const f of state.foreign) lines.push(`  ${f.event.padEnd(12)} ${f.path}  ${f.bytes} bytes`);
    lines.push('installing the shims stops running these; inspect them first.');
  }
  if (exists) {
    lines.push('', 'would run:');
    for (const key of ['preCommit', 'prePush']) {
      for (const name of manifest?.gates?.[key] ?? []) {
        const known = getGate(name, commands);
        // A declared command wins for every kind, so the status must say so too —
        // printing "run script" for a gate the dispatcher will shell out to `./gradlew`
        // for is the same one-question-two-answers defect ADR-018 was written about.
        const declared = typeof commands[name] === 'string' && commands[name].trim() !== '';
        const shape = !known
          ? 'UNKNOWN GATE - this hook will fail'
          : declared
            ? `run ${commands[name]}`
            : `run ${known.kind}`;
        lines.push(`  ${key.padEnd(10)} ${name.padEnd(20)} ${shape}${known ? `  [${known.adr}]` : ''}`);
      }
    }
    const declaredEvents = lifecycle.filter((e) => e.names.length > 0);
    if (declaredEvents.length > 0) {
      lines.push('', 'lifecycle hooks:');
      for (const e of declaredEvents) {
        lines.push(`  ${e.event.padEnd(20)} ${e.names.join(', ')}${e.problems.length > 0 ? '  UNRESOLVED' : ''}`);
        for (const p of e.problems) lines.push(`    ${p}`);
      }
    }
    lines.push('', `lifecycle ${declaredEvents.length} of ${lifecycle.length} events declared`);
    const run = [...(manifest?.gates?.preCommit ?? []), ...(manifest?.gates?.prePush ?? []), ...lifecycle.flatMap((e) => e.names)];
    const undeclared = [...Object.keys(commands)].filter((c) => !run.includes(c));
    if (undeclared.length > 0) {
      lines.push('', `declared but never run: ${undeclared.join(', ')}`);
    }
    const unknown = [...(manifest?.gates?.preCommit ?? []), ...(manifest?.gates?.prePush ?? [])].filter((n) => !getGate(n, commands));
    if (unknown.length > 0) {
      lines.push('', `unknown gates (the hook will fail): ${unknown.join(', ')}`);
      lines.push(`known gates: ${gateNames().join(', ')}`);
    }
  }
  if (problems.length > 0) {
    lines.push('', 'problems:');
    for (const p of problems) lines.push(`  ${p}`);
  }
  emit(lines.join('\n'));
  return code;
}

function collectProblems({ exists, current, installed, manifest, foreign = [] }) {
  const problems = [];
  if (!exists) problems.push(`no ${MANIFEST_FILE}; gates are undeclared`);
  if (current !== HOOKS_DIR) problems.push(`core.hooksPath is ${current ?? '(unset)'}, expected ${HOOKS_DIR}`);
  for (const i of installed) {
    // A repo that declares no gate for an event has no reason to want a shim
    // for it, so its absence is the correct end state rather than a defect.
    if (!wantsShim(manifest, exists, i.event)) continue;
    if (!i.present) problems.push(`${i.event} not installed`);
    else if (!i.executable) problems.push(`${i.event} is not executable`);
    else if (i.stale) problems.push(`${i.event} differs from this simt-dev; reinstall`);
  }
  for (const f of foreign) {
    problems.push(`git runs ${f.event} at ${f.path} (${f.bytes} bytes), which is not a simt-dev shim`);
  }
  if (exists) {
    for (const key of ['preCommit', 'prePush']) {
      for (const name of manifest?.gates?.[key] ?? []) {
        const gate = getGate(name, manifest?.gates?.commands);
        if (!gate) problems.push(`gate "${name}" in ${key} is not a known gate`);
        else if (gate.kind === 'command' && !manifest?.gates?.commands?.[name]) {
          problems.push(`gate "${name}" in ${key} is a command gate with no declared command; the hook will fail`);
        }
      }
    }
  }
  return problems;
}

export { hooksStatus };
