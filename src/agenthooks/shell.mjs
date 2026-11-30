// The shell command a hook is about to run, read the way a shell reads it.
//
// A policy that greps the payload's command string for `git push` is a policy an agent
// can route around: the review that found it (0003) counted twenty-five spellings
// the regex let through - `git -C . push`, `sh -c 'git push'`, `$(git push)`, `(git push)`,
// the alias `git p`, `git send-pack`, `--amen`, `+main`. Every one of them is the same
// act, and a reader of this file should be able to see that the act is what is matched.
//
// So the command is tokenised the way POSIX sh tokenises it - quotes, escapes, `; && ||
// | &`, newlines, comments, redirections, subshells, `$()` and backticks - each resulting
// command is unwrapped through the wrappers a shell will execute for you, and every
// git/file invocation is reduced to the fact a policy can read. The match is made against
// that fact, not against the text.
//
// This module is pure: no filesystem, no git. The one lookup that needs the outside
// world - what the author's `alias.p` expands to - is done by the caller, because it
// reads a configuration this module does not own.

import { basename, posix } from 'node:path';

/**
 * A POSIX shell command list: commands separated by `;`, `&&`, `||`, `|`, `&` or a
 * newline, each a list of words, plus any redirection write targets.
 *
 * @param {string} text the command string a payload carried
 * @returns {{ok: true, commands: string[][], redirects: string[]} | {ok: false}}
 */
function tokenize(text) {
  if (typeof text !== 'string') return { ok: false };
  const commands = [];
  const redirects = [];
  try {
    parseList(text, 0, text.length, commands, redirects);
  } catch {
    return { ok: false };
  }
  return { ok: true, commands, redirects };
}

function skipComment(text, i, end) {
  while (i < end && text[i] !== '\n' && text[i] !== '\r') i += 1;
  return i;
}

function isCommentBoundary(text, i, from) {
  if (i <= from) return true;
  const prev = text[i - 1];
  return prev === ' ' || prev === '\t' || prev === '\n' || prev === '\r' ||
    prev === ';' || prev === '&' || prev === '|' || prev === '(' || prev === '{';
}

function matchRedirectPrefix(text, i, end) {
  const slice = text.slice(i, Math.min(end, i + 8));
  const m = /^(?:([0-9]+|&)?(>>?)|<>)/.exec(slice);
  if (m === null) return null;
  const full = m[0];
  const after = text[i + full.length];
  if (after === '&') {
    const rest = text.slice(i + full.length + 1, Math.min(end, i + full.length + 4));
    if (/^(?:[0-9]+|-)/.test(rest)) {
      const dup = /^(?:[0-9]+|-)/.exec(rest)[0];
      return { length: full.length + 1 + dup.length, writes: false };
    }
  }
  return { length: full.length, writes: true };
}

function matchInputRedirectPrefix(text, i, end) {
  const slice = text.slice(i, Math.min(end, i + 8));
  const m = /^(?:[0-9]+)?<<<?/.exec(slice);
  return m === null ? null : { length: m[0].length };
}

function ignoreWriteTarget(target) {
  if (!target) return true;
  return target === '/dev/null' || target === '/dev/stdout' || target === '/dev/stderr' || target.startsWith('&');
}

