// `simt finetune env` — provision a repo-local trainer environment from the pins
// @simt-dev/embed ships.
//
// The boundary this module holds (ADR-296, amended by ADR-297): the package installs
// none of the training dependencies (ADR-012), so the environment is provisioned per
// repository, inside that repository's own gitignored local state - no two repositories
// share one. What this module owns is the contract around provisioning: the pins file
// is data the package ships and is never edited here (the content-is-data rule ADR-013
// states for ecosystems), the environment lands where the repository's gitignore can
// cover it, and a pin that fails to install is reported by name. A failed pin papered
// over with a different pin is how a bundle ends up trained on an environment the
// contract never named, so the remedy here never offers a substitute.
//
// Provisioning runs in two steps because they fail differently: the venv step needs an
// interpreter the reader can name (--python), while the pip step needs the pins to
// install on that interpreter - the second failure is a blocker to report, not an
// argument to fix.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CLI, STATE_DIR } from '../name.mjs';

/** Where the trainer environment lands when the caller names nothing: the repository's
 *  own local state, gitignored, one environment per repository (ADR-296). */
export const DEFAULT_ENV_DIR = join(STATE_DIR, 'local', 'finetune-env');

/** The directory the environment lives under, and the .gitignore entries that mean it
 *  is already covered. Matching is on the exact line rather than a substring, because
 *  a comment mentioning `.simt/local` means nothing and a `/​.simt/` entry means the
 *  whole state directory is ignored - which covers the environment too. */
const LOCAL_STATE_DIR = join(STATE_DIR, 'local');
const LOCAL_STATE_ENTRIES = [
  '.simt/local/',
  '.simt/local',
  '/.simt/local/',
  '/.simt/local',
  '.simt/',
  '.simt',
  '/.simt/',
  '/.simt',
];

/**
 * The pins file @simt-dev/embed ships: requirements.txt beside train.py, found by the
 * same bare-specifier resolution the trainer default uses (ADR-297).
 *
 * @returns {string|null} null when the package is not installed beside simt-dev
 */
export function defaultRequirementsPath() {
  let entry;
  try {
    entry = import.meta.resolve('@simt-dev/embed');
  } catch {
    return null;
  }
  return fileURLToPath(new URL('../train/requirements.txt', entry));
}

/**
 * The .gitignore bytes with the local-state entry appended, or null when an entry
 * already covers it. One owner for the edit's shape, mirroring gitignoreWithIdentity:
 * a broader entry that already ignores `.simt/` counts as covered - the environment
 * must not be committable, and one entry that achieves that is enough. Appending a
 * duplicate of an entry already present is how a file ends up listed twice.
 *
 * @param {string} text the current bytes, '' when the file is absent
 * @returns {string|null}
 */
export function gitignoreWithLocalState(text) {
  const lines = text.split('\n').map((line) => line.trim());
  if (LOCAL_STATE_ENTRIES.some((entry) => lines.includes(entry))) return null;
  const body =
    '# Fine-tune trainer environment, written by `simt finetune env`. Local state, not\n' +
    '# a file to share: it carries a multi-gigabyte Python environment per repository.\n' +
    `${LOCAL_STATE_DIR}/\n`;
  // Empty text gets the block with no leading blank line; appended text keeps a
  // blank line between the existing entries and the new block.
  if (text === '') return body;
  return text.endsWith('\n') ? `${text}\n${body}` : `${text}\n\n${body}`;
}

/**
 * Add the local-state directory to .gitignore when no entry covers it.
 *
 * `simt init` gitignores only the identity file, so a repository that never ran a
 * fine-tune before has nothing covering `.simt/local/` - and the environment this
 * command writes is multi-gigabyte. Without the entry, the first `git add -A` after
 * provisioning commits it.
 *
 * @param {string} root
 * @returns {Promise<boolean>} whether the file was changed
 */
export async function ensureLocalIgnored(root) {
  const path = join(root, '.gitignore');
  let text;
  try {
    text = await readFile(path, 'utf8');
  } catch {
    text = '';
  }
  const next = gitignoreWithLocalState(text);
  if (next === null) return false;
  await writeFile(path, next);
  return true;
}

/** How much of a child's output the failure parser keeps: pip's last lines are the
 *  ones that name the package, and a long install log must not crowd them out. */
const TAIL_BYTES = 64 * 1024;

/**
 * Spawn a child, forward its output to this process's streams, and keep the last
 * TAIL_BYTES of what it said.
 *
 * The tail exists because a child's failure lines are the only record of which pin
 * broke: stdio inherit would show them to the reader and leave nothing here to parse,
 * and the blocker this command reports has to name the package.
 *
 * The child's stdout goes to stderr under `--json`: the result document is the only
 * thing stdout may carry in that mode, and a pip progress line mixed into it makes
 * the document unparseable. The tail is kept either way - the parser reads the
 * string, not the stream.
 *
 * @param {string} bin
 * @param {string[]} argv
 * @param {boolean} json whether the caller will emit a JSON document on stdout
 * @returns {Promise<{code?: number, error?: Error, tail: string}>}
 */
function spawnTee(bin, argv, json) {
  return new Promise((done) => {
    const child = spawn(bin, argv);
    const out = json ? process.stderr : process.stdout;
    let tail = '';
    const remember = (chunk) => {
      tail = (tail + chunk).slice(-TAIL_BYTES);
    };
    child.stdout.on('data', (chunk) => {
      out.write(chunk);
      remember(chunk);
    });
    child.stderr.on('data', (chunk) => {
      process.stderr.write(chunk);
      remember(chunk);
    });
    child.on('error', (error) => done({ error, tail }));
    child.on('close', (code) => done({ code, tail }));
  });
}

