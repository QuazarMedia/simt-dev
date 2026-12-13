// `doctor`'s diagnosis (review 0003 Q92).
//
// `commands/doctor.mjs` exposes `diagnose` and `serialisedFindings` so the CLI and the MCP
// `doctor` tool answer from one computation. It had no direct test: the doctor suite ran the
// command, so the JSON half of that pair - the closure-free shape a script reads - was only
// ever observed through a spawned process.
//
// What is asserted here is the division: `diagnose` answers with findings and a code, and
// `serialisedFindings` is lossless for the fields a consumer needs and refuses to carry the
// `apply` closures only `--fix` can use.

import assert from 'node:assert/strict';
import { cp, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { diagnose, serialisedFindings } from '../src/commands/doctor.mjs';
import { checkRepo } from '../src/commands/sync.mjs';
import { EXPLAIN_CODES } from '../src/explain.mjs';
import { EXIT } from '../src/output/index.mjs';
import { ensureGit, git, simt, tempDir } from './fixture.mjs';

test('a repository it can read is a diagnosis, not a failure', async () => {
  const root = await tempDir('doctor-');
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node --test' } }, null, 2));
  await writeFile(join(root, 'AGENTS.md'), '# fixture\n');
  const diagnosis = await diagnose(root, {});
  assert.equal(diagnosis.failure, null);
  assert.equal(diagnosis.code, 0);
  assert.ok(Array.isArray(diagnosis.findings));
  assert.ok(diagnosis.result.stack.includes('node'), JSON.stringify(diagnosis.result.stack));
});

test('a manifest that does not parse is a finding carrying its parse error, not a healthy config', async () => {
  const root = await tempDir('doctor-');
  await writeFile(join(root, 'simt.json'), '{ not json\n');
  const diagnosis = await diagnose(root, {});
  const finding = diagnosis.findings.find((f) => f.id === 'manifest-unreadable');
  assert.ok(finding, JSON.stringify(diagnosis.findings.map((f) => f.id)));
  // The finding names the file AND what is wrong with it; a detail that named only the file
  // would send the reader to look for a problem the tool already knows.
  assert.match(finding.detail, /simt\.json: unparseable/);
  // `doctor` reports rather than gates: a tree it can describe is a completed diagnosis.
  assert.equal(diagnosis.code, 0);
});

test('the serialised findings carry what a script needs and drop the closure it cannot use', async () => {
  const findings = [
    { id: 'A', severity: 'warn', detail: 'd', remedy: 'r', safe: true, fixed: true, apply: () => {} },
    { id: 'B', severity: 'error', detail: 'd2', remedy: 'r2', why: 'manual', safe: false, apply: async () => {} },
  ];
  const serialised = serialisedFindings(findings);
  assert.deepEqual(serialised[0], { id: 'A', severity: 'warn', detail: 'd', remedy: 'r', why: null, safe: true, fixed: true });
  assert.deepEqual(serialised[1], { id: 'B', severity: 'error', detail: 'd2', remedy: 'r2', why: 'manual', safe: false, fixed: false });
  assert.equal('apply' in serialised[0], false, 'a function reached the JSON document');
  // JSON-safe by construction: a closure here throws at serialisation time, not at read time.
  assert.doesNotThrow(() => JSON.stringify(serialised));
});

// Review 0007 CL12. `collectFindings` returned the bare findings array when classification
// failed, where `diagnose` destructures `{ findings, decisions }`: the `fingerprint` finding
// written for exactly this input was dead and the command died on `findings.some` of
// `undefined`, printing a crash message with a remedy that named nothing about the root.
test('a root that cannot be read is a diagnosis that names it and carries the fingerprint finding', async () => {
  const root = join(await tempDir('doctor-'), 'missing');
  const diagnosis = await diagnose(root, {});
  assert.equal(diagnosis.code, EXIT.CONFIG);
  assert.equal(diagnosis.failure.error, `${root}: unreadable-root`);
  assert.equal(diagnosis.decisions, null);
  assert.deepEqual(diagnosis.findings.map((f) => f.id), ['fingerprint']);
  assert.equal(diagnosis.findings[0].severity, 'error');
});

test('doctor --root <missing> prints the root and the reason and exits with the configuration code', async () => {
  const root = join(await tempDir('doctor-'), 'missing');
  const run = await simt(['doctor', '--root', root], { env: { NO_COLOR: '1' } });
  assert.equal(run.code, EXIT.CONFIG, run.stderr);
  assert.match(run.stderr, new RegExp(`${root}: unreadable-root`));
  assert.doesNotMatch(run.stderr, /Cannot read properties/);
  // A remedy that sends the reader to `init` or `--help` is no answer to a path that does not exist.
  assert.match(run.stderr, /--root/);
  assert.doesNotMatch(run.stderr, /run: simt init|run: simt --help/);
});

test('doctor --root <file> is the same report: a path that is not a directory is not a repository', async () => {
  const file = join(await tempDir('doctor-'), 'not-a-directory');
  await writeFile(file, 'x\n');
  const run = await simt(['doctor', '--root', file], { env: { NO_COLOR: '1' } });
  assert.equal(run.code, EXIT.CONFIG, run.stderr);
  assert.match(run.stderr, new RegExp(`${file}: unreadable-root`));
});

test('doctor --json on an unreadable root carries the fingerprint finding and the failure', async () => {
  const root = join(await tempDir('doctor-'), 'missing');
  const run = await simt(['doctor', '--root', root, '--json'], { env: { NO_COLOR: '1' } });
  assert.equal(run.code, EXIT.CONFIG, run.stdout + run.stderr);
  const document = JSON.parse(run.stdout);
  assert.equal(document.ok, false);
  assert.equal(document.error, `${root}: unreadable-root`);
  assert.deepEqual(document.findings.map((f) => f.id), ['fingerprint']);
  assert.equal(document.findings[0].severity, 'error');
  assert.equal(document.decisions, null);
});

// Review 0007 CL13 (ADR-330). `doctor` collected its own findings beside `check`'s, so the two
// disagreed about one tree: it listed `decision-duplicate-key` as an error and exited 0, and it
// was silent about a pin of another release, a hand edit inside the region, a `gates.cwd` that
// points nowhere and every other installation finding `check` fails on. Each case below is a
// repository `check` fails, and the assertion is that `doctor` names it as an error under an id
// `explain` answers, and fails the same tree.

const MUTATIONS = [
  ['duplicate decision keys', 'decision-duplicate-key', 'decision-duplicate-key', async (root) => {
    const record = (title) => `# ADR-001 — ${title}\n\nStatus: accepted · 2026-11-28\n\n## Rulings\n\n1. **Keep this ruling.** It states a constraint clearly enough to be cited by number.\n`;
    await mkdir(join(root, 'docs', 'decisions'), { recursive: true });
    await writeFile(join(root, 'docs', 'decisions', 'ADR-001-first.md'), record('First'));
    await writeFile(join(root, 'docs', 'decisions', 'ADR-001-second.md'), record('Second'));
  }],
  ['a pin of another release', 'version-mismatch', 'version-mismatch', (root) => editManifest(root, (m) => { m.projection.version = '0.0.1'; })],
  ['a hand edit inside the generated region', 'drift', 'drift', async (root) => {
    const text = await readFile(join(root, 'AGENTS.md'), 'utf8');
    const at = text.indexOf('## Core');
    await writeFile(join(root, 'AGENTS.md'), `${text.slice(0, at)}A line somebody added inside the region.\n\n${text.slice(at)}`);
  }],
  ['a gate whose cwd is missing', 'gate-cwd-missing', 'gate-cwd-missing', (root) => editManifest(root, (m) => { m.gates.cwd = { test: 'packages/absent' }; })],
  ['a gates.cwd entry for a gate nobody declared', 'unknown-gate-cwd', 'unknown-gate-cwd', (root) => editManifest(root, (m) => { m.gates.cwd = { nosuchgate: 'packages/x' }; })],
  ['a quarantined ecosystem record', 'ecosystem-record-invalid', 'ecosystem-record-invalid', async (root) => {
    await mkdir(join(root, '.simt', 'ecosystems'), { recursive: true });
    await writeFile(join(root, '.simt', 'ecosystems', 'bad.json'), '{ "id": 1 }\n');
  }],
  ['a pack the repository cannot produce', 'pack-name-invalid', 'pack-name-invalid', (root) => editManifest(root, (m) => { m.packs = ['nosuchpack']; })],
  ['a manifest a generated field of which is stale', 'stale-generated-field', 'manifest-stale', (root) => editManifest(root, (m) => { delete m.$comment; })],
  ['a knowledge input that is not JSON', 'invalid', 'invalid', async (root) => {
    await mkdir(join(root, '.simt', 'knowledge'), { recursive: true });
    await writeFile(join(root, '.simt', 'knowledge', 'claims.json'), 'not json');
    assert.equal((await simt(['sync', '--yes', '--root', root])).code, 0);
  }],
  ['a lock that cannot be read', 'lock-unreadable', 'lock-unreadable', (root) => writeFile(join(root, 'simt.lock.json'), '{ not json')],
];

async function editManifest(root, edit) {
  const file = join(root, 'simt.json');
  const manifest = JSON.parse(await readFile(file, 'utf8'));
  edit(manifest);
  await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
}

let adoptedBase = null;

/** An adopted, committed repository whose `check` is green, copied so each case mutates its own. */
async function adopted() {
  if (adoptedBase === null) {
    adoptedBase = await tempDir('doctor-adopted-');
    await writeFile(join(adoptedBase, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', scripts: { test: 'node --test' } }, null, 2));
    await ensureGit(adoptedBase);
    assert.equal((await simt(['init', '--yes', '--root', adoptedBase])).code, 0);
    await git(['-C', adoptedBase, 'add', '-A']);
    await git(['-C', adoptedBase, 'commit', '-qm', 'adopt']);
  }
  const root = await tempDir('doctor-case-');
  await cp(adoptedBase, root, { recursive: true });
  return root;
}

test('an adopted repository whose check is green is a diagnosis that exits 0', async () => {
  const root = await adopted();
  assert.equal((await checkRepo(root)).ok, true);
  const diagnosis = await diagnose(root, {});
  assert.deepEqual(diagnosis.findings.filter((f) => f.severity === 'error'), []);
  assert.equal(diagnosis.code, EXIT.OK);
});

for (const [name, checkStatus, id, mutate] of MUTATIONS) {
  test(`${name}: doctor reports what check fails on, as an error, and fails the same tree`, async () => {
    const root = await adopted();
    await mutate(root);
    const gate = await checkRepo(root);
    assert.equal(gate.ok, false, 'the case is not a failing repository');
    assert.ok(gate.findings.some((f) => f.status === checkStatus), JSON.stringify(gate.findings.map((f) => f.status)));

    const diagnosis = await diagnose(root, {});
    const found = diagnosis.findings.find((f) => f.id === id);
    assert.ok(found, JSON.stringify(diagnosis.findings.map((f) => `${f.id}:${f.severity}`)));
    assert.equal(found.severity, 'error');
    assert.equal(diagnosis.code, EXIT.CONFIG);
    assert.ok(id in EXPLAIN_CODES, `explain has no row for ${id}`);
    // A remedy is a command the reader can run: never an empty one, and never the absence of one
    // reported as "no command repairs this" while the detail names it.
    assert.ok(found.remedy === null || found.remedy.length > 0);
    if (found.safe === false && found.remedy === null) assert.doesNotMatch(found.detail, /; run: /);
  });
}

test('doctor exits as check does, in text and in --json, for duplicate decision keys', async () => {
  const root = await adopted();
  await MUTATIONS[0][3](root);
  assert.equal((await simt(['check', '--root', root])).code, EXIT.FAIL);
  const text = await simt(['doctor', '--root', root], { env: { NO_COLOR: '1' } });
  assert.equal(text.code, EXIT.CONFIG, text.stderr);
  assert.match(text.stdout, /finding {2}decision-duplicate-key/);
  const json = await simt(['doctor', '--root', root, '--json']);
  assert.equal(json.code, EXIT.CONFIG);
  const document = JSON.parse(json.stdout);
  assert.equal(document.ok, false);
  assert.equal(document.exitCode, EXIT.CONFIG);
  assert.equal(document.findings.find((f) => f.id === 'decision-duplicate-key').severity, 'error');
});

test('a warning is reported and does not fail the run', async () => {
  const root = await adopted();
  await editManifest(root, (m) => { m.gates.prePush = ['test']; });
  const diagnosis = await diagnose(root, {});
  const hooks = diagnosis.findings.find((f) => f.id === 'hooks-incomplete');
  assert.equal(hooks?.severity, 'warning', JSON.stringify(diagnosis.findings.map((f) => `${f.id}:${f.severity}`)));
  assert.equal(diagnosis.code, EXIT.OK);
});

test('an error that --fix repairs no longer fails the run', async () => {
  const root = await adopted();
  await MUTATIONS[7][3](root);
  const before = await simt(['doctor', '--root', root, '--json']);
  assert.equal(before.code, EXIT.CONFIG);
  const fixed = await simt(['doctor', '--fix', '--yes', '--root', root, '--json']);
  const document = JSON.parse(fixed.stdout);
  assert.ok(document.fix.fixed.includes('manifest-stale'), JSON.stringify(document.fix));
  assert.equal(fixed.code, EXIT.OK, fixed.stdout);
  assert.equal(document.ok, true);
  assert.equal((await simt(['doctor', '--root', root, '--json'])).code, EXIT.OK);
});

test('a repository that was never adopted is described, not failed, and reports no region', async () => {
  const root = await tempDir('doctor-');
  await writeFile(join(root, 'package.json'), '{"name":"bare"}\n');
  await writeFile(join(root, 'AGENTS.md'), '# bare\n');
  assert.equal((await simt(['check', '--root', root])).code, EXIT.FAIL, 'check fails the unmanaged file');
  const diagnosis = await diagnose(root, {});
  assert.ok(diagnosis.findings.some((f) => f.id === 'manifest-absent' && f.severity === 'warning'));
  assert.equal(diagnosis.findings.some((f) => f.id === 'unmanaged'), false);
  assert.equal(diagnosis.code, EXIT.OK);
});

// Review 0007 CL14. A lease file that is not JSON read as "no leases" in `collectSliceStatus`, and a
// status that threw was swallowed as "no slices". Neither reached the report.

test('a lease file that is not JSON is a finding that names it, and its remedy repairs it', async () => {
  const root = await adopted();
  await mkdir(join(root, '.simt', 'local'), { recursive: true });
  await writeFile(join(root, '.simt', 'local', 'leases.json'), '{ not json');

  const diagnosis = await diagnose(root, {});
  const found = diagnosis.findings.find((f) => f.id === 'slice-lease-unreadable');
  assert.ok(found, JSON.stringify(diagnosis.findings.map((f) => f.id)));
  assert.equal(found.severity, 'warning');
  assert.equal(found.safe, false);
  assert.match(found.detail, /^\.simt\/local\/leases\.json is not valid JSON/);
  assert.equal(found.remedy, 'run: mv .simt/local/leases.json .simt/local/leases.json.bad');
  assert.equal(diagnosis.code, EXIT.OK, 'a coordination file is reported, and check does not gate on it');
  assert.ok('slice-lease-unreadable' in EXPLAIN_CODES);

  // The remedy is the command, run as printed from the repository, and it clears the finding.
  const [, command, from, to] = found.remedy.match(/^run: (mv) (\S+) (\S+)$/);
  assert.equal(command, 'mv');
  await rename(join(root, from), join(root, to));
  const after = await diagnose(root, {});
  assert.equal(after.findings.some((f) => f.id === 'slice-lease-unreadable'), false);
});

test('a damaged legacy lease file is named as itself, not as the current one', async () => {
  const root = await adopted();
  await writeFile(join(root, '.simt', 'leases.json'), '{ not json');

  const found = (await diagnose(root, {})).findings.find((f) => f.id === 'slice-lease-unreadable');
  assert.ok(found);
  assert.equal(found.remedy, 'run: mv .simt/leases.json .simt/leases.json.bad');
});

test('a repository with no lease file reports no lease finding', async () => {
  const root = await adopted();
  const ids = (await diagnose(root, {})).findings.map((f) => f.id);
  assert.equal(ids.includes('slice-lease-unreadable'), false);
  assert.equal(ids.includes('slice-status-unreadable'), false);
});

test('a slice status that cannot be collected is a warning, not an empty report', async () => {
  const root = await adopted();
  // A slice named by a brief whose worktree path is a regular file: git cannot run in it, and
  // the status stops with ENOTDIR where it used to be dropped.
  await mkdir(join(root, '.simt', 'local', 'worktrees'), { recursive: true });
  await mkdir(join(root, '.simt', 'local', 'briefs'), { recursive: true });
  await writeFile(join(root, '.simt', 'local', 'worktrees', 'x'), 'not a directory');
  await writeFile(join(root, '.simt', 'local', 'briefs', 'x.md'), '# brief\n');

  const diagnosis = await diagnose(root, {});
  const found = diagnosis.findings.find((f) => f.id === 'slice-status-unreadable');
  assert.ok(found, JSON.stringify(diagnosis.findings.map((f) => f.id)));
  assert.equal(found.severity, 'warning');
  assert.match(found.detail, /ENOTDIR/);
  assert.equal(found.remedy, 'run: simt slice status');
  assert.equal(diagnosis.code, EXIT.OK);
  assert.ok('slice-status-unreadable' in EXPLAIN_CODES);
});
