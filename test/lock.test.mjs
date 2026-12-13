// Cache-stable rendering (R13, ADR-086).
//
// Two properties. A repository's own line changes only the tail of the region, so the
// prefix a reader has cached stays. And `check --frozen` fails when the projection
// moves without the inputs moving, which is the renderer failing to be a function of
// what it read.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdtemp, mkdir, readFile, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { desiredRegion } from '../src/projection/rules.mjs';
import { computeLock, readLock } from '../src/projection/lock.mjs';
import { readLockedVariants } from '../src/kernel/variants.mjs';
import { CLI, LOCK_FILE, LOCK_LEGACY } from '../src/name.mjs';
import { checkRepo, frozenFindings, syncCommand } from '../src/commands/sync.mjs';
import { plan } from '../src/projection/project.mjs';
import { initCommand } from '../src/commands/init.mjs';
import { simt } from './fixture.mjs';

async function capture(run) {
  const out = [];
  const err = [];
  const realOut = process.stdout.write.bind(process.stdout);
  const realErr = process.stderr.write.bind(process.stderr);
  process.stdout.write = (c) => { out.push(String(c)); return true; };
  process.stderr.write = (c) => { err.push(String(c)); return true; };
  let code;
  try {
    code = await run();
  } finally {
    process.stdout.write = realOut;
    process.stderr.write = realErr;
  }
  return { code, text: `${out.join('')}${err.join('')}` };
}

async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'simt-lock-'));
  await mkdir(join(root, '.simt', 'profiles'), { recursive: true });
  await writeFile(join(root, 'package.json'), '{ "name": "x", "scripts": { "test": "node --test" } }\n');
  await writeFile(
    join(root, '.simt', 'profiles', 'house-local.md'),
    '---\nsimt-id: house-local\nsimt-title: House\nsimt-applies: [node]\n---\n\n# House\n\nThe house line.\n',
  );
  return root;
}

test('editing a repository line changes only the tail', async () => {
  const root = await repo();
  const before = (await desiredRegion(root, {})).body;
  const at = before.indexOf('## Stack: house-local');
  assert.ok(at > before.indexOf('## Core'), 'the house profile follows the shipped rules');
  assert.ok(at > before.indexOf('Commands for this repository:'), 'the house profile follows the card');
  const prefix = before.slice(0, at);

  await writeFile(
    join(root, '.simt', 'profiles', 'house-local.md'),
    '---\nsimt-id: house-local\nsimt-title: House\nsimt-applies: [node]\n---\n\n# House\n\nThe edited house line.\n',
  );
  const after = (await desiredRegion(root, {})).body;
  assert.ok(after.startsWith(prefix), 'the bytes before the repository profile moved');
  assert.equal(before.startsWith(prefix), true);
  assert.ok(after.includes('The edited house line.'));
  assert.equal(after.includes('The house line.\n'), false);
  await rm(root, { recursive: true, force: true });
});

test('a frozen check names which of the two lock failures it is', async () => {
  const root = await repo();
  const absent = await frozenFindings(root, {});
  assert.equal(absent[0].status, 'lock-absent');

  const lock = await computeLock(root, {});
  await writeFile(join(root, LOCK_FILE), `${JSON.stringify(lock, null, 2)}\n`);
  assert.deepEqual(await frozenFindings(root, {}), []);

  await writeFile(join(root, LOCK_FILE), `${JSON.stringify({ ...lock, outputs: '0'.repeat(64) }, null, 2)}\n`);
  const unexplained = await frozenFindings(root, {});
  assert.equal(unexplained[0].status, 'lock-unexplained');

  await writeFile(
    join(root, '.simt', 'profiles', 'house-local.md'),
    '---\nsimt-id: house-local\nsimt-title: House\nsimt-applies: [node]\n---\n\n# House\n\nA different line.\n',
  );
  await writeFile(join(root, LOCK_FILE), `${JSON.stringify(lock, null, 2)}\n`);
  const stale = await frozenFindings(root, {});
  assert.equal(stale[0].status, 'lock-stale');
  await rm(root, { recursive: true, force: true });
});

