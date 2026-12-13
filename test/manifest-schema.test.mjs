import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { KEYS, loadManifest, manifestProblems, registerNamespace, registeredNamespaces, unknownKeys } from '../src/manifest/schema.mjs';

const scratch = () => mkdtemp(join(tmpdir(), 'simt-manifest-'));

test('a repository without a manifest has no manifest and no problems', async () => {
  const { manifest, exists, problems, version } = await loadManifest(await scratch());
  assert.equal(manifest, null);
  assert.equal(exists, false);
  assert.deepEqual(problems, []);
  assert.equal(version, 1, 'absent means version 1, because every file predates the field');
});

test('a manifest that does not parse is a problem, not a manifest', async () => {
  const root = await scratch();
  await writeFile(join(root, 'simt.json'), '{ "id": "x", }');
  const { manifest, exists, problems } = await loadManifest(root);
  assert.equal(manifest, null, 'half-read content is not a declaration');
  assert.equal(exists, true);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^unparseable: /);
});

test('a known key with an impossible value is named in the repository\'s words', async () => {
  assert.deepEqual(manifestProblems({ mode: 'kernal' }), ['mode must be "full" or "kernel", not "kernal"']);
  assert.deepEqual(manifestProblems({ limits: { fileLines: { warn: 400, error: 100 } } }), ['limits.fileLines must be {warn, error} with error >= warn']);
  assert.deepEqual(manifestProblems({ surfaces: { opencode: true } }), ['surfaces must be null or a list of surface ids']);
});

test('limits.fileLines may name one tier or only its exclusions, and a misspelt nested key is named', () => {
  assert.deepEqual(manifestProblems({ limits: { fileLines: { exclude: ['gen'] } } }), []);
  assert.deepEqual(manifestProblems({ limits: { fileLines: { warn: 400 } } }), []);
  assert.deepEqual(manifestProblems({ limits: { fileLines: { warn: 400, error: 900, excludeTextFiles: true } } }), []);
  const misspelt = manifestProblems({ limits: { fileLines: { warn: 400, error: 900, excludeTextFile: true } } });
  assert.equal(misspelt.length, 1);
  assert.match(misspelt[0], /^limits\.fileLines\.excludeTextFile is not a key/);
  assert.match(manifestProblems({ limits: { fileLines: { warn: 1200 } } })[0], /above the default ceiling of 1000/);
});

test('localSkills accepts the ids a repo writes and the records the installer writes', () => {
  // `skills install` records provenance into localSkills; the string-only check
  // predated the record shape and refused the file the installer had just written.
  assert.deepEqual(manifestProblems({ localSkills: ['hand-written'] }), []);
  assert.deepEqual(
    manifestProblems({ localSkills: [{ name: 'simt-commands', from: 'simt-dev/skills/simt-commands', variant: null, bytes: 9826, sha: 'aca41fe02bf6' }] }),
    [],
    'a provenance record the installer wrote is not a problem',
  );
  assert.deepEqual(manifestProblems({ localSkills: ['hand-written', { name: 'installed' }] }), []);
  assert.deepEqual(manifestProblems({ localSkills: [{}] }), ['localSkills must be a list of skill ids or provenance records']);
  assert.deepEqual(manifestProblems({ localSkills: ['ok', 42] }), ['localSkills must be a list of skill ids or provenance records']);
});

test('a key this tool does not know is not a problem', () => {
  // The file's own comment invites a repository to keep its keys through a re-init, so
  // refusing an unknown one would make the validator the owner of a repository's file.
  assert.deepEqual(manifestProblems({ id: 'x', note: 'kept by hand' }), []);
});

