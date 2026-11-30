// Agent-time hooks (plan 0003 R15): one policy table, six dialects, and the same
// decision whichever harness asks.
//
// Every harness case feeds the payload that harness documents, because the whole
// difficulty of this surface is that the six vendors agree on nothing - not the config
// path, not the event name, not the field the command arrives in, not the field a
// denial comes back in. A fixture written from our own idea of the shape would pass here
// and fail on the first real tool call.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { access, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { decide, factsFor, overrides } from '../src/agenthooks/decide.mjs';
import { writeLeases } from '../src/lease.mjs';
import { adapter, adapters, hookCommand, hookPath, hookRows } from '../src/agenthooks/render.mjs';
import { AGENT_HOOK_SHIM } from '../src/agenthooks/shim.mjs';
import { EVENTS, POLICY_IDS } from '../src/agenthooks/policy.mjs';

import { HOOK, REGION_HASH, REGION_HTML, ROOT, cli, git, installedShim, repo, shell, write } from './agenthooks-fixture.mjs';
test('every harness blocks a push, in its own dialect and with its own exit code', async () => {
  const root = await repo();
  const expected = {
    claude: (json) => json.hookSpecificOutput.permissionDecision === 'deny',
    codex: (json) => json.hookSpecificOutput.permissionDecision === 'deny',
    cursor: (json) => json.permission === 'deny',
    antigravity: (json) => json.decision === 'deny',
    gemini: (json) => json.decision === 'deny',
    opencode: (json) => typeof json.reason === 'string' && json.reason.length > 0,
    qoder: (json) => json.hookSpecificOutput.permissionDecision === 'deny',
    pi: (json) => json.block === true && typeof json.reason === 'string' && json.reason.length > 0,
    vibe: (json) => json.decision === 'deny' && typeof json.reason === 'string' && json.reason.length > 0,
  };
  for (const row of adapters()) {
    const result = HOOK(row.id, shell[row.id]('git push origin main', root));
    assert.equal(result.code, row.denyExit, `${row.id} exited ${result.code}, expected ${row.denyExit}`);
    const json = JSON.parse(result.stdout);
    assert.ok(expected[row.id](json), `${row.id} answered ${result.stdout}`);
    assert.match(result.text, /ADR-001/, `${row.id} blocked without naming the ruling`);
    assert.match(result.text, new RegExp(`override: SIMT_ALLOW=push`), `${row.id} did not name its override`);
  }
});

test('a policy decision lands in the event log for the live wall', async () => {
  const root = await repo();
  const result = HOOK('claude', shell.claude('git push origin main', root));
  assert.equal(result.code, 2);
  const lines = (await readFile(join(root, '.simt', 'local', 'events.jsonl'), 'utf8')).trim().split('\n');
  const event = JSON.parse(lines.at(-1));
  assert.equal(event.kind, 'policy.decided');
  assert.equal(event.harness, 'claude');
  assert.equal(event.data.decision, 'deny');
  assert.deepEqual(event.data.blocked, ['push']);
});

test('a rewrite blocks too, and the message is the record that governs it', async () => {
  const root = await repo();
  for (const row of adapters()) {
    const result = HOOK(row.id, shell[row.id]('git commit --amend -m x', root));
    assert.equal(result.code, row.denyExit, `${row.id} let an amend through`);
    assert.match(result.text, /ADR-017/, `${row.id} blocked without naming the record`);
  }
});

test('an ordinary command is not a decision, so nothing is printed', async () => {
  const root = await repo();
  for (const row of adapters()) {
    const result = HOOK(row.id, shell[row.id]('ls -la', root));
    assert.equal(result.code, 0, `${row.id} exited ${result.code} on an ordinary command`);
    if (row.id === 'cursor') {
      // Cursor's install sets failClosed: silence on stdout is a block, so its allow
      // is the explicit document the deny template is paired with, not an empty line.
      const json = JSON.parse(result.stdout);
      assert.equal(json.permission, 'allow', `cursor answered ${result.stdout}`);
      continue;
    }
    assert.equal(result.stdout, '', `${row.id} printed a decision for a command no policy names`);
  }
});

test('every policy that matches is reported, so lifting one does not carry another', async () => {
  const root = await repo();
  // `git push --force` is both a push and a rewrite. Lifting `push` must leave the
  // rewrite rule standing, or one override would silently cover two rules.
  const result = HOOK('claude', shell.claude('git push --force', root), { env: { SIMT_ALLOW: 'push' } });
  assert.equal(result.code, 2);
  assert.match(result.text, /ADR-017/);
  const json = JSON.parse(result.stdout);
  assert.equal(json.hookSpecificOutput.permissionDecision, 'deny');
});

test('the override lifts exactly the policy it names, and says so', async () => {
  const root = await repo();
  const lifted = HOOK('claude', shell.claude('git push origin main', root), { env: { SIMT_ALLOW: 'push' } });
  assert.equal(lifted.code, 0);
  assert.match(lifted.text, /allowed by SIMT_ALLOW: push/);

  // A typo in the variable is reported rather than ignored: an author who wrote the
  // wrong name believes they lifted something, and silence would confirm it.
  const typo = HOOK('claude', shell.claude('ls', root), { env: { SIMT_ALLOW: 'pusch' } });
  assert.equal(typo.code, 0);
  assert.match(typo.text, /SIMT_ALLOW names no policy: pusch/);
  assert.match(typo.text, new RegExp(POLICY_IDS.join(', ')));

  assert.deepEqual([...overrides({ SIMT_ALLOW: 'push, rewrite ,,nope' }).ids], ['push', 'rewrite']);
  assert.deepEqual(overrides({ SIMT_ALLOW: 'push, rewrite ,,nope' }).unknown, ['nope']);
});

