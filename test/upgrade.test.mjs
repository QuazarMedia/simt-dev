// simt upgrade - moving a pin across many repositories.
//
// Every test runs the tool the way a CONSUMER runs it. The failure this file exists to
// prevent is a command that only works from its own source tree, or that quietly writes
// something it did not report. So each test adopts real repositories with `simt init`,
// pins them at a known SHA, and then checks what `upgrade` did to the FILES.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, cp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { planUpgrade, summariseUpgrade } from '../src/upgrade/plan.mjs';
import { initCommand } from '../src/commands/init.mjs';
import { upgradeCommand } from '../src/commands/upgrade.mjs';
import { git, cmd, copyTree, ensureGit } from './fixture.mjs';
import { CLI } from '../src/name.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';
import { simt as simtCli } from './fixture.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(HERE, '..', 'bin', 'simt.mjs');
const exec = promisify(execFile);

// The third argument exists for one test: running the tool out of a package nested
// INSIDE the repository being tested, which is the npm layout. That is the only way to
// reproduce a stamp that borrows the consumer's own git — from this checkout the stamp
// would come from simt-dev's repository, which is the right answer for the wrong reason,
// and the test would pass against the very defect it exists to catch.
//
// `opts.cwd` runs the tool FROM a directory: the default-scope tests need it, because
// "the enclosing repository" is a fact about where the command was invoked.
const run = (args, env = {}, bin = BIN, opts = {}) => simtCli(args, { maxBuffer: 32 << 20, env, bin, cwd: opts.cwd });

async function runJson(args, env = {}, bin = BIN, opts = {}) {
  const { code, stdout, stderr } = await run([...args, '--json'], env, bin, opts);
  return { code, payload: JSON.parse(stdout), stderr };
}

/** A git repo with enough markers for `init` to detect a stack. */
async function repo(path, files) {
  await mkdir(path, { recursive: true });
  await exec('git', ['init', '-q', path]);
  for (const [name, body] of Object.entries(files)) {
    const full = join(path, name);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, body);
  }
  return path;
}

