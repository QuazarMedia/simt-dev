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
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { adapter, adapters, hookCommand, hookPath } from '../src/agenthooks/render.mjs';
import { AGENT_HOOK_SHIM } from '../src/agenthooks/shim.mjs';
import { EVENTS } from '../src/agenthooks/policy.mjs';
import { SQLITE_FILE } from '../src/index/persist.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';

import { HARNESSES, HOOK, REGION_HTML, ROOT, cli, git, installedShim, repo } from './agenthooks-fixture.mjs';
// Delivery (plan 0003 R29). The second event is not a decision and none of these tests is
// about blocking: a prompt hook that could stop a person's prompt is a hook whose own bug
// is a person who cannot type. What is asserted is that the packet reaches stdout - the
// channel the harness reads - in the harness's own key, inside the ceiling, and only in a
// repository that asked for it.

/** The payload each harness documents for a submitted prompt, in its own field names. */
const prompt = {
  claude: (text, root) => JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: text, cwd: root }),
  codex: (text, root) => JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: text, cwd: root }),
};

/** The delivery entry point, which is not the decision's: same command, other event. */
const DELIVER = (id, payload, options) => cli(['agent-hook', EVENTS[1], '--harness', id], { input: payload, ...options });

/**
 * A repository a delivery can serve: a git history, the opt-in in the manifest, and an
 * index that is already warm - because a delivered packet never builds one, so a fixture
 * without an index would be asserting the cold path by accident.
 */
