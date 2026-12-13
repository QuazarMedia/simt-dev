// The CI gate, as bytes a repo owns.
//
// Two things are being tested here, and the second is the one that is easy to skip.
//
// The first is that the file works: the locator is the same one the hook shim uses,
// so the gate cannot pass locally and fail to start in CI. The hook shim has its own
// test for that; this one asserts they are the SAME function's output, because two
// copies of a three-step resolution chain diverge the first time one of them is fixed.
//
// The second is that the file is readable by the person who has to approve it. A
// workflow is the first thing simt-dev ships that a human has to argue with in a
// review rather than merely receive. It says what it runs, it says the gate fails
// rather than passes when the tool is missing, and it does not tell the reader to go
// edit something in a repository they do not have.

import assert from 'node:assert/strict';
import { cmd, keepTemp } from './fixture.mjs';
import test from 'node:test';
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  renderWorkflow,
  planWorkflow,
  isOwnRepo,
  nodeFloor,
  nodeFloorMajor,
  ACTIONS,
  BUN_FALLBACK_VERSION,
  WORKFLOW_FILE,
  WORKFLOWS_DIR,
} from '../src/ci/workflow.mjs';
import { renderShim, EVENTS } from '../src/hooks/shim.mjs';
import { installCommands } from '../src/ecosystem/node-runner.mjs';
import { BIN_ENV, CLI, PACKAGE_NAME } from '../src/name.mjs';
import { renderLocator } from '../src/locate.mjs';
import { PACKAGE_ROOT } from '../src/workspace.mjs';
import { checkTargets } from '../src/projection/project.mjs';
import { LOCAL_BIN } from '../src/distribute/release.mjs';

import { CI, BIN, exec, run, actionsRepo, plainRepo } from './ci-fixture.mjs';
import { EXIT } from '../src/output/index.mjs';
import { assertClean } from './leaks.mjs';
// ---------------------------------------------------------------- the bytes

test('the workflow runs the gate, located by the same function the hook uses', () => {
  const yaml = renderWorkflow();
  assert.match(yaml, /check --root "\$ROOT"/);

  // One copy of the chain, in src/locate.mjs, and both surfaces get it from there. The
  // claim is not that the two files contain identical text - they cannot - it is that
  // neither of them spells out a resolution of its own. Two copies diverge the first
  // time one is fixed, and the symptom is a gate that passes on a laptop and cannot
  // start in CI.
  //
  // So: render the locator twice, once per surface with its own arguments, and require
  // the two renderings to be line-for-line equal apart from the three arguments that
  // are supposed to differ. The command (a hook runs gates, CI runs the check), the
  // subject (the hook's refusal is about the dispatcher, CI's about the tool), and the
  // remedy (the hook can be opted out of via `core.hooksPath`; CI cannot). Everything
  // else - the ordering, the unbound-variable guards, the three ways it refuses - is
  // the chain, and a difference in any of it is a divergence.
  const check = renderLocator('check --root "$ROOT"');
  const hook = renderLocator(`hooks run ${EVENTS[0]} --root "$ROOT"`, {
    subject: 'the dispatcher',
    remedy: 'REMEDY set SIMT_DEV_BIN to the simt-dev binary, or unset core.hooksPath to opt out',
  });
  const normalise = (text) =>
    text
      .replace(/hooks run \S+ --root "\$ROOT"/g, '<CMD>')
      .replace(/check --root "\$ROOT"/g, '<CMD>')
      .replace(/cannot locate [^.]+\./g, 'cannot locate <SUBJECT>.')
      .replace(/^.*REMEDY.*$/gm, '<REMEDY>')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#'));

  const mine = normalise(check);
  const theirs = normalise(hook);
  assert.ok(mine.length > 5, `expected a resolution chain, found ${mine.length} lines`);
  assert.deepEqual(theirs, mine, 'the CI locator and the hook locator have diverged');
  // The workflow re-indents the chain to sit inside a YAML block scalar, so compare
  // line by line rather than as one string. The remedy echo is the one line skipped:
  // it is an argument to `renderLocator`, not part of the chain, and the two surfaces
  // genuinely say different things there. What it has to agree on is named below.
  const carries = (text, lines, where) => {
    for (const line of lines.split('\n')) {
      if (line.trim() === '' || /REMEDY/.test(line)) continue;
      assert.ok(text.includes(line.trim()), `${where} does not carry this line of the shared locator:\n${line}`);
    }
  };
  carries(yaml, check, 'the workflow');
  carries(renderShim(EVENTS[0]), hook, 'the hook shim');
  // The package is published, so the remedy names the install that finds it. Which
  // install depends on the repo's kind: a devDependency where package.json exists (the
  // default here), the release binary into the repository where there is no
  // node_modules to pin in (ADR-098). The two must not be mixed, because each names
  // the one command that works for that repo. The workflow's install line is a
  // different surface and is checked below.
  assert.match(renderShim(EVENTS[0]), new RegExp(`set ${BIN_ENV} to the ${CLI} binary`));
  assert.match(renderShim(EVENTS[0]), /npm i -D simt-dev@/);
  assert.doesNotMatch(renderShim(EVENTS[0], { npm: false }), /npm i -D/);
  // The binary remedy downloads the asset for THIS machine into .simt/bin, and it must
  // not name a node install: the repo kind this remedy is for has no npm.
  const nonNpm = renderShim(EVENTS[0], { npm: false });
  assert.doesNotMatch(nonNpm, /npm i -g/);
  assert.match(nonNpm, /curl -fsSL/);
  assert.match(nonNpm, /\.simt\/bin\/simt/);
  assert.match(yaml, cmd('REMEDY run: npm i -D {cli}'));
});

test('a job that cannot find the tool fails rather than passes', () => {
  // The one outcome worse than a red build: a green tick from a check that never ran.
  // Every locator chain ends in a refusal with a non-zero exit, and the file says so,
  // because the next person to read this file is the one who has to believe it.
  const yaml = renderWorkflow();
  assert.match(yaml, cmd('cannot locate {cli}'));
  assert.match(yaml, /FAILS instead of passing/);
});