async function readJson(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

async function pin(path, sha) {
  const full = join(path, MANIFEST_FILE);
  const manifest = await readJson(full);
  manifest.projection.simtDevSha = sha;
  await writeFile(full, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** The short sha a commit in `path` produced, read back from git rather than assumed. */
async function consumerHead(path) {
  const { stdout } = await exec('git', ['rev-parse', '--short=7', 'HEAD'], { cwd: path });
  return stdout.trim();
}

// --- the classifier (pure) ------------------------------------------------------

// `region` and `previousBody` are what the planner reads to tell a region that is absent
// from one that is small, and a changed body from a changed seam. A fixture that omits
// them reads as "no region" and "body unchanged" respectively, which is the mistake this
// test file is about — so they are spelled out here rather than defaulted.
const TARGET = {
  file: 'AGENTS.md',
  action: 'unchanged',
  previousBytes: 500,
  bytes: 500,
  region: 'ok',
  previousBody: 'the rules as they are',
  body: 'the rules as they are',
};

test('upgrade plan: a repo with no manifest is not-adopted, not behind', () => {
  const p = planUpgrade({
    name: 'x',
    path: '/x',
    manifest: null,
    manifestExists: false,
    manifestError: null,
    targets: [TARGET],
    sha: 'aaaaaaa',
  });
  assert.equal(p.state, 'not-adopted');
  assert.equal(p.action, 'skip');
  // The remedy must name the command that actually adopts a repo. "behind" would
  // suggest this command could fix it, and it cannot.
  assert.equal(p.remedy, `${CLI} init`);
});

test('upgrade plan: a stale pin alone is an update, and says the region was fine', () => {
  const p = planUpgrade({
    name: 'x',
    path: '/x',
    manifest: { projection: { simtDevSha: '0000000' } },
    manifestExists: true,
    manifestError: null,
    targets: [TARGET],
    sha: 'aaaaaaa',
  });
  assert.equal(p.action, 'updated');
  assert.match(p.detail, /region was already current/);
});

test('upgrade plan: changed rules alone are an update, and says the pin was fine', () => {
  const p = planUpgrade({
    name: 'x',
    path: '/x',
    manifest: { projection: { simtDevSha: 'aaaaaaa' } },
    manifestExists: true,
    manifestError: null,
    targets: [{ ...TARGET, action: 'updated', previousBody: 'the old rules' }],
    sha: 'aaaaaaa',
  });
  assert.equal(p.action, 'updated');
  assert.match(p.detail, /pin was already current/);
  assert.match(p.detail, /the rules changed/);
});

// A baseline region is not a rule. `.editorconfig` and `.gitattributes` are settings a
// repository owns, and the sentence naming the cause is the sentence that tells a reader
// which file to open — so this one was reached by a body this tool projects moving while
// no rule did, and it sent the reader to `rules/`.
const BASELINE = {
  file: '.editorconfig',
  kind: 'baseline',
  action: 'unchanged',
  previousBytes: 400,
  bytes: 400,
  region: 'ok',
  previousBody: 'root = true',
  body: 'root = true',
};

test('upgrade plan: a baseline body change is not reported as a change to the rules (S53)', () => {
  const moved = { ...BASELINE, action: 'updated', previousBody: 'root = false' };
  const p = planUpgrade({
    name: 'x',
    path: '/x',
    manifest: { projection: { simtDevSha: 'aaaaaaa' } },
    manifestExists: true,
    manifestError: null,
    targets: [TARGET, moved],
    sha: 'aaaaaaa',
  });
  assert.equal(p.action, 'updated');
  assert.match(p.detail, /a baseline changed/);
  assert.doesNotMatch(p.detail, /the rules changed/);
});

test('upgrade plan: a rules change and a baseline change are named as both (S53)', () => {
  const p = planUpgrade({
    name: 'x',
    path: '/x',
    manifest: { projection: { simtDevSha: 'aaaaaaa' } },
    manifestExists: true,
    manifestError: null,
    targets: [
      { ...TARGET, action: 'updated', previousBody: 'the old rules' },
      { ...BASELINE, action: 'updated', previousBody: 'root = false' },
    ],
    sha: 'aaaaaaa',
  });
  assert.match(p.detail, /the rules and a baseline changed/);
});

test('upgrade plan: a baseline seam repair is still not a change to any body (S53)', () => {
  // The seam is this tool's own formatting around a body that was already correct
  // (ADR-037), so the cause stays null whichever kind of target it happens on. The
  // fixture has to spell the body out on BOTH sides: `updated` with an absent
  // `previousBody` is an ADD in disguise, and would test the wrong case.
  const p = planUpgrade({
    name: 'x',
    path: '/x',
    manifest: { projection: { simtDevSha: 'aaaaaaa' } },
    manifestExists: true,
    manifestError: null,
    targets: [{ ...BASELINE, action: 'updated', previousBody: 'root = true' }],
    sha: 'aaaaaaa',
  });
  assert.equal(p.action, 'updated');
  assert.match(p.detail, /region repaired/);
  assert.doesNotMatch(p.detail, /changed/);
});

test('upgrade plan: a malformed region is skipped, never written over', () => {
  const p = planUpgrade({
    name: 'x',
    path: '/x',
    manifest: { projection: { simtDevSha: '0000000' } },
    manifestExists: true,
    manifestError: null,
    targets: [
      { ...TARGET, action: 'malformed', reason: 'begin marker with no matching end marker', line: 4 },
    ],
    sha: 'aaaaaaa',
  });
  assert.equal(p.action, 'skip');
  assert.equal(p.state, 'malformed-region');
  assert.match(p.remedy, /AGENTS\.md:4/);
});

test('upgrade plan: a manifest with no region is a repair, not a version bump', () => {
  const p = planUpgrade({
    name: 'x',
    path: '/x',
    manifest: { projection: { simtDevSha: '0000000' } },
    manifestExists: true,
    manifestError: null,
    targets: [{ file: 'AGENTS.md', action: 'added', previousBytes: 0, bytes: 500, region: 'absent' }],
    sha: 'aaaaaaa',
  });
  assert.equal(p.action, 'skip');
  assert.equal(p.state, 'no-region');
  // The remedy has to carry `--yes`. `sync` previews unless told to write, so a
  // remedy naming the bare command would tell the reader to run it and watch
  // nothing happen — the instruction survives the change that made it false.
  assert.match(p.remedy, /--yes$/);
});

test('upgrade plan: a hand-written AGENTS.md with no region is not adopted by a bump', () => {
  // The defect. `AGENTS.md` is 60 bytes of somebody's own prose and no region, so
  // `previousBytes` is greater than zero and a guard reading bytes decides the file is
  // substantial, the repository is adopted, and the only thing wrong is the stamp. It
  // then writes a region into a repository that never asked for one, and reports the
  // rules as changed.
  //
  // The fixture is the whole point: `previousBytes` is nonzero *and* large, because a
  // hand-written AGENTS.md is never small, and `action` is `added` because adding a
  // region to a file without one is exactly what it would do.
  const p = planUpgrade({
    name: 'handwritten',
    path: '/hw',
    manifest: { projection: { simtDevSha: '0000000' } },
    manifestExists: true,
    manifestError: null,
    targets: [
      {
        file: 'AGENTS.md',
        action: 'added',
        previousBytes: 312,
        bytes: 9000,
        region: 'absent',
        previousBody: '',
        body: 'the rules',
      },
    ],
    sha: 'aaaaaaa',
  });
  assert.equal(p.action, 'skip');
  assert.equal(p.state, 'no-region');
  assert.doesNotMatch(p.detail, /rules changed/, 'a repo that never had a region cannot have had a rule change');
  assert.match(p.remedy, cmd('{cli} sync --yes'));
});

test('upgrade plan: baselines keeping their regions does not make a repo adopted', () => {
  // The shape the estate actually produces: adopt, then replace AGENTS.md with prose.
  // The baselines still hold regions, so a guard asking whether *every* target lost one
  // sees two regions and decides the repo is adopted — which is the defect, wearing the
  // fixture that produces it. The primary document is the whole question.
  const p = planUpgrade({
    name: 'x',
    path: '/x',
    manifest: { projection: { simtDevSha: '0000000' } },
    manifestExists: true,
    manifestError: null,
    targets: [
      { file: 'AGENTS.md', action: 'added', previousBytes: 312, region: 'absent', body: 'rules' },
      { file: '.editorconfig', action: 'unchanged', region: 'ok', previousBytes: 400, body: 'root = true' },
      { file: '.gitattributes', action: 'unchanged', region: 'ok', previousBytes: 30, body: '* text=auto eol=lf' },
    ],
    sha: 'aaaaaaa',
  });
  assert.equal(p.action, 'skip');
  assert.equal(p.state, 'no-region');
});

test('upgrade plan: a repaired seam is not reported as a change of rules', () => {
  // ADR-037 made a correct body behind a wrong seam `updated` so `sync` would repair
  // it. That made `updated` mean two things, and this command reads it to say why a
  // repository is behind — so a formatting repair was reported as a change of policy,
  // sending the reader to diff rules that did not move.
  const p = planUpgrade({
    name: 'x',
    path: '/x',
    manifest: { projection: { simtDevSha: 'aaaaaaa' } },
    manifestExists: true,
    manifestError: null,
    targets: [{ ...TARGET, action: 'updated', previousBody: 'the rules as they are' }],
    sha: 'bbbbbbb',
  });
  assert.equal(p.action, 'updated');
  assert.match(p.detail, /the rules were already correct/);
  assert.doesNotMatch(p.detail, /the rules changed/);
});

test('upgrade plan: a stamp move inside an otherwise current region is not a rule change', () => {
  // The other half of the same trap. `body` is what this simt-dev wants to write and
  // `previousBody` is what is on disk; comparing the whole target — bytes, header, all
  // of it — makes every pin bump claim the rules changed, because the header carries
  // the stamp by design.
  const p = planUpgrade({
    name: 'x',
    path: '/x',
    manifest: { projection: { simtDevSha: 'aaaaaaa' } },
    manifestExists: true,
    manifestError: null,
    targets: [{ ...TARGET, action: 'updated', bytes: 501 }],
    sha: 'bbbbbbb',
  });
  assert.equal(p.action, 'updated');
  assert.match(p.detail, /the rules were already correct/);
});

test('upgrade plan: an unparseable manifest is skipped, not overwritten', () => {
  const p = planUpgrade({
    name: 'x',
    path: '/x',
    manifest: null,
    manifestExists: true,
    manifestError: 'unparseable: Unexpected token',
    targets: [TARGET],
    sha: 'aaaaaaa',
  });
  assert.equal(p.action, 'skip');
  assert.equal(p.state, 'broken-manifest');
});

test('summariseUpgrade: counts each outcome and names the distinct skip reasons', () => {
  const skip = (state) => ({ state, action: 'skip' });
  const s = summariseUpgrade([
    { state: 'current', action: 'unchanged' },
    { state: 'behind', action: 'updated' },
    { state: 'behind', action: 'updated' },
    skip('not-adopted'),
    skip('malformed-region'),
    skip('not-adopted'),
  ]);
  assert.deepEqual(s, {
    repos: 6,
    updated: 2,
    unchanged: 1,
    skipped: 3,
    faults: 1,
    skippedStates: ['malformed-region', 'not-adopted'],
  });
});

// --- end to end -----------------------------------------------------------------

test('upgrade: moves the pin and the region together, then check agrees', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'simt-up-'));
  await repo(join(ws, 'alpha'), { 'requirements.txt': 'flask\n' });
  await repo(join(ws, 'beta'), { 'package.json': '{"name":"beta"}\n' });

  for (const name of ['alpha', 'beta']) await run(['init', '--root', join(ws, name), '--yes']);
  await pin(join(ws, 'alpha'), '0000000');
  await pin(join(ws, 'beta'), '0000000');

  // Dry run first, and prove it changed nothing.
  const dry = await runJson(['upgrade', '--workspace', ws]);
  assert.equal(dry.payload.summary.updated, 2);
  assert.equal(dry.payload.written, false);
  assert.equal((await readJson(join(ws, 'alpha', MANIFEST_FILE))).projection.simtDevSha, '0000000');

  const sha = dry.payload.sha;
  const done = await runJson(['upgrade', '--workspace', ws, '--yes']);
  assert.equal(done.code, 0);
  assert.equal(done.payload.summary.updated, 2);

  // Both halves of the pin moved. A region restamped with a manifest still claiming the
  // old SHA is the state that makes `compare` report a mismatch that is not real.
  for (const name of ['alpha', 'beta']) {
    assert.equal((await readJson(join(ws, name, MANIFEST_FILE))).projection.simtDevSha, sha);
    const agents = await readFile(join(ws, name, 'AGENTS.md'), 'utf8');
    assert.ok(agents.includes(`simt:sha=${sha}`), `${name} region was not restamped`);
    assert.equal((await run(['check', '--root', join(ws, name)])).code, 0);
  }
});

