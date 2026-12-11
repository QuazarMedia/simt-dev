// The environment the suite is allowed to assume about itself.
//
// Two failures in this repository's history were the same failure twice: the tool
// resolved a workspace, or found a body, only because the test happened to be run
// from inside the estate. Both passed locally and failed on a runner that had only
// this checkout. A test suite that can only pass in the author's directory is not
// evidence about the tool, and AGENTS.md says so directly.
//
// So the suite builds what it needs. `git` always carries an identity, and the
// skill bodies live in a synthetic workspace generated from the registry rather
// than copied out of sibling repositories.

import { execFile, spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { promisify } from 'node:util';
import { cp, mkdir, mkdtemp, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

import { loadRegistry } from '../src/graph/load.mjs';
import { CLI, MANIFEST_FILE } from '../src/name.mjs';
import './isolate.mjs';

/**
 * A RegExp matching literal text, with `{cli}` the command and `{manifest}` the manifest
 * filename.
 *
 * The tests assert on what this build prints, so hardcoding the command in them means
 * the same rename that touches `src/` has to touch every assertion - and an assertion
 * left behind is a test that passes for the wrong reason. Escaping happens AFTER the
 * substitution, so a call site can be written like the sentence it matches and still
 * mean it literally. `/remedy: simt ci --yes/` never matched literally; the `.` was a
 * wildcard that happened not to matter, which is the kind of thing that matters the
 * day the text after it changes.
 *
 * The two tokens exist because they are not the same name: the manifest file was renamed
 * away from the project name and the command was not, so a single token would have to
 * pick one of the two spellings and be wrong about the other.
 *
 * @param {string} text
 * @returns {RegExp}
 */
export function cmd(text) {
  const spelled = text.replaceAll('{manifest}', MANIFEST_FILE).replaceAll('{cli}', CLI);
  return new RegExp(spelled.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
}

const exec = promisify(execFile);

/**
 * git with an identity, always.
 *
 * A runner has no `user.email`, so a bare `git commit` dies with "Author identity
 * unknown" and takes the test that wanted a commit with it. Passing `-c` on the
 * command line rather than setting it in a config file means the suite cannot
 * change the developer's own git configuration, and cannot be changed by it
 * either. `commit.gpgsign` is disabled for the same reason: a developer with
 * signing configured locally must not be the only person whose tests pass.
 */
const IDENTITY = [
  '-c', 'user.email=tests@simt.invalid',
  '-c', 'user.name=simt-dev tests',
  '-c', 'commit.gpgsign=false',
  '-c', 'tag.gpgsign=false',
];

/** Run git with the identity above. Accepts the same options as execFile. */
export function git(args, options = {}) {
  return exec('git', [...IDENTITY, ...args], {
    maxBuffer: 32 << 20,
    ...options,
    // A caller may pass an env for a scenario that wants one; it still starts from the
    // scrubbed process environment rather than from whatever the developer exported.
    env: { ...process.env, ...options.env },
  });
}

/**
 * Hold an exclusive SQLite transaction from another process, then release it.
 *
 * A busy wait inside `node:sqlite` is synchronous, so a timer in the reading process
 * cannot release the lock it is waiting on. The child process has its own event loop,
 * which is what makes the wait in the parent observable.
 *
 * @param {string} file
 * @param {number} [releaseAfterMs]
 * @returns {Promise<{done: Promise<void>}>}
 */
export async function holdIndexLock(file, releaseAfterMs = 1000) {
  const script = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(process.env.SIMT_LOCK_FILE);
    db.exec('pragma journal_mode=delete');
    db.exec('begin exclusive');
    process.stdout.write('locked\\n');
    setTimeout(() => { db.close(); }, ${releaseAfterMs});
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, SIMT_LOCK_FILE: file },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`lock child exited ${code}: ${stderr}`))));
  });
  // The ready await below reports a spawn failure; this keeps the same failure from
  // also surfacing as an unhandled rejection before the caller ever sees `done`.
  done.catch(() => {});
  await new Promise((resolve, reject) => {
    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('locked')) resolve();
    });
    child.once('error', reject);
    child.once('exit', (code) => reject(new Error(`lock child exited ${code} before locking: ${stderr}`)));
  });
  return { done };
}