async function served(optIn = { brief: {} }, { warm = true } = {}) {
  const root = await repo({
    [MANIFEST_FILE]: `${JSON.stringify({ id: 'fixture', surfaces: HARNESSES, ...optIn }, null, 2)}\n`,
    'package.json': `${JSON.stringify({ name: 'fixture', version: '1.0.0', type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
    'README.md': '# fixture\n',
    'src/keep.mjs': 'export function keep(value) {\n  return value;\n}\n',
    'test/keep.test.mjs':
      "import assert from 'node:assert/strict';\nimport { keep } from '../src/keep.mjs';\n\ntest('keep', () => assert.equal(keep(1), 1));\n",
  });
  // Installation and status read the manifest and the config files and nothing else, so a
  // fixture for them carries no history and no index: warming one would be a git commit and
  // a whole index built for a test that never opens either.
  if (!warm) return root;
  await git(['init', '-q', root]);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'initial']);
  // Warm the index the way a person would, at a terminal, where building one is allowed.
  cli(['index', '--root', root]);
  return root;
}

test('a delivery injects the packet into the prompt, in the harness dialect', async () => {
  const root = await served();
  for (const id of ['claude', 'codex']) {
    const result = DELIVER(id, prompt[id]('fix the keep helper in src/keep.mjs', root));
    assert.equal(result.code, 0, result.text);
    const json = JSON.parse(result.stdout);
    assert.equal(json.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    const text = json.hookSpecificOutput.additionalContext;
    assert.ok(text.startsWith('TASK\n'), text.slice(0, 120));
    assert.ok(text.includes('src/keep.mjs'), text);
    assert.ok(Buffer.byteLength(text) <= 2048, `the packet was ${Buffer.byteLength(text)} bytes`);
    // A prompt is never blocked by this path: the exit code belongs to the delivery, not
    // to a decision, and it stays 0 even where a tool hook would answer with a denial.
    assert.notEqual(result.code, adapter(id).denyExit, `${id} exited with a denial code`);
  }
});

test('a repository that has not opted in is delivered nothing, and the note says why', async () => {
  const root = await repo({ [MANIFEST_FILE]: `${JSON.stringify({ id: 'fixture', surfaces: HARNESSES }, null, 2)}\n` });
  const result = DELIVER('claude', prompt.claude('fix the keep helper', root));
  assert.equal(result.code, 0, result.text);
  assert.equal(result.stdout, '', 'a packet was delivered to a repository that never asked for one');
  assert.match(result.stderr, /no packet delivered/);
  assert.match(result.stderr, /brief/);
});

test('a payload with no prompt in it delivers nothing rather than guessing', async () => {
  const root = await served();
  const bare = JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: root });
  const result = DELIVER('claude', bare);
  assert.equal(result.code, 0, result.text);
  assert.equal(result.stdout, '', 'a payload we could not read still produced a packet');
  assert.match(result.stderr, /no packet delivered/);
});

test('a delivery never builds the index it reads', async () => {
  // The plan's bar is a latency, and the one way this path could miss it is by walking the
  // repository to build what it is about to read. So the cold case is asserted directly:
  // nothing delivered, and no index left behind for having tried.
  const root = await repo({
    [MANIFEST_FILE]: `${JSON.stringify({ id: 'fixture', surfaces: HARNESSES, brief: {} }, null, 2)}\n`,
    'src/keep.mjs': 'export const keep = 1;\n',
  });
  await git(['init', '-q', root]);
  const result = DELIVER('claude', prompt.claude('fix src/keep.mjs', root));
  assert.equal(result.code, 0, result.text);
  assert.equal(result.stdout, '', 'a cold index delivered a packet, or waited on a walk to build one');
  assert.match(result.stderr, /index is empty/);
  await assert.rejects(access(join(root, SQLITE_FILE)), 'the delivery built an index');
});

test('install writes the prompt group only into a repository that opted in', async () => {
  const asked = await served({ brief: {} }, { warm: false });
  cli(['agent-hooks', 'install', '--root', asked, '--yes']);
  const claude = JSON.parse(await readFile(join(asked, hookPath('claude')), 'utf8'));
  const entry = claude.hooks.UserPromptSubmit;
  assert.ok(Array.isArray(entry) && entry.length === 1, JSON.stringify(claude.hooks));
  assert.equal(entry[0].hooks[0].command, `${AGENT_HOOK_SHIM} ${EVENTS[1]} --harness claude`);
  assert.equal(entry[0].matcher, undefined, 'a prompt event takes no matcher, and the vendors ignore one');
  assert.ok(Array.isArray(claude.hooks.PreToolUse), 'the prompt group displaced the tool hook in the same file');
  // A second install changes nothing at all, the prompt group included.
  const again = cli(['agent-hooks', 'install', '--root', asked, '--yes']);
  assert.equal(again.text.match(/UNCHANGED/g)?.length, adapters().length + 1, again.text);

  const quiet = await repo({ [MANIFEST_FILE]: `${JSON.stringify({ id: 'fixture', surfaces: HARNESSES }, null, 2)}\n` });
  const result = cli(['agent-hooks', 'install', '--root', quiet, '--yes']);
  assert.match(result.text, /PROMPT\s+not opted in/);
  const refused = JSON.parse(await readFile(join(quiet, hookPath('claude')), 'utf8'));
  assert.equal(refused.hooks.UserPromptSubmit, undefined, 'the delivery was installed without an opt-in');
});

test('install migrates a pre-shim entry instead of stacking a second one', async () => {
  // `ours()` still recognises the bare-binary spelling install wrote before the shim,
  // so the upgrade replaces that entry rather than appending beside it.
  const root = await repo({
    '.claude/settings.json': `${JSON.stringify(
      { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'simt agent-hook pretooluse --harness claude' }] }] } },
      null,
      2,
    )}\n`,
  });
  const install = cli(['agent-hooks', 'install', '--root', root, '--yes']);
  assert.equal(install.code, 0, install.text);
  assert.match(install.text, /UPDATED\s+claude/);
  const claude = JSON.parse(await readFile(join(root, hookPath('claude')), 'utf8'));
  assert.equal(claude.hooks.PreToolUse.length, 1, 'the old entry survived beside the new one');
  assert.equal(claude.hooks.PreToolUse[0].hooks[0].command, hookCommand('claude'));
  assert.equal(await readFile(join(root, AGENT_HOOK_SHIM), 'utf8'), installedShim({ npm: false }));
});

test('undo removes the shim with the configs it arrived with', async () => {
  const root = await repo();
  const install = cli(['agent-hooks', 'install', '--root', root, '--yes']);
  assert.equal(install.code, 0, install.text);
  assert.ok((await readFile(join(root, AGENT_HOOK_SHIM), 'utf8')).includes('run_simt_dev'));
  const undone = cli(['undo', '--root', root, '--yes']);
  assert.equal(undone.code, 0, undone.text);
  assert.equal(await readFile(join(root, AGENT_HOOK_SHIM), 'utf8').catch((e) => e.code), 'ENOENT', 'undo left the shim behind');
  assert.equal(
    await readFile(join(root, hookPath('claude')), 'utf8').catch((e) => e.code),
    'ENOENT',
    'undo left a config behind',
  );
});

test('status reports the prompt subscription beside the tool hook', async () => {
  const root = await served({ brief: {} }, { warm: false });
  cli(['agent-hooks', 'install', '--root', root, '--yes']);
  const json = cli(['agent-hooks', 'status', '--root', root, '--json']);
  const payload = JSON.parse(json.stdout);
  const byId = Object.fromEntries(payload.harnesses.map((row) => [row.id, row]));
  assert.equal(byId.claude.prompt, 'present');
  assert.equal(byId.codex.prompt, 'present');
  // Not "absent": these two have no prompt event that can inject, and a subscription that
  // cannot be honoured is not one that is merely switched off.
  assert.equal(byId.cursor.prompt, null);
  assert.equal(byId.antigravity.prompt, null);
});

test('an edit outside the generated region is the author\'s own text (review 0003 Q17)', async () => {
  const root = await repo({ 'AGENTS.md': REGION_HTML, 'src/x.mjs': 'export const x = 1;\n' });
  const editOutside = (file, old_string) =>
    JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: file, old_string, new_string: 'changed' },
      cwd: root,
    });
  // Outside the markers: allowed. Inside them: denied. A Write that keeps the
  // region bytes is allowed; one that drops them is not.
  const outside = HOOK('claude', editOutside('AGENTS.md', '# Notes'));
  assert.equal(outside.code, 0, `an edit outside the region was denied: ${outside.text}`);
  assert.equal(outside.stdout, '');
  const inside = HOOK('claude', editOutside('AGENTS.md', '- a rule'));
  assert.equal(inside.code, 2, 'an edit inside the region was allowed');
  assert.match(inside.text, /ADR-036/);
  const missing = HOOK('claude', editOutside('AGENTS.md', 'no such text anywhere'));
  assert.equal(missing.code, 0, 'an edit touching nothing was denied');
  const kept = `${REGION_HTML.replace('# Notes', '# Changed')}`;
  const writeKept = HOOK(
    'claude',
    JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: 'AGENTS.md', content: kept },
      cwd: root,
    }),
  );
  assert.equal(writeKept.code, 0, `a Write keeping the region was denied: ${writeKept.text}`);
  const writeDropped = HOOK(
    'claude',
    JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: 'AGENTS.md', content: '# Notes\n\nhand only\n' },
      cwd: root,
    }),
  );
  assert.equal(writeDropped.code, 2, 'a Write dropping the region was allowed');
  // A malformed region stays denied: its span is unknown, so no edit can prove
  // itself outside it.
  const broken = await repo({ 'AGENTS.md': '<!-- simt:begin -->\nno end\n' });
  const brokenEdit = HOOK(
    'claude',
    JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: 'AGENTS.md', old_string: 'no end', new_string: 'x' },
      cwd: broken,
    }),
  );
  assert.equal(brokenEdit.code, 2, 'an edit into a malformed region was allowed');
});

test('the delivery is reached through a dynamic import, so a tool call never loads it', async () => {
  // The structural test above forbids the repository-reading modules by name. The delivery
  // needs three of them, so it lives behind a door this test keeps to a `import()`: if it
  // is ever promoted to a static import, the tool-call path starts paying for a packet
  // nobody asked for, and the forbidden-name test would not notice.
  const source = await readFile(join(ROOT, 'src', 'commands', 'agenthook.mjs'), 'utf8');
  assert.match(source, /await import\('\.\.\/agenthooks\/prompt\.mjs'\)/);
  assert.equal(/^\s*import .*agenthooks\/prompt\.mjs/m.test(source), false, 'the delivery is on the tool-call path');
});

test('the opencode entry is a plugin file the tool owns whole, and install round-trips it', async () => {
  const root = await repo();
  const preview = cli(['agent-hooks', 'install', '--root', root]);
  assert.match(preview.text, /CREATED\s+opencode/, 'a fresh repository gets the plugin created');
  cli(['agent-hooks', 'install', '--root', root, '--yes']);
  const path = join(root, hookPath('opencode'));
  const text = await readFile(path, 'utf8');
  assert.ok(text.includes(AGENT_HOOK_SHIM), 'the plugin names the shim every other harness points at');
  // The file is loaded by OpenCode as a module, so it must be valid JS before it is trusted.
  const check = spawnSync(process.execPath, ['--check', path]);
  assert.equal(check.status, 0, `the generated plugin is not valid JS: ${check.stderr}`);

  // A hand edit is drift, and status names the repair rather than reporting presence.
  await writeFile(path, `${text}// mine\n`);
  const status = cli(['agent-hooks', 'status', '--root', root]);
  assert.match(status.text, /DRIFT\s+opencode/, status.text);
  assert.match(status.text, /install to restore/);

  // A second install restores the bytes and is a no-op once more.
  const again = cli(['agent-hooks', 'install', '--root', root, '--yes']);
  assert.match(again.text, /UPDATED\s+opencode/, again.text);
  assert.equal(await readFile(path, 'utf8'), text, 'install did not restore the file it generated');
  const settled = cli(['agent-hooks', 'status', '--root', root]);
  assert.match(settled.text, /PRESENT\s+opencode/, settled.text);
});