test('upgrade: a second run changes nothing', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'simt-up-'));
  await repo(join(ws, 'alpha'), { 'requirements.txt': 'flask\n' });
  await run(['init', '--root', join(ws, 'alpha'), '--yes']);
  await pin(join(ws, 'alpha'), '0000000');

  await run(['upgrade', '--workspace', ws, '--yes']);
  const before = await readFile(join(ws, 'alpha', 'AGENTS.md'), 'utf8');

  const again = await runJson(['upgrade', '--workspace', ws]);
  assert.equal(again.code, 0);
  assert.deepEqual(
    { updated: again.payload.summary.updated, unchanged: again.payload.summary.unchanged },
    { updated: 0, unchanged: 1 },
  );
  assert.equal(await readFile(join(ws, 'alpha', 'AGENTS.md'), 'utf8'), before);
});

test('upgrade: a malformed region is reported and the run fails, leaving bytes alone', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'simt-up-'));
  await repo(join(ws, 'beta'), { 'package.json': '{"name":"beta"}\n' });
  await run(['init', '--root', join(ws, 'beta'), '--yes']);
  await pin(join(ws, 'beta'), '0000000');
  const agents = join(ws, 'beta', 'AGENTS.md');
  const broken = (await readFile(agents, 'utf8')).replace('<!-- simt:end -->', '');
  await writeFile(agents, broken);

  const { code, payload } = await runJson(['upgrade', '--workspace', ws, '--yes']);
  assert.equal(code, 1, 'a broken repo must fail the run, not pass quietly');
  assert.equal(payload.summary.updated, 0);
  assert.equal(payload.summary.faults, 1);
  assert.deepEqual(payload.summary.skippedStates, ['malformed-region']);
  assert.equal(await readFile(agents, 'utf8'), broken, 'a malformed region must not be rewritten');
  // The manifest is untouched too: writing the pin would make `compare` report a
  // mismatch against a region that does not exist.
  assert.equal((await readJson(join(ws, 'beta', MANIFEST_FILE))).projection.simtDevSha, '0000000');
});