test('the plans key is typed: unknown sections and impossible policies are named', () => {
  assert.deepEqual(manifestProblems({ plans: { slice: { landStrategy: 'squash' } } }), []);
  assert.deepEqual(manifestProblems({ plans: { 'x-mine': true } }), [], 'an x- key belongs to the repository');
  assert.deepEqual(manifestProblems({ plans: [] }), ['plans must be an object']);
  assert.deepEqual(manifestProblems({ plans: { colours: {} } }), ['unknown colours']);
  assert.deepEqual(manifestProblems({ plans: { slice: { landStrategy: 'rebase' } } }), ['slice.landStrategy must be one of merge, squash, ff-only, branch']);
  assert.deepEqual(manifestProblems({ plans: { selection: { strategy: 'random' } } }), ['selection.strategy must be one of order, critical-path, unblock, tier-first']);
  assert.deepEqual(manifestProblems({ plans: { limits: { maxFiles: 0 } } }), ['limits.maxFiles must be a positive safe integer']);
  assert.deepEqual(manifestProblems({ plans: { template: '../outside.json' } }), ['template must not contain a ".." segment']);
});

test('the manifest this repository carries has no problems', async () => {
  // The test that would have caught this table being written from memory: the first
  // draft called `limits.fileLines` a positive integer and `surfaces` an object, and
  // both are wrong in the only manifest the tool has to hand.
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const { problems, exists } = await loadManifest(repo);
  assert.equal(exists, true);
  assert.deepEqual(problems, []);
});

test('every key in the table has an owner and a reason it is there', () => {
  for (const entry of KEYS) {
    assert.ok(entry.owner === 'tool' || entry.owner === 'repo', `${entry.key} has no owner`);
    assert.match(entry.since, /^\d+\.\d+\.\d+$/, `${entry.key} has no version it arrived in`);
    assert.equal(typeof entry.check, 'function', `${entry.key} has no check`);
  }
});

test('the generated keys are the rows the table marks generated', async () => {
  // A second list beside the table is the drift this module exists to end: the flag is
  // the declaration, and this is the only place the set is spelled.
  const { GENERATED_KEYS } = await import('../src/projection/manifest.mjs');
  const flagged = KEYS.filter((entry) => entry.generated === true).map((entry) => entry.key).sort();
  assert.deepEqual([...GENERATED_KEYS].sort(), flagged);
  assert.deepEqual(flagged, ['$comment', 'projection']);
});

test('readManifest keeps the shape its callers print, and only calls an unreadable file an error', async () => {
  const { readManifest } = await import('../src/projection/manifest.mjs');
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const good = await readManifest(repo);
  assert.equal(good.exists, true);
  assert.equal(good.error, null, 'a manifest with a value the schema dislikes is still a manifest');

  const root = await scratch();
  await writeFile(join(root, 'simt.json'), '{ nope');
  const broken = await readManifest(root);
  assert.equal(broken.manifest, null);
  assert.match(broken.error, /^unparseable: /);
});

test('a namespace registers its keys, and they are checked like any other', () => {
  // Plan 0004's `work` is the first real consumer, registered by the schema itself; this
  // test registers a second namespace so the seam is exercised without depending on
  // `work` still being unregistered.
  const count = registerNamespace('pipeline', [
    { key: 'threshold', since: '0.9.0', check: (v) => (Number.isInteger(v) && v >= 0 ? null : 'must be a non-negative integer') },
  ]);
  assert.equal(count, 1);
  assert.ok(registeredNamespaces().includes('pipeline'));
  assert.ok(registeredNamespaces().includes('work'), 'the work namespace registers itself with the table');
  assert.deepEqual(manifestProblems({ pipeline: { threshold: -1 } }), ['pipeline.threshold: must be a non-negative integer']);
  assert.deepEqual(manifestProblems({ pipeline: { threshold: 3, note: 'kept by hand' } }), [], 'an unregistered key in a namespace is not an error');
  assert.deepEqual(manifestProblems({ pipeline: 'not an object' }), [], 'a namespace that is not an object is not this table business');
});

test('a namespace cannot shadow a manifest key or register itself twice', () => {
  assert.throws(() => registerNamespace('mode', [{ key: 'x', check: () => null }]), /already a manifest key/);
  assert.throws(() => registerNamespace('pipeline', [{ key: 'x', check: () => null }]), /already registered/);
  assert.throws(() => registerNamespace('Bad Name', [{ key: 'x', check: () => null }]), /lower-case/);
  assert.throws(() => registerNamespace('other', []), /at least one key/);
  assert.throws(() => registerNamespace('other2', [{ key: 'x' }]), /no check/);
});