test('a lock under the old name is read, and the next write migrates it (ADR-110)', async () => {
  const root = await repo();
  const lock = await computeLock(root, {});
  await writeFile(join(root, LOCK_LEGACY), `${JSON.stringify(lock, null, 2)}\n`);

  const { lock: read } = await readLock(root);
  assert.deepEqual(read, lock, 'the legacy file answers as a lock');
  assert.deepEqual(await frozenFindings(root, {}), [], 'a frozen check reads the legacy lock');

  // A write only happens when the lock it computes differs from the one on disk. Make
  // the legacy file stale, then let the production writer replace it under the new name.
  const stale = `${JSON.stringify({ ...lock, outputs: '0'.repeat(64) }, null, 2)}\n`;
  await writeFile(join(root, LOCK_LEGACY), stale);
  const written = await capture(() => syncCommand([], { root, yes: true }));
  assert.equal(written.code, 0, 'the production writer succeeds');
  assert.equal(
    await readFile(join(root, LOCK_FILE), 'utf8'),
    `${JSON.stringify(lock, null, 2)}\n`,
    'the write lands under the new name',
  );
  assert.equal(
    await readFile(join(root, LOCK_LEGACY), 'utf8'),
    stale,
    'the legacy lock is read, never rewritten',
  );
  await rm(root, { recursive: true, force: true });
});

test('the lock is a target the plan produces (Q29)', async () => {
  const root = await repo();
  const result = await plan(root, {});
  const lockTarget = result.targets.find((t) => t.file === LOCK_FILE);
  assert.ok(lockTarget, 'the plan carries a lock target');
  assert.equal(lockTarget.kind, 'lock');
  assert.equal(lockTarget.action, 'create', 'a fresh repo has no lock, so the plan creates it');
  assert.equal(lockTarget.path, join(root, LOCK_FILE));
  // The bytes the plan will write are the lock this repo should have.
  const expected = `${JSON.stringify(await computeLock(root, {}), null, 2)}\n`;
  assert.equal(lockTarget.text, expected);
  await rm(root, { recursive: true, force: true });
});

test('a deleted lock is a write sync reports, not a silent no-op (Q29)', async () => {
  const root = await repo();
  // First sync writes the lock with everything else.
  const first = await capture(() => syncCommand([], { root, yes: true }));
  assert.equal(first.code, 0);
  assert.ok((await readFile(join(root, LOCK_FILE), 'utf8')).length > 0, 'the first sync wrote the lock');

  // Delete it. The next sync must show a write for the lock, not "nothing written".
  await rm(join(root, LOCK_FILE), { force: true });
  const again = await capture(() => syncCommand([], { root, yes: true }));
  assert.equal(again.code, 0);
  assert.ok(again.text.includes(LOCK_FILE), 'the plan names the lock it is writing');
  assert.ok(!again.text.includes('already current; nothing written'), 'a deleted lock is not a no-op');
  assert.ok((await readFile(join(root, LOCK_FILE), 'utf8')).length > 0, 'the lock is back on disk');

  // And once it is current, the run is idle again.
  const idle = await capture(() => syncCommand([], { root, yes: true }));
  assert.ok(idle.text.includes('already current; nothing written'), 'a current lock is not a write');
  await rm(root, { recursive: true, force: true });
});

test('init writes the lock, so check --frozen is green after adoption (Q29)', async () => {
  const root = await repo();
  const applied = await capture(() => initCommand([], { root, yes: true }));
  assert.equal(applied.code, 0);
  assert.ok((await readFile(join(root, LOCK_FILE), 'utf8')).length > 0, 'init wrote the lock');
  assert.deepEqual(await frozenFindings(root, {}), [], 'a frozen check is green after init');
  await rm(root, { recursive: true, force: true });
});