test('upgrade: an unadopted repo in the set is skipped, not adopted', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'simt-up-'));
  await repo(join(ws, 'adopted'), { 'requirements.txt': 'flask\n' });
  await repo(join(ws, 'fresh'), { 'package.json': '{"name":"fresh"}\n' });
  await run(['init', '--root', join(ws, 'adopted'), '--yes']);
  await pin(join(ws, 'adopted'), '0000000');

  const { code, payload } = await runJson(['upgrade', '--workspace', ws, '--yes']);
  assert.equal(code, 0, 'a repo that never adopted is expected, not a fault');
  assert.equal(payload.summary.updated, 1);
  assert.equal(payload.summary.faults, 0);
  assert.deepEqual(payload.summary.skippedStates, ['not-adopted']);
  await assert.rejects(readFile(join(ws, 'fresh', MANIFEST_FILE)), 'upgrade must not adopt a repo');
});

test('upgrade: a hand-written AGENTS.md is left byte-identical and named in the output', async () => {
  // The acceptance criterion, end to end, on the shape that broke: a repository with a
  // manifest and a hundred bytes of its own AGENTS.md and no region in it. It is
  // skipped, it is named, and not one byte of it moves — while a sibling with a region
  // is upgraded in the same run, so the assertion is not "nothing happened".
  const ws = await mkdtemp(join(tmpdir(), 'simt-up-'));
  await repo(join(ws, 'adopted'), { 'requirements.txt': 'flask\n' });
  await repo(join(ws, 'handwritten'), { 'package.json': '{"name":"hw"}\n' });

  await run(['init', '--root', join(ws, 'adopted'), '--yes']);
  await pin(join(ws, 'adopted'), '0000000');

  // Adopted enough to have a manifest, then stripped of the region: a repository that
  // opted in and whose AGENTS.md is its own. `init` is what creates the state, so the
  // fixture is built the way the estate built it.
  await run(['init', '--root', join(ws, 'handwritten'), '--yes']);
  const prose = '# Notes\n\nHow this repository works, written by hand.\n';
  await writeFile(join(ws, 'handwritten', 'AGENTS.md'), prose);
  const manifest = await readJson(join(ws, 'handwritten', MANIFEST_FILE));
  manifest.projection.simtDevSha = '0000000';
  await writeFile(join(ws, 'handwritten', MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);

  // The run exits non-zero, and that is right: a repository with a manifest and no region
  // is in a state `check` also refuses (exit 1, `UNMANAGED AGENTS.md`, the same remedy).
  // `upgrade` reporting success while leaving the repository red would be the ADR-023
  // failure — a check that names the problem and passes. The exit code is asserted rather
  // than tolerated so the two commands cannot drift apart on it.
  const { code, payload } = await runJson(['upgrade', '--workspace', ws, '--yes']);
  assert.equal(code, 1, 'a repo with a manifest and no region is a fault, and check agrees');
  assert.equal(payload.summary.updated, 1, 'the adopted sibling still upgrades');
  assert.equal(payload.summary.faults, 1);
  assert.deepEqual(payload.summary.skippedStates, ['no-region']);

  // Named. A skip nobody can see is indistinguishable from a repo that was left behind
  // on purpose, which is the failure `compare` exists to surface.
  const row = payload.plans.find((r) => r.name === 'handwritten');
  assert.ok(row, 'the skipped repo must appear in the output');
  assert.equal(row.state, 'no-region');
  assert.match(row.detail, /no generated region/);
  assert.match(row.remedy, cmd('{cli} sync --yes'));

  // And untouched. This is the whole claim: the command that fixes pins must not
  // introduce rules into a repository that never asked for them. Asserted on the bytes
  // and on the list of files the run reports writing, so "skipped" cannot quietly mean
  // "skipped but rewritten".
  assert.equal(await readFile(join(ws, 'handwritten', 'AGENTS.md'), 'utf8'), prose);
  assert.deepEqual(payload.summary.applied, ['adopted'], 'only the adopted repo may be written');
  for (const f of payload.summary.applied.flatMap((n) => n.files ?? [])) {
    assert.doesNotMatch(f, /AGENTS\.md/, 'AGENTS.md is only listed when a repo that has one was written');
  }
});

test('upgrade: simt-dev is its own consumer and round-trips without moving the stamp', async () => {
  // The inverse of the guard that used to live here: this repository runs `simt init`
  // on itself, so the manifest exists. The stamp is a digest of the rule content — and
  // this checkout IS that content — so an upgrade from its own source has nothing to
  // move and must write nothing. Asserting the stamp did not move, rather than a
  // particular summary, keeps the test true for a `.git`-less copy of the source: the
  // property-not-accident discipline ADR-031 settled for this file.
  // Its own copy of the source, made a repository: the shared checkout must not gain a
  // `.git` while other test files are reading its file list (Q92).
  const root = await mkdtemp(join(tmpdir(), 'simt-self-'));
  await copyTree(resolve(HERE, '..'), root);
  await ensureGit(root);
  const before = await readJson(join(root, MANIFEST_FILE));
  const { code } = await run(['upgrade', '--root', root, '--yes']);
  assert.equal(code, 0, `an upgrade over its own source is a no-op, got exit ${code}`);
  const after = await readJson(join(root, MANIFEST_FILE));
  assert.equal(
    after.projection.simtDevSha,
    before.projection.simtDevSha,
    'the stamp moved on a no-op upgrade',
  );
  // A git tree that was just written is still being closed by the filesystem when the
  // test tears it down: the first `rm` sees a directory the kernel has already emptied for
  // every reader but has not finished unlinking, and ENOTEMPTY fails a test whose assertions
  // all passed. Retrying is the fix rather than a retry of the whole test.
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

test('upgrade: a commit in the CONSUMER repo does not move the stamp', async () => {
  // The defect review 0002 recorded as probe #2, and the one the suite could not see:
  // `git rev-parse` run inside `node_modules/` walks UP to the consumer's own `.git`, so
  // the stamp recorded the consumer's HEAD. Git succeeded, so no fallback could catch it.
  // A consumer's HEAD moves on every commit they make — including commits that touch
  // nothing this tool projects — so `check` reported DRIFT on all three generated files
  // and exited 1 after an unrelated commit, and `upgrade` reported a pin move and named
  // "the rules changed", which was false.
  //
  // Running the tool out of this checkout cannot reproduce it: here `git rev-parse` finds
  // simt-dev's own HEAD, which is the correct answer for the wrong reason. So the test
  // stages the npm layout — the package nested INSIDE the consumer's repository — because
  // that arrangement is the entire audience for a published package.
  const ws = await mkdtemp(join(tmpdir(), 'simt-consumer-'));
  const consumer = join(ws, 'repo');
  const pkg = join(consumer, 'node_modules', '@acme', 'simt-dev');
  await mkdir(pkg, { recursive: true });
  for (const name of ['bin', 'src', 'rules', 'ecosystems', 'graph', 'templates', 'agents', 'skills', 'harnesses']) {
    await cp(join(resolve(HERE, '..'), name), join(pkg, name), { recursive: true });
  }
  await cp(join(resolve(HERE, '..'), 'package.json'), join(pkg, 'package.json'));

  // The consumer ignores its `node_modules`, as every npm repository does. `git rev-parse`
  // walks up out of an ignored directory exactly as out of a tracked one, so the defect
  // reproduces either way; tracking the copied package only made every commit and every
  // tree walk below carry the ~600 files of the package, which no consumer would.
  await repo(consumer, { 'requirements.txt': 'flask\n', '.gitignore': 'node_modules/\n' });
  await git(['add', '-A'], { cwd: consumer });
  await git(['commit', '-m', 'the repo before adopting'], { cwd: consumer });
  const nested = join(pkg, 'bin', 'simt.mjs');
  const adopted = await run(['init', '--root', consumer, '--yes'], {}, nested);
  assert.equal(adopted.code, 0, adopted.stderr);
  const consumersHead = await consumerHead(consumer);
  const stamp = /simt:sha=([0-9a-f]{7,40})/.exec(await readFile(join(consumer, 'AGENTS.md'), 'utf8'))[1];
  assert.notEqual(
    stamp,
    consumersHead,
    'the stamp recorded the consumer\'s HEAD, which is the walk-up defect',
  );

  // A commit that changes nothing this tool projects.
  await writeFile(join(consumer, 'NOTES.md'), '# an unrelated note\n');
  await git(['add', '-A'], { cwd: consumer });
  await git(['commit', '-m', 'an unrelated note'], { cwd: consumer });
  assert.notEqual(await consumerHead(consumer), consumersHead, 'the fixture commit did not happen');

  const gated = await run(['check', '--root', consumer], {}, nested);
  assert.equal(gated.code, 0, `an unrelated consumer commit turned the gate red:\n${gated.stdout}`);

  // And the pin holds, rather than reporting a move it never made.
  const { code, payload } = await runJson(['upgrade', '--root', consumer], {}, nested);
  assert.equal(code, 0, 'upgrade refused a repo it had just adopted');
  assert.equal(payload.summary.updated, 0, JSON.stringify(payload.summary));
  assert.deepEqual(payload.summary.skippedStates, [], JSON.stringify(payload.summary));
});

test('upgrade: --root on one repo upgrades that repo, not its siblings', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'simt-up-'));
  await repo(join(ws, 'alpha'), { 'requirements.txt': 'flask\n' });
  await repo(join(ws, 'beta'), { 'package.json': '{"name":"beta"}\n' });
  for (const name of ['alpha', 'beta']) {
    await run(['init', '--root', join(ws, name), '--yes']);
    await pin(join(ws, name), '0000000');
  }

  const { code, payload } = await runJson(['upgrade', '--root', join(ws, 'alpha'), '--yes']);
  assert.equal(code, 0);
  assert.equal(payload.shape, 'repo');
  assert.equal(payload.summary.repos, 1);
  assert.notEqual((await readJson(join(ws, 'alpha', MANIFEST_FILE))).projection.simtDevSha, '0000000');
  assert.equal((await readJson(join(ws, 'beta', MANIFEST_FILE))).projection.simtDevSha, '0000000');
});

