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
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { diagnose, serialisedFindings } from '../src/commands/doctor.mjs';
import { EXIT } from '../src/output/index.mjs';
import { simt, tempDir } from './fixture.mjs';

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