test('one locator answers the frozen check, the plan and the variant fold (PR34)', async () => {
  const root = await repo();
  const legacy = {
    version: 1,
    inputs: 'a'.repeat(64),
    outputs: 'b'.repeat(64),
    variants: { 'rule.slot': 'legacy-winner' },
  };
  await writeFile(join(root, LOCK_LEGACY), `${JSON.stringify(legacy, null, 2)}\n`);

  // Legacy alone: all three readers see it, and the plan reports an existing lock.
  assert.deepEqual((await readLock(root)).lock.variants, legacy.variants);
  assert.deepEqual(await readLockedVariants(root), legacy.variants);
  const planned = await plan(root, {});
  const target = planned.targets.find((t) => t.file === LOCK_FILE);
  assert.equal(target.exists, true, 'the plan missed a lock the other readers found');

  // Both names: the current file wins, and the legacy one is not merged into it.
  const current = { ...legacy, variants: { 'rule.slot': 'current-winner' } };
  await writeFile(join(root, LOCK_FILE), `${JSON.stringify(current, null, 2)}\n`);
  assert.deepEqual((await readLock(root)).lock.variants, current.variants);
  assert.deepEqual(await readLockedVariants(root), current.variants);
  await rm(root, { recursive: true, force: true });
});

test('the lock records the version of its own format, and absence still reads', async () => {
  const root = await repo();
  const lock = await computeLock(root);
  assert.equal(lock.version, 1, 'a written lock says which format it is');

  // Absence means 1: every lock written before the field existed was written by the
  // only format there has been, and a reader that refused those would reject every
  // repository that adopted this tool.
  await writeFile(join(root, LOCK_FILE), JSON.stringify({ inputs: lock.inputs, outputs: lock.outputs }));
  const absent = await readLock(root);
  assert.equal(absent.error, null);
  assert.equal(absent.lock.version, undefined, 'the file is read as it is, not rewritten by the reader');

  await writeFile(join(root, LOCK_FILE), JSON.stringify({ version: 0, inputs: lock.inputs, outputs: lock.outputs }));
  const broken = await readLock(root);
  assert.equal(broken.lock, null);
  assert.match(broken.error, /version must be an integer of at least 1/);
});

// Each way a lock that exists can be unusable. The first two are read failures and the rest
// are documents; `remove` is whether the repair is to take the path away before `sync`
// can write one, which is the only difference between the two kinds.
const BAD_LOCKS = [
  ['a directory', (root) => mkdir(join(root, LOCK_FILE)), /simt\.lock\.json is a directory, not a file/, true],
  ['a symlink loop', (root) => symlink(LOCK_FILE, join(root, LOCK_FILE)), /simt\.lock\.json cannot be read \(ELOOP\)/, true],
  ['invalid JSON', (root) => writeFile(join(root, LOCK_FILE), '{"version":'), /simt\.lock\.json is not valid JSON: /, false],
  ['null', (root) => writeFile(join(root, LOCK_FILE), 'null'), /simt\.lock\.json must hold a JSON object, found null/, false],
  ['an array', (root) => writeFile(join(root, LOCK_FILE), '[]'), /must hold a JSON object, found an array/, false],
  ['a number', (root) => writeFile(join(root, LOCK_FILE), '42'), /must hold a JSON object, found a number/, false],
  ['a string', (root) => writeFile(join(root, LOCK_FILE), '"lock"'), /must hold a JSON object, found a string/, false],
  ['an object with no digests', (root) => writeFile(join(root, LOCK_FILE), '{}'), /must be an object with inputs and outputs/, false],
  ['a version this build does not read', (root) => writeFile(join(root, LOCK_FILE), '{"version":2,"inputs":"a","outputs":"b"}'), /simt\.lock\.json is version 2, and this build reads up to version 1/, false],
  ['a version that is not a positive integer', (root) => writeFile(join(root, LOCK_FILE), '{"version":0,"inputs":"a","outputs":"b"}'), /version must be an integer of at least 1/, false],
];

const unreadable = (result) => result.findings.filter((f) => f.status === 'lock-unreadable');

