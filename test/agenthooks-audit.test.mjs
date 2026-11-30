// A09: `applies()` trusted `parsed === true` and never fell back to the regex, so a
// command that tokenised but produced no git fact - a wrapper such as `busybox git push`
// or `docker run alpine git push` - matched no policy at all. The push row's regex
// already denied the parse-failure path; this is the same evidence, one branch over.
//
// A new file because test/agenthooks.test.mjs is 982 lines, and the lane that follows
// A09 appends here rather than pushing that file over the hard ceiling.

import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { decide, factsFor } from '../src/agenthooks/decide.mjs';
import { commandFacts } from '../src/agenthooks/shell.mjs';
import { keepTemp } from './fixture.mjs';

/** Facts as the normaliser leaves a command that parsed but carried no git fact. */
const parsedWithoutGit = (command) => ({
  command,
  shell: commandFacts(command),
  writes: [],
});

test('a parsed command with no git fact still meets the push regex (A09)', () => {
  for (const command of ['busybox git push origin main', 'docker run alpine git push']) {
    const decision = decide({ facts: parsedWithoutGit(command), env: {} });
    assert.equal(decision.decision, 'deny', `${command} was allowed`);
    assert.ok(decision.blocked.includes('push'), `${command} did not match the push row`);
  }
});

test('the fallback does not deny a command the regex does not name (A09)', () => {
  const decision = decide({ facts: parsedWithoutGit('busybox ls -la'), env: {} });
  assert.equal(decision.decision, 'allow');
});

/** A normalised git fact, as `parseGit` leaves one. */
const gitFact = (over = {}) => ({
  kind: 'git',
  sub: 'pull',
  opts: new Set(['r']),
  refspecs: [],
  globals: { c: [] },
  ...over,
});

const parsedGit = (command, facts) => ({ command, shell: { parsed: true, facts }, writes: [] });

test('git pull -r is treated as the rewrite it is (A10)', () => {
  const denied = decide({ facts: parsedGit('git pull -r origin main', [gitFact()]), env: {} });
  assert.equal(denied.decision, 'deny');
  assert.ok(denied.blocked.includes('rewrite'), 'the short rebase flag was not read');

  const allowed = decide({ facts: parsedGit('git pull origin main', [gitFact({ opts: new Set() })]), env: {} });
  assert.equal(allowed.decision, 'allow', 'a plain pull is not a rewrite');
});

/** Facts as an unbalanced quote leaves them: no parse, so only the text is evidence. */
const unparsed = (command) => ({ command, shell: { parsed: false, facts: [] }, writes: [] });

test('an unparseable command that names the hooks path is denied (A23)', () => {
  for (const command of ['git config core.hooksPath /dev/null "unclosed', 'rm -rf .simt/hooks "unclosed']) {
    const decision = decide({ facts: unparsed(command), env: {} });
    assert.equal(decision.decision, 'deny', `${command} was allowed`);
    assert.ok(decision.blocked.includes('hooks-disable'), `${command} did not match the hooks row`);
  }

  // The fallback is this row's text, not a general pattern match.
  assert.equal(decide({ facts: unparsed('echo "unclosed'), env: {} }).decision, 'allow');
});

