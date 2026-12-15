// Lifecycle hooks (ADR-336): the slice and plan commands raise events, and a repository
// answers them with gate names. This module owns the table, the context a hook receives,
// and the one call the commands make; execution is the gate dispatcher's, unchanged.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MANIFEST_FILE, cmd } from '../name.mjs';
import { renderGateReport, runGates } from './dispatcher.mjs';
import { LIFECYCLE_EVENTS, lifecycleEvent, lifecycleEvents } from './lifecycle-events.mjs';

export { LIFECYCLE_EVENTS, lifecycleEvent, lifecycleEvents };

export const HOOK_CONTEXT_SCHEMA = 'simt.hook-context/1';

const STACK_VAR = 'SIMT_HOOK_STACK';

function requireEvent(event) {
  const row = typeof event === 'string' ? lifecycleEvent(event) : event;
  if (row === null || row === undefined) throw new Error(`unknown lifecycle event ${String(event)}`);
  return row;
}

function declaredNames(manifest, key) {
  const list = manifest?.gates?.[key];
  return Array.isArray(list) ? list.filter((name) => typeof name === 'string') : [];
}

/** What `gates.<key>` declares for an action's two events, for previews and `--json`. */
export function declaredHooks(manifest, action) {
  const rows = lifecycleEvents(action);
  if (rows === null) throw new Error(`unknown lifecycle action ${String(action)}`);
  const side = (row) => ({ event: row.event, names: declaredNames(manifest, row.key) });
  return { pre: side(rows.pre), post: side(rows.post) };
}

const envName = (field) => `SIMT_HOOK_${field.toUpperCase().replaceAll('.', '_')}`;

/**
 * The three forms a hook receives its context in. A field the event defines but the caller
 * left out is null: an empty placeholder, no variable. A field it does not define is a bug
 * in the caller, so it throws instead of becoming a silently empty token.
 */
export function hookContext(event, values, { result = null } = {}) {
  const row = requireEvent(event);
  const known = new Set(row.fields);
  for (const name of Object.keys(values)) {
    if (!known.has(name)) throw new Error(`${row.event} does not define the context field "${name}"`);
  }
  const supplied = { event: row.event, phase: row.phase, action: row.action, ...values };
  const fields = {};
  const placeholders = {};
  const env = {};
  for (const name of row.fields) {
    const value = supplied[name] === undefined ? null : supplied[name];
    fields[name] = value;
    placeholders[name] = value === null ? '' : String(value);
    if (value !== null) env[envName(name)] = String(value);
  }
  return {
    placeholders,
    env,
    document: { schema: HOOK_CONTEXT_SCHEMA, event: row.event, phase: row.phase, action: row.action, fields, result },
  };
}

function firstFailure(run) {
  if (typeof run.error === 'string') return run.error;
  const gate = run.gates.find((g) => g.status === 'failed');
  return gate === undefined ? `${run.event} failed` : `${gate.name}: ${gate.detail}`;
}

/**
 * Run the hooks a repository declared for one event.
 *
 * `root` is the main checkout, where evidence is recorded; `base` is the directory the
 * hooks run in, which only the command knows. A pre event's `proceed` is the answer to
 * "may the action continue"; a post event never withholds it, because the action is done.
 */