test('the opencode plugin carries the prompt hook only where the repository opted in', async () => {
  const quiet = await repo({ [MANIFEST_FILE]: `${JSON.stringify({ id: 'fixture', surfaces: HARNESSES }, null, 2)}\n` });
  cli(['agent-hooks', 'install', '--root', quiet, '--yes']);
  const quietText = await readFile(join(quiet, hookPath('opencode')), 'utf8');
  assert.doesNotMatch(quietText, /session\.hook\('prompt'/, 'the delivery was installed without an opt-in');

  const asked = await served({ brief: {} }, { warm: false });
  cli(['agent-hooks', 'install', '--root', asked, '--yes']);
  const askedText = await readFile(join(asked, hookPath('opencode')), 'utf8');
  assert.match(askedText, /session\.hook\('prompt'/, 'the opted-in repository got the delivery');
});

test('an empty surfaces list installs nothing and names both remedies', async () => {
  const root = await repo({ [MANIFEST_FILE]: `${JSON.stringify({ id: 'fixture', surfaces: [] }, null, 2)}\n` });
  const preview = cli(['agent-hooks', 'install', '--root', root]);
  assert.equal(preview.code, 0, preview.text);
  assert.match(preview.text, /SKIP\s+no harness is selected/);
  assert.match(preview.text, /add "surfaces"/);
  assert.match(preview.text, /--harness <id>/);
  assert.equal(existsSync(join(root, hookPath('claude'))), false, 'an empty scope still wrote a config');

  const status = cli(['agent-hooks', 'status', '--root', root]);
  assert.equal(status.code, 0, status.text);
  assert.match(status.text, /NO SCOPE/);

  // The flag is the other way to select one, and it needs no declaration.
  const forced = cli(['agent-hooks', 'install', '--root', root, '--harness', 'claude', '--yes']);
  assert.equal(forced.code, 0, forced.text);
  assert.equal(existsSync(join(root, hookPath('claude'))), true);
});

test('qoder, pi and vibe deliver prompt packets and post-tool lessons in their own dialects', async () => {
  const root = await served();
  const qPrompt = DELIVER('qoder', JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'fix src/keep.mjs', cwd: root }));
  assert.equal(qPrompt.code, 0, qPrompt.text);
  assert.equal(JSON.parse(qPrompt.stdout).hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  assert.match(JSON.parse(qPrompt.stdout).hookSpecificOutput.additionalContext, /^TASK\n/);

  const pPrompt = DELIVER('pi', JSON.stringify({ prompt: 'fix src/keep.mjs', cwd: root }));
  assert.equal(pPrompt.code, 0, pPrompt.text);
  const pJson = JSON.parse(pPrompt.stdout);
  assert.equal(pJson.message.customType, 'simt-dev');
  assert.equal(pJson.message.display, false);
  assert.match(pJson.message.content, /^TASK\n/);

  const vPrompt = DELIVER('vibe', JSON.stringify({ prompt: 'fix src/keep.mjs', cwd: root }));
  assert.equal(vPrompt.code, 0, vPrompt.text);
  assert.match(JSON.parse(vPrompt.stdout).hook_specific_output.additional_context, /^TASK\n/);

  // Promoted lesson recall on post-tool-use, including Vibe's `returncode` / `tool_status` / `tool_output_text`.
  const { createHash } = await import('node:crypto');
  const { mkdir: mk } = await import('node:fs/promises');
  const errLine = 'Error: missing env token';
  const sig = `sha256-${createHash('sha256').update(errLine, 'utf8').digest('hex')}`;
  await mk(join(root, 'docs', 'lessons'), { recursive: true });
  await writeFile(
    join(root, 'docs', 'lessons', '0001-env-token.md'),
    `---\nid: 0001-env-token\ntitle: Export env token first\nsignature: ${sig}\n---\nRun with ENV_TOKEN set.\n`,
  );

  const qPost = cli(['agent-hook', 'post-tool-use', '--harness', 'qoder'], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_response: { exit_code: 1, stderr: errLine }, cwd: root }),
  });
  assert.equal(qPost.code, 0, qPost.text);
  assert.equal(JSON.parse(qPost.stdout).hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(JSON.parse(qPost.stdout).hookSpecificOutput.additionalContext, /0001-env-token/);

  const pPost = cli(['agent-hook', 'post-tool-use', '--harness', 'pi'], {
    input: JSON.stringify({ toolName: 'bash', input: { command: 'npm test' }, tool_response: { isError: true, content: [{ type: 'text', text: errLine }] }, cwd: root }),
  });
  assert.equal(pPost.code, 0, pPost.text);
  assert.equal(JSON.parse(pPost.stdout).content[0].type, 'text');
  assert.match(JSON.parse(pPost.stdout).content[0].text, /0001-env-token/);

  const vPost = cli(['agent-hook', 'post-tool-use', '--harness', 'vibe'], {
    input: JSON.stringify({
      tool_name: 'file_system.bash',
      tool_input: { command: 'npm test' },
      tool_status: 'failure',
      tool_output: { returncode: 1 },
      tool_output_text: errLine,
      cwd: root,
    }),
  });
  assert.equal(vPost.code, 0, vPost.text);
  assert.match(JSON.parse(vPost.stdout).hook_specific_output.additional_context, /0001-env-token/);
});

