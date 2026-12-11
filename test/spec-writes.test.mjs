// The declared writes tier, and the check that holds it to behaviour.
//
// A row's `writes` is a claim about a command, and a wrong claim is worse than none: a
// caller that plans around "this one does not touch the repository" is exactly the
// caller a silent write damages. So the claim has two halves here - a static one (a
// tier without an apply flag cannot be reached) and a runtime one (a row that claims
// nothing must leave a staged repository unchanged when it is run).
import assert from 'node:assert/strict';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { SPEC } from '../src/commands/spec.mjs';
import { git } from './fixture.mjs';

const exec = promisify(execFile);
const BIN = fileURLToPath(new URL('../bin/simt.mjs', import.meta.url));

test('a declared tier and the flag that reaches it arrive together', () => {
  // `--yes` is what turns a preview into a write. A row declaring one without the other
  // is either unreachable or unguarded, and both are the same defect in different words.
  for (const row of SPEC) {
    if (row.writes === undefined) {
      assert.equal((row.flags ?? []).includes('yes'), false, `${row.path} accepts --yes without declaring writes`);
      continue;
    }
    assert.equal((row.flags ?? []).includes('yes'), true, `${row.path} declares writes but cannot be told to write`);
  }
});

test('a row that declares no writes leaves a repository alone', async () => {
  // The rows below run the gates, reach the network, or read a payload from stdin; each
  // would either change the staged repository for a reason the tier is not about, or hang
  // waiting for input. They are named with the reason, not filtered silently.
  const SKIP = new Map([
    ['slice start', 'runs the declared gates'],
    ['slice finish', 'runs the declared gates and merges'],
    ['review run', 'reaches a model'],
    ['bench run', 'reaches a model'],
    ['workspace upgrade', 'reaches the network'],
    ['self-update', 'reaches the network'],
    ['agent-hook', 'reads a payload from stdin'],
    ['mcp', 'a long-lived transport'],
    ['studio', 'a long-lived server; opens a browser by default'],
  ]);
  // A row that runs until it is stopped is ended by its timeout. `watch start` finishes its
  // startup - the pre-warm, which is the part that could write - within a second or two, so
  // it is given five seconds; under the twenty every other row has to finish in, the sweep
  // spent most of its time waiting to kill it.
  const LONG_LIVED = new Map([['watch start', 5000]]);
  // The rows are independent, so they run in four staged repositories at once rather than
  // one after another: the sweep is ninety-odd processes, and was the longest single test in
  // the gate. Each lane still compares its own status around every row it runs, so a write
  // is attributed to the row that made it exactly as it was in one repository.
  const rows = SPEC.filter((row) => row.writes === undefined && !SKIP.has(row.path));
  const offenders = [];
  const lane = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'simt-writes-'));
    try {
      await exec('git', ['init', '-q', dir]);
      await exec(process.execPath, [BIN, 'init', '--yes', '--root', dir], { cwd: dir });
      // The commit goes through the fixture's git, which carries an identity: a runner
      // derives an empty name from its passwd entry, and a bare `git commit` dies with
      // "empty ident name" before the test under assertion has started.
      await exec('git', ['-C', dir, 'add', '-A'], { cwd: dir });
      await git(['-C', dir, 'commit', '-q', '-m', 'staged'], { cwd: dir });
      const status = async () => (await exec('git', ['-C', dir, 'status', '--porcelain'], { cwd: dir })).stdout.trim();
      let before = await status();
      for (let row = rows.shift(); row !== undefined; row = rows.shift()) {
        await exec(process.execPath, [BIN, ...row.path.split(' '), '--json', '--root', dir], { cwd: dir, timeout: LONG_LIVED.get(row.path) ?? 20000 }).catch((error) => error);
        const after = await status();
        if (after !== before) offenders.push(`${row.path}: ${after.split('\n')[0]}`);
        before = after;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  assert.ok(rows.length > 0, 'no row declares itself a read, so this sweep runs nothing');
  await Promise.all(Array.from({ length: 4 }, lane));
  assert.deepEqual(offenders.sort(), [], 'rows that changed the repository without declaring writes');
});
