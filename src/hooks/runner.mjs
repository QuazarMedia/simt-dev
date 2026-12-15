// Process execution primitives for the hook dispatcher: bounded tail collection,
// process-group termination, timeouts, abort signals, and bounded parallel pools.

import { spawn } from 'node:child_process';

/** Grace period between SIGTERM and SIGKILL when cancelling or timing out a gate. */
export const KILL_GRACE_MS = 5000;

/** Max bytes retained per stream; excess head bytes are dropped without O(N^2) copies. */
export const GATE_OUTPUT_TAIL_BYTES = 64 * 1024;

/**
 * Collect stream chunks in O(1) amortized time per push, coalescing once on read.
 *
 * Keeping an array of chunks rather than calling Buffer.concat on every `data` event
 * avoids quadratic copying when a noisy test runner prints megabytes before exiting.
 */
export function tailCollector(maxBytes = GATE_OUTPUT_TAIL_BYTES) {
  const chunks = [];
  let total = 0;
  let dropped = 0;

  return {
    push(chunk) {
      if (!chunk || chunk.length === 0) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buf);
      total += buf.length;
      while (total > maxBytes && chunks.length > 0) {
        const excess = total - maxBytes;
        const head = chunks[0];
        if (head.length <= excess) {
          chunks.shift();
          total -= head.length;
          dropped += head.length;
        } else {
          chunks[0] = head.subarray(excess);
          total -= excess;
          dropped += excess;
        }
      }
    },
    text: () => (chunks.length === 0 ? '' : Buffer.concat(chunks).toString('utf8')),
    dropped: () => dropped,
  };
}

/**
 * Signal the gate's whole process group so child workers holding stdio pipes do not
 * keep the dispatcher waiting after the leader exits.
 */
export function signalTree(child, signal) {
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Already exited.
    }
  }
}

/**
 * Run one argv to completion, keeping exit code, tail output, timeout, and abort state.
 */
export async function runBounded(argv, { cwd, env, timeoutMs = 0, signal = null, killGraceMs = KILL_GRACE_MS }) {
  if (signal?.aborted) {
    return { code: 1, stdout: '', stderr: '', timedOut: false, cancelled: true, dropped: 0 };
  }

  return await new Promise((settle) => {
    let child;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      settle({
        code: 1,
        stdout: '',
        stderr: String(error.message ?? error),
        timedOut: false,
        cancelled: false,
        dropped: 0,
      });
      return;
    }

    const out = tailCollector();
    const err = tailCollector();
    let timedOut = false;
    let cancelled = false;
    let timer = null;
    let killer = null;
    let done = false;

    const terminate = () => {
      signalTree(child, 'SIGTERM');
      if (killer === null) {
        killer = setTimeout(() => signalTree(child, 'SIGKILL'), killGraceMs);
        killer.unref?.();
      }
    };

    const onAbort = () => {
      if (done || cancelled) return;
      cancelled = true;
      terminate();
    };

    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(killer);
      signal?.removeEventListener('abort', onAbort);
      settle({
        code,
        stdout: out.text(),
        stderr: err.text(),
        timedOut,
        cancelled,
        dropped: out.dropped() + err.dropped(),
      });
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk) => out.push(chunk));
    child.stderr?.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => {
      err.push(Buffer.from(String(error.message ?? error)));
      finish(1);
    });
    child.on('close', (code, signalName) => {
      finish(typeof code === 'number' ? code : signalName === null ? 0 : 1);
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

/**
 * Run a resolved gate either through `sh -c` (for repo-declared commands) or as a
 * direct argv (for binaries resolved by simt). `extraEnv` is merged over the process
 * environment; `SIMT_ALLOW` is stripped last so neither source can suppress gate checks.
 */
export async function runGate(resolution, cwd, timeoutMs, { signal = null, env: extraEnv = null } = {}) {
  const env = { ...process.env, ...extraEnv };
  delete env.SIMT_ALLOW;
  if (resolution.shell === true && typeof resolution.command === 'string') {
    return await runBounded(['sh', '-c', resolution.command], { cwd, env, timeoutMs, signal });
  }
  if (Array.isArray(resolution.chunks) && resolution.chunks.length > 1) {
    const started = Date.now();
    const outParts = [];
    const errParts = [];
    let dropped = 0;
    for (const chunk of resolution.chunks) {
      const remaining = timeoutMs > 0 ? Math.max(1, timeoutMs - (Date.now() - started)) : 0;
      const res = await runBounded(chunk, { cwd, env, timeoutMs: remaining, signal });
      if (res.stdout) outParts.push(res.stdout);
      if (res.stderr) errParts.push(res.stderr);
      dropped += res.dropped;
      if (res.code !== 0 || res.timedOut || res.cancelled) {
        return {
          code: res.code,
          stdout: outParts.join('\n'),
          stderr: errParts.join('\n'),
          timedOut: res.timedOut,
          cancelled: res.cancelled,
          dropped,
        };
      }
    }
    return { code: 0, stdout: outParts.join('\n'), stderr: errParts.join('\n'), timedOut: false, cancelled: false, dropped };
  }
  const argv = Array.isArray(resolution.chunks) && resolution.chunks.length === 1 ? resolution.chunks[0] : resolution.argv;
  return await runBounded(argv, { cwd, env, timeoutMs, signal });
}

/**
 * Execute `items` concurrently with up to `concurrency` workers, preserving input order
 * in the returned array. When `failFast` is true and any worker returns `{ failed: true }`,
 * aborts the shared AbortController so sibling in-flight workers cancel cleanly and
 * unstarted queued items receive an already-aborted signal.
 */
export async function runPool(items, concurrency, worker, { failFast = false } = {}) {
  const results = new Array(items.length);
  if (items.length === 0) return results;

  const limit = Math.max(1, Math.min(concurrency, items.length));
  const controller = new AbortController();
  let nextIndex = 0;

  async function runWorker() {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      const outcome = await worker(items[idx], idx, controller.signal);
      results[idx] = outcome;
      if (failFast && outcome?.failed === true && !controller.signal.aborted) {
        controller.abort();
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}
