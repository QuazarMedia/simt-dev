import { spawn } from 'node:child_process';

import { git as gitRaw } from '../sys/git.mjs';

/**
 * The body of each listed blob, read as one `cat-file --batch` stream.
 *
 * Streamed and parsed incrementally rather than buffered: the combined output of a
 * repository whose tracked content exceeds execFile's maxBuffer (64 MiB) used to
 * reject the whole index with "stdout maxBuffer length exceeded".
 */
export async function blobTexts(root, blobs) {
  const unique = [...new Set(blobs)];
  const texts = new Map();
  if (unique.length === 0) return texts;
  const child = spawn('git', ['cat-file', '--batch'], { cwd: root });
  child.stdin.end(`${unique.join('\n')}\n`);
  let pending = null;
  const onChunk = (chunk) => {
    pending = pending === null ? chunk : Buffer.concat([pending, chunk]);
    let consumed = 0;
    for (;;) {
      const nl = pending.indexOf(0x0a, consumed);
      if (nl < 0) break;
      const parts = pending.toString('utf8', consumed, nl).split(' ');
      const size = Number(parts[2]);
      if (parts[1] !== 'blob' || !Number.isFinite(size)) {
        consumed = nl + 1;
        continue;
      }
      const end = nl + 1 + size + 1;
      if (pending.length < end) break;
      const start = nl + 1;
      const body = pending.subarray(start, start + size);
      consumed = end;
      texts.set(parts[0], body.includes(0) ? null : body.toString('utf8'));
    }
    if (consumed > 0) {
      const tail = pending.subarray(consumed);
      pending = tail.length === 0 ? null : consumed >= 1 << 20 ? Buffer.from(tail) : tail;
    }
  };
  return new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', onChunk);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`git cat-file --batch exited ${code}${stderr ? `: ${stderr.trim()}` : ''}`));
      else resolve(texts);
    });
  });
}

export async function blobSizes(root, blobs) {
  const unique = [...new Set(blobs)];
  const sizes = new Map();
  if (unique.length === 0) return sizes;
  const stdout = await gitRaw(root, ['cat-file', '--batch-check=%(objectname) %(objectsize)'], {
    input: `${unique.join('\n')}\n`,
  });
  for (const line of stdout.split('\n')) {
    if (line === '') continue;
    const sp = line.indexOf(' ');
    sizes.set(line.slice(0, sp), Number(line.slice(sp + 1)));
  }
  return sizes;
}
