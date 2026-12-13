// The one git runner .
//
// Thirty modules imported `child_process` and grew their own `git()`: some threw, some
// returned null, some trimmed, some split on NUL, and each of them decided for itself
// whether `core.quotePath` was the caller's problem. The copies disagreed in ways that
// only showed up on a path with a non-ASCII byte in it.
//
// Three verbs, and the difference between them is the return type, not the flags:
// `git` answers the raw stdout, `gitText` answers it trimmed or null, and `gitPaths`
// answers NUL-separated paths. `allowFailure` is explicit because "this repository is not
// a git repository" is sometimes an answer and sometimes an error, and only the caller
// knows which.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';

/** How much stdout one git call may buffer before the call is refused. */
const GIT_MAX_BUFFER = 32 << 20;

/** A failed git call, carrying the arguments and git's own stderr.
 *  `stdout` is kept too: a call that fails part-way (a `diff` in a tree with no HEAD)
 *  can still have printed, and a caller that salvages the partial output must not lose
 *  it to the wrap. */
export class GitError extends Error {
  constructor(args, cause) {
    const stderr = String(cause?.stderr ?? '').trim();
    super(`git ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`);
    this.name = 'GitError';
    this.args = args;
    this.stderr = stderr;
    this.stdout = cause?.stdout;
    this.code = cause?.code;
  }
}

/**
 * Run git in `root` and answer stdout.
 *
 * `core.quotePath=false` is set on every call so a path with a non-ASCII byte comes back
 * as itself; the copies that relied on a caller remembering `-z` did not.
 *
 * @param {string} root
 * @param {string[]} args
 * @param {{allowFailure?: boolean, maxBuffer?: number, input?: string, env?: NodeJS.ProcessEnv}} [options]
 * @returns {Promise<string|null>} stdout, or null when `allowFailure` and the call failed
 */
export function git(
  root,
  args,
  { allowFailure = false, maxBuffer = GIT_MAX_BUFFER, input, env = process.env } = {},
) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      ['-c', 'core.quotePath=false', ...args],
      { cwd: root, encoding: 'utf8', maxBuffer, env },
      (error, stdout, stderr) => {
        if (error) {
          if (allowFailure) resolve(null);
          else reject(new GitError(args, Object.assign(error, { stderr, stdout })));
          return;
        }
        resolve(stdout);
      },
    );
    // `execFile` has no `input` option and leaves stdin a pipe: a child like `hash-object
    // --stdin` waits for an EOF that never comes, so the call hangs rather than fails.
    if (input !== undefined) child.stdin.end(input);
  });
}

/** stdout trimmed, or null when `allowFailure` and the call failed. */
export async function gitText(root, args, options = {}) {
  const stdout = await git(root, args, options);
  return stdout === null ? null : stdout.trim();
}

/** NUL-separated stdout split into paths. `-z` is added here, so a caller cannot forget it. */
export async function gitPaths(root, args, options = {}) {
  const separator = args.indexOf('--');
  const end = separator < 0 ? args.length : separator;
  const stdout = await git(root, [...args.slice(0, end), '-z', ...args.slice(end)], options);
  if (stdout === null) return null;
  return stdout.split('\0').filter(Boolean);
}

/**
 * Whether `root` is inside a git work tree, and when git cannot say, why.
 *
 * A caller that treats every git failure as "no repository" reports a green result for a
 * tree it never read, so the three answers are kept apart: `repository`, `absent` (git ran
 * and said there is no work tree here, the only answer a caller may treat as a fact about
 * the directory) and `unreadable` (git could not be asked). `LC_ALL=C` makes git's refusal
 * the English sentence the pattern below matches, whatever locale the reader runs in.
 *
 * ENOENT is ambiguous in Node: a missing executable and a missing working directory fail
 * with the same `spawn git ENOENT`, so the directory is looked at before git is blamed.
 *
 * @param {string} root
 * @returns {Promise<{state: 'repository'|'absent'}|{state: 'unreadable', kind: 'git-not-found'|'root-missing'|'failed', message: string}>}
 */
export async function probeRepository(root) {
  try {
    const stdout = await git(root, ['rev-parse', '--is-inside-work-tree'], {
      env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' },
    });
    return { state: stdout.trim() === 'true' ? 'repository' : 'absent' };
  } catch (error) {
    if (error.code === 'ENOENT') {
      return existsSync(root)
        ? { state: 'unreadable', kind: 'git-not-found', message: 'git is not installed or not on PATH' }
        : { state: 'unreadable', kind: 'root-missing', message: `${root} does not exist` };
    }
    if (/not a git repository/iu.test(error.stderr ?? '')) return { state: 'absent' };
    return { state: 'unreadable', kind: 'failed', message: gitErrorLine(error) };
  }
}

/** The line of a failed call a reader acts on: git's last stderr line, without its `fatal:`. */
export function gitErrorLine(error) {
  const lines = String(error?.stderr ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'its output is larger than the read buffer';
  const last = lines.at(-1) ?? error?.message ?? 'git failed';
  return last.replace(/^(?:fatal|error):\s*/u, '');
}