test('pi edit with oldText or edits[] respects the generated region boundary', async () => {
  const root = await repo({ 'AGENTS.md': REGION_HTML });
  const outside = HOOK(
    'pi',
    JSON.stringify({ toolName: 'edit', input: { path: 'AGENTS.md', edits: [{ oldText: '# Notes', newText: '# Changed' }] }, cwd: root }),
  );
  assert.equal(outside.code, 0, outside.text);

  const inside = HOOK(
    'pi',
    JSON.stringify({ toolName: 'edit', input: { path: 'AGENTS.md', edits: [{ oldText: '- a rule', newText: '- edited' }] }, cwd: root }),
  );
  assert.equal(inside.code, 2, inside.text);
  assert.match(inside.text, /ADR-036/);
});

test('pi extension and vibe TOML hooks install, round-trip, and preserve non-owned TOML entries', async () => {
  const root = await served({ brief: {} }, { warm: false });
  await writeFile(
    join(root, '.vibe', 'hooks.toml'),
    '[[hooks]]\ntrigger = "pre_tool"\nmatcher = "re:echo"\ntype = "command"\ncommand = "echo custom-user-hook"\n',
  ).catch(async () => {
    const { mkdir: mk } = await import('node:fs/promises');
    await mk(join(root, '.vibe'), { recursive: true });
    await writeFile(
      join(root, '.vibe', 'hooks.toml'),
      '[[hooks]]\ntrigger = "pre_tool"\nmatcher = "re:echo"\ntype = "command"\ncommand = "echo custom-user-hook"\n',
    );
  });

  const piInstall = cli(['agent-hooks', 'install', '--root', root, '--harness', 'pi', '--yes']);
  assert.equal(piInstall.code, 0, piInstall.text);
  const piFile = join(root, hookPath('pi'));
  const piText = await readFile(piFile, 'utf8');
  assert.match(piText, /pi\.on\('tool_call'/);
  assert.match(piText, /pi\.on\('before_agent_start'/);
  const syntax = spawnSync(process.execPath, ['--check', piFile]);
  assert.equal(syntax.status, 0, syntax.stderr);

  const vibeInstall = cli(['agent-hooks', 'install', '--root', root, '--harness', 'vibe', '--yes']);
  assert.equal(vibeInstall.code, 0, vibeInstall.text);
  const vibeFile = join(root, hookPath('vibe'));
  const vibeText = await readFile(vibeFile, 'utf8');
  assert.match(vibeText, /command = "echo custom-user-hook"/, 'user hook survived');
  assert.match(vibeText, /trigger = "pre_tool"/);
  assert.match(vibeText, /trigger = "pre_agent"/);

  const vibeStatus = cli(['agent-hooks', 'status', '--root', root, '--harness', 'vibe', '--json']);
  const statusJson = JSON.parse(vibeStatus.stdout);
  assert.equal(statusJson.ok, true);
  const vibeRow = statusJson.harnesses.find((h) => h.id === 'vibe');
  assert.equal(vibeRow.state, 'present');
  assert.equal(vibeRow.prompt, 'present');

  // Re-installing Vibe is unchanged.
  const vibeAgain = cli(['agent-hooks', 'install', '--root', root, '--harness', 'vibe', '--yes']);
  assert.match(vibeAgain.text, /UNCHANGED\s+vibe/);
});

test('GH02: deliverLessonRecall prioritizes options.root over payload cwd and resolves repoRoot', async () => {
  const { createHash } = await import('node:crypto');
  const { mkdir } = await import('node:fs/promises');
  const { deliverLessonRecall } = await import('../src/memory/lessons.mjs');
  const root = await served();
  const sub = join(root, 'src');
  await mkdir(sub, { recursive: true });
  await mkdir(join(root, 'docs', 'lessons'), { recursive: true });
  const errLine = 'Error: missing foo token';
  const sig = `sha256-${createHash('sha256').update(errLine, 'utf8').digest('hex')}`;
  await writeFile(
    join(root, 'docs', 'lessons', '0002-path-recall.md'),
    `---\nid: 0002-path-recall\ntitle: Check foo token\nsignature: ${sig}\n---\nSet FOO_TOKEN before running.\n`,
  );
  const wrongCwd = await repo();
  const claude = (await import('../src/agenthooks/render.mjs')).adapter('claude');
  const res = await deliverLessonRecall(
    claude,
    { cwd: wrongCwd, tool_response: { is_error: true, stderr: errLine } },
    { root: sub },
  );
  assert.ok(res.json, `expected lesson recall, got skipped: ${res.skipped}`);
  assert.match(res.paragraph, /0002-path-recall/);
});

test('GH13: trivial prompts skip delivery when skipTrivial is enabled and obey skipTrivial: false', async () => {
  const { isTrivialPrompt } = await import('../src/agenthooks/prompt.mjs');
  assert.equal(isTrivialPrompt('yes'), true);
  assert.equal(isTrivialPrompt('lgtm!'), true);
  assert.equal(isTrivialPrompt('commit'), true);
  assert.equal(isTrivialPrompt('fix src/keep.mjs'), false);
  assert.equal(isTrivialPrompt('check ADR-100'), false);

  const root = await served();
  for (const text of ['yes', 'ok', 'lgtm', 'commit']) {
    const res = DELIVER('claude', prompt.claude(text, root));
    assert.equal(res.code, 0, res.text);
    assert.equal(res.stdout, '', `expected trivial prompt "${text}" to be skipped`);
    assert.match(res.stderr, /trivial prompt skipped/);
  }

  const optOut = await served({ brief: {}, agentHooks: { prompt: { skipTrivial: false } } });
  const unskipped = DELIVER('claude', prompt.claude('lgtm', optOut));
  assert.equal(unskipped.code, 0, unskipped.text);
  assert.doesNotMatch(unskipped.stderr, /trivial prompt skipped/);
});

test('GH13: sessionDedup delivers only delta context per session_id and prunes prompt-sessions.json', async () => {
  const root = await repo({
    [MANIFEST_FILE]: `${JSON.stringify({ id: 'fixture', surfaces: HARNESSES, brief: {} }, null, 2)}\n`,
    'package.json': `${JSON.stringify({ name: 'fixture', version: '1.0.0', type: 'module', scripts: { test: 'node --test' } }, null, 2)}\n`,
    'src/keep.mjs': 'export function keep(v) { return v; }\n',
    'src/extra.mjs': 'export function extra(v) { return v + 1; }\n',
  });
  await git(['init', '-q', root]);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'initial']);
  cli(['index', '--root', root]);

  const first = DELIVER('claude', JSON.stringify({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'sess-a',
    prompt: 'fix the keep helper in src/keep.mjs',
    cwd: root,
  }));
  assert.equal(first.code, 0, first.text);
  assert.ok(first.stdout !== '', 'first prompt in session should deliver packet');

  const secondSame = DELIVER('claude', JSON.stringify({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'sess-a',
    prompt: 'fix the keep helper in src/keep.mjs',
    cwd: root,
  }));
  assert.equal(secondSame.code, 0, secondSame.text);
  assert.equal(secondSame.stdout, '', 'repeat prompt in same session should be deduplicated');
  assert.match(secondSame.stderr, /session context already delivered/);

  const otherSession = DELIVER('claude', JSON.stringify({
    hook_event_name: 'UserPromptSubmit',
    session_id: 'sess-b',
    prompt: 'fix the keep helper in src/keep.mjs',
    cwd: root,
  }));
  assert.equal(otherSession.code, 0, otherSession.text);
  assert.ok(otherSession.stdout !== '', 'different session_id should receive full packet');

  const sessions = JSON.parse(await readFile(join(root, '.simt', 'local', 'prompt-sessions.json'), 'utf8'));
  assert.ok(sessions.sessions['sess-a'] && sessions.sessions['sess-b']);
});