test('a repository without npm installs the release binary in CI and still runs the gate', () => {
  // S35, as ruled by ADR-098: a Gradle or Connect IQ repo has no node_modules to pin
  // simt-dev in, so CI downloads the release binary into the repository - verified
  // against the checksum published beside it - and the machine remedy names the same
  // bytes. The two must agree, or the gate passes in one place and cannot start in
  // the other. The binary needs no node, so the job must not install one: setup-node
  // would be the toolchain this channel exists to remove, present in the one place it
  // was not.
  const yaml = renderWorkflow({ own: false, npm: false });
  assert.doesNotMatch(yaml, /npm i -g/);
  assert.doesNotMatch(yaml, /setup-node/);
  assert.doesNotMatch(yaml, /npm ci/);
  // The platform comes from the machine (uname), never from a runner expression:
  // GitHub substitutes `${{ runner.os }}` into the script, where `$( … )` is a
  // command substitution that tries to EXECUTE "Linux" and `set -eu` refuses.
  // test/binary.test.mjs runs the rendered step, so this cannot come back quietly.
  assert.doesNotMatch(yaml, /\$\{\{\s*runner\./, 'the install step must derive its platform in the shell');
  // The download, its checksum verification, and the install into .simt/bin.
  assert.match(yaml, /simt-dev-[\d.]+-\$os-\$arch/);
  assert.match(yaml, /\.sha256/);
  assert.match(yaml, /openssl sha256/);
  assert.match(yaml, /\.simt\/bin\/simt/);
  // The locator finds the binary before PATH, and the remedy downloads it.
  assert.match(yaml, new RegExp(`${CLI} check|check --root`));
  assert.match(yaml, /REMEDY run: .*curl -fsSL/);
  assert.match(yaml, /releases\/download\/v[\d.]+/);
});

test("the own gate also runs on a push to main, because this repository merges locally (Q57)", () => {
  // `pull_request` alone asked a question this repository never answers: `main`
  // receives merges made in a checkout, so the merge commit that lands there is the
  // one commit no gate ever ran on. The adopting copy keeps the pull_request-only
  // ruling, which is that repository's decision to make.
  const own = renderWorkflow({ own: true });
  assert.match(own, /^on:\n {2}pull_request:\n {2}push:\n {4}branches: \[main\]$/m);
  // The timeout has to fit the slowest leg or it fails a passing run: macOS took
  // 4 min 28 s of a 5-minute budget before this changed.
  assert.match(own, /^ {4}timeout-minutes: 15$/m);
  assert.doesNotMatch(renderWorkflow(), /push:/, 'an adopting repo is not given a push trigger it did not ask for');
  assert.match(renderWorkflow(), /^ {4}timeout-minutes: 5$/m);
});

test('the own gate installs the devDependencies before the suite', () => {
  // The runner checks out with no node_modules, and the suite loads devDependencies:
  // the embed test imports onnxruntime-node from the embed workspace, the lint step
  // runs eslint. Without an install step the gate failed with ERR_MODULE_NOT_FOUND
  // before an assertion ran, and `main` stayed red on every gate run from at least
  // 2026-12-04 while every local run passed against an uncommitted node_modules.
  const own = renderWorkflow({ own: true });
  const lines = own.split('\n');
  const install = lines.indexOf('      - name: install dependencies');
  const tests = lines.indexOf('      - name: tests');
  assert.ok(install > 0, 'the install step is missing');
  assert.ok(tests > install, 'the suite must run after the install, or it fails on a missing module');
  // The command is the manager record's own - the same source the consumer template
  // reads - so this copy cannot drift into a manager the repo does not use.
  assert.ok(
    lines.includes(`        run: ${installCommands('npm').install}`),
    'the install must run the frozen manager command, not a bare install',
  );
  // The header used to claim there was nothing to install; that claim is what let
  // the step go missing, so the rendered bytes must not make it again.
  assert.doesNotMatch(own, /nothing to install/);
});

test('the workflow is gated on pull requests and does not rewrite itself', () => {
  const yaml = renderWorkflow();
  assert.match(yaml, /^on:\n {2}pull_request:$/m);
  assert.match(yaml, /never rewrites it/);
  assert.match(yaml, /^permissions:\n {2}contents: read$/m);
});

test('the workflow is shell a POSIX sh will accept, running the gate it says it runs', async () => {
  // A YAML syntax error is found on the adopting repo's first pull request, in public,
  // and a sh syntax error inside `run: |` is found at the same moment. `sh -n` on the
  // script body catches the second; the first is caught by asserting the block
  // scalar's content is indented past its key, which is what YAML actually requires.
  const yaml = renderWorkflow();
  const lines = yaml.split('\n');
  // The check step by name. The install step is a block scalar too, and the declared-gate
  // step follows the check, so neither "first" nor "last" finds the command this test is
  // about.
  const checkStep = lines.indexOf(`      - name: ${CLI} check`);
  assert.ok(checkStep > 0, 'the check step is missing');
  const runKey = lines.findIndex((l, i) => i > checkStep && /^ {8}run: \|$/.test(l));
  assert.ok(runKey > checkStep, 'the check step must use a block scalar');
  const body = [];
  for (const line of lines.slice(runKey + 1)) {
    if (line.trim() === '') { body.push(''); continue; }
    const indent = line.length - line.trimStart().length;
    if (indent < 10) break;
    body.push(line.slice(10));
  }
  assert.match(body.join('\n'), new RegExp(`${CLI} check|check --root`));

  const script = join(await mkdtemp(join(tmpdir(), 'simt-ci-sh-')), 'step.sh');
  keepTemp(join(script, '..'));
  await writeFile(script, body.join('\n'));
  await exec('sh', ['-n', script]);
});

test('the workflow runs the gates the repository declared (PR17)', () => {
  // `check` proves the projection; it says nothing about the tests this repository
  // declared. The dispatcher a push runs is the one that does, so CI runs the same one.
  const yaml = renderWorkflow({ gates: { preCommit: ['lint'], prePush: ['test'] } });
  assert.match(yaml, /- name: the declared pre-push gates/);
  assert.match(yaml, /# test: run by the same dispatcher a push runs/);
  assert.match(yaml, /hooks run pre-push --root "\$ROOT" <\/dev\/null/, 'the gate step must close stdin');

  // A repository that declares no gate gets no step: an empty run would pass and prove
  // nothing, which is worse than its absence.
  assert.doesNotMatch(renderWorkflow(), /declared pre-push gates/);
  assert.doesNotMatch(renderWorkflow({ gates: { preCommit: ['lint'], prePush: [] } }), /hooks run pre-push/);
});

test('init writes the gate step into the workflow when the repo declares a gate', async () => {
  const root = await actionsRepo({
    'package.json': JSON.stringify({
      name: 'fx',
      private: true,
      scripts: { test: 'node --test', lint: 'node --check a.mjs' },
      devDependencies: { [PACKAGE_NAME]: '0.0.0' },
    }),
    'a.mjs': 'export const a = 1;\n',
  });
  await exec(process.execPath, [BIN, 'init', '--yes', '--surfaces', 'cursor'], {
    cwd: root,
    env: { ...process.env, NO_COLOR: '1' },
  });
  const written = await readFile(join(root, WORKFLOW_FILE), 'utf8');
  assert.match(written, /hooks run pre-push --root "\$ROOT" <\/dev\/null/);
  assert.match(written, /# test: run by the same dispatcher/);
});

test('the workflow ships nothing only its author can act on', () => {
  assertClean(WORKFLOW_FILE, renderWorkflow());
});

test('the workflow names a command this package actually installs', () => {
  // `simt sync` did not exist and 102 remedy strings said to run it. The command here
  // is the tool's own, and the package name is the one in package.json.
  assert.match(renderWorkflow(), new RegExp(`npm i -D ${PACKAGE_NAME.replace('/', '\\/')}`));
  // The command moved and the project name did not, so the old guard - 'the bare word
  // simt must not appear' - no longer means anything: it would forbid the command itself.
  // What is worth forbidding is the OLD spelling surviving in the rendered gate.
  assert.doesNotMatch(renderWorkflow(), /\bsimt-dev (?:check|sync|hooks|ci)\b/, 'the rendered gate still names the old command');
});

// ---------------------------------------------------------------- when it applies

test('a repo that runs Actions and has no gate is offered one', async () => {
  const plan = await planWorkflow(await actionsRepo());
  assert.equal(plan.action, 'create');
  assert.equal(plan.file, WORKFLOW_FILE);
  assert.equal(plan.reason, null);
});

test('a repo with no .github is left alone, and told why', async () => {
  // Creating that directory starts running jobs on pull requests the team did not ask
  // for. A skip with a stated reason is a decision they can reverse; a silent
  // directory is one they discover from a failing build.
  const plan = await planWorkflow(await plainRepo());
  assert.equal(plan.action, 'skip');
  assert.match(plan.reason, /no \.github\/workflows directory/);
});

test('a file that is already there is never counted as needing a write', async () => {
  const root = await actionsRepo({ [WORKFLOW_FILE]: 'name: ours\n' });
  const plan = await planWorkflow(root);
  assert.equal(plan.action, 'unchanged');
  // Read-only on purpose. Rewriting a repo's CI would delete jobs this tool cannot see,
  // and a gate that inspects a file it also owns would report its own drift forever.
  assert.equal(plan.bytes, Buffer.byteLength('name: ours\n'));
});

// ---------------------------------------------------------------- end to end

test('init writes the workflow into a repo that runs Actions, and says so', async () => {
  const root = await actionsRepo();
  // Both streams, because they answer different questions. The plan goes to stdout:
  // it is the thing the reader approves. `wrote` goes to stderr: it is advice about
  // what just happened to their disk, and a caller piping stdout to a file should not
  // find it there.
  const { stdout, stderr } = await exec(process.execPath, [BIN, 'init', '--yes', '--surfaces', 'cursor'], {
    cwd: root,
    env: { ...process.env, NO_COLOR: '1' },
  });

  const written = await readFile(join(root, WORKFLOW_FILE), 'utf8');
  assert.equal(written, renderWorkflow());
  // Every file init creates is named in the plan it printed, so it is a file the reader
  // approved rather than one they find in the diff afterwards.
  assert.match(stdout, new RegExp(`create\\s+${WORKFLOW_FILE.replace(/\//g, '\\/')}`));
  assert.match(stderr, new RegExp(`wrote\\s+${WORKFLOW_FILE.replace(/\//g, '\\/')}`));
});

test('init writes the release-binary install into a Gradle repo with no package.json', async () => {
  // S35, as ruled by ADR-098: the fixture is a real Gradle repository — no package.json,
  // so there is no node_modules to pin simt-dev in. init must detect that and write the
  // workflow whose CI downloads the release binary the machine remedy names, not a node
  // install that would fail in this repo. The gate still runs from it.
  const root = await mkdtemp(join(tmpdir(), 'simt-ci-'));
  keepTemp(root);
  await exec('git', ['init', '-q', '.'], { cwd: root });
  await mkdir(join(root, WORKFLOWS_DIR), { recursive: true });
  await writeFile(join(root, WORKFLOWS_DIR, 'build.yml'), 'name: build\n');
  await writeFile(join(root, 'build.gradle'), 'plugins {}\n');

  const { stdout } = await exec(process.execPath, [BIN, 'init', '--yes', '--surfaces', 'cursor'], {
    cwd: root,
    env: { ...process.env, NO_COLOR: '1' },
  });

  const written = await readFile(join(root, WORKFLOW_FILE), 'utf8');
  assert.equal(written, renderWorkflow({ own: false, npm: false }));
  assert.doesNotMatch(written, /npm i -g/);
  assert.match(written, /\.simt\/bin\/simt/);
  assert.match(stdout, new RegExp(`create\\s+${WORKFLOW_FILE.replace(/\//g, '\\/')}`));
});

test('init is dry-run by default, and then it still writes nothing', async () => {
  const root = await actionsRepo();
  const { stdout } = await exec(process.execPath, [BIN, 'init'], { cwd: root, env: { ...process.env, NO_COLOR: '1' } });
  assert.match(stdout, /create\s+\.github\/workflows\/simt-dev-check\.yml/);
  await assert.rejects(readFile(join(root, WORKFLOW_FILE), 'utf8'));
});

test('init leaves a repo with no .github exactly as it found it', async () => {
  const root = await plainRepo();
  const { stdout } = await exec(process.execPath, [BIN, 'init', '--yes'], {
    cwd: root,
    env: { ...process.env, NO_COLOR: '1' },
  });
  await assert.rejects(readFile(join(root, WORKFLOW_FILE), 'utf8'), 'the workflow was written to a repo with no CI');
  await assert.rejects(readFile(join(root, '.github', 'workflows'), 'utf8'));
  // The skip states its reason and the way out, so "not offered" is distinguishable
  // from "this repo does not use GitHub Actions".
  assert.match(stdout, /skip\s+\.github\/workflows\/simt-dev-check\.yml\s+no \.github\/workflows directory/);
  assert.match(stdout, /create \.github\/workflows\/ first/);
});

test('check offers the gate file to an Actions repo without failing it', async () => {
  // The file is written once by `init` at adoption, and a repo that does not have it
  // has declined the offer: the absence is reported with its remedy, and the
  // decision does not red the gate.
  const ungated = await actionsRepo();
  const first = await exec(process.execPath, [BIN, 'check'], { cwd: ungated, env: { ...process.env, NO_COLOR: '1' } }).catch(
    (e) => e,
  );
  assert.match(first.stdout, /OPTIONAL\s+\.github\/workflows\/simt-dev-check\.yml/);
  // A finding whose fix the reader has to guess at is a finding that gets skipped.
  assert.match(first.stdout, cmd('remedy: {cli} init --yes'));

  await exec(process.execPath, [BIN, 'init', '--yes', '--surfaces', 'cursor'], { cwd: ungated, env: { ...process.env, NO_COLOR: '1' } });
  const gated = await exec(process.execPath, [BIN, 'check'], { cwd: ungated, env: { ...process.env, NO_COLOR: '1' } });
  assert.doesNotMatch(gated.stdout, /simt-dev-check\.yml/);

  // And the absence alone cannot red a repo: with everything else current, deleting
  // the gate file leaves the check green. A resolved exec is the green: execFile
  // rejects on a non-zero exit.
  await rm(join(ungated, WORKFLOW_FILE));
  const optional = await exec(process.execPath, [BIN, 'check'], { cwd: ungated, env: { ...process.env, NO_COLOR: '1' } });
  assert.match(optional.stdout, /OPTIONAL\s+\.github\/workflows\/simt-dev-check\.yml/);
});

test('the gate never inspects the contents of a workflow it did not write', async () => {
  // A repo that adds its own deployment job, or reorders the steps, is not drifting.
  // Reporting that would make `check` permanently red with no fix except re-running
  // init, which is the failure mode a gate nobody trusts ends up in.
  const root = await actionsRepo({ [WORKFLOW_FILE]: 'name: ours\non: push\n' });
  const found = await exec(process.execPath, [BIN, 'check'], { cwd: root, env: { ...process.env, NO_COLOR: '1' } }).catch(
    (e) => e,
  );
  // The repo is red here for its missing AGENTS.md, which this file has nothing to do
  // with. Only the workflow's absence from the output is the claim under test.
  assert.doesNotMatch(found.stdout, /simt-dev-check\.yml/);
  assert.equal((await planWorkflow(root)).action, 'unchanged');
});

test('a repo with no .github is not told to have a workflow', async () => {
  const root = await plainRepo();
  const { stdout } = await exec(process.execPath, [BIN, 'check'], { cwd: root, env: { ...process.env, NO_COLOR: '1' } }).catch(
    (e) => e,
  );
  assert.doesNotMatch(stdout, /simt-dev-check\.yml/);
});

// ------------------------------------------------------- the one exception

test('a repository that adopted simt-dev is not mistaken for simt-dev', async () => {
  // The whole exception is one comparison, and the failure it must not have is the
  // catastrophic one: an adopting repo recognised as the template's own repo, whose
  // CI this tool then rewrites. A fresh temp repo has to be "not ours", and so does a
  // path inside this repository's parent - which is a different repository.
  assert.equal(isOwnRepo(PACKAGE_ROOT), true);
  assert.equal(isOwnRepo(await plainRepo()), false);
  assert.equal(isOwnRepo(await actionsRepo()), false);
  assert.equal(isOwnRepo(join(PACKAGE_ROOT, '..')), false);
  assert.equal(isOwnRepo(`${PACKAGE_ROOT}/rules`), false);
});

test('simt-dev\'s own repository refreshes its copy; every other one never does', async () => {
  const stale = renderWorkflow().replace('node-version', 'node-version-was');
  assert.notEqual(stale, renderWorkflow(), 'the fixture must actually differ');

  // The template's own repo: a copy that no longer matches is drift, and it is
  // reported as such rather than left for the next person to notice in a diff.
  const own = await planWorkflow(PACKAGE_ROOT);
  assert.equal(own.own, true);

  // Everyone else: same bytes, same verdict - `unchanged`. This is the ruling the
  // exception narrows, and the assertion that it still holds for every adopting repo
  // is the reason the exception is allowed to exist at all.
  const consumer = await actionsRepo({ [WORKFLOW_FILE]: stale });
  const plan = await planWorkflow(consumer);
  assert.equal(plan.own, false);
  assert.equal(plan.action, 'unchanged');
  assert.equal(plan.reason, null);
});

test('simt-dev\'s own copy is current on disk, and check says so', async () => {
  // The guard that makes the refresh real: this file is committed, and the whole point
  // of the exception is that a template change must not land with a copy still
  // describing the old gate. Nothing else in the tool can catch that - a consumer's
  // workflow is deliberately never compared - so this is the one place it is checked.
  const onDisk = await readFile(join(PACKAGE_ROOT, WORKFLOW_FILE), 'utf8');
  assert.equal(
    onDisk,
    renderWorkflow({ own: true }),
    `the committed copy in simt-dev\'s own repo is not what the renderer produces; run: node scripts/ci.mjs --yes`,
  );
  const plan = await planWorkflow(PACKAGE_ROOT);
  assert.equal(plan.action, 'unchanged');
  assert.equal(plan.reason, null);

  // And `check`, run from a scratch cwd with this repo as the target, must not report
  // it. A drift finding here would be the one finding nothing could fix.
  const found = await exec(process.execPath, [BIN, 'check', '--root', PACKAGE_ROOT], {
    cwd: PACKAGE_ROOT,
    env: { ...process.env, NO_COLOR: '1' },
  }).catch((e) => e);
  assert.doesNotMatch(found.stdout, /simt-dev-check\.yml/);
});

test('the own copy explains the exception in its own bytes', async () => {
  // A reader of this file in this repository has to be able to tell what a diff means
  // without opening a decision record. That is the whole reason the header exists, so
  // the claims it makes are asserted rather than assumed.
  const own = renderWorkflow({ own: true });
  assert.match(own, /refreshed by it/);
  assert.match(own, /a diff\n# here means the GATE changed/);
  assert.match(own, /node scripts\/ci\.mjs --yes/);
  // ...and must not claim the adopting repo's promise, which does not hold here.
  assert.doesNotMatch(own, /never rewrites it/);

  const theirs = renderWorkflow();
  assert.match(theirs, /never rewrites it/);
  assert.doesNotMatch(theirs, /refreshed by it/);
});

test('the floor is one number in engines, and the templates run its major (S47)', async () => {
  const pkg = JSON.parse(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.engines.node, '>=24.0.0');
  assert.equal(nodeFloor(), '24.0.0');
  // The templates install the floor's major, not the floor itself: `setup-node`
  // resolves a bare major to the newest release of it, and the first release of
  // a major can carry stderr warnings its successors dropped.
  const consumer = renderWorkflow();
  const own = renderWorkflow({ own: true });
  assert.match(consumer, new RegExp(`node-version: '${nodeFloorMajor()}'`));
  assert.match(own, new RegExp(`node: \\['${nodeFloorMajor()}', '26'\\]`));
  assert.match(own, /node-version: '\$\{\{ matrix\.node \}\}'/);
  assert.match(await readFile(join(PACKAGE_ROOT, 'README.md'), 'utf8'), /Node >= 24\.0\.0/);
});

test('every action is pinned to the commit that runs it, with the release beside it (S48)', () => {
  // A tag is a name that moves: `actions/checkout@v4` is whatever that project
  // published under the name today, so the bytes executing a gate are not the bytes
  // the adopting repository reviewed. Both templates, because the adopting copy is the
  // one nobody in this repository can see after `init`.
  for (const [label, yaml] of [['own', renderWorkflow({ own: true })], ['adopting', renderWorkflow()]]) {
    const uses = [...yaml.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    assert.ok(uses.length > 0, `${label}: no actions to check`);
    for (const ref of uses) {
      assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${label}: ${ref} is not a commit SHA`);
    }
    // The comment is what makes a pinned SHA reviewable - a reader cannot tell what
    // `11d5960a` is, and an unpinned-looking line invites somebody to "fix" it back.
    for (const line of yaml.split('\n').filter((l) => /uses: /.test(l))) {
      assert.match(line, /@[0-9a-f]{40} # v\d+\.\d+\.\d+$/, `${label}: a pin with no release comment: ${line}`);
    }
  }
});

test('the pin and its release name the same commit Dependabot would', () => {
  // The pairs are stated in the source table, so a reader can check them without a
  // network call. A SHA and a release that disagree is the failure the comment
  // invites: the line reads as pinned to v4.4.0 and is not.
  assert.deepEqual(ACTIONS, {
    checkout: { repo: 'actions/checkout', commit: '3d3c42e5aac5ba805825da76410c181273ba90b1', release: 'v7.0.1' },
    setupNode: { repo: 'actions/setup-node', commit: '49933ea5288caeca8642d1e84afbd3f7d6820020', release: 'v4.4.0' },
    // Consumer-only, and pinned all the same: a floating third-party tag in a workflow
    // this repository wrote is a change nobody reviewed.
    setupBun: { repo: 'oven-sh/setup-bun', commit: '0c5077e51419868618aeaa5fe8019c62421857d6', release: 'v2.2.0' },
  });
  // 40 hex characters is what makes it a commit id at all; the tag form this replaced
  // was a mutable name of the same length, which is the whole difference.
  for (const { commit } of Object.values(ACTIONS)) {
    assert.match(commit, /^[0-9a-f]{40}$/);
  }
});

test('the own gate runs on both platforms ADR-012 claims (S48)', () => {
  // ADR-012 ruled that CI verifies on `macos-latest` and `ubuntu-latest`, and until
  // this matrix landed that sentence was false in the one repository that could make
  // it true. Nothing read it: `package.json` declares `os` for npm to enforce, and no
  // check here ever ran a test on a second platform.
  const own = renderWorkflow({ own: true });
  assert.match(own, /os: \['ubuntu-latest', 'macos-latest'\]/);
  // `runs-on` is derived from the matrix rather than written twice, so a job cannot
  // expand to six combinations that all run on one of them.
  assert.match(own, /^ {4}runs-on: \$\{\{ matrix\.os \}\}$/m);
  assert.doesNotMatch(own, /^ {4}runs-on: ubuntu-latest$/m);
  // Windows stays out: ADR-012 dropped it, and "add the third runner" is the request
  // that comes next if nobody writes down why there are two.
  assert.doesNotMatch(own, /windows/);
  // And a job that names a matrix has to say which axis it is on, or six runs render
  // as six identical rows in the checks list.
  assert.match(own, /^ {4}name: \$\{\{ matrix\.os \}\} node \$\{\{ matrix\.node \}\}$/m);
});

test('the adopting gate stays on one platform and the floor (S48)', () => {
  // The macOS claim is about this repository's own gate. An adopting repository's
  // runner is its own decision, and doubling a stranger's CI bill to satisfy a record
  // written here would be this tool deciding for them.
  const yaml = renderWorkflow();
  assert.match(yaml, /^ {4}runs-on: ubuntu-latest$/m);
  assert.doesNotMatch(yaml, /matrix:/);
  assert.match(yaml, new RegExp(`^ {4}name: ${CLI} check$`, 'm'));
});

test('the own copy runs a gate this repository can actually pass', async () => {
  // This repository adopts itself, so the generated AGENTS.md region is current. `simt
  // check` is still red on this repository's own findings (package-lock.json over the
  // file-length ceiling, no packageManager pin), and a CI job that is red the day it
  // lands is worse than no job: it teaches the reader to ignore the thing they added in
  // order to stop ignoring things. The file must say that, not the old claim that the
  // repository never adopted itself.
  const own = renderWorkflow({ own: true });
  assert.match(own, /adopts itself/);
  assert.match(own, /packageManager pin/);
  assert.doesNotMatch(own, /never self-adopted/);
  assert.doesNotMatch(own, /run: \|/);
  assert.match(own, /run: npm test/);
  assert.match(own, /run: npm run lint/);
  // Every command it names has to exist in this repository, and that is checkable:
  // the two are the same checks `.githooks/pre-push` already runs before a push.
  const hook = await readFile(join(PACKAGE_ROOT, '.githooks', 'pre-push'), 'utf8');
  assert.match(hook, /npm test/);
  assert.match(hook, /npm run lint/);
  for (const script of ['test', 'lint', 'build:sea', 'verify:wheel']) {
    assert.match(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8'), new RegExp(`"${script}":`));
  }
});

test('the gate script runs the tier view, and test:all names its files', async () => {
  // `npm test` is the pre-push gate (ADR-259): it runs the `gate` view - every test file
  // except benches and studio. The exclusion is a name-prefix classification in
  // `test/tier.mjs`, not a pattern here: a narrowing glob in package.json is how a suite
  // goes to 700 tests and nobody notices for a month, and the view keeps the gate from
  // paying minutes for benches and flaking on studio's wall-clock ceilings.
  const pkg = JSON.parse(await readFile(join(PACKAGE_ROOT, 'package.json'), 'utf8'));
  assert.equal(
    pkg.scripts.test,
    'node scripts/run-tests.mjs gate',
    'the gate script must run the tier view, so the exclusion stays classified in test/tier.mjs',
  );

  // `test:all` is the full suite for named triggers. It must run every test file in
  // `test/`. Two shapes are acceptable: a glob pattern on the command line (which must
  // cover every file), or a `.mjs` script that manages its own file list internally
  // (which must readdir the test directory). A bare directory argument is never
  // acceptable: `node --test test/` resolves as a module path below Node 26.
  const all = pkg.scripts['test:all'].split(/\s+/).filter((arg) => !arg.startsWith('-'));
  assert.ok(all.length > 0, 'test:all passes nothing to the runner');

  const isScript = all.some((arg) => arg.endsWith('.mjs'));
  if (!isScript) {
    for (const pattern of all) {
      assert.doesNotMatch(
        pattern,
        /\/$/,
        `"${pattern}" is a directory: node --test resolves it as a module path below 26`,
      );
    }

    const files = (await readdir(join(PACKAGE_ROOT, 'test'))).filter((f) => f.endsWith('.test.mjs'));
    const matches = (pattern) =>
      new RegExp(
        `^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '[^/]*')}$`,
      );
    const uncovered = files.filter(
      (f) => !all.some((p) => matches(p).test(`test/${f}`)),
    );
    assert.deepEqual(
      uncovered,
      [],
      `test:all does not run ${uncovered.join(', ')}; a narrowing pattern drops tests silently`,
    );
  }
});

test('the own copy ships nothing a reader outside this repository cannot act on', async () => {
  // Deliberately NOT `assertClean`: the own copy names `src/ci/workflow.mjs` on
  // purpose, because it lives in the one repository where that path resolves for its
  // reader. What it must not carry is this estate's repository names, which is the
  // half of `assertClean` that applies to every copy.
  const { LEAKS, AUTHOR_ADDRESSED } = await import('./leaks.mjs');
  const own = renderWorkflow({ own: true });
  for (const { re, what } of [...LEAKS, ...AUTHOR_ADDRESSED]) {
    const m = re.exec(own);
    assert.equal(m, null, `simt-dev's own gate copy ships ${what}: ${JSON.stringify(m?.[0])}`);
  }
});

test('a stale copy in simt-dev\'s own repository is reported, with the fix named', async () => {
  // This is the only test in the suite that writes to the repository it runs in, and
  // the reason is that the behaviour has no fixture. The drift finding is reachable
  // only when `isOwnRepo` is true, and the only directory that satisfies that is the
  // package root itself - so a temp repo cannot produce this case at all. The restore
  // is in a `finally` for the same reason: a thrown assertion must not leave a tracked
  // file different from the commit it came from.
  //
  // Without this, the exception would be a claim about a code path nothing exercises:
  // the copy could stop matching the renderer and `check` would stay quiet, which is
  // the exact drift the exception exists to prevent.
  const path = join(PACKAGE_ROOT, WORKFLOW_FILE);
  const before = await readFile(path, 'utf8');
  try {
    // A token this template owns, so the edit is a drift rather than a no-op. It used
    // to be `runs-on: ubuntu-latest`, which the macOS matrix (S48) removed.
    await writeFile(path, before.replace('timeout-minutes: 15', 'timeout-minutes: 9'));
    const plan = await planWorkflow(PACKAGE_ROOT);
    assert.equal(plan.action, 'refresh');
    assert.match(plan.reason, /gate template has changed/);

    const red = await exec(process.execPath, [BIN, 'check', '--root', PACKAGE_ROOT], {
      cwd: PACKAGE_ROOT,
      env: { ...process.env, NO_COLOR: '1' },
    }).catch((e) => e);
    assert.match(red.stdout, /DRIFT\s+\.github\/workflows\/simt-dev-check\.yml/);
    assert.match(red.stdout, /remedy: node scripts\/ci\.mjs --yes/);

    // And the fix is the thing that clears it. `--yes` because `ci` writes like every
    // other writer in this tool: shown first, changed only when told.
    await exec(process.execPath, [CI, '--yes'], { cwd: PACKAGE_ROOT, env: { ...process.env, NO_COLOR: '1' } });
    assert.equal(await readFile(path, 'utf8'), renderWorkflow({ own: true }));
    assert.equal((await planWorkflow(PACKAGE_ROOT)).action, 'unchanged');
  } finally {
    await writeFile(path, before);
  }
});

test('the own gate\'s own copy is checked with a command that can fail', async () => {
  // The step this guards is the one whose comment says the drift would otherwise land
  // unnoticed, and it ran `ci` — which previews and exits 0. So the step printed the
  // drift it exists to catch and passed. A check that cannot fail is not a check, and
  // this is the only place in the tool where that shape is load-bearing.
  const yaml = renderWorkflow({ own: true });
  assert.match(
    yaml,
    /run: node scripts\/ci\.mjs --check/,
    'the own gate must run the form that can fail, or the step is decoration',
  );
  // And not both spellings: a bare script invocation left in the file would be the same
  // step described twice, one of which still passes on drift.
  assert.doesNotMatch(yaml, /run: node scripts\/ci\.mjs$/m);
});

test('`ci --check` exits non-zero on a stale copy and shows what changed', async () => {
  // Same constraint as the test above: the case is only reachable when `isOwnRepo` is
  // true, and the only directory that satisfies that is the package root. Same `finally`,
  // same reason — a thrown assertion must not leave a tracked file changed.
  const path = join(PACKAGE_ROOT, WORKFLOW_FILE);
  const before = await readFile(path, 'utf8');
  try {
    // A current copy first: `--check` on a clean tree must be silent, or the step would
    // fail every push and be turned off, which is how a real gate gets deleted.
    const clean = await run(['--check'], { cwd: PACKAGE_ROOT });
    assert.equal(clean.code, 0, clean.stdout + clean.stderr);
    assert.match(clean.stdout, /current\s+\.github\/workflows/);

    await writeFile(path, `${before}\n# a hand edit that drifts the copy\n`);
    const stale = await run(['--check'], { cwd: PACKAGE_ROOT });
    assert.equal(stale.code, EXIT.FAIL, 'a stale copy must fail the step that exists to catch it');
    assert.match(stale.stdout, /a hand edit that drifts the copy/);
    // The diff is the reason `--check` is worth more than an exit code: the reader is
    // the author of the template change, and the question is what they changed.
    assert.match(stale.stdout, /^--- a\/\.github\/workflows\/simt-dev-check\.yml$/m);
    assert.match(stale.stdout, /^\+\+\+ b\/\.github\/workflows\/simt-dev-check\.yml$/m);
    assert.match(stale.stdout, /^-\# a hand edit that drifts the copy$/m);
    assert.match(stale.stdout, /apply with: node scripts\/ci\.mjs --yes/);

    // And `--json --check` says the same thing, so a caller is not left reading prose.
    const asJson = await run(['--check', '--json'], { cwd: PACKAGE_ROOT });
    assert.equal(asJson.code, EXIT.FAIL);
    const doc = JSON.parse(asJson.stdout);
    assert.equal(doc.ok, false, 'ok must agree with the exit code (ADR-035)');
    assert.match(doc.remedy, /node scripts\/ci\.mjs --yes/);
    // The plan carries both sides of the comparison so the verdict and the diff cannot
    // disagree; a JSON payload is not the place for two copies of a workflow file.
    assert.equal(doc.files.some((f) => 'source' in f || 'text' in f), false);

    // `--check` never writes, whatever else it is given. A check that repairs is a
    // second writer, and ADR-036 is why a command does not get to be one by accident.
    const stillStale = await readFile(path, 'utf8');
    assert.match(stillStale, /a hand edit that drifts the copy/);
  } finally {
    await writeFile(path, before);
  }
});

test('`ci --diff` shows the drift as unified diffs and writes nothing', async () => {
  // Same constraint as the two tests above: the drift case exists only in this
  // checkout, so the mutation lives in this file — tests in one file run in
  // order, while a drift staged from a parallel test file races every assertion
  // here that reads the same copy (plan 0003 R50). Same `finally`, same reason.
  const path = join(PACKAGE_ROOT, WORKFLOW_FILE);
  const before = await readFile(path, 'utf8');
  try {
    await writeFile(path, `${before}\n# a hand edit that drifts the copy\n`);

    const text = await run(['--diff'], { cwd: PACKAGE_ROOT });
    assert.equal(text.code, 0, text.stdout + text.stderr);
    assert.match(text.stdout, /^diff --git a\/\.github\/workflows\/simt-dev-check\.yml/m);
    // The before side is the drift on disk and the after side is the render, so
    // the hand edit is what the run would take back out.
    assert.match(text.stdout, /^-# a hand edit that drifts the copy$/m);

    // The same bytes in the document: a caller that cannot read them from JSON
    // has one question with two answers.
    const asJson = await run(['--diff', '--json'], { cwd: PACKAGE_ROOT });
    assert.equal(asJson.code, 0, asJson.stdout + asJson.stderr);
    const doc = JSON.parse(asJson.stdout);
    assert.equal(typeof doc.diff, 'string', '--json --diff must carry a diff field');
    assert.match(doc.diff, /^-# a hand edit that drifts the copy$/m);

    // A display flag: the drift is still on disk after both runs.
    assert.match(await readFile(path, 'utf8'), /a hand edit that drifts the copy/);
  } finally {
    await writeFile(path, before);
  }
});

test('`ci --json` emits exactly one document in every mode, including --dry-run', async () => {
  // `--json --dry-run` used to print nothing: the JSON branch was guarded by
  // `yes !== true && dryRun !== true`, so the one combination a script reaches for was
  // the one combination with no document. ADR-035 requires one document under `--json`.
  //
  // Run in this repository, on a stale copy, and not in a fixture. A temp repo cannot
  // reach this code: `isOwnRepo` is false there, so every mode takes the refusal path
  // and prints a perfectly good document — which is how a test about the plan printed
  // a document for the wrong reason and passed with the guard restored.
  const path = join(PACKAGE_ROOT, WORKFLOW_FILE);
  const before = await readFile(path, 'utf8');
  try {
    await writeFile(path, `${before}\n# a hand edit that drifts the copy\n`);
    for (const args of [
      ['--json'],
      ['--json', '--dry-run'],
      ['--json', '--check'],
      ['--json', '--yes', '--dry-run'],
    ]) {
      const got = await run(args, { cwd: PACKAGE_ROOT });
      const label = args.join(' ');
      assert.ok(got.stdout.trimStart().startsWith('{'), `${label} printed no document. Got: ${got.stdout.slice(0, 120)}`);
      let doc;
      assert.doesNotThrow(() => (doc = JSON.parse(got.stdout)), `${label} printed an unparseable document`);
      assert.equal(doc.written, false, `${label} must not write`);
      // `ok` agrees with the exit code, or one of the two is a lie (ADR-035).
      assert.equal(doc.ok, got.code === 0, `${label}: ok and the exit code disagree`);
    }
  } finally {
    await writeFile(path, before);
  }
});

test('ci writes the own copy, is dry-run by default, and says when it is current', async () => {
  const { stdout } = await exec(process.execPath, [CI], {
    cwd: PACKAGE_ROOT,
    env: { ...process.env, NO_COLOR: '1' },
  });
  assert.match(stdout, /current\s+\.github\/workflows\/simt-dev-check\.yml/);

  // The plan is shown before anything changes, and nothing changes without --yes. The
  // file it would write is the same file, so this asserts the shape of the promise
  // rather than re-doing a write that would dirty the tree.
  const json = JSON.parse(
    (await exec(process.execPath, [CI, '--json'], { cwd: PACKAGE_ROOT, env: { ...process.env, NO_COLOR: '1' } })).stdout,
  );
  assert.equal(json.ok, true);
  assert.equal(json.action, 'unchanged');
  assert.equal(json.written, false);
});

test('ci refuses a repository that adopted simt-dev, and names the command that owns it', async () => {
  // A reader who runs this in an adopting repo has almost certainly been told to run
  // it by a remedy somewhere. The useful answer is which command does exist there.
  //
  // It is also an error, which this test used to say it was not. A refusal reported
  // as `ok: true` and exit 0 is a document asserting that the request succeeded while
  // the text beside it says it was refused — and a caller reading `ok` had no way to
  // know which one the writer meant. `EXIT.UNSUPPORTED` is the code for "cannot be
  // satisfied in this repository", which is exactly the situation, and it is the same
  // code ADR-035 requires `ok` to agree with.
  const root = await actionsRepo();
  const refused = await run(['--yes'], { cwd: root });
  assert.equal(refused.code, EXIT.UNSUPPORTED, refused.stderr);
  assert.match(refused.stdout, /owner\s+this repository, not simt-dev/);
  assert.match(refused.stderr, new RegExp(`remedy: \\s+${CLI} init --yes`));
  // Above all: it wrote nothing, in a repo that had no gate file at all.
  await assert.rejects(readFile(join(root, WORKFLOW_FILE), 'utf8'));

  // And the JSON document says the same thing as the exit code, which is the half of
  // the invariant that a text assertion cannot reach.
  const asJson = await run(['--json'], { cwd: root });
  assert.equal(asJson.code, EXIT.UNSUPPORTED);
  const doc = JSON.parse(asJson.stdout);
  assert.equal(doc.ok, false, 'a refusal reported as ok:true is a lie a caller cannot detect');
  assert.equal(doc.own, false);
  assert.match(doc.error, /belongs to this repository/);
  assert.match(doc.remedy, cmd('{cli} init --yes'));
});

// ------------------------------------------------- the dependency-updates config
//
// Dependabot is a second `.github` file and not a third baseline, and the difference
// is structural rather than editorial: `updates:` is a YAML list, two lists cannot be
// concatenated, and so there is no region shape that could mean "these entries are
// mine and those are yours". ADR-025's region mechanism has nothing to merge here.
// Everything below is about that file being correct on its own terms.


test('CI provisions the manager its install step uses (PR17)', () => {
  const pnpm = renderWorkflow({ manager: 'pnpm' });
  assert.match(pnpm, /corepack enable/, 'pnpm must be activated on the runner');
  const pinned = renderWorkflow({ manager: 'pnpm', packageManager: 'pnpm@9.1.0+sha512.deadbeef' });
  assert.match(pinned, /corepack prepare pnpm@9\.1\.0 --activate/, 'the declared pin wins over the default');
  // The bootstrap step itself uses the pinned form; the workflow-wide pin test below
  // enforces that shape everywhere, so this asserts the step is wired to the table.
  const bun = renderWorkflow({ manager: 'bun' });
  assert.ok(
    bun.includes(`uses: ${ACTIONS.setupBun.repo}@${ACTIONS.setupBun.commit} # ${ACTIONS.setupBun.release}`),
    'the bun step does not use the pinned action',
  );
  // From the constant, not a second copy of the number: bumping the fallback is then a
  // one-line change, and this test still names what a reader will see.
  assert.ok(bun.includes(`bun-version: ${BUN_FALLBACK_VERSION}`), 'the fallback is not the stated version');
  assert.match(BUN_FALLBACK_VERSION, /^\d+\.\d+\.\d+$/, 'the fallback must be a version, not a moving label');
  const pinnedBun = renderWorkflow({ manager: 'bun', packageManager: 'bun@1.2.0' });
  assert.ok(pinnedBun.includes('bun-version: 1.2.0'), 'a declared pin must win over the fallback');
  const npm = renderWorkflow();
  assert.doesNotMatch(npm, /corepack|setup-bun/, 'npm ships with node; nothing to bootstrap');
});

test('init --ci none leaves CI alone and names the mode', async () => {
  const root = await actionsRepo();
  const { stdout, stderr } = await exec(process.execPath, [BIN, 'init', '--yes', '--ci', 'none', '--surfaces', 'cursor'], {
    cwd: root,
    env: { ...process.env, NO_COLOR: '1' },
  });
  await assert.rejects(readFile(join(root, WORKFLOW_FILE), 'utf8'), 'a workflow was written under --ci none');
  assert.match(`${stdout}${stderr}`, /--ci none/);
  assert.equal(await readFile(join(root, WORKFLOWS_DIR, 'build.yml'), 'utf8'), 'name: build\n', 'the repo\'s own workflow moved');
});

test('init --ci github writes the workflow where Actions is not configured', async () => {
  const root = await plainRepo();
  await exec(process.execPath, [BIN, 'init', '--yes', '--ci', 'github', '--surfaces', 'cursor'], {
    cwd: root,
    env: { ...process.env, NO_COLOR: '1' },
  });
  const written = await readFile(join(root, WORKFLOW_FILE), 'utf8');
  assert.match(written, /check --root "\$ROOT"/, 'the opt-in wrote something other than the gate');
});

test('init --ci external writes nothing and prints the contract the provider runs', async () => {
  const root = await actionsRepo();
  const { stdout, stderr } = await exec(process.execPath, [BIN, 'init', '--yes', '--ci', 'external', '--surfaces', 'cursor'], {
    cwd: root,
    env: { ...process.env, NO_COLOR: '1' },
  });
  await assert.rejects(readFile(join(root, WORKFLOW_FILE), 'utf8'), 'a workflow was written under --ci external');
  const text = `${stdout}${stderr}`;
  assert.match(text, /install: npm ci/, 'the contract names the install');
  assert.match(text, /gate:\s+simt check/, 'the contract names the gate');
});

test('the install block is indented past its key, so YAML keeps it a block scalar', () => {
  // A body flush with `run:` is not a block scalar to YAML: it is a syntax error found
  // on the adopting repo's first pull request, in public.
  const yaml = renderWorkflow();
  const lines = yaml.split('\n');
  const at = lines.indexOf('      - name: install dependencies');
  assert.ok(at > 0);
  const runKey = lines.indexOf('        run: |', at);
  assert.ok(runKey > at, 'the install step must use a block scalar');
  assert.match(lines[runKey + 1], /^ {10}[^ ]/, 'the install script body is not indented');
});

test('every uses: line in a generated workflow is a commit pin', () => {
  // A floating tag runs whatever its author pushed that morning, in a file this
  // repository wrote and a reviewer approved. Rendering every shape the consumer
  // template has is what catches a new bootstrap step, which is how the bun action
  // shipped on `@v2` while checkout and setup-node were pinned.
  const shapes = [
    renderWorkflow(),
    renderWorkflow({ manager: 'pnpm' }),
    renderWorkflow({ manager: 'yarn' }),
    renderWorkflow({ manager: 'bun' }),
    renderWorkflow({ manager: 'bun', packageManager: 'bun@1.2.0' }),
    renderWorkflow({ npm: false }),
    renderWorkflow({ manager: 'pnpm', gates: { preCommit: ['lint'], prePush: ['test'] } }),
    renderWorkflow({ own: true }),
  ];
  for (const yaml of shapes) {
    const uses = yaml.split('\n').filter((line) => /^\s*- uses:/.test(line));
    assert.ok(uses.length > 0, 'a workflow with no action rows would pass this test for the wrong reason');
    for (const line of uses) {
      assert.match(line, /^\s*- uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40}(?:\s+#\s+\S+)?$/, `not a commit pin: ${line}`);
      assert.match(line, /\s#\s+\S+/, `the pin names no release: ${line}`);
    }
  }
});

// Review 0007 CL10. `workflowResolvable` stayed silent when a `simt` was on this machine's
// PATH, so a node repository that pinned nothing was green on a developer's laptop and
// UNRESOLVABLE in CI, which has no such PATH. The verdict is now a function of the
// repository, so it cannot differ between the two.
async function workflowRepo({ pkg, workflow, binary = false }) {
  const root = await mkdtemp(join(tmpdir(), 'simt-ci-'));
  keepTemp(root);
  await mkdir(join(root, WORKFLOWS_DIR), { recursive: true });
  await writeFile(join(root, WORKFLOW_FILE), workflow);
  if (pkg !== null) await writeFile(join(root, 'package.json'), JSON.stringify(pkg));
  if (binary) {
    await mkdir(join(root, LOCAL_BIN, '..'), { recursive: true });
    await writeFile(join(root, LOCAL_BIN), '#!/bin/sh\n');
  }
  return root;
}

/** The unresolvable finding for `root`, read twice: with a `simt` on PATH and without one. */
async function unresolvableBothWays(root) {
  const fakeBin = await mkdtemp(join(tmpdir(), 'simt-path-'));
  keepTemp(fakeBin);
  await writeFile(join(fakeBin, CLI), '#!/bin/sh\nexit 0\n');
  await chmod(join(fakeBin, CLI), 0o755);
  const original = process.env.PATH;
  const read = async () =>
    (await checkTargets(root)).find((finding) => finding.status === 'unresolvable') ?? null;
  try {
    process.env.PATH = '/usr/bin:/bin';
    const without = await read();
    process.env.PATH = `${fakeBin}:/usr/bin:/bin`;
    const withSimt = await read();
    return { without, withSimt };
  } finally {
    process.env.PATH = original;
  }
}

test('CL10: a node repository that pins nothing is unresolvable whether or not simt is on PATH', async () => {
  const root = await workflowRepo({ pkg: { name: 'fx', private: true }, workflow: renderWorkflow({ own: false, npm: true }) });
  const { without, withSimt } = await unresolvableBothWays(root);
  assert.ok(without, 'the finding exists with nothing on PATH');
  assert.deepEqual(withSimt, without, 'and it is the same finding with a simt on PATH');
  assert.doesNotMatch(without.detail, /PATH/, 'the verdict names what the repository lacks, not this machine');
  assert.match(without.remedy, new RegExp(`${PACKAGE_NAME}`));
  assert.match(without.remedy, /add -D|i -D|install/);
});

test('CL10: a pinned dependency or a committed binary resolves it, on any PATH', async () => {
  const pinned = await workflowRepo({
    pkg: { name: 'fx', devDependencies: { [PACKAGE_NAME]: '1.0.0' } },
    workflow: renderWorkflow({ own: false, npm: true }),
  });
  assert.deepEqual(await unresolvableBothWays(pinned), { without: null, withSimt: null });

  const committed = await workflowRepo({
    pkg: { name: 'fx' },
    workflow: renderWorkflow({ own: false, npm: true }),
    binary: true,
  });
  assert.deepEqual(await unresolvableBothWays(committed), { without: null, withSimt: null });
});

test('CL10: a repository with no package.json resolves by the install step its own workflow declares', async () => {
  // The binary channel pins nothing in the repository: CI downloads the release binary into
  // LOCAL_BIN, and the workflow this tool writes says so. Dropping the PATH test without
  // reading that step turned every such repository red the moment it left a machine that had
  // simt installed globally - one `init` away from a gate that could not pass.
  const root = await workflowRepo({ pkg: null, workflow: renderWorkflow({ own: false, npm: false }) });
  assert.deepEqual(await unresolvableBothWays(root), { without: null, withSimt: null });
});

test('CL10: no package.json and a workflow that installs nothing is unresolvable, with a command and a path', async () => {
  const root = await workflowRepo({ pkg: null, workflow: 'name: ours\non: push\n' });
  const { without, withSimt } = await unresolvableBothWays(root);
  assert.ok(without);
  assert.deepEqual(withSimt, without);
  assert.match(without.remedy, /curl -fsSL/, 'the remedy is a command');
  assert.ok(without.remedy.includes(LOCAL_BIN), 'and it names the path the binary lands at');
  assert.match(without.remedy, cmd('then: {cli} check'));
  assert.doesNotMatch(without.remedy, /simt init/, 'init does not install it, so it is not the next step');
});