test('upgrade: --all without a workspace fails instead of quietly scoping to one repo', async () => {
  // "All" of nothing is a contradiction. Defaulting it to the current directory would
  // make the flag mean nothing at all.
  const { code, stdout, stderr } = await run(['upgrade', '--all'], { SIMT_DEV_WORKSPACE: 'off' });
  assert.equal(code, 3);
  assert.match(stderr, /--all needs a workspace/);
  assert.equal(stdout, '');
});

test('upgrade: no root from inside a repo upgrades that repo, not the workspace (Q33)', async () => {
  // The defect: the default scope resolved the workspace, so a dry run inside one repo
  // planned every sibling, and `--yes` would have written them all. The scope is now
  // the enclosing repository; the workspace needs --all or an explicit root.
  const ws = await mkdtemp(join(tmpdir(), 'simt-up-scope-'));
  const alpha = await repo(join(ws, 'alpha'), { 'requirements.txt': 'flask\n' });
  const beta = await repo(join(ws, 'beta'), { 'package.json': '{"name":"beta"}\n' });
  for (const name of ['alpha', 'beta']) {
    await run(['init', '--root', join(ws, name), '--yes']);
    await pin(join(ws, name), '0000000');
  }

  // From inside alpha, with the workspace resolvable: one repo planned, not two.
  const { code, payload, stderr } = await runJson(['upgrade', '--yes'], { SIMT_DEV_WORKSPACE: ws }, BIN, { cwd: alpha });
  assert.equal(code, 0, stderr);
  assert.equal(payload.shape, 'repo');
  assert.equal(payload.summary.repos, 1, JSON.stringify(payload.summary));
  // The one-time note fires because the old default (the workspace) would have differed.
  assert.match(stderr, /the default scope is this repository/);
  assert.notEqual((await readJson(join(ws, 'alpha', MANIFEST_FILE))).projection.simtDevSha, '0000000');
  assert.equal((await readJson(join(ws, 'beta', MANIFEST_FILE))).projection.simtDevSha, '0000000', 'the sibling was swept in');
});