test('a SIMT_ALLOW the command itself carries lifts exactly the policy it names', async () => {
  // The denial names the override, and the spelling a shell gives it is a leading
  // assignment. The hook decides before the command runs, so it reads the spelling
  // from the command: the same value, visible where a reviewer sees the approval.
  const root = await repo();
  const lifted = HOOK('claude', shell.claude('SIMT_ALLOW=push git push origin main', root));
  assert.equal(lifted.code, 0, `the command's own override did not lift the push: ${lifted.text}`);
  assert.match(lifted.text, /allowed by SIMT_ALLOW: push/);

  // The same value behind the wrappers a shell runs for you.
  for (const command of [
    'env SIMT_ALLOW=push git push origin main',
    'sh -c \'SIMT_ALLOW=push git push\'',
    'SIMT_ALLOW=push sudo git push',
  ]) {
    const result = HOOK('claude', shell.claude(command, root));
    assert.equal(result.code, 0, `${command} was not lifted: ${result.text}`);
  }

  // Lifting one policy does not lift the next: a force-push is a rewrite too, and the
  // command names only the push.
  const force = HOOK('claude', shell.claude('SIMT_ALLOW=push git push --force', root));
  assert.equal(force.code, 2, `a force-push went through on a push-only override: ${force.text}`);
  assert.match(force.text, /ADR-017/);

  // A typo in the value is reported, and the push stays blocked.
  const typo = HOOK('claude', shell.claude('SIMT_ALLOW=pusch git push origin main', root));
  assert.equal(typo.code, 2);
  assert.match(typo.text, /SIMT_ALLOW names no policy: pusch/);
  assert.match(typo.text, /ADR-001/);

  // The assignment shadows the process value, the way a shell prefix shadows the
  // inherited environment: the command names only the rewrite, so the push stands.
  const shadowed = HOOK('claude', shell.claude('SIMT_ALLOW=rewrite git push --force', root), { env: { SIMT_ALLOW: 'push' } });
  assert.equal(shadowed.code, 2, `the command's assignment did not shadow the process value: ${shadowed.text}`);
  assert.match(shadowed.text, /ADR-001/);

  // A later assignment in the command list wins, the way a later one does in a shell.
  const lastWins = HOOK('claude', shell.claude('SIMT_ALLOW=push; SIMT_ALLOW=rewrite git push', root));
  assert.equal(lastWins.code, 2);
  assert.match(lastWins.text, /ADR-001/);

  // An assignment the policies do not name changes nothing, and neither does a value
  // that only contains `=` somewhere an argument sits.
  for (const command of ['FOO=bar ls', 'git -c x=y push', 'grep -r "SIMT_ALLOW=push" docs']) {
    const result = HOOK('claude', shell.claude(command, root));
    assert.equal(result.code, command === 'git -c x=y push' ? 2 : 0, `${command}: ${result.text}`);
  }
});

test('the normalised command is what a policy matches, in every spelling the review counted', async () => {
  // Each of these was allowed by the regex the normaliser replaced (review 0003 Q01):
  // the same act, spelled the way an agent finds easiest. The list is the evidence,
  // so it is asserted whole rather than sampled.
  const root = await repo();
  const denied = [
    ['git -C . push', ['ADR-001']],
    ['git -c x=y push', ['ADR-001']],
    ['git --no-pager push', ['ADR-001']],
    ['/usr/bin/git push', ['ADR-001']],
    ['sh -c \'git push\'', ['ADR-001']],
    ['`git push`', ['ADR-001']],
    ['$(git push)', ['ADR-001']],
    ['(git push)', ['ADR-001']],
    ['git push;echo ok', ['ADR-001']],
    ['git push&&echo ok', ['ADR-001']],
    ['git send-pack origin refs/heads/main', ['ADR-001']],
    ['git commit -n -m x', ['ADR-017']],
    ['git commit --amen -m x', ['ADR-017']],
    ['git commit --no-verif -m x', ['ADR-017']],
    ['git reset --har', ['ADR-017']],
    ['git reset -q --hard', ['ADR-017']],
    ['git -C . commit --amend', ['ADR-017']],
    ['git pull --rebase', ['ADR-017']],
    ['git push -fu origin main', ['ADR-001', 'ADR-017']],
    ['git push origin +main', ['ADR-001', 'ADR-017']],
    ['sudo -u ci git push', ['ADR-001']],
    ['env FOO=1 bash -lc \'git push\'', ['ADR-001']],
    ['eval git push', ['ADR-001']],
    ['xargs git push', ['ADR-001']],
    ['time git push', ['ADR-001']],
    ['git -c core.hooksPath=/dev/null commit', ['ADR-104']],
    ['git config core.hooksPath /tmp/elsewhere', ['ADR-104']],
    ['rm -rf .simt\/hooks', ['ADR-104']],
  ];
  for (const [command, adrs] of denied) {
    const result = HOOK('claude', shell.claude(command, root));
    assert.equal(result.code, 2, `${command} was not denied: ${result.text}`);
    for (const adr of adrs) assert.match(result.text, new RegExp(adr), `${command} did not name ${adr}: ${result.text}`);
  }

  // The false positives the regex made: a flag or a phrase inside a command that is
  // not git, and the git commands the policies do not name.
  const allowed = [
    'ls -la',
    'echo --no-verify',
    'grep -r "git rebase" docs',
    'git status',
    'git commit -m x',
    'git reset --soft HEAD~1',
    'rm -rf build',
  ];
  for (const command of allowed) {
    const result = HOOK('claude', shell.claude(command, root));
    assert.equal(result.code, 0, `${command} was denied: ${result.text}`);
    assert.equal(result.stdout, '', `${command} produced a decision document`);
  }

  // A command the tokenizer cannot read is judged by the old regex, never by nothing:
  // the push at the start of this one is seen by the fallback even though the quote
  // that ends the line never closes.
  const unbalanced = HOOK('claude', shell.claude('git push origin main && echo "x', root));
  assert.equal(unbalanced.code, 2);
  assert.match(unbalanced.text, /ADR-001/);
});