/**
 * The two repos a variant-bearing skill is resolved against, and the stack each
 * one signals.
 *
 * `node-web` comes from a vite config file, not from package.json, which is why
 * `react` alone is not enough to select the `web` variant. Both profiles are named
 * here rather than derived: the registry records where each body lives and how
 * many bytes it is, and says nothing about the repo that holds it. This is the
 * scenario being staged, so it is stated rather than inferred.
 */
const REPO_PROFILES = {
  // Any repo the registry names that is not listed here is staged neutral: a name
  // and a lockfile, no stack dependencies. That is enough for the commands under
  // test, because no variant-bearing skill declares a source outside the two
  // profiles below, so nothing has to be selected by signal from anywhere else.
  'repo-06': {
    profile: 'web',
    files: {
      'package.json': `${JSON.stringify(
        {
          name: 'repo-06',
          dependencies: { react: '^19.0.0', 'react-router': '^7.0.0' },
          devDependencies: { vite: '^6.0.0', typescript: '^5.6.0' },
        },
        null,
        2,
      )}\n`,
      'vite.config.ts': 'export default {};\n',
    },
  },
  'repo-07': {
    profile: 'api',
    files: {
      'package.json': `${JSON.stringify(
        {
          name: 'repo-07',
          dependencies: { hono: '^4.0.0' },
          devDependencies: { typescript: '^5.6.0', wrangler: '^3.0.0' },
        },
        null,
        2,
      )}\n`,
    },
  },
};

/**
 * Skills whose body is more than one file.
 *
 * A declared source is a size, not a layout: `measureSkill` sums the directory, so
 * a single padded `SKILL.md` satisfies the identity check for every skill. Only the
 * splits a test actually asserts on are declared here. Ten of the estate's skills
 * ship a `references/` directory that this fixture does not reproduce, and that is
 * deliberate - the fixture stages bytes that satisfy the registry, not a copy of
 * somebody else's documentation.
 */
const FILE_SPLITS = {
  'wrangler': ['SKILL.md', 'checklist.md'],
};

/** Any repo the registry names that carries no profile of its own. */
function neutralRepo(name) {
  return {
    profile: 'neutral',
    files: {
      'package.json': `${JSON.stringify({ name, dependencies: {}, devDependencies: {} }, null, 2)}\n`,
      'package-lock.json': `${JSON.stringify({ name, lockfileVersion: 3, requires: true, packages: {} }, null, 2)}\n`,
    },
  };
}

/** A plausible frontmatter block, so the body parses as the thing it claims to be. */
function head(name, summary) {
  return `---\nname: ${name}\ndescription: ${summary}\n---\n\n# ${name}\n\nBody staged by the test fixture.\n`;
}

/**
 * A body of exactly `bytes` bytes.
 *
 * Byte size is the whole of a source's identity (`locateSource` compares
 * `measureSkill` against the declared number), so a fixture body that is nearly
 * right is a fixture body that is wrong: the command under test would report
 * "exists but is not the declared body" and the test would be asserting on a
 * refusal it never asked for.
 */
function padded(prefix, bytes, label) {
  const have = Buffer.byteLength(prefix);
  if (have > bytes) {
    throw new Error(`fixture cannot stage ${label}: its head is ${have} bytes but only ${bytes} are declared`);
  }
  const line = '<!-- staged by test/fixture.mjs -->\n';
  const size = Buffer.byteLength(line);
  let out = prefix;
  let need = bytes - have;
  while (need >= size) {
    out += line;
    need -= size;
  }
  if (need > 0) out += `${'-'.repeat(need - 1)}\n`;
  return out;
}

/** Split a declared size across a file list, giving the last file the remainder. */
function stagedFiles(skill, source) {
  const split = FILE_SPLITS[skill.name] ?? ['SKILL.md'];
  const label = `${source.repo}/${source.path}`;
  const bodies = split.map((file) => head(skill.name, skill.summary ?? ''));
  // Every file but the last gets its head only; the last one absorbs the padding,
  // which keeps each file legal markdown while the directory totals the declared
  // size exactly.
  const last = bodies.length - 1;
  let used = 0;
  for (let i = 0; i < bodies.length; i += 1) {
    if (i === last) bodies[i] = padded(bodies[i], source.bytes - used, label);
    else used += Buffer.byteLength(bodies[i]);
  }
  return Object.fromEntries(split.map((file, i) => [file, bodies[i]]));
}