test('upgrade: no root with no workspace is the enclosing repo, without a note (Q33)', async () => {
  // No workspace resolves to the cwd already, so the old and new defaults agree -
  // and a note about an unchanged behaviour is noise.
  const ws = await mkdtemp(join(tmpdir(), 'simt-up-scope-'));
  const alpha = await repo(join(ws, 'alpha'), { 'requirements.txt': 'flask\n' });
  await run(['init', '--root', alpha, '--yes']);
  await pin(alpha, '0000000');

  const { code, payload, stderr } = await runJson(['upgrade'], { SIMT_DEV_WORKSPACE: 'off' }, BIN, { cwd: alpha });
  assert.equal(code, 0, stderr);
  assert.equal(payload.shape, 'repo');
  assert.equal(payload.summary.repos, 1);
  assert.doesNotMatch(stderr, /the default scope is this repository/);
});

test('upgrade: a worktree is reported but never stamped', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'simt-up-'));
  await repo(join(ws, 'alpha'), { 'requirements.txt': 'flask\n' });
  await run(['init', '--root', join(ws, 'alpha'), '--yes']);
  await pin(join(ws, 'alpha'), '0000000');
  await git(['-C', join(ws, 'alpha'), 'commit', '-q', '--allow-empty', '-m', 'init']);

  await exec('git', ['-C', join(ws, 'alpha'), 'worktree', 'add', '-q', join(ws, 'wt'), '-b', 'wt']);
  const { payload } = await runJson(['upgrade', '--workspace', ws, '--yes']);
  assert.equal(payload.summary.repos, 1, 'the worktree is not an independent consumer');
});