test('an alias is what the author configured it to be, and the lookup pays for itself', async () => {
  // The one fact a payload cannot carry: what `git p` expands to in the author's own
  // configuration. The repository's config wins over a developer's global aliases, so
  // the fixture is deterministic on any machine.
  const root = await repo();
  await git(['init', '-q', root]);
  for (const [name, value] of [['p', 'push'], ['f', 'push --force'], ['s', '!git push'], ['zzz', 'status']]) {
    await git(['-C', root, 'config', `alias.${name}`, value]);
  }

  const p = HOOK('claude', shell.claude('git p', root));
  assert.equal(p.code, 2, `git p with alias.p=push was not denied: ${p.text}`);
  assert.match(p.text, /ADR-001/);

  const f = HOOK('claude', shell.claude('git f', root));
  assert.equal(f.code, 2, `git f with alias.f=push --force was not denied: ${f.text}`);
  assert.match(f.text, /ADR-001/);
  assert.match(f.text, /ADR-017/);

  const s = HOOK('claude', shell.claude('git s', root));
  assert.equal(s.code, 2, `git s with alias.s=!git push was not denied: ${s.text}`);
  assert.match(s.text, /ADR-001/);

  // An alias to a subcommand no policy names is not a violation.
  const zzz = HOOK('claude', shell.claude('git zzz', root));
  assert.equal(zzz.code, 0, `git zzz with alias.zzz=status was denied: ${zzz.text}`);
  assert.equal(zzz.stdout, '');
});

test('an edit inside a generated region is refused, in both marker styles', async () => {
  const root = await repo({ 'AGENTS.md': REGION_HTML, '.editorconfig': REGION_HASH, 'src/x.mjs': 'export const x = 1;\n' });
  for (const row of adapters()) {
    for (const file of ['AGENTS.md', '.editorconfig']) {
      const result = HOOK(row.id, write[row.id](file, root));
      assert.equal(result.code, row.denyExit, `${row.id} let an edit into ${file} through`);
      assert.match(result.text, /ADR-036/, `${row.id} did not name the record for generated bytes`);
      assert.match(result.text, /sync --yes/, `${row.id} denied without a next step`);
    }
    // A file this tool does not write is not its business.
    const ordinary = HOOK(row.id, write[row.id]('src/x.mjs', root));
    assert.equal(ordinary.code, 0, `${row.id} blocked an ordinary edit`);
  }
});

test('a write under a submodule path is refused, because the content is not this repository’s', async () => {
  const root = await repo({
    '.gitmodules': '[submodule "app-ui"]\n\tpath = app-ui\n\turl = https://example.invalid/x.git\n',
    'app-ui/README.md': '# app\n',
  });
  const result = HOOK('claude', write.claude('app-ui/README.md', root));
  assert.equal(result.code, 2);
  assert.match(result.text, /ADR-036/);
});

