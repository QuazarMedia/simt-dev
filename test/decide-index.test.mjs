// A record and the index that lists it are one change.
//
// `simt decide --yes` used to file the record and leave the generated index for whoever
// remembered; `check` then reported it stale and `doctor` offered to fix it. These tests
// hold the writers to the index: `decide` brings it current in the same journaled run,
// `sync` does it for records that arrived another way, only when a repository relies on
// one, and never from a record set that was not fully read.

import './isolate.mjs';

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const BIN = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'simt.mjs');
const exec = promisify(execFile);

async function cli(args) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [BIN, ...args], {
      maxBuffer: 16 << 20,
      env: { ...process.env, NO_COLOR: '1', SIMT_DEV_WORKSPACE: 'off' },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

const RECORD = (n, title) => `# ADR-${n} — ${title}\n\nStatus: **accepted** · 2026-01-01\n`;

/** A repository with one record under `policy/adr` and the given `decisions` configuration. */
async function repository(t, decisions) {
  const root = await mkdtemp(join(tmpdir(), 'simt-decide-index-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await exec('git', ['init', '-q'], { cwd: root });
  await mkdir(join(root, 'policy', 'adr'), { recursive: true });
  await writeFile(join(root, 'simt.json'), `${JSON.stringify({ id: 'fixture', decisions })}\n`);
  await writeFile(join(root, 'policy', 'adr', 'ADR-001-first.md'), RECORD('001', 'first'));
  return root;
}

const CONFIGURED = { dir: 'policy/adr', index: 'docs/generated/decisions.md' };
const INDEX = 'docs/generated/decisions.md';

async function indexedRepository(t) {
  const root = await repository(t, CONFIGURED);
  const made = await cli(['rules', 'decisions', '--yes', '--root', root]);
  assert.equal(made.code, 0, made.stderr);
  return root;
}

test('decide --yes lists the new record in the index it keeps, and undo takes both back', async (t) => {
  const root = await indexedRepository(t);
  const before = await readFile(join(root, INDEX), 'utf8');
  assert.doesNotMatch(before, /ADR-002/);

  const filed = await cli(['decide', 'a new ruling', '--yes', '--json', '--root', root]);
  assert.equal(filed.code, 0, filed.stderr);
  assert.deepEqual(JSON.parse(filed.stdout).index, { path: INDEX, written: true });

  const after = await readFile(join(root, INDEX), 'utf8');
  assert.match(after, /\[ADR-002\]\(\.\.\/\.\.\/policy\/adr\/ADR-002-a-new-ruling\.md\)/);

  // Equal to what the dedicated command writes: the refresh is the same index, not a lookalike.
  const regenerated = await cli(['rules', 'decisions', '--yes', '--root', root]);
  assert.equal(regenerated.code, 0, regenerated.stderr);
  assert.equal(await readFile(join(root, INDEX), 'utf8'), after);

  const undone = await cli(['undo', '--yes', '--root', root]);
  assert.equal(undone.code, 0, undone.stderr);
  assert.equal(existsSync(join(root, 'policy', 'adr', 'ADR-002-a-new-ruling.md')), false, 'the record is gone');
  assert.equal(await readFile(join(root, INDEX), 'utf8'), before, 'and the index is what it was');
});

test('the gate has nothing to say about the index after decide', async (t) => {
  const root = await indexedRepository(t);
  const filed = await cli(['decide', 'a new ruling', '--yes', '--root', root]);
  assert.equal(filed.code, 0, filed.stderr);
  const checked = await cli(['check', '--root', root]);
  assert.doesNotMatch(checked.stdout, /decision index is stale/);
});

test('decide keeps an index that exists and never creates one', async (t) => {
  const unasked = await repository(t, { dir: 'policy/adr' });
  const none = await cli(['decide', 'a new ruling', '--yes', '--json', '--root', unasked]);
  assert.equal(none.code, 0, none.stderr);
  assert.equal(JSON.parse(none.stdout).index, null);
  assert.equal(existsSync(join(unasked, 'docs', 'decisions-index.md')), false);

  const declined = await repository(t, { dir: 'policy/adr', index: null });
  const off = await cli(['decide', 'a new ruling', '--yes', '--json', '--root', declined]);
  assert.equal(off.code, 0, off.stderr);
  assert.equal(JSON.parse(off.stdout).index, null);

  // Naming a path is not asking for the file: `rules decisions --yes` creates it.
  const named = await repository(t, CONFIGURED);
  const absent = await cli(['decide', 'a new ruling', '--yes', '--json', '--root', named]);
  assert.equal(absent.code, 0, absent.stderr);
  assert.equal(JSON.parse(absent.stdout).index, null);
  assert.equal(existsSync(join(named, INDEX)), false);
});

test('a rehearsal names the index it would refresh and writes nothing', async (t) => {
  const root = await indexedRepository(t);
  const before = await readFile(join(root, INDEX), 'utf8');

  const json = await cli(['decide', 'a new ruling', '--json', '--root', root]);
  assert.equal(json.code, 0, json.stderr);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.written, false);
  assert.deepEqual(payload.index, { path: INDEX, written: false });

  const text = await cli(['decide', 'a new ruling', '--root', root]);
  assert.match(text.stdout, new RegExp(`index\\s+${INDEX.replaceAll('/', '\\/')} \\(refreshed on --yes\\)`));

  assert.equal(await readFile(join(root, INDEX), 'utf8'), before);
  assert.equal(existsSync(join(root, 'policy', 'adr', 'ADR-002-a-new-ruling.md')), false);
});

// A record over the per-record bound is dropped from the authority with a blocking finding
// rather than failing the load. An index drawn from that set loses its row, and writing it
// over the full one is the data loss the refresh exists to avoid.
async function withOversizedRecord(root) {
  await writeFile(join(root, 'policy', 'adr', 'ADR-001-first.md'), `${RECORD('001', 'first')}${'x'.repeat(300_000)}`);
}

test('decide files the record and notes the index when the records cannot all be read', async (t) => {
  const root = await indexedRepository(t);
  const before = await readFile(join(root, INDEX), 'utf8');
  await withOversizedRecord(root);

  const filed = await cli(['decide', 'a new ruling', '--yes', '--json', '--root', root]);
  assert.equal(filed.code, 0, 'the record is on disk, so the run did not fail');
  assert.equal(existsSync(join(root, 'policy', 'adr', 'ADR-002-a-new-ruling.md')), true);
  assert.equal(JSON.parse(filed.stdout).index, null);
  assert.match(filed.stderr, /index\s+not refreshed \(the decision records are incomplete: /);
  assert.match(filed.stderr, /run: simt rules decisions --yes/);
  assert.equal(await readFile(join(root, INDEX), 'utf8'), before, 'the full index was not replaced by a partial one');
});

test('doctor --fix brings a stale index current, and refuses to empty it', async (t) => {
  const root = await indexedRepository(t);
  await writeFile(join(root, 'policy', 'adr', 'ADR-002-by-hand.md'), RECORD('002', 'by hand'));

  const stale = await cli(['doctor', '--root', root, '--json']);
  assert.ok(JSON.parse(stale.stdout).findings.some((f) => f.id === 'decision-index-stale'), stale.stdout.slice(0, 400));

  const fixed = await cli(['doctor', '--fix', '--yes', '--root', root, '--json']);
  const payload = JSON.parse(fixed.stdout);
  assert.ok(payload.fix.fixed.includes('decision-index-stale'), fixed.stdout.slice(0, 600));
  const current = await readFile(join(root, INDEX), 'utf8');
  assert.match(current, /ADR-002/);

  await withOversizedRecord(root);
  await writeFile(join(root, 'policy', 'adr', 'ADR-003-another.md'), RECORD('003', 'another'));
  const refused = await cli(['doctor', '--fix', '--yes', '--root', root, '--json']);
  const failed = JSON.parse(refused.stdout).fix.failed;
  assert.ok(failed.some((f) => f.id === 'decision-index-stale' && /incomplete/.test(f.error)), refused.stdout.slice(0, 600));
  assert.equal(await readFile(join(root, INDEX), 'utf8'), current, 'the index kept its rows');
});

/** A repository whose index exists and whose adoption is already current, so only a record can make `sync` drift. */
async function adoptedRepository(t) {
  const root = await indexedRepository(t);
  const adopted = await cli(['sync', '--yes', '--root', root]);
  assert.equal(adopted.code, 0, adopted.stderr);
  const idle = await cli(['sync', '--check', '--root', root]);
  assert.equal(idle.code, 0, `adoption left drift behind: ${idle.stdout}`);
  return root;
}

const byHand = (root) => writeFile(join(root, 'policy', 'adr', 'ADR-002-by-hand.md'), RECORD('002', 'by hand'));

test('sync lists a record written by hand in the index, and undo takes it back', async (t) => {
  const root = await adoptedRepository(t);
  const before = await readFile(join(root, INDEX), 'utf8');
  await byHand(root);

  // The preview and --check say what --yes will write, and fail as they do for any
  // generated file that is out of date.
  const check = await cli(['sync', '--check', '--json', '--root', root]);
  assert.equal(check.code, 1, check.stdout.slice(0, 400));
  const planned = JSON.parse(check.stdout);
  assert.deepEqual(planned.targets.filter((target) => target.surface === 'decisions').map((target) => target.file), [INDEX]);
  assert.equal(planned.written, 0);
  assert.equal(await readFile(join(root, INDEX), 'utf8'), before, 'a preview writes nothing');

  const applied = await cli(['sync', '--yes', '--diff', '--json', '--root', root]);
  assert.equal(applied.code, 0, applied.stderr);
  const payload = JSON.parse(applied.stdout);
  assert.equal(payload.written, 1);
  assert.ok(payload.diff?.includes('ADR-002-by-hand.md'), 'the diff shows the index row');
  const after = await readFile(join(root, INDEX), 'utf8');
  assert.match(after, /\[ADR-002\]\(\.\.\/\.\.\/policy\/adr\/ADR-002-by-hand\.md\)/);

  // The same index the dedicated command writes, and nothing left to do.
  const regenerated = await cli(['rules', 'decisions', '--yes', '--root', root]);
  assert.equal(regenerated.code, 0, regenerated.stderr);
  assert.equal(await readFile(join(root, INDEX), 'utf8'), after);
  const again = await cli(['sync', '--check', '--root', root]);
  assert.equal(again.code, 0, again.stdout);
  assert.match(again.stdout, /already current/);

  const undone = await cli(['undo', '--yes', '--root', root]);
  assert.equal(undone.code, 0, undone.stderr);
  assert.equal(await readFile(join(root, INDEX), 'utf8'), before, 'undo restores the index sync wrote');
  assert.equal(existsSync(join(root, 'policy', 'adr', 'ADR-002-by-hand.md')), true, 'and leaves the record, which sync did not write');
});

test('sync leaves an index alone when it cannot read every record, and says so', async (t) => {
  const root = await adoptedRepository(t);
  const before = await readFile(join(root, INDEX), 'utf8');
  await byHand(root);
  await withOversizedRecord(root);

  const applied = await cli(['sync', '--yes', '--json', '--root', root]);
  assert.equal(applied.code, 0, 'an index that cannot be trusted is a note, not a failed sync');
  assert.match(applied.stderr, /index\s+not refreshed \(the decision records are incomplete: /);
  assert.equal(JSON.parse(applied.stdout).targets.some((target) => target.surface === 'decisions'), false);
  assert.equal(await readFile(join(root, INDEX), 'utf8'), before);
});

test('sync creates no index nobody asked for', async (t) => {
  const root = await repository(t, { dir: 'policy/adr' });
  const adopted = await cli(['sync', '--yes', '--root', root]);
  assert.equal(adopted.code, 0, adopted.stderr);
  await byHand(root);

  const preview = await cli(['sync', '--json', '--root', root]);
  assert.equal(preview.code, 0, preview.stdout.slice(0, 400));
  assert.equal(JSON.parse(preview.stdout).targets.some((target) => target.surface === 'decisions'), false);
  assert.equal(existsSync(join(root, 'docs', 'decisions-index.md')), false);
});