export async function runLifecycle(event, { root, base, manifest, values, result = null }) {
  const row = requireEvent(event);
  const context = hookContext(row, values, { result });
  const none = { event: row.event, proceed: true, ran: false, run: null, reason: null };
  const declared = manifest?.gates?.[row.key];
  if (declared === undefined || (Array.isArray(declared) && declared.length === 0)) return none;

  const stack = (process.env[STACK_VAR] ?? '').split(',').filter(Boolean);
  if (stack.includes(row.event)) {
    return {
      ...none,
      proceed: false,
      reason: `${row.event} is already running (${STACK_VAR}=${stack.join(',')}); a hook cannot start a command that raises its own event`,
    };
  }

  const dir = await mkdtemp(join(tmpdir(), 'hook-context-'));
  try {
    const file = join(dir, 'context.json');
    await writeFile(file, `${JSON.stringify(context.document, null, 2)}\n`);
    const run = await runGates(row.event, {
      root: base,
      ledgerRoot: root,
      manifest,
      placeholders: context.placeholders,
      hookEnv: { ...context.env, SIMT_HOOK_CONTEXT: file, [STACK_VAR]: [...stack, row.event].join(',') },
    });
    return {
      event: row.event,
      proceed: row.phase === 'post' || !run.failed,
      ran: true,
      run,
      reason: run.failed ? firstFailure(run) : null,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Report lines for text output; empty when nothing was declared. */
export function lifecycleLines(outcome) {
  if (!outcome.ran && outcome.reason === null) return [];
  if (outcome.run === null) return [`hooks    ${outcome.event}`, `BLOCKED  ${outcome.reason}`];
  return renderGateReport(outcome.event, outcome.run.declared, outcome.run);
}

/** The refusal a command returns when a pre event does not let it proceed. */
export function hookRefusal(outcome) {
  const row = requireEvent(outcome.event);
  return {
    error: `${outcome.event} hook refused the action: ${outcome.reason}`,
    remedy: `fix what the hook reported, or remove it from ${MANIFEST_FILE} gates.${row.key}`,
  };
}

/** What a command reports when a post event failed after the action had already happened. */
export function postHookFailure(outcome, { target }) {
  return {
    error: `the action completed, but the ${outcome.event} hook failed: ${outcome.reason}`,
    remedy: `run: ${cmd('hooks', 'run', outcome.event, target)}`,
  };
}

/** The preview line for one event's declared names. */
export const declaredLine = (side) => `hooks    ${side.event}: ${side.names.join(', ')}`;

/** Preview lines for the events of an action a repository declared; none otherwise. */
export function declaredLines(declared) {
  return [declared.pre, declared.post].filter((side) => side.names.length > 0).map(declaredLine);
}

// `reason` rather than `run.failed`: the recursion guard stops an event before any gate
// runs, so there is no run to have failed, and that is still a failure to report.
const failed = (outcome) => outcome.reason !== null;

/** The JSON form of an outcome: what ran and why it stopped, without the gate runner's internals. */
export function outcomeSummary(outcome) {
  return {
    event: outcome.event,
    proceed: outcome.proceed,
    ran: outcome.ran,
    failed: failed(outcome),
    reason: outcome.reason,
    gates: (outcome.run?.gates ?? []).map((gate) => ({ name: gate.name, status: gate.status, detail: gate.detail ?? null })),
  };
}

/**
 * Run an action between its two events: pre, then `apply`, then post.
 *
 * `pre` is the context the pre event sees and `post(result)` builds the one the post event
 * sees; neither carries the common fields' defaults, so callers pass `root` and `repo`
 * themselves. A pre refusal returns before `apply` is called, so nothing was written; an
 * `apply` that returns `{error}` skips the post event, because nothing happened to report.
 * A failed post event is returned as `failure`, never thrown: the action is done.
 *
 * @returns {Promise<{refused: {error: string, remedy: string}|null, result: object|null,
 *   pre: object, post: object|null, failure: {error: string, remedy: string}|null, lines: string[]}>}
 */
export async function hookedApply(action, { root, base = root, manifest, pre, apply, post, target }) {
  const rows = lifecycleEvents(action);
  if (rows === null) throw new Error(`unknown lifecycle action ${String(action)}`);
  const preOutcome = await runLifecycle(rows.pre.event, { root, base, manifest, values: pre });
  const preLines = lifecycleLines(preOutcome);
  if (!preOutcome.proceed) {
    return { refused: hookRefusal(preOutcome), result: null, pre: preOutcome, post: null, failure: null, lines: preLines };
  }
  const result = await apply();
  if (result?.error) return { refused: null, result, pre: preOutcome, post: null, failure: null, lines: preLines };
  const postOutcome = await runLifecycle(rows.post.event, { root, base, manifest, values: post(result), result });
  return {
    refused: null,
    result,
    pre: preOutcome,
    post: postOutcome,
    failure: failed(postOutcome) ? postHookFailure(postOutcome, { target: target(result) }) : null,
    lines: [...preLines, ...lifecycleLines(postOutcome)],
  };
}
