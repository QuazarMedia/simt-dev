// `simt watch` CLI handlers: foreground / --daemon start, status, and stop (GH15, ADR-283).

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { EXIT, emit, emitJson, fail, isJson } from '../output/index.mjs';
import { CLI } from '../name.mjs';
import { commandRoot } from '../repo-root.mjs';
import { readDiagnostics } from '../watch/diagnostics.mjs';
import { isPidAlive } from '../watch/pid.mjs';
import { WATCH_PID_FILE, readWatchPid, startWatchRunner, stopWatchDaemon } from '../watch/runner.mjs';
import { WATCH_SOCK_FILE } from '../watch/socket.mjs';

const BIN_PATH = fileURLToPath(new URL('../../bin/simt.mjs', import.meta.url));

export async function watchStartCommand(args, flags) {
  if (args.length > 0) {
    return fail(`unknown watch argument ${args[0]}`, EXIT.USAGE, `run: ${CLI} watch [--daemon]`);
  }
  const root = commandRoot(flags);

  if (flags.daemon === true && process.env.SIMT_WATCH_DAEMON !== '1') {
    const existing = await readWatchPid(root);
    if (existing && isPidAlive(existing.pid)) {
      const payload = { ok: true, command: 'watch start', root, daemon: true, alreadyRunning: true, pid: existing.pid };
      if (isJson(flags)) emitJson(payload);
      else emit(`watch    already running (pid ${existing.pid})`);
      return EXIT.OK;
    }

    const child = spawn(process.execPath, [BIN_PATH, 'watch', 'start', '--root', root], {
      cwd: root,
      env: { ...process.env, SIMT_WATCH_DAEMON: '1' },
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    const deadline = Date.now() + 2000;
    let info = null;
    while (Date.now() < deadline) {
      info = await readWatchPid(root);
      if (info && info.pid === child.pid) break;
      await new Promise((r) => setTimeout(r, 40));
    }

    const payload = {
      ok: true,
      command: 'watch start',
      root,
      daemon: true,
      pid: info?.pid ?? child.pid,
      pidFile: WATCH_PID_FILE,
    };
    if (isJson(flags)) emitJson(payload);
    else emit(`watch    started daemon (pid ${payload.pid})`);
    return EXIT.OK;
  }

  let runner;
  await new Promise((resolve) => {
    const onSig = () => {
      void runner?.stop('signal').then(resolve);
    };
    process.once('SIGINT', onSig);
    process.once('SIGTERM', onSig);
    void startWatchRunner({
      root,
      onStop: () => {
        process.removeListener('SIGINT', onSig);
        process.removeListener('SIGTERM', onSig);
        resolve();
      },
      onEvent: (ev) => {
        if (process.env.SIMT_WATCH_DAEMON === '1') return;
        if (isJson(flags)) emitJson({ command: 'watch start', root, ...ev });
        else if (ev.type === 'started') emit(`watch    watching ${root} (${ev.mode}, debounce ${ev.debounceMs}ms)`);
        else if (ev.type === 'tick') emit(`tick     seq=${ev.seq} changed=${ev.changed.length} failing=${ev.failingGates.length} (${ev.ms}ms)`);
      },
    }).then((r) => {
      runner = r;
    });
  });

  return EXIT.OK;
}

export async function watchStatusCommand(args, flags) {
  if (args.length > 0) {
    return fail(`unknown watch status argument ${args[0]}`, EXIT.USAGE, `run: ${CLI} watch status`);
  }
  const root = commandRoot(flags);
  const [pidInfo, diagnostics] = await Promise.all([readWatchPid(root), readDiagnostics(root)]);
  const running = Boolean(pidInfo && isPidAlive(pidInfo.pid));
  const socketActive = running && existsSync(join(root, WATCH_SOCK_FILE));
  const payload = {
    ok: true,
    command: 'watch status',
    root,
    running,
    pid: running ? pidInfo.pid : null,
    startedAt: running ? pidInfo.startedAt : null,
    socket: socketActive,
    failingGates: diagnostics?.failingGates ?? [],
    diagnosticFiles: Object.keys(diagnostics?.files ?? {}).length,
  };
  if (isJson(flags)) {
    emitJson(payload);
    return EXIT.OK;
  }
  emit([
    `watch    ${running ? `running (pid ${payload.pid})` : 'stopped'}`,
    `socket   ${socketActive ? WATCH_SOCK_FILE : 'inactive'}`,
    `gates    ${payload.failingGates.length === 0 ? 'clean' : `${payload.failingGates.join(', ')} failing`}`,
    `files    ${payload.diagnosticFiles} file(s) with diagnostics`,
  ].join('\n'));
  return EXIT.OK;
}

export async function watchStopCommand(args, flags) {
  if (args.length > 0) {
    return fail(`unknown watch stop argument ${args[0]}`, EXIT.USAGE, `run: ${CLI} watch stop`);
  }
  const root = commandRoot(flags);
  const res = await stopWatchDaemon(root);
  const payload = { ok: true, command: 'watch stop', root, ...res };
  if (isJson(flags)) {
    emitJson(payload);
    return EXIT.OK;
  }
  emit(`watch    ${res.stopped ? `stopped pid ${res.pid}` : res.reason}`);
  return EXIT.OK;
}
