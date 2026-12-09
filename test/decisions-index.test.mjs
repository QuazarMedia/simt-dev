// The decisions index is rendered, not authored (review 0003 Q91).
//
// A hand-written table of 117 records agreed with them until it did not, and nothing
// read it, so nothing noticed. This test is the reader: it renders the same document
// the command writes and compares it byte for byte.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { renderDecisionsIndex } from '../src/decisions/index-doc.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const BIN = fileURLToPath(new URL('../bin/simt.mjs', import.meta.url));

test('the decisions index is the records, rendered - not a table somebody kept', async () => {
  const { stdout } = await promisify(execFile)(process.execPath, [BIN, 'rules', 'decisions', '--json', '--root', ROOT], { maxBuffer: 32 << 20 });
  const rows = JSON.parse(stdout).decisions;
  // In the package checkout the index ships, so it renders package rows only (ADR-305);
  // the repository's own dev source is reached through rules why, not this table.
  const shipped = rows.filter((row) => row.origin === 'package');
  assert.ok(shipped.length > 100, `only ${shipped.length} records were read`);
  const actual = await readFile(new URL('../docs/decisions-index.md', import.meta.url), 'utf8');
  assert.equal(actual, renderDecisionsIndex(shipped), 'the index disagrees with the records; run: simt rules decisions --yes');
});

test('rules decisions --yes writes a repository-only index at the configured path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'simt-decisions-'));
  try {
    await mkdir(join(dir, 'policy', 'adr'), { recursive: true });
    await mkdir(join(dir, 'docs', 'generated'), { recursive: true });
    await writeFile(
      join(dir, 'policy', 'adr', 'ADR-001-a-record.md'),
      '# ADR-001 — a record\n\nStatus: **accepted** · 2026-01-01\n',
    );
    await writeFile(join(dir, 'simt.json'), JSON.stringify({
      decisions: { dir: 'policy/adr', index: 'docs/generated/decisions.md' },
    }));
    await promisify(execFile)(process.execPath, [BIN, 'rules', 'decisions', '--yes'], { cwd: dir, maxBuffer: 32 << 20 });
    const index = await readFile(join(dir, 'docs', 'generated', 'decisions.md'), 'utf8');
    assert.match(index, /^# Repository decisions/);
    assert.match(index, /\[ADR-001\]\(\.\.\/\.\.\/policy\/adr\/ADR-001-a-record\.md\)/);
    assert.match(index, /\| repo \|/);
    assert.doesNotMatch(index, /Push requires explicit approval/, 'the package baseline is not copied into a consumer index');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
