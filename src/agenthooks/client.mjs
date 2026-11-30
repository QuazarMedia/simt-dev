// Fail-open local Unix-domain socket client for `simt agent-hook` (GH16, ADR-283).
//
// Attempts a fast round-trip against `.simt/local/watch.sock` when present and
// enabled (`agentHooks.socket !== false`). Any socket, timeout, size, or protocol
// failure resolves `null` silently so `entry.mjs` falls back to cold evaluation.

import { existsSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join, resolve } from 'node:path';

import { localRel } from '../state.mjs';
import { readAgentHooksConfig } from './custom.mjs';

export const WATCH_SOCK_FILE = localRel('watch.sock');
const MAX_SOCKET_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 100;

export function watchSocketPath(root) {
  return join(resolve(root), WATCH_SOCK_FILE);
}

/**
 * Send one `agent-hook` request over the local Unix socket, or return `null` to
 * fall back to local cold evaluation.
 */
export function requestWatchSocket({
  root,
  event,
  harness,
  payload,
  flags = {},
  env = {},
  timeoutMs = null,
} = {}) {
  if (!root) return Promise.resolve(null);
  const resolvedRoot = resolve(root);
  const sockPath = join(resolvedRoot, WATCH_SOCK_FILE);
  if (!existsSync(sockPath)) return Promise.resolve(null);

  const cfg = readAgentHooksConfig(resolvedRoot);
  if (cfg.socket === false) return Promise.resolve(null);

  const effectiveTimeoutMs =
    Number.isInteger(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : (Number.isInteger(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : DEFAULT_TIMEOUT_MS);

  const wire = `${JSON.stringify({
    kind: 'agent-hook',
    event,
    harness,
    root: resolvedRoot,
    payload,
    flags: {
      ...(flags.root ? { root: flags.root } : {}),
      ...(flags.json === true ? { json: true } : {}),
      ...(flags.pretty === true ? { pretty: true } : {}),
    },
    env,
  })}\n`;

  if (Buffer.byteLength(wire, 'utf8') > MAX_SOCKET_BYTES) {
    return Promise.resolve(null);
  }

  return new Promise((done) => {
    const conn = createConnection(sockPath);
    let settled = false;
    let totalBytes = 0;
    const chunks = [];

    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      done(value);
    };

    const timer = setTimeout(() => finish(null), effectiveTimeoutMs);
    timer.unref?.();

    conn.on('error', () => finish(null));
    conn.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_SOCKET_BYTES) {
        finish(null);
        return;
      }
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const nl = text.indexOf('\n');
      if (nl === -1) return;
      try {
        const doc = JSON.parse(text.slice(0, nl));
        if (doc && doc.ok === true && typeof doc.status === 'number') {
          finish({
            status: doc.status,
            stdout: typeof doc.stdout === 'string' ? doc.stdout : '',
            stderr: typeof doc.stderr === 'string' ? doc.stderr : '',
          });
        } else {
          finish(null);
        }
      } catch {
        finish(null);
      }
    });
    conn.on('end', () => finish(null));
    conn.write(wire);
  });
}