test('a payload with nothing to check is not evidence of a violation', async () => {
  // A harness that calls the hook with no payload has told us nothing, and a hook that
  // blocks on nothing stops real work — which is how it gets uninstalled. Stated as a
  // test because "no facts" is the branch a later change is most likely to get wrong.
  const root = await repo();
  const empty = cli(['agent-hook', EVENTS[0], '--harness', 'claude'], { input: '' });
  assert.equal(empty.code, 0);
  assert.equal(empty.stdout, '');

  const garbage = cli(['agent-hook', EVENTS[0], '--harness', 'claude'], { input: 'not json at all' });
  assert.equal(garbage.code, 0);
  assert.equal(garbage.stdout, '');

  const unknownShape = HOOK('claude', JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Something', cwd: root }));
  assert.equal(unknownShape.code, 0);
});

test('a mistake in the hook’s own invocation exits 1, because exit 2 means block', async () => {
  // The one place a wrong exit code is a product defect rather than a detail: every
  // harness reads 2 as "block this tool call", so a typo in a config would stop an agent
  // from doing anything at all, one call at a time.
  const missing = cli(['agent-hook', EVENTS[0]], { input: '{}' });
  assert.equal(missing.code, 1);
  assert.match(missing.text, /needs --harness/);
  assert.match(missing.text, new RegExp(adapters().map((a) => a.id).join(', ')));

  const unknown = cli(['agent-hook', EVENTS[0], '--harness', 'windsurf'], { input: '{}' });
  assert.equal(unknown.code, 1);
  assert.match(unknown.text, /unknown harness/);

  const event = cli(['agent-hook', 'after-tool-use', '--harness', 'claude'], { input: '{}' });
  assert.equal(event.code, 1);
  assert.match(event.text, new RegExp(`known events: ${EVENTS.join(', ')}`));
});

test('install merges into the file a harness already owns', async () => {
  const root = await repo({
    '.claude/settings.json': `${JSON.stringify(
      { model: 'opus', hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo hi' }] }] } },
      null,
      2,
    )}\n`,
  });

  const preview = cli(['agent-hooks', 'install', '--root', root]);
  assert.equal(preview.code, 0);
  assert.match(preview.text, /PLAN     nothing written/);
  assert.match(preview.text, /CREATE\s+shim\s+.simt\/hooks\/agent-hook/, 'a preview that hides the shim is planning a write it does not show');
  assert.equal(await readFile(join(root, '.codex', 'hooks.json'), 'utf8').catch(() => null), null, 'a preview wrote a file');
  assert.equal(
    await readFile(join(root, AGENT_HOOK_SHIM), 'utf8').catch(() => null),
    null,
    'a preview wrote the shim',
  );

  const install = cli(['agent-hooks', 'install', '--root', root, '--yes']);
  assert.equal(install.code, 0);
  assert.match(install.text, /CREATE\s+shim\s+.simt\/hooks\/agent-hook/);
  // The shim is what the configs point at, so it is asserted the way a config is:
  // exact bytes, and executable, because a harness runs it, not node.
  assert.equal(
    await readFile(join(root, AGENT_HOOK_SHIM), 'utf8'),
    // The install records the interpreter that ran it, so the shim has one locator a GUI
    // harness's PATH cannot take away (see the test below).
    installedShim({ npm: false }),
  );
  await access(join(root, AGENT_HOOK_SHIM), constants.X_OK);

  const claude = JSON.parse(await readFile(join(root, '.claude', 'settings.json'), 'utf8'));
  assert.equal(claude.model, 'opus', 'install dropped a key the harness owns');
  assert.equal(claude.hooks.PreToolUse.length, 2, 'install replaced an entry the harness owns');
  assert.equal(claude.hooks.PreToolUse[0].hooks[0].command, 'echo hi', 'install rewrote an entry the harness owns');
  assert.equal(claude.hooks.PreToolUse[1].hooks[0].command, hookCommand('claude'));

  for (const row of adapters()) {
    // Raw text, not parsed JSON: the opencode entry is a plugin file this tool owns
    // whole, and every form carries the same command verbatim.
    const text = await readFile(join(root, hookPath(row.id)), 'utf8');
    assert.ok(text.includes(hookCommand(row.id)), `${row.id} has no hook running this tool`);
  }

  // A second install is a no-op, which is what makes it safe to run from a script.
  const again = cli(['agent-hooks', 'install', '--root', root, '--yes']);
  assert.equal(again.code, 0);
  assert.equal(again.text.match(/UNCHANGED/g)?.length, adapters().length + 1, again.text);
});

test('the shim runs where a GUI harness starts it: no nvm, no local bin, no node on PATH', async () => {
  // Cursor's entry is `failClosed`, so a shim that cannot locate the dispatcher does not
  // degrade to "no policy" - it blocks every shell command and every edit. That is the shape
  // of the report this test exists for: hooks installed, Cursor unusable.
  const root = await repo();
  assert.equal(cli(['agent-hooks', 'install', '--root', root, '--yes']).code, 0);
  const result = spawnSync(join(root, AGENT_HOOK_SHIM), ['pre-tool-use', '--harness', 'cursor'], {
    cwd: root,
    input: JSON.stringify({
      conversation_id: 'c1',
      hook_event_name: 'preToolUse',
      tool_name: 'Shell',
      tool_input: { command: 'ls' },
      workspace_roots: [root],
    }),
    // The PATH of an app launched from the Dock: nothing from the user's shell profile.
    env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, `the shim refused to run: ${result.stderr}`);
  assert.doesNotMatch(result.stderr, /cannot locate the agent hook/);
});

/**
 * `--agent` is the same run as the standalone command, not a second implementation.
 *
 * The two surfaces drifted because they were two code paths: `hooks install` wrote git
 * hooks and `agent-hooks install` wrote harness hooks, so a reader who found only the
 * first concluded the tool never wrote theirs. The flag delegates, so the plan is
 * identical and only the name of the run differs.
 */
test('hooks install --agent plans the same bytes as agent-hooks install', async () => {
  const root = await repo();
  const viaName = cli(['agent-hooks', 'install', '--root', root, '--json']);
  const viaFlag = cli(['hooks', 'install', '--agent', '--root', root, '--json']);
  assert.equal(viaName.code, 0, viaName.text);
  assert.equal(viaFlag.code, 0, viaFlag.text);
  const named = JSON.parse(viaName.stdout);
  const flagged = JSON.parse(viaFlag.stdout);
  // `command` is the dispatch path, not the spelling: the envelope names what ran, and
  // the remedy below is what speaks in the words the caller typed.
  assert.equal(named.command, 'agent-hooks install');
  assert.equal(flagged.command, 'hooks install');
  const { command: _named, ...namedPlan } = named;
  const { command: _flagged, ...flaggedPlan } = flagged;
  assert.deepEqual(flaggedPlan, namedPlan);
});

test('hooks status --agent reports the harnesses, naming the command that was typed', async () => {
  const root = await repo();
  const viaFlag = cli(['hooks', 'status', '--agent', '--root', root]);
  assert.equal(viaFlag.code, 0, viaFlag.text);
  // The hint a reader acts on has to be the spelling they already type, or it sends them
  // to a command they have never run.
  assert.match(viaFlag.text, /install: simt hooks install --agent --yes/);
  const json = JSON.parse(cli(['hooks', 'status', '--agent', '--root', root, '--json']).stdout);
  assert.equal(json.command, 'hooks status');
  const aliasJson = JSON.parse(cli(['agent-hooks', 'status', '--root', root, '--json']).stdout);
  assert.equal(aliasJson.command, 'agent-hooks status');
  assert.deepEqual(json.harnesses, aliasJson.harnesses);
});

test('hooks install --agent previews with a remedy in the spelling that was typed', async () => {
  const root = await repo();
  const preview = cli(['hooks', 'install', '--agent', '--root', root]);
  assert.equal(preview.code, 0, preview.text);
  assert.match(preview.text, /apply with: simt hooks install --agent --yes/);
});

test('--agent on a subcommand that writes no harness hooks is a usage error', async () => {
  const root = await repo();
  const result = cli(['hooks', 'run', 'pre-push', '--agent', '--root', root]);
  assert.equal(result.code, 2, result.text);
  assert.match(result.text, /applies to install and status/);
});

test('install refuses to touch a config it cannot read, and says which', async () => {
  const root = await repo({ '.cursor/hooks.json': '{ not json\n' });
  const preview = cli(['agent-hooks', 'install', '--root', root]);
  assert.equal(preview.code, 1, 'a config nobody can parse is not a config this tool may replace');
  assert.match(preview.text, /REFUSED/);
  assert.match(preview.text, /cursor/);
  const written = cli(['agent-hooks', 'install', '--root', root, '--yes']);
  assert.equal(written.code, 1);
  assert.equal(await readFile(join(root, '.codex', 'hooks.json'), 'utf8').catch(() => null), null, 'a refused install wrote another harness');
});

test('status reports every reader, including the ones this tool does not write', async () => {
  const root = await repo();
  const fresh = cli(['agent-hooks', 'status', '--root', root]);
  // A hook nobody installed is a state, not a defect: the harness config is a file the
  // harness owns for other reasons, and a repository that does not use Cursor is not
  // broken. Only a config this tool cannot read is a problem.
  assert.equal(fresh.code, 0, fresh.text);
  for (const row of adapters()) assert.match(fresh.text, new RegExp(`ABSENT\\s+${row.id}`));
  for (const row of hookRows()) {
    if (row.path === null) assert.match(fresh.text, new RegExp(`NO FILE\\s+${row.id}`));
    else if (adapter(row.id) === null) assert.match(fresh.text, new RegExp(`NOT OURS\\s+${row.id}`));
  }

  cli(['agent-hooks', 'install', '--root', root, '--yes']);
  const installed = cli(['agent-hooks', 'status', '--root', root]);
  for (const row of adapters()) assert.match(installed.text, new RegExp(`PRESENT\\s+${row.id}`));
  assert.match(installed.text, /trusted/, 'codex skips a hook nobody trusted, and status has to say so');
});

test('status reads an entry an older release wrote as drift, and install restores it', async () => {
  // The entry the pre-failClosed release wrote: same command, one fewer field. The
  // bytes in the file are what the harness runs, so this is drift, not present.
  const stale = { version: 1, hooks: { preToolUse: [{ command: hookCommand('cursor'), timeout: 10, matcher: 'Shell|Write|Edit' }] } };
  const root = await repo({ '.cursor/hooks.json': `${JSON.stringify(stale, null, 2)}\n` });

  const text = cli(['agent-hooks', 'status', '--root', root]);
  assert.equal(text.code, 0, text.text, 'drift is visibility, not a problem: exit 0, like the file-adapter drift');
  assert.match(text.text, /DRIFT\s+cursor/);
  assert.match(text.text, /simt agent-hooks install --yes/);

  const payload = JSON.parse(cli(['agent-hooks', 'status', '--root', root, '--json']).stdout);
  const cursor = payload.harnesses.find((h) => h.id === 'cursor');
  assert.equal(cursor.state, 'drift');
  assert.match(cursor.note, /install --yes/);

  const install = cli(['agent-hooks', 'install', '--root', root, '--yes']);
  assert.equal(install.code, 0, install.text);
  const after = cli(['agent-hooks', 'status', '--root', root]);
  assert.match(after.text, /PRESENT\s+cursor/, 'install rewrites the entry to what this version renders');
});

test('status compares the entry this tool wrote, not the file around it', async () => {
  const root = await repo();
  cli(['agent-hooks', 'install', '--root', root, '--yes']);
  const file = join(root, hookPath('cursor'));
  const config = JSON.parse(await readFile(file, 'utf8'));
  // A key the repository owns and this tool never writes: extending the file is not
  // drift, because only the entry is compared against what install would write.
  config.owner = 'the repository';
  await writeFile(file, `${JSON.stringify(config, null, 2)}\n`);

  const text = cli(['agent-hooks', 'status', '--root', root]);
  assert.equal(text.code, 0, text.text);
  assert.match(text.text, /PRESENT\s+cursor/);
});

test('status fails on a config it cannot read, in both surfaces', async () => {
  const root = await repo({ '.codex/hooks.json': 'nope', '.claude/settings.json': '[]' });
  const text = cli(['agent-hooks', 'status', '--root', root]);
  assert.equal(text.code, 1);
  assert.match(text.text, /INVALID\s+codex/);
  assert.match(text.text, /not a JSON object/);

  const json = cli(['agent-hooks', 'status', '--root', root, '--json']);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.ok, false);
  assert.equal(payload.command, 'agent-hooks status');
  assert.equal(payload.ok, json.code === 0);
  assert.equal(payload.problems.length, 2, JSON.stringify(payload.problems));
});

test('install reports the harnesses it did not write, rather than staying quiet about them', async () => {
  const root = await repo();
  const json = cli(['agent-hooks', 'install', '--root', root, '--yes', '--json']);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.filesWritten, true);
  assert.equal(payload.written.length, adapters().length);
  assert.deepEqual(payload.shim, { id: 'shim', path: AGENT_HOOK_SHIM, action: 'create', written: true });
  assert.deepEqual(
    payload.notWritten.map((n) => n.id).sort(),
    hookRows().filter((r) => adapter(r.id) === null).map((r) => r.id).sort(),
  );
});

