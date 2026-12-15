// Cross-key validation of `gates.<lifecycleKey>` (ADR-336). A lifecycle event has no
// staged files, so a name the key table accepts as a list entry can still be a gate that
// cannot run there; only the manifest as a whole can say so.

import { commandPlaceholders, tokenizeArgv } from '../hooks/argv-template.mjs';
import { gateCommandSpec, getGate } from '../hooks/gates.mjs';
import { LIFECYCLE_EVENTS } from '../hooks/lifecycle-events.mjs';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The `KEYS` rows for the lifecycle events, so the table and the event list cannot drift. */
export function lifecycleKeyEntries(isNameList, since) {
  return LIFECYCLE_EVENTS.map((row) => ({
    key: `gates.${row.key}`,
    owner: 'repo',
    since,
    check: (v) => (isNameList(v) ? null : `gates.${row.key} must be a list of gate names`),
  }));
}

function nameProblems(row, name, commands) {
  const where = `gates.${row.key}`;
  const gate = getGate(name, commands);
  if (gate === null) {
    return [`${where} names "${name}", which is neither a central gate nor a gates.commands entry; declare gates.commands.${name} or correct the name`];
  }
  const spec = gateCommandSpec(commands?.[name]);
  const text = spec?.cmd ?? null;
  const needsFiles = gate.kind === 'staged' || gate.kind === 'builtin' || spec?.staged === true || (text !== null && text.includes('{files}'));
  if (needsFiles) {
    return [`${where} names "${name}", which works on staged files and ${row.event} has none; move it to gates.preCommit or name a command that needs no files`];
  }
  if (text === null) return [];
  const problems = [];
  const placeholders = commandPlaceholders(text);
  for (const placeholder of placeholders) {
    if (!row.fields.includes(placeholder)) {
      problems.push(`${where} names "${name}", whose command uses {${placeholder}}, which ${row.event} does not provide; use one of its fields or remove the placeholder`);
    }
  }
  if (placeholders.length > 0 && !tokenizeArgv(text).ok) {
    problems.push(`${where} names "${name}", whose command uses {${placeholders[0]}} together with a shell operator; a placeholder command runs without a shell, so split it into separate gates`);
  }
  return problems;
}

/** What is wrong with the lifecycle hook declarations of one parsed manifest. */
export function lifecycleHookProblems(manifest) {
  const gates = manifest?.gates;
  if (!isObject(gates)) return [];
  const commands = isObject(gates.commands) ? gates.commands : {};
  const problems = [];
  for (const row of LIFECYCLE_EVENTS) {
    const names = gates[row.key];
    if (!Array.isArray(names)) continue;
    for (const name of names) {
      if (typeof name === 'string' && name !== '') problems.push(...nameProblems(row, name, commands));
    }
  }
  return problems;
}
