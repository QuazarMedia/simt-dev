// Slim hot-path entrypoint for `simt agent-hook <event>` (GH11).
//
// Avoids importing src/cli.mjs, src/argv.mjs, src/commands/spec.mjs, and the full
// CLI command registry so every pre-tool-use call pays only for policy evaluation.

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { EXIT, emit, fail, jsonFailMode, jsonIndentDefault, note } from '../output/index.mjs';
import { MANIFEST_FILE, MANIFEST_LEGACY } from '../name.mjs';
import { repoRoot } from '../repo-root.mjs';
import { localRel } from '../state.mjs';
import { ALLOW_ENV, EVENTS, POLICY_IDS, SESSION_ENV } from './policy.mjs';
import { decide, factsFor } from './decide.mjs';
import { absoluteWrites } from './facts.mjs';
import { adapter, adapters, decisionJson, factsFrom } from './render.mjs';

const WATCH_SOCK_REL = localRel('watch.sock');

function parseAgentHookArgs(argv) {
  const args = [];
  const flags = {};
  let endOfFlags = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (endOfFlags || !arg.startsWith('-')) {
      args.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfFlags = true;
      continue;
    }
    if (arg === '--json') {
      flags.json = true;
      continue;
    }
    if (arg === '--pretty') {
      flags.pretty = true;
      continue;
    }
    if (arg === '--harness' || arg === '--root') {
      if (i + 1 >= argv.length) return null;
      flags[arg.slice(2)] = argv[++i];
      continue;
    }
    if (arg.startsWith('--harness=')) {
      flags.harness = arg.slice('--harness='.length);
      continue;
    }
    if (arg.startsWith('--root=')) {
      flags.root = arg.slice('--root='.length);
      continue;
    }
    // Fall back to the full CLI parser for --help or unrecognized flags.
    return null;
  }
  return { args, flags };
}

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

export async function executeAgentHook({ event, harness, payload = {}, flags = {}, env = process.env } = {}) {
  if (!EVENTS.includes(event)) {
    return fail(`unknown agent event \`${event ?? ''}\``, EXIT.FAIL, `known events: ${EVENTS.join(', ')}`);
  }
  const row = harness ? adapter(harness) : null;
  if (row === null) {
    return fail(
      harness === undefined ? `agent-hook needs --harness` : `unknown harness \`${harness}\``,
      EXIT.FAIL,
      `--harness <id>, one of: ${adapters().map((a) => a.id).join(', ')}`,
    );
  }
  const id = row.id;

  if (event === 'prompt-submit') {
    const { deliverPrompt } = await import('./prompt.mjs');
    const delivered = await deliverPrompt(row, payload, { root: flags.root });
    if (delivered.skipped) {
      note(`note     ${id}: no packet delivered (${delivered.skipped})`);
      return EXIT.OK;
    }
    emit(JSON.stringify(delivered.json));
    return EXIT.OK;
  }

  if (event === 'post-tool-use') {
    const { deliverPostToolUse } = await import('./post.mjs');
    const delivered = await deliverPostToolUse(row, payload, { root: flags.root });
    if (delivered.skipped) {
      note(`note     ${id}: no post-tool context delivered (${delivered.skipped})`);
      return EXIT.OK;
    }
    emit(JSON.stringify(delivered.json));
    return EXIT.OK;
  }

  const { root: payloadRoot, command, writes, session: payloadSession } = factsFrom(row, payload, { root: flags.root });
  const root = repoRoot(payloadRoot);
  const writesAbsolute = absoluteWrites(payloadRoot, writes);
  const facts = await factsFor(root, { command, writes: writesAbsolute, cwd: payloadRoot });
  const session =
    typeof env[SESSION_ENV] === 'string' && env[SESSION_ENV] !== ''
      ? env[SESSION_ENV]
      : (payloadSession ?? '');
  const decision = decide({ event, facts, env: { ...env, [SESSION_ENV]: session } });

  const hasWarnings = Array.isArray(decision.warnings) && decision.warnings.length > 0;
  if (decision.unknown.length > 0) {
    const knownIds = [
      ...POLICY_IDS,
      ...(facts.agentHooks?.protectedPaths?.length > 0 ? ['protected-path'] : []),
      ...(facts.agentHooks?.blockedCommands?.map((r) => r.id).filter(Boolean) ?? []),
    ];
    note(`note     ${ALLOW_ENV} names no policy: ${decision.unknown.join(', ')}; known: ${knownIds.join(', ')}`);
  }
  if (decision.lifted.length > 0) {
    note(`note     allowed by ${ALLOW_ENV}: ${decision.lifted.join(', ')}`);
  }
  if (hasWarnings) {
    for (const warning of decision.warnings) note(`warning  ${warning}`);
  }

  const json = decisionJson(row, decision);
  if (json === null && !hasWarnings && decision.lifted.length === 0 && decision.blocked.length === 0) {
    return EXIT.OK;
  }

  if (root && (existsSync(join(root, MANIFEST_FILE)) || existsSync(join(root, MANIFEST_LEGACY)))) {
    if (decision.decision === 'deny') {
      try {
        const { recordHookDenial } = await import('../memory/lessons.mjs');
        await recordHookDenial(root, {
          harness: row.id,
          event,
          policies: decision.blocked,
          messages: decision.messages,
          command,
          writes,
        });
      } catch {
        // Recording a lesson candidate must never block or alter the hook decision.
      }
    }
    if (decision.blocked.length > 0 || decision.lifted.length > 0 || (decision.warned?.length ?? 0) > 0) {
      try {
        const { appendEvent } = await import('../state/events.mjs');
        await appendEvent(root, {
          kind: 'policy.decided',
          harness: row.id,
          subject: command ?? event,
          data: {
            decision: decision.decision,
            event,
            blocked: decision.blocked,
            ...(decision.warned?.length > 0 ? { warned: decision.warned } : {}),
            lifted: decision.lifted,
            unknown: decision.unknown,
            adrs: decision.adrs,
            messages: decision.messages,
          },
        });
        if (decision.lifted.length > 0) {
          await appendEvent(root, {
            kind: 'policy.overridden',
            harness: row.id,
            subject: command ?? event,
            data: {
              event,
              lifted: decision.lifted,
              ...(decision.blocked.length > 0 ? { blocked: decision.blocked } : {}),
            },
          });
        }
      } catch {
        // A missing event is a gap in the wall, not a different policy answer.
      }
    }
  }

  if (decision.decision === 'deny') {
    if (json !== null) emit(JSON.stringify(json));
    for (const message of decision.messages) note(`blocked  ${message}`);
    return row.denyExit;
  }
  if (json !== null) emit(JSON.stringify(json));
  return EXIT.OK;
}