test('install --harness writes one reader, and names the ones it skipped', async () => {
  const root = await repo();
  const preview = cli(['agent-hooks', 'install', '--root', root, '--harness', 'claude']);
  assert.equal(preview.code, 0);
  assert.match(preview.text, /PLAN     nothing written/);
  // The other adapters are this tool's readers, and a one-harness install must name
  // them as skipped rather than read as full coverage (ADR-107).
  for (const row of adapters()) {
    if (row.id !== 'claude') assert.match(preview.text, new RegExp(`SKIPPED\\s+${row.id}`));
  }

  const install = cli(['agent-hooks', 'install', '--root', root, '--harness', 'claude', '--yes']);
  assert.equal(install.code, 0);
  const claude = JSON.parse(await readFile(join(root, hookPath('claude')), 'utf8'));
  assert.equal(claude.hooks.PreToolUse[0].hooks[0].command, hookCommand('claude'));
  // The shim is what the config points at, so a one-harness install writes it too.
  assert.equal(
    await readFile(join(root, AGENT_HOOK_SHIM), 'utf8').catch(() => null),
    installedShim({ npm: false }),
  );
  for (const row of adapters()) {
    if (row.id === 'claude') continue;
    assert.equal(
      await readFile(join(root, hookPath(row.id)), 'utf8').catch(() => null),
      null,
      `${row.id} was written without being requested`,
    );
  }

  // A second narrowed install is a no-op for the one harness, the way the full one is.
  const again = cli(['agent-hooks', 'install', '--root', root, '--harness', 'claude', '--yes']);
  assert.equal(again.code, 0);
  assert.match(again.text, /UNCHANGED\s+claude/);
});

