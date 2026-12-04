// The loading indicator: proof to a waiting reader that the command is working.
//
// A command that runs the test suite or rebuilds the index can be silent for minutes,
// and silence reads as a freeze — to a human who reaches for Ctrl-C, and to an agent
// in a harness that cannot tell "slow" from "hung". This module gives both readers the
// same fact in the shape their surface can carry:
//
//   * interactive (a TTY): one braille frame redrawing in place, ~8 fps, on stderr,
//     erased when the command answers. stdout is never touched, so a pipe stays clean.
//   * non-interactive (agent, pipe, CI): ONE static line on stderr and nothing else.
//     No redraws, no escapes — a captured log keeps a readable "it started working"
//     line and every parsed document is unaffected.
//
// A command with no message gets nothing at all: the indicator is for the commands
// that are known to be slow, and a spinner on a fast command is a flicker that reads
// as noise. The messages live on the spec rows (content is data); this module owns
// only the rendering.

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const DEFAULT_DELAY_MS = 250;
const DEFAULT_INTERVAL_MS = 125;

/** The exit sweep, registered once: a killed or crashed command must not leave a half-drawn frame. */
const active = new Set();
let exitRegistered = false;

function frameAt(step) {
  return FRAMES[step % FRAMES.length];
}

/**
 * The frame a step renders. Exported for the test that holds the cycle deterministic
 * without waiting on real timers.
 */
export function progressFrame(step) {
  return frameAt(step);
}

function interactive(stream, env) {
  return stream.isTTY === true && env.TERM !== 'dumb' && env.NO_COLOR === undefined;
}

/**
 * Begin progress reporting for one command.
 *
 * Returns `stop()`, which the caller MUST call (dispatch does, in a `finally`): it
 * cancels the timers and erases the drawn line. Calling it twice, or calling it when
 * nothing was drawn, is safe.
 *
 * @param {string | null | undefined} message the line to show; null or empty shows nothing
 * @param {object} [options]
 * @param {boolean} [options.enabled=true] the caller's gate (`--json` and `SIMT_PROGRESS=off` turn it off)
 * @param {NodeJS.WritableStream} [options.stream=process.stderr] where the indicator goes
 * @param {NodeJS.WritableStream} [options.output=process.stdout] the command's own output stream, whose first
 *   write ends the indicator so the command's text starts on a clean line, not at the
 *   end of the frame text
 * @param {NodeJS.ProcessEnv} [options.env=process.env] the environment the guards read
 * @param {number} [options.delayMs] how long a command may run before the animation starts
 * @param {number} [options.intervalMs] the animation's redraw period
 */
export function startProgress(message, options = {}) {
  const {
    enabled = true,
    stream = process.stderr,
    output = process.stdout,
    env = process.env,
    delayMs = DEFAULT_DELAY_MS,
    intervalMs = DEFAULT_INTERVAL_MS,
  } = options;

  const noop = () => {};
  if (!enabled || typeof message !== 'string' || message.length === 0) return noop;
  if (env.SIMT_PROGRESS === 'off') return noop;

  // Non-interactive: one line, once. The message ends the reader's doubt about whether
  // the process is alive; after this line, stderr belongs to the command's own output.
  if (!interactive(stream, env)) {
    stream.write(`simt: ${message}\n`);
    return noop;
  }

  let step = 0;
  let drawn = false;
  let timer = null;

  // The frame is drawn without a trailing newline, and the command's own output is
  // emitted while the frame is still up: on a terminal both streams share the line, so
  // the output would land at the end of the frame text, and the erase at stop() would
  // then wipe the output instead of the frame. The first write to the output stream
  // therefore ends the indicator itself - erase, unhook, and let the write proceed from
  // column zero. The hook is on `output` only; the frame writes go to `stream`, so the
  // two never trigger each other.
  const originalWrite = output.write;
  let hooked = output !== stream && typeof originalWrite === 'function';
  let ended = false;
  const finish = (erase) => {
    if (ended) return;
    ended = true;
    clearTimeout(delay);
    if (timer !== null) clearInterval(timer);
    if (hooked && output.write === wrapped) output.write = originalWrite;
    hooked = false;
    if (erase && drawn) stream.write('\r\x1b[2K');
    drawn = false;
  };
  function wrapped(...args) {
    finish(true);
    return originalWrite.apply(output, args);
  }
  if (hooked) output.write = wrapped;

  const delay = setTimeout(() => {
    const write = () => {
      drawn = true;
      // One line, rewritten: return to column zero, erase, redraw. The erase covers a
      // message shorter than the previous frame as well as a longer one.
      stream.write(`\r\x1b[2K  ${frameAt(step++)} ${message}`);
    };
    write();
    timer = setInterval(write, intervalMs);
    // An unref'd timer cannot hold the process open: the indicator must never be the
    // reason a command that finished does not exit.
    timer.unref();
  }, delayMs);
  delay.unref();

  const stop = () => {
    active.delete(stop);
    // No command output arrived: the frame is still the last thing on the line, so it
    // is erased here. Output did arrive: the frame was already erased by the hook, and
    // erasing again would wipe the command's first line instead.
    finish(true);
  };
  if (!exitRegistered) {
    exitRegistered = true;
    process.on('exit', () => {
      for (const pending of active) pending();
    });
  }
  active.add(stop);
  return stop;
}