/** Read one list of commands from `text[start..end)` into `out`. Throws on unbalance. */
function parseList(text, start, end, out, redirects = []) {
  let i = start;
  let current = null; // the words of the command being read
  const flush = () => {
    if (current !== null && current.length > 0) out.push(current);
    current = null;
  };
  while (i < end) {
    const c = text[i];
    if (c === ';' || c === '&' && text[i + 1] !== '>' || c === '|') {
      flush();
      i += 1;
      if ((c === '&' && text[i] === '&') || (c === '|' && text[i] === '|')) i += 1;
      continue;
    }
    if (c === '\n' || c === '\r') {
      flush();
      i += 1;
      continue;
    }
    if (c === ' ' || c === '\t') {
      i += 1;
      continue;
    }
    if (c === '#') {
      i = skipComment(text, i, end);
      continue;
    }
    if (c === '(' || c === '{') {
      flush();
      const close = match(text, i, c, c === '(' ? ')' : '}');
      parseList(text, i + 1, close, out, redirects); // a subshell is a list in its own right
      i = close + 1;
      continue;
    }
    const outRedir = matchRedirectPrefix(text, i, end);
    if (outRedir !== null) {
      i += outRedir.length;
      if (outRedir.writes) {
        while (i < end && (text[i] === ' ' || text[i] === '\t')) i += 1;
        if (i < end && !';&|\n\r(){}<>'.includes(text[i])) {
          const target = readWord(text, i, end, out, redirects);
          if (target.word !== null && !ignoreWriteTarget(target.word)) {
            redirects.push(target.word);
          }
          i = target.next;
        }
      }
      continue;
    }
    const inRedir = matchInputRedirectPrefix(text, i, end);
    if (inRedir !== null) {
      i += inRedir.length;
      while (i < end && (text[i] === ' ' || text[i] === '\t')) i += 1;
      if (i < end && !';&|\n\r(){}<>'.includes(text[i])) {
        const target = readWord(text, i, end, out, redirects);
        i = target.next;
      }
      continue;
    }
    const word = readWord(text, i, end, out, redirects);
    if (word.word !== null) (current ??= []).push(word.word);
    i = word.next;
  }
  flush();
}

/**
 * The index of the `close` char that balances the `open` at `from`, skipping
 * quotes, escapes, nested substitutions, and unquoted `#` comments.
 */
function match(text, from, open, close) {
  let depth = 0;
  let i = from;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === "'") {
      const endQ = text.indexOf("'", i + 1);
      if (endQ === -1) throw new Error('unbalanced quote');
      i = endQ + 1;
      continue;
    }
    if (c === '"') {
      i += 1;
      let closed = false;
      while (i < text.length) {
        const q = text[i];
        if (q === '"') {
          i += 1;
          closed = true;
          break;
        }
        if (q === '\\') {
          i += 2;
          continue;
        }
        if (q === '$' && text[i + 1] === '(') {
          i = match(text, i + 1, '(', ')') + 1;
          continue;
        }
        if (q === '`') {
          const endBt = text.indexOf('`', i + 1);
          if (endBt === -1) throw new Error('unbalanced backtick');
          i = endBt + 1;
          continue;
        }
        i += 1;
      }
      if (!closed) throw new Error('unbalanced quote');
      continue;
    }
    if (c === '#' && isCommentBoundary(text, i, from + 1)) {
      i = skipComment(text, i, text.length);
      continue;
    }
    if (c === open) {
      depth += 1;
      i += 1;
      continue;
    }
    if (c === close) {
      depth -= 1;
      if (depth === 0) return i;
      i += 1;
      continue;
    }
    i += 1;
  }
  throw new Error('unbalanced');
}

/**
 * Read one word from `text` at `i`, stopping at the next separator. A `$()` or a
 * backtick span inside the word is a command of its own.
 */