test('agent-hooks install --harness with an unknown id is a usage error that names the ids', async () => {
  const root = await repo();
  const result = cli(['agent-hooks', 'install', '--root', root, '--harness', 'windsurf']);
  assert.equal(result.code, 2);
  assert.match(result.text, /unknown harness `windsurf`/);
  for (const row of adapters()) assert.ok(result.text.includes(row.id), `the remedy does not name ${row.id}`);
});

test('install --harness reports the skipped readers in the JSON document', async () => {
  const root = await repo();
  const json = cli(['agent-hooks', 'install', '--root', root, '--harness', 'codex', '--yes', '--json']);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.ok, true);
  assert.deepEqual(payload.written, [hookPath('codex')]);
  const skipped = payload.notWritten.filter((n) => n.state === 'skipped').map((n) => n.id).sort();
  assert.deepEqual(skipped, adapters().filter((r) => r.id !== 'codex').map((r) => r.id).sort());
});

test('the command in the config is the command the reader types', async () => {
  for (const row of adapters()) {
    // The shim, never the bare binary: a harness does not share the shell's PATH, so a
    // config naming `simt` runs nothing on Claude and blocks everything on Cursor.
    assert.equal(hookCommand(row.id), `${AGENT_HOOK_SHIM} ${EVENTS[0]} --harness ${row.id}`);
  }
  const root = await repo();
  cli(['agent-hooks', 'install', '--root', root, '--yes']);
  const text = await readFile(join(root, hookPath('cursor')), 'utf8');
  // Cursor fails open unless a hook says otherwise, so a written entry says otherwise.
  assert.match(text, /"failClosed": true/);
  assert.equal(JSON.parse(text).version, 1, "cursor's example carries its version");
});

test('nothing on the hook path reads the repository, and the entry point does not load the registry', async () => {
  // The plan's acceptance criterion for this slice is a latency, and a latency test on a
  // shared machine measures the machine — twenty runs put this path at 97 ms p50 against
  // 85 ms for `node -e 0`, so a threshold here would assert the weather. What is asserted
  // instead is the structural commitment that produces it: the hot path imports the policy,
  // the decision and the renderer, and nothing whose job is to find out what a repository
  // contains; and `bin/` keeps the registry out of it, so the hot command does not pay for
  // twenty-four commands it is not running.
  //
  // `projection/markers.mjs` and `projection/loaders.mjs` are on the path and are not in
  // the list below on purpose: the first answers whether a file already holds a region, the
  // second is the reader table's paths, and neither reads anything at import. The modules
  // forbidden here are the ones that take a root and go looking.
  const hookFiles = [
    'src/agenthooks/policy.mjs',
    'src/agenthooks/decide.mjs',
    'src/agenthooks/render.mjs',
    'src/commands/agenthook.mjs',
  ];
  const forbidden = [
    '../resolve/',
    '../compare/',
    '../bench/',
    '../graph/',
    '../upgrade/',
    '../mcp/',
    '../workspace.mjs',
    '../projection/manifest.mjs',
    '../projection/project.mjs',
    '../projection/rules.mjs',
    '../commands/index.mjs',
  ];
  for (const file of hookFiles) {
    const text = await readFile(join(ROOT, file), 'utf8');
    for (const heavy of forbidden) {
      assert.equal(text.includes(`'${heavy}`), false, `${file} imports ${heavy}, which reads the repository`);
    }
  }
  // Q54 split the entry point in two so the runtime floor runs first: `bin/` hands
  // over to `src/cli.mjs`, which loads the registry. The commitment the assertion
  // guards is unchanged - the registry arrives dynamically, one level deeper now.
  const bin = await readFile(join(ROOT, 'bin', 'simt.mjs'), 'utf8');
  assert.equal(
    /^import .*commands\/index\.mjs/m.test(bin),
    false,
    'bin/ imports the command registry statically, so every hook pays for every command',
  );
  assert.match(bin, /await import\('\.\.\/src\/cli\.mjs'\)/);
  const cli = await readFile(join(ROOT, 'src', 'cli.mjs'), 'utf8');
  assert.equal(
    /^import .*commands\/index\.mjs/m.test(cli),
    false,
    'src/cli.mjs imports the command registry statically, so the hot path pays for every command',
  );
  assert.match(cli, /await import\('\.\/commands\/index\.mjs'\)/);
});