test('GH13: includeGateStatus prepends failing gates and backgroundIndex spawns rate-limited refresh', async () => {
  const { mkdir: mk } = await import('node:fs/promises');
  const root = await served();
  await mk(join(root, '.simt', 'local'), { recursive: true });
  await writeFile(
    join(root, '.simt', 'local', 'check.json'),
    JSON.stringify({ version: 1, at: Date.now(), head: null, rulesOk: true, hooksOk: true, gatesRun: 1, gatesTotal: 1, blocking: 2, warnings: 0 }),
  );
  await writeFile(
    join(root, '.simt', 'local', 'diagnostics.json'),
    JSON.stringify({ v: 1, failingGates: ['test'] }),
  );

  const withStatus = DELIVER('claude', prompt.claude('fix the keep helper in src/keep.mjs', root));
  assert.equal(withStatus.code, 0, withStatus.text);
  const ctx = JSON.parse(withStatus.stdout).hookSpecificOutput.additionalContext;
  assert.match(ctx, /^GATE STATUS: test failing; 2 blocking check finding\(s\)/);
  assert.ok(Buffer.byteLength(ctx, 'utf8') <= 2048);

  const coldBg = await repo({
    [MANIFEST_FILE]: `${JSON.stringify({ id: 'fixture', surfaces: HARNESSES, brief: {}, agentHooks: { prompt: { backgroundIndex: true } } }, null, 2)}\n`,
    'src/keep.mjs': 'export const keep = 1;\n',
  });
  await git(['init', '-q', coldBg]);
  const bg1 = DELIVER('claude', prompt.claude('fix src/keep.mjs', coldBg));
  assert.equal(bg1.code, 0, bg1.text);
  assert.match(bg1.stderr, /background refresh started/);
  const lock1 = JSON.parse(await readFile(join(coldBg, '.simt', 'local', 'index-refresh.lock'), 'utf8'));
  assert.ok(Number.isFinite(lock1.startedAt));
});