/**
 * Build a workspace holding every source the registry declares.
 *
 * Sources are generated from `graph/skills.graph.json` rather than hardcoded, so a
 * source added to the registry is staged here without a second edit, and a declared
 * size that changes cannot silently leave the fixture staging the old one.
 *
 * @returns {Promise<{root: string, repos: Record<string, {profile: string}>}>}
 */
export async function skillWorkspace() {
  const root = await mkdtemp(join(tmpdir(), 'simt-workspace-'));
  const { registry } = await loadRegistry();

  for (const name of new Set(registry.skills.flatMap((s) => (s.sources ?? []).map((src) => src.repo)))) {
    const spec = REPO_PROFILES[name] ?? neutralRepo(name);
    const dir = join(root, name);
    for (const [file, body] of Object.entries(spec.files)) {
      const path = join(dir, file);
      await mkdir(join(path, '..'), { recursive: true });
      await writeFile(path, body);
    }
    await git(['init', '-q'], { cwd: dir });
  }

  for (const skill of registry.skills) {
    for (const source of skill.sources ?? []) {
      if (typeof source.bytes !== 'number') continue;
      const dir = join(root, source.repo, source.path);
      await mkdir(dir, { recursive: true });
      for (const [file, body] of Object.entries(stagedFiles(skill, source))) {
        await writeFile(join(dir, file), body);
      }
    }
  }

  const repos = Object.fromEntries(
    [...new Set(registry.skills.flatMap((s) => (s.sources ?? []).map((src) => src.repo)))].map((name) => [
      name,
      { profile: (REPO_PROFILES[name] ?? neutralRepo(name)).profile },
    ]),
  );
  return { root, repos };
}

/**
 * The env that points the tool at a staged workspace.
 *
 * `--workspace` outranks this, and `'off'` disables it, so a test that needs no
 * workspace says so explicitly rather than inheriting whatever the developer has.
 */
export function workspaceEnv(root) {
  return { SIMT_DEV_WORKSPACE: root };
}


/** Whether `root` is inside a git work tree. A source archive is not. */
export async function gitAvailable(root) {
  try {
    await git(['-C', root, 'rev-parse', '--git-dir']);
    return true;
  } catch {
    return false;
  }
}

/**
 * Give a tree that arrived without history a repository of its own.
 *
 * A source archive has no `.git`, and the tool refuses to answer outside a repository, so
 * the tests that ask it about this tree used to fail from a tarball while passing in the
 * checkout. Nothing about their assertions changes: these commands answer about one tree,
 * and this makes that tree a repository without inventing history.
 */
export async function ensureGit(root) {
  if (existsSync(join(root, '.git'))) return false;
  await git(['init', '-q', root]);
  // A copy can carry state this tool wrote (`.simt/`), and `git add -A` would commit it,
  // changing what every later test sees in `git ls-files`. The tree is what arrived, not
  // what a previous test left in it.
  await writeFile(
    join(root, '.git', 'info', 'exclude'),
    GENERATED_DIRS.map((name) => `${name}/`).join('\n') + '\n',
  );
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'tree under test']);
  return true;
}

const GENERATED_DIRS = ['.git', 'node_modules', 'dist', '.simt'];

/** The tracked file list, or a walk of the tree when there is no repository to ask. */
export async function trackedFiles(root) {
  if (await gitAvailable(root)) {
    const { stdout } = await git(['-C', root, 'ls-files']);
    return stdout.split('\n').filter(Boolean);
  }
  const out = [];
  const walk = async (dir) => {
    for (const entry of await readdir(join(root, dir), { withFileTypes: true })) {
      if (GENERATED_DIRS.includes(entry.name)) continue;
      const rel = dir === '' ? entry.name : `${dir}/${entry.name}`;
      if (entry.isDirectory()) await walk(rel);
      else out.push(rel);
    }
  };
  await walk('');
  return out.sort();
}


/** Copy a tree, leaving generated state and history behind. */
export async function copyTree(from, to) {
  await cp(from, to, {
    recursive: true,
    // The filter is on the path INSIDE the tree, not the absolute source path. A
    // checkout under `.simt/local/worktrees` otherwise matched the `.simt` segment in
    // its own parent and copied nothing, which is the relocated-checkout failure this
    // slice exists to make impossible.
    filter: (src) => {
      const rel = relative(from, src).split(sep).join('/');
      return rel === '' || !/(^|\/)(node_modules|dist|\.sea-cache|\.git|\.simt)(\/|$)/.test(rel);
    },
  });
}