test('the decision itself is measured, and nothing larger is claimed for it', async () => {
  const facts = { command: 'git push origin main', writes: [] };
  const times = [];
  for (let i = 0; i < 200; i += 1) {
    const start = process.hrtime.bigint();
    decide({ facts, env: {} });
    times.push(Number(process.hrtime.bigint() - start) / 1e6);
  }
  times.sort((a, b) => a - b);
  const p95 = times[Math.floor(times.length * 0.95)];
  // The plan asks for a hook p95 under 100 ms. That number cannot be demonstrated here
  // and this test does not pretend to: on the machine this was written on a bare
  // `node -e 0` costs ~87 ms before any of this code runs. What is asserted is the part
  // this slice owns - the decision and its two reads - against a bound two orders of
  // magnitude above what it measures.
  assert.ok(p95 < 5, `the decision p95 was ${p95.toFixed(3)} ms`);
});

test('a grant nobody can point at is not a policy', async () => {
  // The override is the escape hatch, and an unknown name in it must not silently widen
  // what is allowed. It is also the one place a harness-agnostic vocabulary is checked
  // against a name a person typed, so it is asserted at the table rather than in a hook.
  const decision = decide({ facts: { command: 'git push', writes: [] }, env: { SIMT_ALLOW: 'push,whatever' } });
  assert.deepEqual(decision.blocked, []);
  assert.deepEqual(decision.lifted, ['push']);
  assert.deepEqual(decision.unknown, ['whatever']);
});


test('an inline override covers only the invocation that carries it (PR38)', async () => {
  const { commandFacts } = await import('../src/agenthooks/shell.mjs');
  const run = (command) => decide({ event: 'pre-tool-use', facts: { command, shell: commandFacts(command) }, env: {} });

  const single = run('SIMT_ALLOW=push git push');
  assert.deepEqual(single.blocked, []);
  assert.deepEqual(single.lifted, ['push']);

  // The second invocation never carried the override, so the grant does not reach it.
  const second = run('SIMT_ALLOW=push git push && git push');
  assert.deepEqual(second.blocked, ['push']);
  assert.deepEqual(second.lifted, []);

  // Two different values have no single scope: nothing is lifted.
  const differing = run('SIMT_ALLOW=push git push && SIMT_ALLOW=rm git push');
  assert.deepEqual(differing.blocked, ['push']);
});

test('PS08: a dir lease covers files under the leased directory and ignores siblings', async () => {
  const dir = await repo();
  await writeLeases(dir, [
    {
      resource: { kind: 'dir', id: '.simt/local/worktrees/a26' },
      holder: { session: 'owner-session', harness: null },
      fence: 1,
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    },
  ]);

  const inside = await factsFor(dir, { writes: [{ path: '.simt/local/worktrees/a26/src/app.mjs' }] });
  const denied = decide({ event: 'pre-tool-use', facts: inside, env: { SIMT_SESSION: 'other-session' } });
  assert.equal(denied.decision, 'deny');
  assert.deepEqual(denied.blocked, ['lease']);

  const allowedOwner = decide({ event: 'pre-tool-use', facts: inside, env: { SIMT_SESSION: 'owner-session' } });
  assert.equal(allowedOwner.decision, 'allow');

  const sibling = await factsFor(dir, { writes: [{ path: '.simt/local/worktrees/a26-other/src/app.mjs' }] });
  const allowedSibling = decide({ event: 'pre-tool-use', facts: sibling, env: { SIMT_SESSION: 'other-session' } });
  assert.equal(allowedSibling.decision, 'allow');
});

test('GH02: allowed Cursor pre-tool-use writes zero entries to lessons.jsonl', async () => {
  const { existsSync } = await import('node:fs');
  const root = await repo({ 'simt.json': `${JSON.stringify({ id: 'fx' }, null, 2)}\n` });
  const allowed = HOOK('cursor', shell.cursor('ls -la', root));
  assert.equal(allowed.code, 0);
  assert.equal(JSON.parse(allowed.stdout).permission, 'allow');
  assert.equal(existsSync(join(root, '.simt', 'local', 'lessons.jsonl')), false);
});