test('CL09: the gate status header says when the record is from an earlier commit and stays silent about a stale pass', async () => {
  const { mkdir: mk } = await import('node:fs/promises');
  const root = await served();
  await mk(join(root, '.simt', 'local'), { recursive: true });
  const head = (await git(['-C', root, 'rev-parse', 'HEAD'])).stdout.trim();
  const record = { version: 1, at: Date.now(), rulesOk: true, hooksOk: true, gatesRun: 1, gatesTotal: 1, warnings: 0 };
  const header = async (extra) => {
    await writeFile(join(root, '.simt', 'local', 'check.json'), JSON.stringify({ ...record, ...extra }));
    const out = DELIVER('claude', prompt.claude('fix the keep helper in src/keep.mjs', root));
    assert.equal(out.code, 0, out.text);
    const ctx = JSON.parse(out.stdout).hookSpecificOutput.additionalContext;
    return ctx.split('\n', 1)[0];
  };

  assert.match(await header({ head, blocking: 2 }), /^GATE STATUS: 2 blocking check finding\(s\) — run `simt check`$/);
  assert.match(await header({ head: 'a'.repeat(40), blocking: 2 }), /^GATE STATUS: 2 blocking check finding\(s\) as of an earlier commit — run `simt check`$/);
  assert.match(await header({ head: null, blocking: 2 }), /as of an earlier commit/, 'a record with no head is older than the first commit');
  assert.doesNotMatch(await header({ head: 'a'.repeat(40), blocking: 0 }), /GATE STATUS/, 'a stale pass makes no claim');
});