/**
 * Run a command body and collect what it writes, instead of letting it print.
 *
 * Seven test files carried their own copy of this. One copy meant four places could disagree
 * about whether stderr was captured, and the copies drifted independently (Q92).
 */
export async function capture(run) {
  const chunks = [];
  const errors = [];
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  process.stdout.write = (chunk) => {
    chunks.push(String(chunk));
    return true;
  };
  process.stderr.write = (chunk) => {
    errors.push(String(chunk));
    return true;
  };
  try {
    const code = await run();
    return { code, stdout: chunks.join(''), stderr: errors.join('') };
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
  }
}


/**
 * A temporary directory for one test, named for the area it belongs to.
 *
 * Twenty-odd files carried their own copy of this. The copies were the same three lines with
 * a different prefix, which is precisely the case where a shared export costs nothing and
 * the next copy is the one that forgets the prefix (Q92). Cleanup stays with the caller: a
 * file that keeps a registry of its directories must go on registering them.
 */
/**
 * The CLI under test, as a path. Files that run it used to name the file themselves, in
 * twenty-nine declarations a move of `bin/` would each have had to find.
 */
export const BIN = new URL('../bin/simt.mjs', import.meta.url).pathname;

/**
 * Run the CLI the way a user does: a child process, not an import.
 *
 * Twenty-nine test files carried the same try/exec/catch envelope around it, each with its own
 * maxBuffer and env defaults. The envelope is the duplication; the shape each file returns
 * (`stdout`/`stderr`, or one concatenated `out`) stays in that file, because that is its
 * contract with its own assertions (Q92).
 */
export async function simt(args, { env = {}, cwd, maxBuffer = 16 << 20, timeout, bin = BIN } = {}) {
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [bin, ...args], {
      maxBuffer, cwd, timeout,
      env: { ...process.env, ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

/**
 * The median wall time of `fn` over five warm runs, in milliseconds.
 *
 * A ceiling asserted on one cold call measures the JIT and the neighbouring process as much
 * as the code: one garbage collection, or a gate running beside other work, fails it. A
 * warm-up call and the median of five keep a real regression visible - the median moves
 * with it - while no single slow sample decides the verdict (ADR-255).
 */
export async function medianMs(fn, samples = 5) {
  await fn();
  const times = [];
  for (let i = 0; i < samples; i += 1) {
    const start = performance.now();
    await fn();
    times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b)[Math.floor(samples / 2)];
}

const TEMP_DIRS = [];

// One cleanup owner, at process exit. A directory made by `tempDir` is removed whether the
// test passed, failed or threw; a file that also makes one by hand registers it with
// `keepTemp`. Before this, every file kept its own array and its own `after` hook, so a new
// test that forgot the array leaked a directory and nothing said so.
process.once('exit', () => {
  // Retried: `rm -rf` of a tree a git command has just written to fails ENOTEMPTY while the
  // last of it lands, and that is a flake in the cleanup, not in the test it reports against.
  for (const dir of TEMP_DIRS) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

export function keepTemp(...paths) {
  TEMP_DIRS.push(...paths);
}

export async function tempDir(prefix = 'simt-') {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

/**
 * A private repository with the index the brief cases read.
 *
 * The MCP brief tools are read-only, so they open an index that already exists rather
 * than build one. A checkout-level index is written by other test files while these run,
 * and an INDEX_BUSY from that overlap is the suite's scheduling, not the answer under
 * test. One tracked path is all the SKILLS section and the parity cases need.
 */
export async function briefIndexFixture() {
  const root = await tempDir('simt-brief-index-');
  await mkdir(join(root, 'skills', 'simt-commands'), { recursive: true });
  await writeFile(join(root, 'skills', 'simt-commands', 'SKILL.md'), '# commands\n');
  await ensureGit(root);
  const { code, stderr } = await simt(['index', '--root', root]);
  if (code !== 0) throw new Error(`could not index the brief fixture: ${stderr}`);
  return root;
}

/** The bundled model's [CLS] and [SEP] ids; every sequence is wrapped in them. */
export const CLS_ID = 101;
export const SEP_ID = 102;

/**
 * The ids a tokenizer call actually used. `tokenize` pads to the model's max length, and
 * an id assertion wants the attention-mask prefix, not the padding.
 */
export function usedIds({ input_ids, attention_mask }) {
  let used = 0;
  for (const bit of attention_mask) used += bit;
  return Array.from(input_ids.slice(0, used));
}