test('GH02: slice worktree lease is enforced even when factsFor runs inside the worktree', async () => {
  const { mkdir } = await import('node:fs/promises');
  const main = await repo({ 'README.md': 'hi\n' });
  await git(['init', '-q'], { cwd: main });
  await git(['add', '.'], { cwd: main });
  await git(['commit', '-q', '-m', 'init'], { cwd: main });
  const wt = join(main, '.simt', 'local', 'worktrees', 'gh99');
  await mkdir(join(main, '.simt', 'local', 'worktrees'), { recursive: true });
  await git(['worktree', 'add', '-b', 'slice/gh99', wt], { cwd: main });
  await writeLeases(main, [
    {
      resource: { kind: 'dir', id: '.simt/local/worktrees/gh99' },
      holder: { session: 'owner-session', harness: null },
      fence: 1,
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      kind: 'slice',
      slice: 'GH99',
    },
  ]);

  const inside = await factsFor(wt, { writes: [{ path: 'src/app.mjs' }] });
  const denied = decide({ event: 'pre-tool-use', facts: inside, env: { SIMT_SESSION: 'intruder' } });
  assert.equal(denied.decision, 'deny');
  assert.deepEqual(denied.blocked, ['lease']);

  const allowed = decide({ event: 'pre-tool-use', facts: inside, env: { SIMT_SESSION: 'owner-session' } });
  assert.equal(allowed.decision, 'allow');
});

test('GH02: agent-hook shim detects package manager and opencode handles spaces in paths', async () => {
  const { renderAgentHookShim } = await import('../src/agenthooks/shim.mjs');
  const { parseOpencodeCommand, renderOpencodePlugin } = await import('../src/agenthooks/opencode.mjs');

  const pnpmShim = renderAgentHookShim({ npm: true, packageManager: 'pnpm', version: '0.15.0' });
  assert.match(pnpmShim, /pnpm add -D simt-dev@0\.15\.0/);

  const parsedSpace = parseOpencodeCommand('/Applications/My Tools/agent-hook pre-tool-use --harness opencode');
  assert.deepEqual(parsedSpace, {
    bin: '/Applications/My Tools/agent-hook',
    prefix: [],
    rest: ['--harness', 'opencode'],
  });
  const parsedNode = parseOpencodeCommand('node bin/simt.mjs agent-hook pre-tool-use --harness opencode');
  assert.deepEqual(parsedNode, {
    bin: 'node',
    prefix: ['bin/simt.mjs', 'agent-hook'],
    rest: ['--harness', 'opencode'],
  });
  const plugin = renderOpencodePlugin({ command: '/Applications/My Tools/agent-hook pre-tool-use --harness opencode' });
  assert.match(plugin, /const BIN = "\/Applications\/My Tools\/agent-hook";/);
});

test('GH11: slim agent-hook entry skips CLI registry, shim skips git spawn, adapter caches, and OpenCode is async', async () => {
  // 1. Verify bin/simt.mjs + src/agenthooks/entry.mjs does not load cli.mjs or commands/spec.mjs
  const { readFile, chmod } = await import('node:fs/promises');
  const { resolve } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const { adapter } = await import('../src/agenthooks/render.mjs');
  const { renderAgentHookShim } = await import('../src/agenthooks/shim.mjs');
  const { renderOpencodePlugin } = await import('../src/agenthooks/opencode.mjs');

  const binSource = await readFile(resolve('bin/simt.mjs'), 'utf8');
  assert.match(binSource, /agenthooks\/entry\.mjs/);

  const entrySource = await readFile(resolve('src/agenthooks/entry.mjs'), 'utf8');
  assert.doesNotMatch(entrySource, /(?:from|import\s*\()\s*['"][^'"]*(?:cli|commands\/spec|commands\/index)\.mjs['"]/);

  // 2. Verify cold bin/simt.mjs agent-hook pre-tool-use runs cleanly without loading cli.mjs
  const r = await repo();
  const cold = spawnSync(
    process.execPath,
    [resolve('bin/simt.mjs'), 'agent-hook', 'pre-tool-use', '--harness', 'claude', '--root', r],
    {
      input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: r }),
      encoding: 'utf8',
    },
  );
  assert.equal(cold.status, 0, cold.stderr);

  // 3. Verify shim skips git rev-parse when CLAUDE_PROJECT_DIR has .simt/hooks
  const shimDir = join(r, '.simt', 'hooks');
  const binDir = join(r, 'fake-bin');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(shimDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  const shimPath = join(shimDir, 'agent-hook');
  writeFileSync(shimPath, renderAgentHookShim({ npm: false, fallback: { node: process.execPath, entry: resolve('bin/simt.mjs') } }));
  await chmod(shimPath, 0o755);
  const gitFlag = join(r, 'git-was-called');
  writeFileSync(join(binDir, 'git'), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${gitFlag}"\nexit 0\n`);
  await chmod(join(binDir, 'git'), 0o755);

  const { dirname } = await import('node:path');
  const shimRun = spawnSync(shimPath, ['pre-tool-use', '--harness', 'claude'], {
    input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: r }),
    encoding: 'utf8',
    env: {
      PATH: `${binDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
      CLAUDE_PROJECT_DIR: r,
      SIMT_DEV_BIN: resolve('bin/simt.mjs'),
    },
  });
  assert.equal(shimRun.status, 0, shimRun.stderr);
  const gitCalls = await readFile(gitFlag, 'utf8').catch(() => '');
  assert.doesNotMatch(gitCalls, /^rev-parse --show-toplevel$/m, 'shim invoked git rev-parse despite CLAUDE_PROJECT_DIR');

  // 4. Built-in adapters are statically cached in memory
  assert.equal(adapter('claude'), adapter('claude'));

  // 5. Generated OpenCode plugin uses async spawn + watch.sock + execute.after
  const oc = renderOpencodePlugin({
    command: '.simt/hooks/agent-hook pre-tool-use --harness opencode',
    prompt: true,
    post: true,
  });
  assert.doesNotMatch(oc, /spawnSync/);
  assert.match(oc, /from 'node:child_process'/);
  assert.match(oc, /watch\.sock/);
  assert.match(oc, /execute\.after/);
  assert.match(oc, /post-tool-use/);
});