test('extended gates, agentHooks, and watch keys validate cleanly and fail with clear remedies', () => {
  const valid = {
    gates: {
      concurrency: 4,
      failFast: true,
      preCommitCache: true,
      prePushBaseBranch: 'origin/main',
      focusedMode: 'precise',
      worktreeSymlinks: ['node_modules', '.venv'],
      filters: {
        lint: { extensions: ['.js', '.mjs'] },
        typecheck: { paths: ['src/**', 'tsconfig*.json'] },
      },
      profiles: {
        fast: { preCommit: ['secret-scan', 'format'], failFast: true, concurrency: 2 },
      },
      commands: {
        test: 'pytest',
        format: { cmd: 'ruff format {files}', staged: true, extensions: ['.py'], timeout: 5000, cwd: '.' },
      },
    },
    agentHooks: {
      socket: true,
      timeoutMs: 5000,
      protectedPaths: ['.env*', 'db/migrations/locked/**'],
      blockedCommands: [
        { id: 'no-npx', match: { bin: 'npx' }, action: 'warn', reason: 'Use the repo runner.', adr: 'ADR-010' },
      ],
      policies: { push: 'deny', custom: 'warn' },
      prompt: { skipTrivial: true, sessionDedup: true, includeGateStatus: true, backgroundIndex: true },
      postEdit: { secrets: true, fileLines: true, generatedRegions: true, watcherDiagnostics: true },
    },
    watch: {
      debounceMs: 350,
      gates: ['lint', 'typecheck'],
      focusedTests: true,
      prewarmLedger: true,
      idleTimeoutMin: 30,
    },
  };
  assert.deepEqual(manifestProblems(valid), []);
  assert.deepEqual(unknownKeys(valid), []);

  const invalidCases = [
    [{ gates: { concurrency: 0 } }, /gates\.concurrency/],
    [{ gates: { concurrency: 100 } }, /gates\.concurrency/],
    [{ gates: { failFast: 'yes' } }, /gates\.failFast/],
    [{ gates: { preCommitCache: 1 } }, /gates\.preCommitCache/],
    [{ gates: { prePushBaseBranch: '' } }, /gates\.prePushBaseBranch/],
    [{ gates: { focusedMode: 'hunk' } }, /gates\.focusedMode/],
    [{ gates: { worktreeSymlinks: ['../outside'] } }, /gates\.worktreeSymlinks/],
    [{ gates: { filters: { lint: {} } } }, /gates\.filters\["lint"\]/],
    [{ gates: { profiles: { fast: { concurrency: 0 } } } }, /gates\.profiles\["fast"\]\.concurrency/],
    [{ gates: { commands: { format: { cmd: '', staged: true } } } }, /gates\.commands must be an object/],
    [{ agentHooks: { timeoutMs: 0 } }, /agentHooks\.timeoutMs/],
    [{ agentHooks: { protectedPaths: ['../secret'] } }, /agentHooks\.protectedPaths/],
    [{ agentHooks: { blockedCommands: [{ id: 'bad', match: { argPattern: '[' }, reason: 'nope' }] } }, /not a valid regular expression/],
    [{ agentHooks: { policies: { push: 'allow' } } }, /agentHooks\.policies/],
    [{ agentHooks: { prompt: { skipTrivial: 'yes' } } }, /agentHooks\.prompt\.skipTrivial/],
    [{ agentHooks: { postEdit: { unknownFlag: true } } }, /agentHooks\.postEdit/],
    [{ watch: { debounceMs: 0 } }, /watch\.debounceMs/],
    [{ watch: { gates: [123] } }, /watch\.gates/],
    [{ watch: { idleTimeoutMin: -1 } }, /watch\.idleTimeoutMin/],
  ];
  for (const [manifest, expected] of invalidCases) {
    const problems = manifestProblems(manifest);
    assert.equal(problems.length, 1, JSON.stringify(manifest));
    assert.match(problems[0], expected);
  }
});