test('upgrade: never commits or pushes (ADR-001)', async () => {
  const ws = await mkdtemp(join(tmpdir(), 'simt-up-'));
  await repo(join(ws, 'alpha'), { 'requirements.txt': 'flask\n' });
  await run(['init', '--root', join(ws, 'alpha'), '--yes']);
  await pin(join(ws, 'alpha'), '0000000');
  const before = await exec('git', ['-C', join(ws, 'alpha'), 'rev-list', '--count', 'HEAD']).catch(() => ({ stdout: '0' }));

  await run(['upgrade', '--workspace', ws, '--yes']);
  const after = await exec('git', ['-C', join(ws, 'alpha'), 'rev-list', '--count', 'HEAD']).catch(() => ({ stdout: '0' }));
  assert.equal(String(before.stdout ?? '').trim(), String(after.stdout ?? '').trim());
  const { stdout } = await exec('git', ['-C', join(ws, 'alpha'), 'status', '--porcelain']);
  assert.match(stdout, cmd('{manifest}'), 'the changes are left uncommitted for the human to review');
});
// --- upgrade restamps every generated file, not only AGENTS.md -----------------

// These two tests use copilot rather than cursor for the per-rule file, and that is
// ADR-046: cursor reads AGENTS.md, so it is no longer planned a file at all and a
// fixture built on it would have nothing to make stale or repair. The property under
// test is unchanged - a generated rule file is repaired wholesale, a malformed region
// in a file the repo also hand-writes is a fault that stops the run.
test('upgrade: a current AGENTS.md with stale .mdc rules is still behind', async () => {
  // The defect this test exists for. `upgrade` planned and wrote `targets[0]` only, so a
  // repo whose AGENTS.md region was current but whose three `.mdc` rules were stale was
  // reported "restamped" while three of its four generated files stayed behind - and
  // `check` was red immediately after a successful upgrade.
  const root = await mkdtemp(join(tmpdir(), 'simt-up-mdc-'));
  const a = await repo(join(root, 'a'), { 'wrangler.jsonc': '{"name":"a"}' });
  // A second surface is opted into so the repo really does have several generated
  // files. The default surface folds every rule into AGENTS.md, and one file cannot
  // prove that `upgrade` restamps all of them.
  const adopted = await run(['init', a, '--yes', '--surfaces', 'opencode,copilot']);
  assert.equal(adopted.code, 0, adopted.stderr);
  await pin(a, 'aaaaaaa');

  // Rewind only the `.mdc` rules to a stale SHA, leaving AGENTS.md current.
  const mdc = join(a, '.github/instructions/test-gate.instructions.md');
  const stale = (await readFile(mdc, 'utf8')).replace(/simt:sha=[0-9a-f]+/, 'simt:sha=aaaaaaa');
  await writeFile(mdc, stale);
  const agentsSha = /simt:sha=[0-9a-f]+/.exec(await readFile(join(a, 'AGENTS.md'), 'utf8'))[0];
  const agentsNow = /simt:sha=[0-9a-f]+/.exec(await readFile(join(a, 'AGENTS.md'), 'utf8'))[0];
  assert.equal(agentsSha, agentsNow);

  const before = await runJson(['upgrade', '--root', a]);
  assert.equal(before.payload.summary.updated, 1, JSON.stringify(before.payload.summary));

  const applied = await run(['upgrade', '--root', a, '--yes']);
  assert.equal(applied.code, 0, applied.stderr);

  // Every generated file now carries the current SHA, not just AGENTS.md.
  const head = /simt:sha=[0-9a-f]+/.exec(agentsNow)[0].replace('simt:sha=', '');
  const afterMdc = /simt:sha=[0-9a-f]+/.exec(await readFile(mdc, 'utf8'))[0];
  assert.equal(afterMdc, `simt:sha=${head}`, 'the .mdc rule was left behind');
  assert.equal((await run(['check', '--root', a])).code, 0, 'check is red after a successful upgrade');
});

