import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { repoContext } from '../src/context.mjs';
import { checkRepo } from '../src/commands/sync.mjs';
import { ensureGit, simt, tempDir } from './fixture.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));

test('two reads of the same question share one computation', async () => {
  const ctx = repoContext(repo);
  const first = await ctx.fingerprint();
  const second = await ctx.fingerprint();
  assert.equal(first, second, 'the same object, so the second caller cost nothing');
  assert.deepEqual(ctx.stats, { hits: 1, misses: 1, entries: 1 });
});

test('two calls made before the first settles still compute once', async () => {
  const ctx = repoContext(repo);
  const [a, b] = await Promise.all([ctx.fingerprint(), ctx.fingerprint()]);
  assert.equal(a, b);
  assert.equal(ctx.stats.misses, 1, 'the second call awaited the pending one rather than starting a race');
});

test('each question is cached on its own, and a fresh context asks again', async () => {
  const ctx = repoContext(repo);
  await Promise.all([ctx.fingerprint(), ctx.manifest(), ctx.rules(), ctx.digest()]);
  assert.deepEqual(ctx.stats, { hits: 0, misses: 4, entries: 4 });
  const fresh = repoContext(repo);
  await fresh.manifest();
  assert.equal(fresh.stats.misses, 1, 'the cache is per run, never per process');
});

test('checkRepo reads through the context it is given', async () => {
  // The command used to call fingerprint twice and read the manifest twice in one run.
  // The assertion is on the cache's own counts rather than the clock, because a cache
  // that is wired but never hit looks exactly like a fast machine.
  const ctx = repoContext(repo);
  await checkRepo(repo, { ctx });
  assert.ok(ctx.stats.misses >= 2, 'the command asked the context for its reads');
  assert.ok(ctx.stats.hits >= 1, 'and asked it twice for the same thing');
});

// The observation is made outside the process: a `git` first on PATH that records its
// arguments and runs the real one. Counting `spawn` calls from inside would miss every
// route that does not go through the one import the count patched, and the claim is
// about processes started.
async function recordedGit() {
  const dir = await tempDir('simt-git-record-');
  const log = join(dir, 'calls.log');
  const { stdout } = await promisify(execFile)('sh', ['-c', 'command -v git']);
  await writeFile(join(dir, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${stdout.trim()}' "$@"\n`, { mode: 0o755 });
  return {
    env: { PATH: `${dir}${delimiter}${process.env.PATH}` },
    async listings() {
      const calls = (await readFile(log, 'utf8').catch(() => '')).split('\n');
      return calls.filter((call) => call.startsWith('ls-files --cached')).length;
    },
    reset: () => writeFile(log, ''),
  };
}

/** An adopted repository with hooks installed and a lock: every site that once listed the tree on its own. */
async function adoptedWithHooks() {
  const root = await tempDir('simt-one-listing-');
  await writeFile(join(root, 'package.json'), '{"name":"x","version":"1.0.0","scripts":{"lint":"node -e 0","test":"node -e 0"}}\n');
  await ensureGit(root);
  const adopted = await simt(['init', '--yes', '--root', root]);
  assert.equal(adopted.code, 0, adopted.stderr);
  const hooked = await simt(['hooks', 'install', '--yes', '--root', root]);
  assert.equal(hooked.code, 0, hooked.stderr);
  return root;
}

test('one check lists the tracked files once, with and without --frozen', async () => {
  // Six sites fingerprinted the same repository, and the shell-out each one makes is
  // `git ls-files --cached`: six listings for one answer. The repository here has the
  // hooks installed and a lock, because the hook-state reader and the lock digest were
  // two of the sites the first threading missed.
  const root = await adoptedWithHooks();

  const git = await recordedGit();
  for (const flags of [[], ['--frozen']]) {
    await git.reset();
    const checked = await simt(['check', '--root', root, ...flags], { env: git.env });
    assert.equal(checked.code, 0, `${checked.stdout}${checked.stderr}`);
    assert.equal(await git.listings(), 1, `check ${flags.join(' ')} listed the tracked files more than once`);
  }
});

test('one doctor lists the tracked files once', async () => {
  // Doctor listed them three times: its own classification, the hook plan, and the decision
  // governance input, which fingerprinted again for signals the run already held. It now
  // reports what `check` fails on besides, and has to do so without a fourth.
  const root = await adoptedWithHooks();

  const git = await recordedGit();
  await git.reset();
  const diagnosed = await simt(['doctor', '--root', root], { env: git.env });
  assert.equal(diagnosed.code, 0, `${diagnosed.stdout}${diagnosed.stderr}`);
  assert.equal(await git.listings(), 1, 'doctor listed the tracked files more than once');
});
