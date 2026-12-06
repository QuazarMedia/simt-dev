// `simt finetune env` — the provisioning contract.
//
// The fast tests run the command against a stub python: the venv step creates the
// environment's bin/python - itself a stub that records its argv and fails in the
// shapes pip fails when the test names a failure - so every assertion below is about
// what the command does with the environment: where it lands, what .gitignore says,
// what pip is handed, and what a broken pin reports. The real provisioning (torch on
// cp314, networked) is slow and belongs to the slice evidence quoted from a real run,
// not to the default gate (ADR-003: focused tests are the default gate; a full suite
// runs only against a named trigger).

import assert from 'node:assert/strict';
import { chmodSync, existsSync, readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { DEFAULT_ENV_DIR, defaultRequirementsPath, gitignoreWithLocalState } from '../src/finetune/env.mjs';
import { CLI } from '../src/name.mjs';
import { git, simt, tempDir } from './fixture.mjs';

const ENV = { SIMT_DEV_WORKSPACE: 'off' };

// The stub python. The venv step (`-m venv DIR`) creates DIR/bin/python - itself a
// stub that records the argv it was spawned with (so the test can assert pip got
// exactly the pins file) and fails in pip's failure shapes when SIMT_STUB_PIP_FAIL
// names a package. SIMT_STUB_VENV_FAIL fails the venv step. Anything else exits 2.
// The heredoc is quoted so nothing expands at stub-creation; the inner stub's own
// variables expand when it runs.
const STUB_PYTHON = `#!/bin/sh
if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then
  if [ -n "$SIMT_STUB_VENV_FAIL" ]; then
    echo "stub: venv: command failed" >&2
    exit 1
  fi
  mkdir -p "$3/bin"
  cat > "$3/bin/python" <<'VEENVSTUB'
#!/bin/sh
printf '%s\\n' "$*" > "$(dirname "$0")/../pip-argv.txt"
if [ -n "$SIMT_STUB_PIP_FAIL" ]; then
  echo "ERROR: Could not find a version that satisfies the requirement $SIMT_STUB_PIP_FAIL (from versions: none)" >&2
  echo "ERROR: No matching distribution found for $SIMT_STUB_PIP_FAIL" >&2
  exit 1
fi
echo "stub: pip finished"
exit 0
VEENVSTUB
  chmod 755 "$3/bin/python"
  echo "stub: venv created"
  exit 0
fi
echo "stub: unsupported invocation: $*" >&2
exit 2
`;

async function setup() {
  const root = await tempDir('simt-finetune-env-');
  await git(['init', '-q'], { cwd: root });
  // The stub lives outside the repository it provisions, like the train stub: the
  // thing under test is the environment's shape, not a file the repo carries.
  const stubDir = await tempDir('simt-finetune-stub-');
  const python = join(stubDir, 'python');
  await writeFile(python, STUB_PYTHON);
  chmodSync(python, 0o755);
  const pins = join(stubDir, 'requirements.txt');
  await writeFile(pins, 'sentence-transformers>=3.0,<4\n');
  return { root, python, pins };
}

test('a dry run prints the plan and writes nothing', async () => {
  const { root, python } = await setup();
  const run = await simt(['finetune', 'env', '--root', root, '--python', python, '--json'], { cwd: root, env: ENV });
  assert.equal(run.code, 0, run.stderr);
  const doc = JSON.parse(run.stdout);
  assert.equal(doc.ok, true);
  assert.equal(doc.written, false);
  assert.equal(doc.dryRun, true);
  assert.equal(doc.envDir, join(root, DEFAULT_ENV_DIR));
  assert.ok(doc.requirements.endsWith(join('train', 'requirements.txt')), 'the default pins are the ones beside train.py');
  assert.equal(doc.next, `${CLI} finetune env --yes`);
  // Nothing on disk: no environment, no ignore entry.
  assert.equal(existsSync(join(root, '.simt')), false);
  assert.equal(existsSync(join(root, '.gitignore')), false);
});

test('an applied run provisions the environment, gitignores it, and names the next command', async () => {
  const { root, python, pins } = await setup();
  const run = await simt(
    ['finetune', 'env', '--root', root, '--python', python, '--requirements', pins, '--yes', '--json'],
    { cwd: root, env: ENV },
  );
  assert.equal(run.code, 0, run.stderr);
  const doc = JSON.parse(run.stdout);
  assert.equal(doc.ok, true);
  assert.equal(doc.written, true);
  assert.equal(doc.dryRun, false);
  assert.equal(doc.envDir, join(root, DEFAULT_ENV_DIR));
  assert.equal(doc.requirements, pins);
  assert.equal(doc.gitignoreUpdated, true);
  const envPython = join(root, DEFAULT_ENV_DIR, 'bin', 'python');
  assert.equal(doc.envPython, envPython);
  assert.equal(doc.next, `${CLI} finetune train --python ${envPython} --yes`);

  // The environment exists with the interpreter pip ran from, and pip got exactly
  // the pins file - no substitution, no extra arguments.
  assert.ok(existsSync(envPython));
  const pipArgv = readFileSync(join(root, DEFAULT_ENV_DIR, 'pip-argv.txt'), 'utf8').trim();
  assert.equal(pipArgv, `-m pip install -r ${pins}`);

  // The environment is gitignored: the entry is in .gitignore and git agrees.
  const gitignore = readFileSync(join(root, '.gitignore'), 'utf8');
  assert.ok(gitignore.split('\n').includes('.simt/local/'));
  const ignored = await git(['check-ignore', '-q', DEFAULT_ENV_DIR], { cwd: root }).then(
    () => 0,
    () => 1,
  );
  assert.equal(ignored, 0, '.simt/local/finetune-env must be ignored');
});

test('an existing .gitignore keeps its bytes, and a second run adds nothing', async () => {
  const { root, python, pins } = await setup();
  await writeFile(join(root, '.gitignore'), 'node_modules/\n');
  const run = await simt(
    ['finetune', 'env', '--root', root, '--python', python, '--requirements', pins, '--yes', '--json'],
    { cwd: root, env: ENV },
  );
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).gitignoreUpdated, true);
  const gitignore = readFileSync(join(root, '.gitignore'), 'utf8');
  assert.ok(gitignore.startsWith('node_modules/\n'), 'the pre-existing bytes are kept');
  assert.ok(gitignore.endsWith('.simt/local/\n'));

  const again = await simt(
    ['finetune', 'env', '--root', root, '--python', python, '--requirements', pins, '--yes', '--json'],
    { cwd: root, env: ENV },
  );
  assert.equal(again.code, 0, again.stderr);
  assert.equal(JSON.parse(again.stdout).gitignoreUpdated, false);
  assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), gitignore);
});