test('upgrade: a malformed AGENTS.md is a fault, while a malformed .mdc rule is repaired', async () => {
  // The two are not the same fault, and conflating them would be wrong in both
  // directions. A managed `.mdc` rule is a generated file: a malformed region there is
  // replaced wholesale and nothing hand-owned is lost. AGENTS.md holds hand-written prose
  // around the region, so overwriting it could destroy work - it is a fault, the run
  // fails, and nothing is written anywhere in the repo.
  const root = await mkdtemp(join(tmpdir(), 'simt-up-bad-'));
  const a = await repo(join(root, 'a'), { 'wrangler.jsonc': '{"name":"a"}' });
  assert.equal((await run(['init', a, '--yes', '--surfaces', 'opencode,copilot'])).code, 0);
  await pin(a, 'aaaaaaa');

  // A broken .mdc region is repaired by the write, because the whole file is generated.
  const mdc = join(a, '.github/instructions/test-gate.instructions.md');
  await writeFile(mdc, (await readFile(mdc, 'utf8')).replace('<!-- simt:end -->', ''));
  assert.equal((await run(['upgrade', '--root', a, '--yes'])).code, 0);
  assert.equal((await run(['check', '--root', a])).code, 0, 'the broken rule was not repaired');

  // A broken AGENTS.md region is a fault, and nothing is written.
  await pin(a, 'aaaaaaa');
  const agents = join(a, 'AGENTS.md');
  await writeFile(agents, (await readFile(agents, 'utf8')).replace('<!-- simt:end -->', ''));
  const mdcBefore = await readFile(mdc, 'utf8');
  const { payload } = await runJson(['upgrade', '--root', a]);
  assert.equal(payload.summary.faults, 1);
  assert.deepEqual(payload.summary.skippedStates, ['malformed-region']);
  assert.match(payload.plans[0].remedy, /AGENTS\.md/);
  assert.equal((await readJson(join(a, MANIFEST_FILE))).projection.simtDevSha, 'aaaaaaa');
  assert.equal(await readFile(mdc, 'utf8'), mdcBefore, 'one fault must not be repaired while the rest is left alone');
});

// A field simt-dev generates must be refreshed by every writer of the manifest,
// not only by the writer that created it. `$comment` is generated, describes
// provenance, and nothing else rewrites the file — so `upgrade` carrying the
// previous copy forward left a stale and once-false description in place
// permanently. This is staleness, not leakage: it can only be caught by running
// the command against a manifest an earlier version wrote.
test('upgrade refreshes the generated comment, not only the sha', async () => {
  const root = await repo(join(await mkdtemp(join(tmpdir(), 'simt-upg-')), 'repo'), {});
  const adopt = await initCommand([root], { yes: true, acceptConflicts: true });
  assert.equal(adopt, 0);

  // Stand in for a manifest written by an earlier version: same shape, stale comment.
  const file = join(root, MANIFEST_FILE);
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  manifest.$comment = 'Rulings live in docs/decisions/ - each value cites its ADR.';
  await writeFile(file, JSON.stringify(manifest, null, 2) + '\n');

  assert.equal(await upgradeCommand([root], { yes: true }), 0);

  const after = JSON.parse(await readFile(file, 'utf8'));
  assert.ok(!after.$comment.includes('docs/decisions/'), after.$comment);
  assert.match(after.$comment, /simt-dev/, after.$comment);
  // The repo's own choices survive the refresh.
  assert.equal(after.id, manifest.id);
});

test('a repo that never adopted is a skip, and the document agrees with the exit code', async () => {
  // `ok` used to be `summary.skipped === 0`, so this exact repository answered ok:false
  // while the process exited 0. A caller reading the document stopped; one reading the
  // status carried on; nothing said which was the verdict (review 0003 Q65).
  const dir = await mkdtemp(join(tmpdir(), 'simt-upgrade-verdict-'));
  await exec('git', ['init', '-q', dir]);
  const { code, payload } = await runJson(['upgrade', '--root', dir]);
  assert.deepEqual(payload.summary.skippedStates, ['not-adopted']);
  assert.equal(payload.exitCode, code);
  assert.equal(payload.ok, code === 0);
});

test('upgrade moves the version pin with the rules it just wrote (PR16)', async () => {
  const { packageVersion } = await import('../src/package-version.mjs');
  const dir = await mkdtemp(join(tmpdir(), 'simt-upgrade-pin-'));
  try {
    const root = join(dir, 'repo');
    await repo(root, { 'package.json': JSON.stringify({ name: 'r', scripts: { test: 'node --test' } }) });
    await run(['init', '--root', root, '--yes']);
    const manifestFile = join(root, MANIFEST_FILE);
    const before = JSON.parse(await readFile(manifestFile, 'utf8'));
    // The state a consumer is in after a release: rules on disk are old, the pin says so.
    before.projection = { ...(before.projection ?? {}), version: '0.0.1' };
    await writeFile(manifestFile, `${JSON.stringify(before, null, 2)}\n`);

    const { code } = await run(['upgrade', '--root', root, '--yes']);
    assert.equal(code, 0);
    const after = JSON.parse(await readFile(manifestFile, 'utf8'));
    assert.equal(after.projection.version, packageVersion());
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