/** The pip failure shapes the blocker parser knows, each with the pin as capture 1.
 *  A shape not here still fails the run - the parser only enriches the message, it
 *  never decides success. */
const PIP_FAILURE_PATTERNS = [
  /Could not find a version that satisfies the requirement (\S+)/,
  /No matching distribution found for (\S+)/,
  /Failed to build (\S+)/,
];

/** The package pip named, or null when the tail holds no known failure shape.
 *  pip names the pin, not just the package ("foo==99.0"); the package is the part of
 *  the pin that is a name. */
function failedPackageFrom(tail) {
  for (const pattern of PIP_FAILURE_PATTERNS) {
    const match = tail.match(pattern);
    if (match === null) continue;
    const name = match[1].match(/^[A-Za-z0-9._-]+/);
    if (name !== null) return name[0];
  }
  return null;
}

/**
 * Resolve the pins, ensure the ignore entry, provision the environment.
 *
 * The dry run validates the same inputs an applied run would - a missing pins file or
 * interpreter is refused in both modes, so the plan it prints is the plan that runs.
 *
 * @param {{root: string, requirements?: string, python?: string, apply?: boolean, json?: boolean}} options
 *   `json` routes the child's stdout to stderr: under `--json` the result document is
 *   the only thing stdout may carry, and pip's progress lines would break it.
 * @returns {Promise<object>} `{ok: true, ...}` on success, or
 *   `{ok: false, kind: 'usage'|'run', error, remedy}` - `usage` for pins or an
 *   interpreter the reader must fix, `run` for a provision step that started and
 *   failed. The environment is kept on a pip failure: pip is resumable, so a re-run
 *   after the blocker is fixed installs only what is missing.
 */
export async function runFinetuneEnv({ root, requirements, python = 'python3', apply = false, json = false }) {
  const pins = requirements ? resolve(String(requirements)) : defaultRequirementsPath();
  // No installed adapter means no pins to default to (ADR-297): the two acts a reader
  // can take are named, because the command can neither install nor invent a pin.
  if (pins === null) {
    return {
      ok: false,
      kind: 'usage',
      error: 'no default requirements: @simt-dev/embed is not installed beside simt-dev',
      remedy: `install @simt-dev/embed beside simt-dev - it ships the pins - or pass: ${CLI} finetune env --requirements <path>`,
    };
  }
  // A pins file that does not exist is a bad argument, not a failure: the default
  // resolves through the installed package, so a miss means the install is wrong or
  // the reader named a bad --requirements, and naming one is the remedy.
  if (!existsSync(pins)) {
    return {
      ok: false,
      kind: 'usage',
      error: `requirements file not found at ${pins}`,
      remedy: `point at the pins the package ships with: ${CLI} finetune env --requirements <path>`,
    };
  }

  const env = join(root, DEFAULT_ENV_DIR);
  const envPython = join(env, 'bin', 'python');
  const pythonBin = String(python);

  if (!apply) {
    return {
      ok: true,
      root,
      envDir: env,
      requirements: pins,
      provisionedWith: pythonBin,
      envPython,
      gitignoreUpdated: false,
      written: false,
      dryRun: true,
    };
  }

  const gitignoreUpdated = await ensureLocalIgnored(root);

  // venv first: the environment's own interpreter is what pip runs from, and a venv
  // that could not be created has nothing to resume.
  const venv = await spawnTee(pythonBin, ['-m', 'venv', env], json);
  if (venv.error) {
    // An interpreter that cannot be started is a bad argument: the reader passes
    // --python, and the remedy is the flag that fixes it.
    return {
      ok: false,
      kind: 'usage',
      error: `cannot start ${pythonBin}: ${venv.error.message}`,
      remedy: `pass a Python interpreter that exists: ${CLI} finetune env --python <path>`,
    };
  }
  if (venv.code !== 0) {
    return {
      ok: false,
      kind: 'run',
      error: `venv creation failed (exit code ${venv.code}); the environment at ${env} was not created`,
      remedy: `check that ${pythonBin} is a Python interpreter (${CLI} finetune env --python <path>), then re-run: ${CLI} finetune env --yes`,
    };
  }

  const install = await spawnTee(envPython, ['-m', 'pip', 'install', '-r', pins], json);
  if (install.error) {
    return {
      ok: false,
      kind: 'run',
      error: `cannot start ${envPython}: ${install.error.message}`,
      remedy: `the environment at ${env} has no usable interpreter; remove it and re-run: ${CLI} finetune env --yes`,
    };
  }
  if (install.code !== 0) {
    const failed = failedPackageFrom(install.tail);
    return {
      ok: false,
      kind: 'run',
      error: failed === null
        ? `pip install failed (exit code ${install.code}); the pins did not all install`
        : `pip install failed (exit code ${install.code}): the pinned dependency ${failed} did not install`,
      // The pins are the contract: a failed pin is reported, never substituted. The
      // environment stays because pip is resumable - a re-run after the blocker is
      // fixed installs only what is missing.
      remedy: `${failed === null ? '' : `the blocker is ${failed}: `}the pins are the contract and no substitute pin is ever tried. The environment at ${env} is kept, so pip can resume: fix the blocker, then re-run: ${CLI} finetune env --yes`,
    };
  }

  return {
    ok: true,
    root,
    envDir: env,
    requirements: pins,
    provisionedWith: pythonBin,
    envPython,
    gitignoreUpdated,
    written: true,
    dryRun: false,
  };
}