export async function runAgentHook(args, flags = {}) {
  const event = args[0];
  if (!EVENTS.includes(event)) {
    return fail(`unknown agent event \`${event ?? ''}\``, EXIT.FAIL, `known events: ${EVENTS.join(', ')}`);
  }

  const id = flags.harness ?? args[1];
  const row = id ? adapter(id) : null;
  if (row === null) {
    return fail(
      id === undefined ? `agent-hook needs --harness` : `unknown harness \`${id}\``,
      EXIT.FAIL,
      `--harness <id>, one of: ${adapters().map((a) => a.id).join(', ')}`,
    );
  }

  const { payload, empty, error } = await readPayload();
  if (empty || error) {
    note(`note     ${id}: ${empty ? 'no payload on stdin' : `payload is not JSON (${error})`}; nothing to check`);
    return EXIT.OK;
  }

  const candidateRoot =
    flags.root ??
    payload?.cwd ??
    process.env.CLAUDE_PROJECT_DIR ??
    process.env.CURSOR_PROJECT_DIR ??
    process.cwd();
  const sockRoot = repoRoot(candidateRoot);
  if (sockRoot && existsSync(join(sockRoot, WATCH_SOCK_REL))) {
    try {
      const { requestWatchSocket } = await import('./client.mjs');
      const socketRes = await requestWatchSocket({
        root: sockRoot,
        event,
        harness: row.id,
        payload,
        flags,
        env: {
          ...(process.env[ALLOW_ENV] !== undefined ? { [ALLOW_ENV]: process.env[ALLOW_ENV] } : {}),
          ...(process.env[SESSION_ENV] !== undefined ? { [SESSION_ENV]: process.env[SESSION_ENV] } : {}),
        },
      });
      if (socketRes !== null && typeof socketRes.status === 'number') {
        if (socketRes.stdout) emit(socketRes.stdout);
        if (socketRes.stderr) {
          for (const line of socketRes.stderr.replace(/\n$/, '').split('\n')) note(line);
        }
        return socketRes.status;
      }
    } catch {
      // Transparent fallback to cold local evaluation.
    }
  }

  return await executeAgentHook({ event, harness: row.id, payload, flags, env: process.env });
}

export async function runAgentHookEntry(argv) {
  const parsed = parseAgentHookArgs(argv);
  if (parsed === null) return null;
  const { args, flags } = parsed;
  jsonIndentDefault(flags.pretty === true);
  jsonFailMode(flags.json === true);
  return await runAgentHook(args, flags);
}
