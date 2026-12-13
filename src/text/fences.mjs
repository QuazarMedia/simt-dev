const FENCE_LINE = /^\s*(`{3,}|~{3,})(.*)$/;

/**
 * A fence-opening line's character and length, or null. A backtick fence's info string may
 * not contain a backtick: that line is inline code, not a fence.
 */
export function opensFence(line) {
  const open = FENCE_LINE.exec(line);
  if (!open || (open[1][0] === '`' && open[2].includes('`'))) return null;
  return { char: open[1][0], length: open[1].length };
}

/**
 * Where each line of a Markdown text stands against its code fences: `null` outside one,
 * `'open'`, `'body'` or `'close'` inside. A fence is closed by a line of the same character
 * at least as long as the one that opened it, so a longer fence can carry a shorter one as
 * its sample; counting only the character folds a sample's end as the real end. `unclosed`
 * is the 1-based line of a fence that never closes, which swallows the rest of the text.
 */
export function fenceStates(lines) {
  const states = new Array(lines.length).fill(null);
  let open = null;
  lines.forEach((line, index) => {
    if (open === null) {
      const fence = opensFence(line);
      if (fence === null) return;
      open = { ...fence, line: index + 1 };
      states[index] = 'open';
      return;
    }
    const close = FENCE_LINE.exec(line);
    if (close && close[1][0] === open.char && close[1].length >= open.length && close[2].trim() === '') {
      states[index] = 'close';
      open = null;
    } else {
      states[index] = 'body';
    }
  });
  return { states, unclosed: open?.line ?? null };
}
