// `simt explain <CODE>` (plan 0003 R46): what a check finding means.
//
// The table is data, so the test that matters is coverage, not prose: it scans
// the modules `check` reads findings from and fails when a status it can emit
// has no entry. A new finding that ships without documentation is a red gate,
// the same way a new command without help is. The behaviour underneath —
// case-insensitivity, the alias, the JSON envelope, the usage errors — is pinned
// through the real binary, because that is the only way to catch a flag the
// dispatcher never routes.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { EXPLAIN_CODES } from '../src/explain.mjs';
import { EXPLAIN_ALIASES, listExplainCodes } from '../src/commands/explain.mjs';
import { producedDoctorIds, producedStatuses } from './finding-scan.mjs';
import { simt as simtCli } from './fixture.mjs';

const exec = promisify(execFile);

const run = (args) => simtCli(args, { maxBuffer: 32 << 20, env: { NO_COLOR: '1' } });

test('every status the check pipeline can emit has an explanation', async () => {
  const unexplained = (await producedStatuses()).filter((c) => !(c in EXPLAIN_CODES));
  assert.deepEqual(
    unexplained,
    [],
    `check can emit statuses with no \`explain\` entry: ${unexplained.join(', ')}`,
  );
});

test('every id doctor can report has an explanation', async () => {
  const emitted = await producedDoctorIds();
  // The scan has to find the ids this table was extended for, or it proves nothing about the rest.
  for (const id of ['hooks-incomplete', 'slice-state-drift', 'manifest-stale', 'decision-authority-prose-only', 'decision-target-drift']) {
    assert.ok(emitted.includes(id), `the scan no longer finds ${id}`);
  }
  const unexplained = emitted.filter((id) => !(id in EXPLAIN_CODES));
  assert.deepEqual(unexplained, [], `doctor can report ids with no \`explain\` entry: ${unexplained.join(', ')}`);
});

test('the CLI explains every architectural and graph finding', async () => {
  const codes = ['import-direction-violation', 'import-cycle', 'broken-relative-import',
    'dead-export', 'graph-coverage-warn', 'hub-fanin-warn', 'hub-fanout-warn'];
  for (const status of codes) {
    const { code, stdout } = await run(['explain', status.toUpperCase(), '--json']);
    assert.equal(code, 0, stdout);
    const document = JSON.parse(stdout);
    assert.equal(document.code, status);
    assert.match(document.why, /ADR-24[9]|ADR-250/u);
    assert.ok(document.fix.length > 0);
  }
});

test('the CLI explains every plan and slice finding (PS16)', async () => {
  const codes = ['plan-config-invalid', 'plan-dependency-cycle', 'plan-duplicate-id', 'plan-malformed-row'];
  for (const status of codes) {
    const { code, stdout } = await run(['explain', status, '--json']);
    assert.equal(code, 0, stdout);
    const document = JSON.parse(stdout);
    assert.equal(document.code, status);
    assert.ok(document.what.length > 0 && document.why.length > 0 && document.fix.length > 0);
  }
});

test('every entry carries what, why, fix and example', () => {
  for (const [code, row] of Object.entries(EXPLAIN_CODES)) {
    for (const field of ['what', 'why', 'fix', 'example']) {
      assert.equal(typeof row[field], 'string', `${code} has no ${field}`);
      assert.ok(row[field].length > 0, `${code} has an empty ${field}`);
    }
  }
});

test('the code list is the table, sorted', () => {
  assert.deepEqual(listExplainCodes(), Object.keys(EXPLAIN_CODES).sort());
});

test('text output names the code and the four fields', async () => {
  const { code, stdout } = await run(['explain', 'DRIFT']);
  assert.equal(code, 0);
  const lines = stdout.split('\n');
  assert.equal(lines[0], 'code     drift');
  assert.ok(stdout.includes('Why: '), 'no Why line');
  assert.ok(stdout.includes('Fix: '), 'no Fix line');
  assert.ok(stdout.includes('Example: '), 'no Example line');
});

test('lookup is case-insensitive and folds underscores', async () => {
  for (const spelling of ['drift', 'Drift', 'BEYOND_READ_LIMIT']) {
    const { code, stdout } = await run(['explain', spelling]);
    assert.equal(code, 0, `${spelling} exited ${code}`);
    assert.match(stdout.split('\n')[0], /^code\s+[a-z0-9-]+$/);
  }
  const folded = await run(['explain', 'BEYOND_READ_LIMIT']);
  assert.match(folded.stdout.split('\n')[0], /beyond-read-limit/);
});

test('the drifted alias resolves to drift', async () => {
  assert.ok('drifted' in EXPLAIN_ALIASES);
  const { code, stdout } = await run(['explain', 'drifted']);
  assert.equal(code, 0);
  assert.match(stdout.split('\n')[0], /drift/);
});

test('an unknown code is a usage error that lists the known codes', async () => {
  const { code, stdout, stderr } = await run(['explain', 'NOPE']);
  assert.notEqual(code, 0);
  assert.match(`${stdout}${stderr}`, /unknown finding code `NOPE`/);
  assert.match(`${stdout}${stderr}`, /one of:.*drift/);
});

test('a missing code is a usage error', async () => {
  const { code, stdout, stderr } = await run(['explain']);
  assert.notEqual(code, 0);
  assert.match(`${stdout}${stderr}`, /needs a code/i);
});

test('--json answers in the shared envelope', async () => {
  const { code, stdout } = await run(['explain', 'unmanaged', '--json']);
  assert.equal(code, 0);
  const payload = JSON.parse(stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.command, 'explain');
  assert.equal(payload.code, 'unmanaged');
  for (const field of ['what', 'why', 'fix', 'example']) {
    assert.equal(typeof payload[field], 'string', `JSON payload has no ${field}`);
  }
});

test('every code round-trips through the binary', async () => {
  for (const entry of listExplainCodes()) {
    const { code, stdout } = await run(['explain', entry]);
    assert.equal(code, 0, `${entry} exited ${code}`);
    assert.equal(stdout.split('\n')[0], `code     ${entry}`);
  }
});
