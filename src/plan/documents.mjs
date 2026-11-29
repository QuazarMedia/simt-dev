import { readdir, readFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';

export async function readDocuments(root, directories) {
  const groups = await Promise.all(directories.map(async (dir) => {
    let names;
    try {
      names = (await readdir(join(root, dir.path), { recursive: true })).filter((name) => name.endsWith('.md')).sort();
    } catch {
      return [];
    }
    const loaded = await Promise.all(names.map(async (name) => {
      try {
        return [name, await readFile(join(root, dir.path, name), 'utf8')];
      } catch {
        return null;
      }
    }));
    return loaded.filter(Boolean).map(([rel, text]) => {
      const path = join(root, dir.path, rel);
      const name = basename(path);
      const relativePath = relative(root, path).split(sep).join('/');
      const heading = text.split('\n').find((line) => /^#\s+/.test(line))?.trim() ?? '';
      const digits = name.match(/\d+/);
      return {
        kind: dir.kind,
        name,
        path,
        relativePath,
        number: digits ? Number(digits[0]) : null,
        heading,
        title: heading.replace(/^#\s+/, '') || null,
        archived: relativePath.split('/').includes('archive'),
        text,
      };
    });
  }));
  return groups.flat();
}
