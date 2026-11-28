import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

export async function readBoundedFile(path, limit) {
  let handle;
  try {
    handle = await open(path, 'r');
    const info = await handle.stat();
    if (!info.isFile()) return { ok: false, reason: 'not-file' };
    if (info.size > limit) return { ok: false, reason: 'size', size: info.size };
    const buffer = Buffer.alloc(limit + 1);
    let total = 0;
    while (total < buffer.length) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > limit) return { ok: false, reason: 'size', size: total };
    const bytes = buffer.subarray(0, total);
    return { ok: true, bytes, text: bytes.toString('utf8') };
  } catch (error) {
    return { ok: false, reason: error.code ?? 'EIO', detail: error.message };
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function rawDecisionDigest(bytes) {
  return `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
}
