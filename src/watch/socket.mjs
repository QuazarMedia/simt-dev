// Owner-only (0600) local Unix-domain socket daemon for sub-5ms agent hooks (GH16, ADR-283).
//
// Never opens a TCP port. Cleans stale sockets on startup, enforces a strict 1 MiB
// payload cap and per-request timeout, and evaluates `agent-hook` requests in-process
// using the same output sink isolation as library callers.

import { chmod, lstat, mkdir, rm } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';

import { executeAgentHook } from '../agenthooks/entry.mjs';
import { jsonFailMode, jsonIndentDefault, withOutputState, withSink } from '../output/index.mjs';
import { localRel } from '../state.mjs';

export const WATCH_SOCK_FILE = localRel('watch.sock');
export const MAX_SOCKET_BYTES = 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 1500;

function probeActiveSocket(sockPath, timeoutMs = 80) {
  return new Promise((done) => {
    const conn = createConnection(sockPath);
    let settled = false;
    const finish = (active) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      conn.destroy();
      done(active);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    conn.on('connect', () => finish(true));
    conn.on('error', () => finish(false));
  });
}

async function handleRequest(req, { resolvedRoot, onActivity }) {
  if (!req || typeof req !== 'object') {
    return { ok: false, error: 'invalid request' };
  }
  if (req.kind === 'ping') {
    onActivity?.();
    return { ok: true, kind: 'pong', pid: process.pid, root: resolvedRoot };
  }
  if (req.kind === 'agent-hook') {
    if (typeof req.root === 'string' && req.root !== '' && resolve(req.root) !== resolvedRoot) {
      return { ok: false, error: 'root mismatch' };
    }
    onActivity?.();
    const requestEnv = {
      ...process.env,
      ...(req.env && typeof req.env === 'object' ? req.env : {}),
    };
    const flags = req.flags && typeof req.flags === 'object' ? req.flags : {};
    const sinkResult = await withOutputState(() =>
      withSink(async () => {
        jsonIndentDefault(flags.pretty === true);
        jsonFailMode(flags.json === true);
        return await executeAgentHook({
          event: req.event,
          harness: req.harness,
          payload: req.payload && typeof req.payload === 'object' ? req.payload : {},
          flags,
          env: requestEnv,
        });
      }),
    );
    const notesText = sinkResult.notes.length > 0 ? `${sinkResult.notes.join('\n')}\n` : '';
    const errText = sinkResult.error
      ? `ERROR ${sinkResult.error.exitCode} ${sinkResult.error.message}\nREMEDY ${sinkResult.error.remedy}\n`
      : '';
    return {
      ok: true,
      status: sinkResult.code,
      stdout: sinkResult.text,
      stderr: `${notesText}${errText}`,
    };
  }
  return { ok: false, error: `unknown request kind \`${String(req.kind ?? '')}\`` };
}

/**
 * Start the owner-only local Unix-domain socket server at `.simt/local/watch.sock`.
 */
export async function startWatchSocket({
  root,
  requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  onActivity = null,
} = {}) {
  const resolvedRoot = resolve(root);
  const sockPath = join(resolvedRoot, WATCH_SOCK_FILE);
  await mkdir(dirname(sockPath), { recursive: true });

  const exists = await lstat(sockPath).then(() => true, () => false);
  if (exists) {
    if (await probeActiveSocket(sockPath)) {
      throw new Error(`watch socket already active at ${sockPath}`);
    }
    await rm(sockPath, { force: true });
  }

  const sockets = new Set();
  let closed = false;

  const server = createServer((socket) => {
    if (closed) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    const chunks = [];
    let totalBytes = 0;
    let handled = false;

    const finishWrite = (doc, destroy = false) => {
      clearTimeout(timer);
      if (!socket.destroyed) {
        socket.write(`${JSON.stringify(doc)}\n`, () => {
          if (destroy) socket.destroy();
          else socket.end();
        });
      }
    };

    const timer = setTimeout(() => {
      if (handled) return;
      handled = true;
      finishWrite({ ok: false, error: 'request timeout' }, true);
    }, requestTimeoutMs);
    timer.unref?.();

    const processLine = async (rawLine) => {
      if (handled) return;
      handled = true;
      clearTimeout(timer);
      let req;
      try {
        req = JSON.parse(rawLine);
      } catch {
        finishWrite({ ok: false, error: 'invalid JSON' }, true);
        return;
      }
      try {
        const res = await handleRequest(req, { resolvedRoot, onActivity });
        finishWrite(res);
      } catch (err) {
        finishWrite({ ok: false, error: err?.message ?? 'internal error' });
      }
    };

    socket.on('data', (chunk) => {
      if (handled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_SOCKET_BYTES) {
        handled = true;
        finishWrite({ ok: false, error: 'payload too large' }, true);
        return;
      }
      chunks.push(chunk);
      const text = Buffer.concat(chunks).toString('utf8');
      const nl = text.indexOf('\n');
      if (nl !== -1) {
        void processLine(text.slice(0, nl));
      }
    });

    socket.on('end', () => {
      if (handled) return;
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (text) void processLine(text);
    });

    socket.on('error', () => {
      clearTimeout(timer);
      sockets.delete(socket);
    });

    socket.on('close', () => {
      clearTimeout(timer);
      sockets.delete(socket);
    });
  });

  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(sockPath, () => {
      server.removeListener('error', rejectListen);
      resolveListen();
    });
  });

  await chmod(sockPath, 0o600);

  return {
    sockPath,
    async close() {
      if (closed) return;
      closed = true;
      const closing = new Promise((done) => server.close(() => done()));
      for (const s of sockets) s.destroy();
      sockets.clear();
      server.closeAllConnections?.();
      await closing;
      await rm(sockPath, { force: true }).catch(() => {});
    },
  };
}