function readWord(text, i, end, out, redirects = []) {
  let buf = '';
  while (i < end) {
    const c = text[i];
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') break;
    if (c === ';' || c === '&' || c === '|' || c === '(' || c === '{' || c === ')' || c === '}' || c === '>' || c === '<') break;
    if (c === '\\') {
      buf += text[i + 1] ?? '';
      i += 2;
      continue;
    }
    if (c === "'") {
      const close = text.indexOf("'", i + 1);
      if (close === -1 || close > end) throw new Error('unbalanced quote');
      buf += text.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (c === '"') {
      i += 1;
      let closed = false;
      while (i < end) {
        const q = text[i];
        if (q === '"') {
          i += 1;
          closed = true;
          break;
        }
        if (q === '\\') {
          buf += text[i + 1] ?? '';
          i += 2;
          continue;
        }
        if (q === '$' && text[i + 1] === '(') {
          const close = match(text, i + 1, '(', ')');
          parseList(text, i + 2, close, out, redirects);
          i = close + 1;
          continue;
        }
        if (q === '`') {
          const close = text.indexOf('`', i + 1);
          if (close === -1 || close > end) throw new Error('unbalanced backtick');
          parseList(text, i + 1, close, out, redirects);
          i = close + 1;
          continue;
        }
        buf += q;
        i += 1;
      }
      if (!closed) throw new Error('unbalanced quote');
      continue;
    }
    if (c === '$' && text[i + 1] === '(') {
      const close = match(text, i + 1, '(', ')');
      parseList(text, i + 2, close, out, redirects);
      i = close + 1;
      continue;
    }
    if (c === '`') {
      const close = text.indexOf('`', i + 1);
      if (close === -1 || close > end) throw new Error('unbalanced backtick');
      parseList(text, i + 1, close, out, redirects);
      i = close + 1;
      continue;
    }
    buf += c;
    i += 1;
  }
  return { word: buf === '' ? null : buf, next: i };
}

/**
 * The words a wrapper will execute for you, with the wrapper gone.
 */
function unwrap(words, redirects = []) {
  const out = [];
  let w = words;
  for (let depth = 0; depth < 16 && w.length > 0; depth += 1) {
    const name = basename(w[0]);
    if (['sh', 'bash', 'zsh', 'dash'].includes(name)) {
      for (let k = 1; k < w.length; k += 1) {
        const opt = w[k];
        if (!opt.startsWith('-') || opt === '-') break;
        if (opt.includes('c')) {
          const rest = w.slice(k + 1).join(' ');
          if (rest.trim() !== '') {
            const inner = tokenize(rest);
            if (inner.ok) {
              redirects.push(...inner.redirects);
              out.push(...inner.commands);
            }
          }
          return out.length > 0 ? out : [w];
        }
      }
      return [w];
    }
    if (name === 'eval') {
      const rest = w.slice(1).join(' ');
      if (rest.trim() !== '') {
        const inner = tokenize(rest);
        if (inner.ok) {
          redirects.push(...inner.redirects);
          out.push(...inner.commands);
        }
      }
      return out.length > 0 ? out : [w];
    }
    if (name === 'env') {
      let i = 1;
      while (i < w.length) {
        const arg = w[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          i += 1;
          continue;
        }
        if (arg === '-u' || arg === '-C' || arg === '--unset' || arg === '--chdir') {
          i += 2;
          continue;
        }
        if (arg === '-S' || arg === '--split-string') {
          const str = w[i + 1] ?? '';
          const split = tokenize(str);
          const extra = split.ok && split.commands.length > 0 ? split.commands[0] : [];
          w = [...extra, ...w.slice(i + 2)];
          i = 0;
          break;
        }
        if (arg === '-i' || arg === '-0' || arg.startsWith('-u') || arg.startsWith('-C') || arg.startsWith('--')) {
          i += 1;
          continue;
        }
        break;
      }
      if (i > 0) w = w.slice(i);
      continue;
    }
    if (name === 'command' || name === 'exec' || name === 'time' || name === 'nohup') {
      w = w.slice(1);
      continue;
    }
    if (name === 'timeout') {
      let i = 1;
      while (i < w.length) {
        const arg = w[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (arg === '-k' || arg === '-s' || arg === '--kill-after' || arg === '--signal') {
          i += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      if (i < w.length) i += 1; // duration
      w = w.slice(i);
      continue;
    }
    if (name === 'stdbuf') {
      let i = 1;
      while (i < w.length) {
        const arg = w[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (arg === '-i' || arg === '-o' || arg === '-e') {
          i += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      w = w.slice(i);
      continue;
    }
    if (name === 'caffeinate') {
      let i = 1;
      while (i < w.length) {
        const arg = w[i];
        if (arg === '--') {
          i += 1;
          break;
        }
        if (arg === '-t' || arg === '-w') {
          i += 2;
          continue;
        }
        if (arg.startsWith('-')) {
          i += 1;
          continue;
        }
        break;
      }
      w = w.slice(i);
      continue;
    }
    if (name === 'setsid' || name === 'xargs') {
      let i = 1;
      while (i < w.length && w[i].startsWith('-')) {
        const arg = w[i];
        i += 1;
        if (arg === '--') break;
      }
      w = w.slice(i);
      continue;
    }
    if (name === 'nice') {
      let i = 1;
      while (i < w.length) {
        if (w[i] === '-n') i += 2;
        else if (w[i].startsWith('-')) i += 1;
        else break;
      }
      w = w.slice(i);
      continue;
    }
    if (name === 'sudo') {
      let i = 1;
      while (i < w.length) {
        if (w[i] === '-u' || w[i] === '-g' || w[i] === '-D' || w[i] === '-C') i += 2;
        else if (w[i].startsWith('-')) i += 1;
        else break;
      }
      w = w.slice(i);
      continue;
    }
    break;
  }
  out.push(w);
  return out;
}

/** The long options git accepts before the subcommand, so a global flag is not mistaken for one. */
const GLOBAL_FLAGS = new Set([
  'no-pager',
  'paginate',
  'git-dir',
  'work-tree',
  'namespace',
  'super-prefix',
  'exec-path',
  'config-env',
  'html-path',
  'man-path',
  'info-path',
  'no-replace-objects',
  'no-lazy-fetch',
  'no-optional-locks',
  'no-advice',
  'literal-pathspecs',
  'glob-pathspecs',
  'noglob-pathspecs',
  'icase-pathspecs',
  'implied-gitdir',
  'bare',
]);

const GLOBAL_VALUE_FLAGS = new Set([
  'git-dir',
  'work-tree',
  'namespace',
  'super-prefix',
  'config-env',
]);

/**
 * The subcommands a policy can name, so an alias that is not one of them needs no
 * lookup.
 */
export const GIT_BUILTINS = new Set([
  'add', 'am', 'apply', 'archimport', 'bisect', 'blame', 'branch', 'bundle', 'checkout',
  'cherry', 'cherry-pick', 'citool', 'clean', 'clone', 'commit', 'commit-graph',
  'config', 'count-objects', 'dap', 'diff', 'diff-tree', 'fast-export', 'fast-import',
  'fetch-pack', 'filter-branch', 'format-patch', 'for-each-ref', 'gc', 'get-tar-commit-id',
  'grep', 'hash-object', 'help', 'init', 'interpret-trailers', 'log',
  'ls-files', 'ls-remote', 'ls-tree', 'mailinfo', 'imap-send', 'merge', 'merge-base',
  'mergetool', 'merge-tree', 'mv', 'name-rev', 'notes', 'pack-objects', 'pack-refs',
  'prune', 'prune-packed', 'pull', 'push', 'read-tree', 'rebase', 'remote', 'repack',
  'replace', 'reset', 'restore', 'revert', 'rm', 'run-help', 'send-pack', 'shortlog',
  'show-branch', 'show-index', 'show-ref', 'sparse-checkout', 'stage', 'stash',
  'status', 'strip-stage', 'svn', 'svn-fetch', 'symlink', 'tag', 'teardown-repo',
  'update-index', 'update-ref', 'update-server-info', 'upload-archive', 'upload-pack',
  'verify-commit', 'verify-pack', 'web--browse', 'whatchanged', 'worktree',
]);

const SHORT_VALUE = {
  commit: new Set(['m', 'C', 'c', 'F', 'S']),
  reset: new Set(['p', 'W', 'C']),
  push: new Set(['r', 'F']),
  pull: new Set(['s', 'o']),
  add: new Set(['f', 'i', 'p', 'u', 'm']),
  rm: new Set(['f', 'n', 'q', 'r']),
  clean: new Set(['d', 'e', 'i', 'n', 'q', 'x', 'f']),
  checkout: new Set(['b', 'B', 'm', 'o', 'p', 't', 'u', 'w']),
};

const VALUE_LONG = {
  commit: new Set(['message', 'file', 'author', 'date', 'parent', 'gpg-sign']),
  push: new Set(['user', 'receive-pack', 'depth']),
  reset: new Set(['patch', 'combined', 'mode']),
  pull: new Set(['rebase', 'strategy', 'depth']),
};

const LONG_OPTIONS = {
  commit: ['amend', 'all', 'allow-empty', 'allow-empty-message', 'author', 'date', 'file',
    'force', 'message', 'no-verify', 'only', 'patch', 'signoff', 'verbose'],
  reset: ['hard', 'mixed', 'soft', 'keep', 'merge', 'cache', 'quiet', 'patch'],
  push: ['all', 'atomic', 'delete', 'dry-run', 'force', 'force-with-lease', 'mirror',
    'no-verify', 'prune', 'set-upstream', 'tags', 'verbose'],
  rebase: ['abort', 'apply', 'continue', 'interactive', 'merge', 'onto', 'skip', 'verbose'],
  pull: ['rebase', 'ff', 'no-ff', 'ff-only', 'no-edit', 'verbose'],
  add: ['all', 'force', 'interactive', 'patch', 'update', 'verbose'],
  rm: ['cached', 'dry-run', 'force', 'ignore-unmatch', 'quiet', 'recursive'],
  clean: ['dry-run', 'force', 'ignore', 'interactive', 'quiet', 'recursive'],
  checkout: ['branch', 'force', 'merge', 'orphan', 'overlay', 'progress', 'quiet',
    'track', 'verbose'],
};

function resolveLong(sub, name) {
  const table = LONG_OPTIONS[sub] ?? [];
  if (table.includes(name)) return name;
  const hits = table.filter((o) => o.startsWith(name));
  return hits.length === 1 ? hits[0] : null;
}

/**
 * The git fact one invocation reduces to, or null when the command is not a git call.
 */
function parseGit(words) {
  if (words.length === 0 || basename(words[0]) !== 'git') return null;
  const globals = { C: null, c: [], gitDir: null };
  let i = 1;
  while (i < words.length) {
    const w = words[i];
    if (w === '-C') {
      globals.C = words[i + 1] ?? null;
      i += 2;
      continue;
    }
    if (w.startsWith('-C') && w.length > 2) {
      globals.C = w.slice(2);
      i += 1;
      continue;
    }
    if (w === '-c') {
      globals.c.push(words[i + 1] ?? '');
      i += 2;
      continue;
    }
    if (w.startsWith('-c') && w.length > 2) {
      globals.c.push(w.slice(2));
      i += 1;
      continue;
    }
    if (w === '--git-dir' || w.startsWith('--git-dir=')) {
      globals.gitDir = w === '--git-dir' ? words[i + 1] ?? null : w.slice('--git-dir='.length);
      i += w === '--git-dir' ? 2 : 1;
      continue;
    }
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq === -1 ? w.slice(2) : w.slice(2, eq);
      if (!GLOBAL_FLAGS.has(name) && !name.startsWith('no-')) break;
      if (eq === -1 && GLOBAL_VALUE_FLAGS.has(name) && i + 1 < words.length) {
        if (name === 'config-env') globals.c.push(words[i + 1]);
        i += 2;
        continue;
      }
      if (name === 'config-env' && eq !== -1) {
        globals.c.push(w.slice(eq + 1));
      }
      if (eq === -1 && name === 'exec-path' && i + 1 < words.length && !GIT_BUILTINS.has(words[i + 1])) {
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }
    if (w.startsWith('-')) {
      i += 1;
      continue;
    }
    break;
  }
  if (i >= words.length) return null;
  const sub = words[i];
  i += 1;

  const opts = new Set();
  const refspecs = [];
  const valueShorts = SHORT_VALUE[sub] ?? new Set();
  let pendingLong = false;
  while (i < words.length) {
    const w = words[i];
    if (pendingLong && !w.startsWith('-')) {
      i += 1;
      pendingLong = false;
      continue;
    }
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq === -1 ? w.slice(2) : w.slice(2, eq);
      if (name !== '') {
        const full = resolveLong(sub, name);
        const spelling = full !== null ? `--${full}` : `--${name}`;
        opts.add(spelling);
        pendingLong = full !== null && (VALUE_LONG[sub] ?? new Set()).has(full);
      }
      i += 1;
      continue;
    }
    if (w.startsWith('-') && w.length > 1) {
      for (const ch of w.slice(1)) {
        opts.add(ch);
        if (valueShorts.has(ch)) break;
      }
      i += 1;
      continue;
    }
    if (w === '--') {
      pendingLong = false;
      i += 1;
      continue;
    }
    pendingLong = false;
    refspecs.push(w);
    i += 1;
  }
  return { kind: 'git', globals, sub, opts, refspecs };
}

function parseSimpleFlags(words, start = 1, valueOpts = new Set()) {
  const opts = new Set();
  const args = [];
  for (let i = start; i < words.length; i += 1) {
    const w = words[i];
    if (w === '--') {
      args.push(...words.slice(i + 1));
      break;
    }
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq === -1 ? w.slice(2) : w.slice(2, eq);
      opts.add(name);
      if (eq === -1 && valueOpts.has(name) && i + 1 < words.length) i += 1;
      continue;
    }
    if (w.startsWith('-') && w.length > 1) {
      let tookValue = false;
      for (const ch of w.slice(1)) {
        opts.add(ch);
        if (valueOpts.has(ch)) {
          tookValue = true;
          break;
        }
      }
      if (tookValue && w.length === 2 && i + 1 < words.length) i += 1;
      continue;
    }
    args.push(w);
  }
  return { opts, args };
}

function parseRm(words) {
  if (words.length === 0 || basename(words[0]) !== 'rm') return null;
  const { opts, args } = parseSimpleFlags(words);
  return { kind: 'rm', opts, args };
}

function parseDestruct(words) {
  if (words.length === 0) return null;
  const cmd = basename(words[0]);
  if (cmd === 'rmdir' || cmd === 'unlink') {
    const { opts, args } = parseSimpleFlags(words);
    return { kind: cmd, opts, args };
  }
  if (cmd === 'chmod') {
    const CHMOD_FLAGS = new Set(['R', 'f', 'v', 'c', 'h', 'H', 'L', 'P']);
    const opts = new Set();
    const args = [];
    let afterDashDash = false;
    for (let i = 1; i < words.length; i += 1) {
      const w = words[i];
      if (!afterDashDash && w === '--') {
        afterDashDash = true;
        continue;
      }
      if (!afterDashDash && w.startsWith('--')) {
        const eq = w.indexOf('=');
        opts.add(eq === -1 ? w.slice(2) : w.slice(2, eq));
        if (w === '--reference' && i + 1 < words.length) i += 1;
        continue;
      }
      if (!afterDashDash && args.length === 0 && w.startsWith('-') && w.length > 1
        && [...w.slice(1)].every((ch) => CHMOD_FLAGS.has(ch))) {
        for (const ch of w.slice(1)) opts.add(ch);
        continue;
      }
      args.push(w);
    }
    const targets = opts.has('reference') ? args : args.slice(1);
    return { kind: 'chmod', opts, args: targets };
  }
  if (cmd === 'truncate') {
    const { opts, args } = parseSimpleFlags(words, 1, new Set(['s', 'size', 'r', 'reference']));
    return { kind: 'truncate', opts, args, writes: args.filter((a) => !ignoreWriteTarget(a)) };
  }
  if (cmd === 'mv') {
    const { opts, args } = parseSimpleFlags(words, 1, new Set(['t', 'target-directory', 'S', 'suffix']));
    const writes = [];
    const targetDirIdx = words.findIndex((w) => w === '-t' || w === '--target-directory');
    if (targetDirIdx !== -1 && words[targetDirIdx + 1]) {
      const dir = words[targetDirIdx + 1];
      for (const src of args) writes.push(posix.join(dir, basename(src)));
    } else if (args.length >= 2) {
      writes.push(args[args.length - 1]);
    }
    return { kind: 'mv', opts, args, writes: writes.filter((a) => !ignoreWriteTarget(a)) };
  }
  if (cmd === 'cp') {
    const { opts, args } = parseSimpleFlags(words, 1, new Set(['t', 'target-directory', 'S', 'suffix']));
    const writes = [];
    const targetDirIdx = words.findIndex((w) => w === '-t' || w === '--target-directory');
    if (targetDirIdx !== -1 && words[targetDirIdx + 1]) {
      const dir = words[targetDirIdx + 1];
      for (const src of args) writes.push(posix.join(dir, basename(src)));
    } else if (args.length >= 2) {
      writes.push(args[args.length - 1]);
    }
    return { kind: 'cp', opts, args, writes: writes.filter((a) => !ignoreWriteTarget(a)) };
  }
  if (cmd === 'ln') {
    const { opts, args } = parseSimpleFlags(words, 1, new Set(['t', 'target-directory', 'S', 'suffix']));
    const writes = args.length >= 2 ? [args[args.length - 1]] : args;
    return { kind: 'ln', opts, args: writes, writes: writes.filter((a) => !ignoreWriteTarget(a)) };
  }
  if (cmd === 'tee') {
    const { opts, args } = parseSimpleFlags(words);
    return { kind: 'tee', opts, args, writes: args.filter((a) => !ignoreWriteTarget(a)) };
  }
  if (cmd === 'sed') {
    let inPlace = false;
    let hasScriptFlag = false;
    const positionals = [];
    for (let i = 1; i < words.length; i += 1) {
      const w = words[i];
      if (w === '--') {
        positionals.push(...words.slice(i + 1));
        break;
      }
      if (w === '--in-place' || w.startsWith('--in-place=')) {
        inPlace = true;
        continue;
      }
      if (w === '-e' || w === '-f' || w === '--expression' || w === '--file') {
        hasScriptFlag = true;
        if (i + 1 < words.length) i += 1;
        continue;
      }
      if (w.startsWith('--expression=') || w.startsWith('--file=')) {
        hasScriptFlag = true;
        continue;
      }
      if (w.startsWith('-') && w.length > 1) {
        if (w.slice(1).includes('i')) inPlace = true;
        if (w.slice(1).includes('e') || w.slice(1).includes('f')) {
          hasScriptFlag = true;
          if (w.length === 2 && i + 1 < words.length) i += 1;
        }
        continue;
      }
      positionals.push(w);
    }
    const files = inPlace ? (hasScriptFlag ? positionals : positionals.slice(1)) : [];
    return files.length > 0 ? { kind: 'sed', opts: new Set(['i']), args: files, writes: files } : null;
  }
  return null;
}

/**
 * The leading `NAME=value` words of one tokenised command.
 */
function leadingAssigns(words) {
  const out = [];
  let i = words.length > 0 && basename(words[0]) === 'env' ? 1 : 0;
  while (i < words.length) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(words[i]);
    if (m === null) break;
    out.push([m[1], m[2]]);
    i += 1;
  }
  return out;
}

function stripLeadingAssigns(words) {
  let i = words.length > 0 && basename(words[0]) === 'env' ? 1 : 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i += 1;
  return words.slice(i);
}

/**
 * Normalised invocation AST `{ bin, sub, opts, rawArgs }` for one unwrapped command,
 * used by `blockedCommands` matchers alongside git/rm-specific facts.
 */
export function invocationFromFact(fact, rawArgs = []) {
  const opts = new Set();
  for (const o of fact.opts ?? []) {
    opts.add(o);
    if (o.length === 1) opts.add(`-${o}`);
  }
  for (const w of rawArgs) {
    if (w === '--') break;
    if (w.startsWith('--')) opts.add(w.split('=')[0]);
    else if (w.startsWith('-') && w.length > 1) {
      opts.add(w);
      for (const ch of w.slice(1)) {
        opts.add(`-${ch}`);
        opts.add(ch);
      }
    }
  }
  return { bin: 'git', sub: fact.sub ?? null, opts, rawArgs };
}

function parseInvocation(words, fact = null) {
  const cmdWords = stripLeadingAssigns(words);
  if (cmdWords.length === 0) return null;
  const bin = basename(cmdWords[0]);
  const rawArgs = cmdWords.slice(1);
  if (fact !== null && fact.kind === 'git') {
    return invocationFromFact(fact, rawArgs);
  }
  const opts = new Set();
  const positionals = [];
  let afterDoubleDash = false;
  for (const w of rawArgs) {
    if (!afterDoubleDash && w === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (!afterDoubleDash && w.startsWith('--')) {
      opts.add(w.split('=')[0]);
      continue;
    }
    if (!afterDoubleDash && w.startsWith('-') && w.length > 1) {
      opts.add(w);
      for (const ch of w.slice(1)) {
        opts.add(`-${ch}`);
        opts.add(ch);
      }
      continue;
    }
    positionals.push(w);
  }
  return { bin, sub: positionals[0] ?? null, opts, rawArgs };
}

/**
 * Every fact a policy can name that a command string carries, or null when it is not a
 * string.
 */
export function commandFacts(text) {
  if (typeof text !== 'string') return null;
  const tokens = tokenize(text);
  if (!tokens.ok) return { parsed: false, assigns: [], writes: [], invocations: [] };
  const facts = [];
  const invocations = [];
  const assigns = [];
  const writes = new Set(tokens.redirects);
  for (const words of tokens.commands) {
    for (const unwrapped of unwrap(words, tokens.redirects)) {
      const fact = parseGit(unwrapped) ?? parseRm(unwrapped) ?? parseDestruct(unwrapped);
      const scope = [
        ...leadingAssigns(words),
        ...(unwrapped === words ? [] : leadingAssigns(unwrapped)),
      ];
      if (fact !== null) {
        facts.push({ ...fact, assigns: scope });
        for (const target of fact.writes ?? []) writes.add(target);
      }
      const inv = parseInvocation(unwrapped, fact);
      if (inv !== null) invocations.push(inv);
      if (unwrapped !== words) assigns.push(...leadingAssigns(unwrapped));
    }
    assigns.push(...leadingAssigns(words));
  }
  for (const r of tokens.redirects) writes.add(r);
  const names = tokens.commands.flat().map((word) => basename(word));
  return { parsed: true, facts, invocations, names, assigns, writes: [...writes] };
}

/**
 * The facts with each alias subcommand resolved to what the author's git expands it to.
 */
export function applyAliases(facts, aliases) {
  return facts.flatMap((f) => {
    if (f.kind !== 'git' || !aliases.has(f.sub)) return [f];
    const value = aliases.get(f.sub);
    if (value.startsWith('!')) {
      const inner = commandFacts(value.slice(1));
      return inner !== null && inner.parsed ? inner.facts : [f];
    }
    const tokens = tokenize(value);
    if (!tokens.ok || tokens.commands.length === 0) return [f];
    const resolved = parseGit(['git', ...tokens.commands[0]]);
    return resolved !== null ? [resolved] : [f];
  });
}