test('a .gitignore that already covers .simt/ is left byte for byte', async () => {
  const { root, python, pins } = await setup();
  const before = 'node_modules/\n.simt/\n';
  await writeFile(join(root, '.gitignore'), before);
  const run = await simt(
    ['finetune', 'env', '--root', root, '--python', python, '--requirements', pins, '--yes', '--json'],
    { cwd: root, env: ENV },
  );
  assert.equal(run.code, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).gitignoreUpdated, false);
  assert.equal(readFileSync(join(root, '.gitignore'), 'utf8'), before);
});

test('a pin that fails to install is a named blocker, never a substituted pin', async () => {
  const { root, python, pins } = await setup();
  const run = await simt(
    ['finetune', 'env', '--root', root, '--python', python, '--requirements', pins, '--yes'],
    { cwd: root, env: { ...ENV, SIMT_STUB_PIP_FAIL: 'sentence-transformers' } },
  );
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stderr, /sentence-transformers/, 'the blocker names the failing package');
  assert.match(run.stderr, /no substitute pin is ever tried/);
  // pip was still handed the pins file the command was given - the command never
  // tries another pin to get past the failure.
  const pipArgv = readFileSync(join(root, DEFAULT_ENV_DIR, 'pip-argv.txt'), 'utf8').trim();
  assert.equal(pipArgv, `-m pip install -r ${pins}`);
  // The environment is kept: pip is resumable, so a re-run after the blocker is
  // fixed installs only what is missing.
  assert.ok(existsSync(join(root, DEFAULT_ENV_DIR, 'bin', 'python')));
});