test('a timed-out alias lookup still denies the push it read (A24)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'simt-alias-'));
  keepTemp(dir);
  const bin = join(dir, 'bin');
  await mkdir(bin, { recursive: true });
  const stub = join(bin, 'git');
  // Print the alias, then exceed the one-second lookup ceiling: the partial answer is what
  // a killed `git config` leaves behind, and it is enough to read `git p` as a push.
  await writeFile(stub, '#!/bin/sh\nprintf "alias.p push\\n"\nsleep 5\n');
  await chmod(stub, 0o755);

  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous}`;
  try {
    const facts = await factsFor(dir, { command: 'git p' });
    const decision = decide({ facts, env: {} });
    assert.equal(decision.decision, 'deny', 'a timed-out lookup allowed the push');
    assert.ok(decision.blocked.includes('push'));

    const status = decide({ facts: await factsFor(dir, { command: 'git status' }), env: {} });
    assert.equal(status.decision, 'allow', 'the fallback denied an ordinary command');
  } finally {
    process.env.PATH = previous;
  }
});

test('a parseable git config core.hooksPath stays denied (A23)', () => {
  const facts = parsedGit('git config core.hooksPath /dev/null', [
    gitFact({ sub: 'config', opts: new Set(), refspecs: ['core.hooksPath', '/dev/null'] }),
  ]);
  const decision = decide({ facts, env: {} });
  assert.equal(decision.decision, 'deny');
  assert.ok(decision.blocked.includes('hooks-disable'));
});

test('GH03: shell parser handles comments, quoted parens, global flags, and wrappers', () => {
  const allowed = [
    "git status # don't push",
    '(echo ")" && git status)',
    'ls .simt/hooks',
    'echo "hello > AGENTS.md"',
  ];
  for (const command of allowed) {
    const decision = decide({ facts: parsedWithoutGit(command), env: {} });
    assert.equal(decision.decision, 'allow', `${command} was unexpectedly denied: ${decision.messages.join('; ')}`);
  }

  const deniedPush = [
    '(echo ")" && git push)',
    'git --work-tree /tmp push',
    'git --namespace ns push',
    'git --super-prefix sub/ push',
    'git --exec-path /tmp push',
    'env -- git push',
    'timeout 10 git push',
    'nohup git push',
    'stdbuf -oL git push',
    'caffeinate -i git push',
    'setsid git push',
  ];
  for (const command of deniedPush) {
    const decision = decide({ facts: parsedWithoutGit(command), env: {} });
    assert.equal(decision.decision, 'deny', `${command} was allowed`);
    assert.ok(decision.blocked.includes('push'), `${command} did not match push`);
  }
});

test('GH03: hooks-disable closes config env, attached -c, and non-rm destruction bypasses', () => {
  const bypasses = [
    'git -cCore.hooksPath=/dev/null commit -m x',
    'git --config-env core.hooksPath=HOOKS commit -m x',
    "GIT_CONFIG_PARAMETERS=\"'core.hooksPath=/dev/null'\" git commit -m x",
    'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
    'mv .simt/hooks /tmp/backup',
    'chmod -x .simt/hooks/pre-commit',
    'truncate -s 0 .simt/hooks/pre-commit',
    'unlink .simt/hooks/pre-commit',
    'echo bad > .simt/hooks/pre-commit',
  ];
  for (const command of bypasses) {
    const decision = decide({ facts: parsedWithoutGit(command), env: {} });
    assert.equal(decision.decision, 'deny', `${command} was allowed`);
    assert.ok(decision.blocked.includes('hooks-disable'), `${command} did not match hooks-disable: ${decision.blocked}`);
  }
});

test('GH03: shell write and redirection targets enforce generated and lease policies', async () => {
  const { writeLeases } = await import('../src/lease.mjs');
  const root = await mkdtemp(join(tmpdir(), 'simt-gh03-writes-'));
  keepTemp(root);
  await writeFile(join(root, 'AGENTS.md'), '# Header\n<!-- simt:begin -->\n<!-- simt:end -->\n');
  await writeFile(join(root, 'leased.mjs'), 'export const x = 1;\n');
  await writeLeases(root, [
    {
      resource: { kind: 'path', id: 'leased.mjs' },
      holder: { session: 'owner', harness: null },
      fence: 1,
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    },
  ]);

  for (const cmd of [
    'echo x >> AGENTS.md',
    'echo x | tee AGENTS.md',
    "sed -i 's/Header/Changed/' AGENTS.md",
    'cp other.txt AGENTS.md',
    'mv other.txt AGENTS.md',
  ]) {
    const facts = await factsFor(root, { command: cmd });
    const decision = decide({ facts, env: { SIMT_SESSION: 'owner' } });
    assert.equal(decision.decision, 'deny', `${cmd} was allowed`);
    assert.ok(decision.blocked.includes('generated'), `${cmd} did not match generated`);
  }

  const leaseHit = decide({
    facts: await factsFor(root, { command: "sed -i 's/1/2/' leased.mjs" }),
    env: { SIMT_SESSION: 'other' },
  });
  assert.equal(leaseHit.decision, 'deny');
  assert.ok(leaseHit.blocked.includes('lease'));

  const ok = decide({
    facts: await factsFor(root, { command: 'echo ok > notes.txt && echo ok > /dev/null' }),
    env: { SIMT_SESSION: 'other' },
  });
  assert.equal(ok.decision, 'allow');
});
