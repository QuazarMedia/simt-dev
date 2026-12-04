// The loading indicator: what a human at a terminal sees, what an agent's captured log
// sees, and — most importantly — that the commands with no message see nothing at all.
//
// The contract this file holds:
//   * interactive (TTY): frames redraw on one line, and stop() erases it.
//   * non-interactive: exactly one static line, once — no escapes, no redraws.
//   * disabled (`--json`, SIMT_PROGRESS=off) or messageless: zero bytes.
//
// The suite's own dispatch runs non-TTY, so every existing assertion on command output
// still holds; this file is the guard that the new stderr line is deliberate and shaped.

import test from 'node:test';
import assert from 'node:assert/strict';

import { startProgress, progressFrame } from '../src/output/progress.mjs';

/** A stream that records everything written to it and reports whether it is a TTY. */
function fakeStream(isTTY = false) {
  return {
    isTTY,
    writes: [],
    write(chunk) {
      this.writes.push(chunk);
      return true;
    },
  };
}
/** Wait long enough for the animation to have drawn at least once, then stop. */
async function animate(message, options = {}) {
  const stream = fakeStream(options.isTTY === true);
  // Output is injected too: left at the default it is the test runner's own stdout, and
  // the runner's writes would end the indicator before the test can watch it redraw.
  const stop = startProgress(message, {
    stream,
    output: fakeStream(false),
    env: options.env ?? {},
    delayMs: 5,
    intervalMs: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  stop();
  return { stream, stop };
}

test('progress: the frame cycle is deterministic and total', () => {
  // The cycle is the whole animation; a test that waits on real timers would assert a
  // race. The exported frame holds the sequence instead.
  assert.equal(progressFrame(0), '⠋');
  assert.equal(progressFrame(9), '⠏');
  assert.equal(progressFrame(10), '⠋');
  assert.equal(progressFrame(23), progressFrame(3));
});

test('progress: non-interactive writes exactly one static line, once', async () => {
  const stream = fakeStream(false);
  const stop = startProgress('running focused tests — this can take a while', {
    stream,
    env: {},
    delayMs: 5,
    intervalMs: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  stop();
  // One write, no escape sequences, no erase: a captured log keeps a readable line and
  // nothing that a terminal would have interpreted.
  assert.equal(stream.writes.length, 1);
  assert.equal(stream.writes[0], 'simt: running focused tests — this can take a while\n');
  assert.doesNotMatch(stream.writes[0], /\x1b/);
});

test('progress: interactive redraws frames and stop() erases the line', async () => {
  const { stream } = await animate('assembling brief — index, decisions, and file map', { isTTY: true });
  // At least the first frame plus at least one redraw, then the erase.
  assert.ok(stream.writes.length >= 3, `expected redraws, got ${stream.writes.length}`);
  assert.match(stream.writes[0], /\r\x1b\[2K {2}⠋ assembling brief/);
  // Two distinct frames prove the cycle advanced rather than one frame repeating.
  const glyphs = stream.writes.map((w) => w.match(/⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏/)?.[0]);
  assert.ok(new Set(glyphs).size >= 2, 'the animation never advanced a frame');
  assert.equal(stream.writes.at(-1), '\r\x1b[2K', 'stop() did not erase the line');
});

test('progress: the first command-output write erases the frame, and the output follows on a clean line', async () => {
  const stream = fakeStream(true);
  const output = fakeStream(false);
  const stop = startProgress('running focused tests — this can take a while', {
    stream,
    output,
    env: {},
    delayMs: 5,
    intervalMs: 5,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(stream.writes.length >= 2, 'no frame was drawn before the output');

  // The command's own output arrives: the hook erases the frame first, so the text
  // starts at column zero instead of at the end of the frame.
  output.write('status    ok\n');
  assert.equal(stream.writes.at(-1), '\r\x1b[2K', 'the frame was not erased before the output');
  assert.equal(output.writes.length, 1, 'the output write did not pass through');
  assert.equal(output.writes[0], 'status    ok\n');

  // The write hook is restored, and stop() must not erase a second time: after the
  // output there is no frame to erase, and erasing again would wipe the first line.
  stop();
  assert.equal(stream.writes.filter((w) => w === '\r\x1b[2K').length, 1, 'stop() erased twice');
  output.write('regions   1 current\n');
  assert.equal(output.writes.length, 2, 'the hook was not restored');
});

test('progress: output before the first frame ends the indicator without an erase', async () => {
  const stream = fakeStream(true);
  const output = fakeStream(false);
  const stop = startProgress('diagnosing the installation', { stream, output, env: {}, delayMs: 5000 });
  output.write('simt says hi\n');
  stop();
  await new Promise((resolve) => setTimeout(resolve, 20));
  // Nothing was drawn, so nothing is erased: the output line stands alone.
  assert.deepEqual(stream.writes, []);
  assert.deepEqual(output.writes, ['simt says hi\n']);
});

test('progress: interactive with TERM=dumb or NO_COLOR degrades to the static line', async () => {
  for (const env of [{ TERM: 'dumb' }, { NO_COLOR: '1' }]) {
    const { stream } = await animate('rebuilding the index', { isTTY: true, env });
    assert.equal(stream.writes.length, 1);
    assert.equal(stream.writes[0], 'simt: rebuilding the index\n');
  }
});

test('progress: a messageless command writes nothing at all', async () => {
  for (const message of [undefined, null, '']) {
    const { stream } = await animate(message, { isTTY: true });
    assert.equal(stream.writes.length, 0, `message ${JSON.stringify(message)} drew something`);
  }
});

test('progress: disabled writes nothing, even for a slow command', async () => {
  const tty = fakeStream(true);
  startProgress('running focused tests', { stream: tty, enabled: false, env: {} });
  const off = fakeStream(false);
  startProgress('running focused tests', { stream: off, env: { SIMT_PROGRESS: 'off' } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(tty.writes.length, 0);
  assert.equal(off.writes.length, 0);
});

test('progress: a fast command that finishes before the delay never flickers', async () => {
  const stream = fakeStream(true);
  const stop = startProgress('running focused tests', { stream, env: {}, delayMs: 5000 });
  stop();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stream.writes.length, 0, 'the indicator drew before the delay elapsed');
});

test('progress: stop() is safe to call twice and after exit', async () => {
  const { stop } = await animate('diagnosing the installation', { isTTY: true });
  stop();
  stop();
});

test('progress: every spec row that declares progress declares a readable line', async () => {
  const { SPEC } = await import('../src/commands/spec.mjs');
  for (const row of SPEC) {
    if (row.progress === undefined) continue;
    assert.ok(row.progress.length > 5 && row.progress.length <= 90, `${row.path}: ${row.progress}`);
    assert.doesNotMatch(row.progress, /\.$/, `${row.path} ends with a period`);
    assert.doesNotMatch(row.progress, /simt /, `${row.path} names the binary in its own message`);
  }
});