test('a missing requirements file is a usage error naming --requirements', async () => {
  const { root, python } = await setup();
  const run = await simt(
    ['finetune', 'env', '--root', root, '--python', python, '--requirements', join(root, 'nope.txt'), '--yes'],
    { cwd: root, env: ENV },
  );
  assert.equal(run.code, 2, run.stderr);
  assert.match(run.stderr, /requirements file not found/);
  assert.match(run.stderr, /--requirements/);
});

test('an interpreter that cannot be started is a usage error naming --python', async () => {
  const { root, pins } = await setup();
  const run = await simt(
    ['finetune', 'env', '--root', root, '--python', join(root, 'no-such-python'), '--requirements', pins, '--yes'],
    { cwd: root, env: ENV },
  );
  assert.equal(run.code, 2, run.stderr);
  assert.match(run.stderr, /cannot start/);
  assert.match(run.stderr, /--python/);
});

test('a venv step that fails is a run failure and leaves no environment', async () => {
  const { root, python, pins } = await setup();
  const run = await simt(
    ['finetune', 'env', '--root', root, '--python', python, '--requirements', pins, '--yes'],
    { cwd: root, env: { ...ENV, SIMT_STUB_VENV_FAIL: '1' } },
  );
  assert.equal(run.code, 1, run.stderr);
  assert.match(run.stderr, /venv creation failed/);
  assert.equal(existsSync(join(root, DEFAULT_ENV_DIR, 'bin', 'python')), false);
});

// ADR-297: the pins default is requirements.txt beside train.py in the installed
// @simt-dev/embed, found by the same bare-specifier resolution the trainer default
// uses. Asserted as a suffix, not against this checkout's own path: from a nested
// worktree the installed entry resolves through the parent checkout's node_modules,
// so the resolved bytes belong to whichever checkout holds the link - the layout a
// test runs from must not decide the assertion (ADR-031).
test('the default requirements resolve through the installed @simt-dev/embed', () => {
  const pins = defaultRequirementsPath();
  assert.ok(pins, 'a checkout links @simt-dev/embed, so the default must resolve');
  assert.ok(pins.endsWith(join('train', 'requirements.txt')), 'the pins are the ones beside train.py');
  assert.ok(existsSync(pins), 'the resolved pins file exists');
});

test('gitignoreWithLocalState: covering entries mean null, and a comment is not coverage', () => {
  for (const entry of ['.simt/local/', '.simt/local', '/.simt/local/', '/.simt/local', '.simt/', '.simt', '/.simt/', '/.simt']) {
    assert.equal(gitignoreWithLocalState(`node_modules/\n${entry}\n`), null, `${entry} must count as covered`);
  }
  // A comment mentioning the directory means nothing, and a similar path is not the
  // directory: the match is the exact line.
  assert.notEqual(gitignoreWithLocalState('# .simt/local is fine\n'), null);
  assert.notEqual(gitignoreWithLocalState('.simt/other\n'), null);

  const appended = gitignoreWithLocalState('');
  assert.ok(appended.includes('.simt/local/\n'));
  assert.ok(appended.startsWith('# Fine-tune trainer environment'));
  const kept = gitignoreWithLocalState('node_modules/\n');
  assert.ok(kept.startsWith('node_modules/\n'));
  assert.ok(kept.endsWith('.simt/local/\n'));
});