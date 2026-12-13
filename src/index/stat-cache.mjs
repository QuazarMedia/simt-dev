import { readFile, stat } from 'node:fs/promises';

/**
 * A bounded in-process cache of one sidecar's decoded form, keyed by the file's
 * path and its stat identity. The sidecars are rewritten by rename, so a rewrite
 * changes the inode even when it keeps the size inside one mtime tick. The stat
 * runs before the read: a file replaced between the two is cached under the older
 * stat, so the next call misses and reloads rather than serving stale content.
 */
export function createStatCache(limit = 4) {
  const entries = new Map();
  return {
    async read(file, decode) {
      let info;
      try {
        info = await stat(file);
      } catch {
        return null;
      }
      const hit = entries.get(file);
      if (hit
        && hit.mtimeMs === info.mtimeMs
        && hit.size === info.size
        && hit.ino === info.ino
        && hit.ctimeMs === info.ctimeMs) {
        return hit.value;
      }
      entries.delete(file);
      let value;
      try {
        value = decode(await readFile(file));
      } catch {
        return null;
      }
      if (value === null || value === undefined) return null;
      if (entries.size >= limit) entries.delete(entries.keys().next().value);
      entries.set(file, {
        mtimeMs: info.mtimeMs, size: info.size, ino: info.ino, ctimeMs: info.ctimeMs, value,
      });
      return value;
    },
  };
}