for (const [shape, plant, reason, remove] of BAD_LOCKS) {
  test(`a lock that is ${shape} is a blocking finding of a plain check, with a remedy that clears it`, async () => {
    // A plain `check` used to crash on the first two (`ERROR ... remedy: run: simt --help`)
    // and say nothing about the rest, which `--frozen` alone reported; version 2 was read
    // as a lock this build could judge.
    const root = await repo();
    await plant(root);

    assert.deepEqual(await readLockedVariants(root), {}, 'the fold has no winners to take from damage, and does not throw');
    for (const flags of [{}, { frozen: true }]) {
      const result = await checkRepo(root, flags);
      const [finding, ...extra] = unreadable(result);
      assert.ok(finding, `no lock-unreadable finding (${JSON.stringify(flags)})`);
      assert.deepEqual(extra, [], 'one finding, not one per reader');
      assert.equal(finding.file, LOCK_FILE);
      assert.match(finding.detail, reason);
      assert.equal(result.ok, false, 'a lock the gate cannot judge is blocking');
      assert.ok(
        finding.remedy.endsWith(`${CLI} sync --yes`) && (remove ? finding.remedy.startsWith('run: rm -') : finding.remedy === `run: ${CLI} sync --yes`),
        finding.remedy,
      );
      assert.equal(result.findings.some((f) => f.status === 'lock-stale' || f.status === 'lock-absent'), false);
    }

    // The remedy, run as written: take the path away where the shape needs it, then sync.
    if (remove) await rm(join(root, LOCK_FILE), { recursive: true, force: true });
    const repaired = await capture(() => syncCommand([], { root, yes: true }));
    assert.equal(repaired.code, 0, repaired.text);
    assert.deepEqual(unreadable(await checkRepo(root, { frozen: true })), []);
    assert.deepEqual(await frozenFindings(root, {}), []);
    await rm(root, { recursive: true, force: true });
  });
}

test('a damaged lock under the old name is named by that name', async () => {
  const root = await repo();
  await writeFile(join(root, LOCK_LEGACY), 'null');
  const [finding] = unreadable(await checkRepo(root, {}));
  assert.equal(finding.file, LOCK_LEGACY);
  assert.match(finding.detail, /^simt-dev\.lock\.json must hold a JSON object, found null/);
  await rm(root, { recursive: true, force: true });
});

test('an absent lock is still not a finding of a plain check, and still one under --frozen', async () => {
  const root = await repo();
  const plain = await checkRepo(root, {});
  assert.equal(plain.findings.some((f) => f.status.startsWith('lock-')), false, 'a repository that never locked is not drift');
  const frozen = await checkRepo(root, { frozen: true });
  assert.deepEqual(frozen.findings.filter((f) => f.status.startsWith('lock-')).map((f) => f.status), ['lock-absent']);
  await rm(root, { recursive: true, force: true });
});

test('a lock the user cannot read is a finding, not a crash', async (t) => {
  const root = await repo();
  const lock = await computeLock(root, {});
  await writeFile(join(root, LOCK_FILE), `${JSON.stringify(lock, null, 2)}\n`);
  await chmod(join(root, LOCK_FILE), 0o000);
  // A superuser reads a mode-000 file, so there is no denied read to report; the symlink
  // loop above is the case that holds for every user.
  if (await readFile(join(root, LOCK_FILE)).then(() => true, () => false)) {
    await chmod(join(root, LOCK_FILE), 0o644);
    await rm(root, { recursive: true, force: true });
    return t.skip('this user can read a mode-000 file');
  }
  const [finding] = unreadable(await checkRepo(root, {}));
  assert.match(finding.detail, /simt\.lock\.json cannot be read \(EACCES\)/);
  assert.equal(finding.remedy, `run: rm -f ${LOCK_FILE} && ${CLI} sync --yes`);
  await chmod(join(root, LOCK_FILE), 0o644);
  await rm(root, { recursive: true, force: true });
});

test('--json carries lock-unreadable and the exit code is the gate failure', async () => {
  const root = await repo();
  await mkdir(join(root, LOCK_FILE));
  const { code, stdout } = await simt(['check', '--json', '--root', root]);
  assert.equal(code, 1);
  const document = JSON.parse(stdout);
  assert.equal(document.ok, false);
  const [finding] = document.findings.filter((f) => f.status === 'lock-unreadable');
  assert.equal(finding.file, LOCK_FILE);
  assert.match(finding.detail, /is a directory, not a file/);
  assert.equal(finding.remedy, `run: rm -r ${LOCK_FILE} && ${CLI} sync --yes`);
  await rm(root, { recursive: true, force: true });
});