test('GH13: post-tool-use micro-diagnostics detect secrets, fileLines, generated-region drift, and watcher diagnostics within 512B', async () => {
  const { mkdir: mk } = await import('node:fs/promises');
  const root = await repo({
    [MANIFEST_FILE]: `${JSON.stringify({
      id: 'fixture',
      surfaces: HARNESSES,
      agentHooks: { postEdit: { secrets: true, fileLines: true, generatedRegions: true, watcherDiagnostics: true } },
    }, null, 2)}\n`,
  });
  await mk(join(root, '.simt', 'local'), { recursive: true });
  await mk(join(root, 'src'), { recursive: true });

  // 1. Secret + fileLines + watcher diagnostics combined & bounded <= 512 bytes
  const bigBody = `${Array.from({ length: 805 }, (_, i) => `export const v${i} = ${i};`).join('\n')}\nconst token = "ghp_1234567890abcdef1234567890abcdef1234";\n`;
  await writeFile(join(root, 'src', 'big.mjs'), bigBody);
  await writeFile(
    join(root, '.simt', 'local', 'diagnostics.json'),
    JSON.stringify({ v: 1, files: { 'src/big.mjs': ['lint warning on line 806'] } }),
  );

  const postWrite = cli(['agent-hook', 'post-tool-use', '--harness', 'claude', '--root', root], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: { file_path: join(root, 'src', 'big.mjs'), content: bigBody },
      cwd: root,
    }),
  });
  assert.equal(postWrite.code, 0, postWrite.text);
  const out = JSON.parse(postWrite.stdout);
  const msg = out.hookSpecificOutput.additionalContext;
  assert.ok(Buffer.byteLength(msg, 'utf8') <= 512, `diagnostic exceeded 512 bytes: ${Buffer.byteLength(msg, 'utf8')}`);
  assert.match(msg, /secret:/);
  assert.match(msg, /file-lines: src\/big\.mjs has 806 lines/);
  assert.match(msg, /watcher: src\/big\.mjs/);

  // 2. Malformed generated region in AGENTS.md
  await writeFile(join(root, 'AGENTS.md'), '<!-- simt:begin -->\nunclosed generated block\n');
  const postGen = cli(['agent-hook', 'post-tool-use', '--harness', 'claude', '--root', root], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: join(root, 'AGENTS.md'), new_string: 'unclosed generated block' },
      cwd: root,
    }),
  });
  assert.equal(postGen.code, 0, postGen.text);
  const genMsg = JSON.parse(postGen.stdout).hookSpecificOutput.additionalContext;
  assert.match(genMsg, /generated-region: AGENTS\.md/);

  // 3. Clean short file produces no diagnostic injection
  await writeFile(join(root, 'src', 'ok.mjs'), 'export const ok = 1;\n');
  const cleanPost = cli(['agent-hook', 'post-tool-use', '--harness', 'claude', '--root', root], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: { file_path: join(root, 'src', 'ok.mjs'), content: 'export const ok = 1;\n' },
      cwd: root,
    }),
  });
  assert.equal(cleanPost.code, 0, cleanPost.text);
  assert.equal(cleanPost.stdout, '');
});

