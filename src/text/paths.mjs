/** A path argument as the repository spells it: no leading `./`, no trailing `/`. */
export function normalisePath(arg) {
  return String(arg).replace(/^(?:\.\/)+/u, '').replace(/\/+$/u, '');
}

/** Whether `path` is `prefix` or lies inside it, both already normalised. */
export function isUnder(path, prefix) {
  return path === prefix || path.startsWith(`${prefix}/`);
}