// Review 0007 CL06: the hook reads the manifest's own keys, with the check's exemptions.
test('the post-edit hook and check agree on a file for the tiers the manifest declares', async () => {
  const root = await repo({
    [MANIFEST_FILE]: `${JSON.stringify({
      id: 'fixture',
      surfaces: HARNESSES,
      limits: { fileLines: { warn: 400, error: 600, exclude: ['src/gen'], excludeTextFiles: true } },
      agentHooks: { postEdit: { secrets: false, fileLines: true, generatedRegions: false, watcherDiagnostics: false } },
    }, null, 2)}\n`,
  });
  const edit = async (path, body) => {
    await mkdir(join(root, ...path.split('/').slice(0, -1)), { recursive: true });
    await writeFile(join(root, path), body);
    const run = cli(['agent-hook', 'post-tool-use', '--harness', 'claude', '--root', root], {
      input: JSON.stringify({
        hook_event_name: 'PostToolUse',
        tool_name: 'Write',
        tool_input: { file_path: join(root, path), content: body },
        cwd: root,
      }),
    });
    assert.equal(run.code, 0, run.text);
    return run.stdout === '' ? '' : JSON.parse(run.stdout).hookSpecificOutput.additionalContext;
  };
  const lines = (n) => `${'x = 1\n'.repeat(n)}`;
  assert.equal(await edit('src/ok.py', lines(400)), '');
  assert.match(await edit('src/mid.py', lines(401)), /file-lines: src\/mid\.py has 401 lines \(> 400 review trigger\)/);
  assert.match(await edit('src/big.py', lines(601)), /file-lines: src\/big\.py has 601 lines \(> 600 ceiling\)/);
  assert.match(await edit('src/big.py', lines(1001)), /\(> 600 ceiling\)/);
  assert.equal(await edit('src/gen/out.py', lines(2000)), '', 'an excluded directory is excluded, not only an exact path');
  assert.equal(await edit('docs/notes.md', lines(2000)), '', 'excludeTextFiles applies');
  assert.match(await edit('docs/example.py', lines(2000)), /> 600 ceiling/, 'code under docs/ is counted');
  assert.equal(await edit('src/rendered.py', `# simt:generated\n${lines(2000)}`), '', 'a generated file is exempt');
  assert.match(await edit('src/mentions.py', `# the simt:generated marker\n${lines(2000)}`), /> 600 ceiling/);
});

test('the post-edit hook does not read keys the manifest does not define', async () => {
  const root = await repo({
    [MANIFEST_FILE]: `${JSON.stringify({
      id: 'fixture',
      surfaces: HARNESSES,
      limits: { fileLines: { warn: 1200, error: 1500, review: 100, max: 200 } },
      agentHooks: { postEdit: { secrets: false, fileLines: true, generatedRegions: false, watcherDiagnostics: false } },
    }, null, 2)}\n`,
  });
  await writeFile(join(root, 'a.py'), 'x = 1\n'.repeat(900));
  const run = cli(['agent-hook', 'post-tool-use', '--harness', 'claude', '--root', root], {
    input: JSON.stringify({
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_input: { file_path: join(root, 'a.py'), content: 'x = 1\n'.repeat(900) },
      cwd: root,
    }),
  });
  assert.equal(run.code, 0, run.text);
  assert.equal(run.stdout, '', 'a repository with warn: 1200 is not nagged from 800');
});
