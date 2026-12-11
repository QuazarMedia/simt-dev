import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { COMMANDS } from '../src/commands/index.mjs';
import { ENTRIES } from '../src/commands/help.mjs';
import { SPEC_PATHS } from '../src/commands/spec.mjs';
import { BOOL_FLAGS, REPEATABLE_FLAGS, VALUE_FLAGS } from '../src/argv.mjs';
import { simt as simtCli } from './fixture.mjs';

const exec = promisify(execFile);
const BIN = new URL('../bin/simt.mjs', import.meta.url).pathname;

/** The full surface. `--help` is the core page and points here; the completeness
 * assertions moved with it rather than being dropped, because a command that is on
 * neither page is still a capability nobody can reach. */
async function helpAll() {
  const { stdout } = await exec(process.execPath, [BIN, 'help', '--all'], { maxBuffer: 16 << 20 });
  return stdout;
}

async function help() {
  const { stdout } = await exec(process.execPath, [BIN, '--help'], { maxBuffer: 8 << 20 });
  return stdout;
}

/**
 * Every command the binary dispatches must be nameable from `--help`.
 *
 * The defect this exists for: `graph lint`, `hooks status` and `hooks run` all worked,
 * all exited 0, and none of them appeared anywhere in `--help`. The cause was
 * structural rather than careless — the dispatch table was an object literal inside
 * `dispatch()`, so no test could enumerate it and the help text was a hand-written
 * string that only a human compared to the source by eye.
 *
 * `--help` is how an agent chooses a command. It is the one consumer with no way to
 * discover a missing entry except by guessing, so an omission there is a capability
 * that exists but cannot be reached.
 */
test('every dispatchable command is documented in --help', async () => {
  const text = await helpAll();
  const missing = COMMANDS.filter((path) => !text.includes(`${'simt'} ${path}`));
  assert.deepEqual(missing, [], `undocumented commands: ${missing.join(', ')}`);
});

/**
 * And the other direction: a command name in `--help` that the binary will not run is
 * the worse of the two errors. It is a promise the dispatcher does not keep, and a
 * reader who follows it gets a usage error instead of a result.
 */
test('--help documents nothing the binary will not run', async () => {
  const text = await helpAll();
  const { CLI } = await import('../src/name.mjs');
  // Every `simt <words>` at the start of a help line is a claimed command path.
  const claimed = [...text.matchAll(new RegExp(`^${CLI} ([a-z-]+(?: [a-z-]+)?)`, 'gm'))].map(
    (m) => m[1],
  );
  const bogus = [];
  for (const path of new Set(claimed)) {
    if (path === 'init [path]' || path.includes('[') || path.includes('<')) continue;
    // A claim that resolves must actually dispatch. Probed rather than compared
    // against the table, because the table is the thing under suspicion.
    const { code } = await exec(process.execPath, [BIN, path, '--help'], { maxBuffer: 8 << 20 }).then(
      () => ({ code: 0 }),
      (error) => ({ code: error.code ?? 1 }),
    );
    if (code !== 0) bogus.push(`${path} (exit ${code})`);
  }
  assert.deepEqual(bogus, [], `--help advertises commands that do not run: ${bogus.join(', ')}`);
});

/**
 * Each `--all` entry is keyed by the spec path it documents. The entries were one string in
 * the order commands landed, so an entry for a renamed or retired command stayed on the page
 * until a reader followed it; keyed, a stale key fails here before it reaches anyone.
 */
test('help: each --all entry is keyed by the spec path it documents, in path order', async () => {
  const { CLI } = await import('../src/name.mjs');
  const keys = Object.keys(ENTRIES);
  assert.deepEqual(keys, [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)), 'ENTRIES is not sorted by path');
  assert.deepEqual(keys.filter((key) => !SPEC_PATHS.includes(key)), [], 'an entry names no spec path');
  const misnamed = keys.filter((key) => !new RegExp(`^${CLI} ${key}(?: |$)`).test(ENTRIES[key]));
  assert.deepEqual(misnamed, [], 'an entry documents a command other than its key');
});

test('help: --all prints the commands grouped by capability domain', async () => {
  const text = await helpAll();
  const { CLI } = await import('../src/name.mjs');
  const { CAPABILITY_DOMAINS } = await import('../src/docs/capabilities.mjs');
  const headers = [...text.matchAll(/^\[(.+)\]$/gm)].map((m) => m[1]);
  assert.deepEqual(headers, CAPABILITY_DOMAINS.map((domain) => domain.name));
  // A group's caveat follows its last entry, once.
  assert.equal(text.match(/^pack is experimental/gm)?.length, 1);
  assert.ok(text.indexOf('pack is experimental') > text.lastIndexOf(`${CLI} pack `));
});

test('a command path whose group is unknown is a usage error, not a silent default', async () => {
  // `commandPath` returns null for `skills nonsense`, so it cannot fall through to the
  // group's default and print an index the caller did not ask for.
  await assert.rejects(
    () => exec(process.execPath, [BIN, 'skills', 'nonsense'], { maxBuffer: 8 << 20 }),
    (error) => {
      assert.equal(error.code, 2, 'an unknown subcommand must be a usage exit');
      assert.match(`${error.stdout}${error.stderr}`, /unknown command `skills nonsense`/);
      return true;
    },
  );
});

// --- flags --------------------------------------------------------------------

// --- tiers and the 2 KB page (Q61) -------------------------------------------

test('help: the top-level page fits in 2 KB and says where the rest is', async () => {
  const text = await help();
  assert.ok(Buffer.byteLength(text) <= 2048, `${Buffer.byteLength(text)} bytes`);
  assert.match(text, /help --all/);
});

test('help: --all still lists every command and every flag', async () => {
  const { stdout } = await exec(process.execPath, [BIN, 'help', '--all'], { maxBuffer: 16 << 20 });
  for (const path of COMMANDS) assert.ok(stdout.includes(`simt ${path}`), `${path} is on neither page`);
  for (const flag of [...VALUE_FLAGS, ...BOOL_FLAGS, ...REPEATABLE_FLAGS]) {
    // A boolean flag parses under both spellings - `--X` and, through the parser's `no-`
    // convention, `--no-X` - so either one on the page documents the flag.
    assert.ok(
      stdout.includes(`--${flag}`) || stdout.includes(`--no-${flag}`),
      `--${flag} is undocumented in --all`,
    );
  }
});

test('help: no plan vocabulary reaches the reader', async () => {
  // A consumer has no plan 0003; a row number and an appendix reference are addresses in
  // a document the reader does not have (review 0003 Q61).
  const text = await help();
  assert.doesNotMatch(text, /\bR\d{2}\b|plan 000\d|Appendix/);
});

// --- one command at a time (Q61) ---------------------------------------------

/**
 * Every command has a page, and the page fits.
 *
 * The defect this replaces: `simt help explain`, `simt explain --help` and `simt skills
 * --help` all printed the same 23 KB, so naming a command did not narrow anything. A
 * reader asking about one command got 40 screens of the rest.
 */
test('help: every spec path has a page that fits and says what the command is', async () => {
  const { commandPage } = await import('../src/commands/help.mjs');
  const { SPEC } = await import('../src/commands/spec.mjs');
  for (const row of SPEC) {
    const page = commandPage(row.path);
    assert.ok(page.includes(`simt ${row.path}`), `${row.path} is missing from its own page`);
    assert.ok(page.includes(row.summary.split(' ').slice(0, 3).join(' ')), `${row.path} does not carry its summary`);
    assert.ok(Buffer.byteLength(page) <= 1536, `${row.path}: ${Buffer.byteLength(page)} bytes`);
  }
});

test('help: -h is the same request as --help', async () => {
  // It used to answer `unknown command '-h'`, which is the spelling a reader types first.
  const { stdout } = await exec(process.execPath, [BIN, '-h'], { maxBuffer: 8 << 20 });
  assert.match(stdout, /usage:/);
});

/** The binary, resolved with what it printed and its exit code - a failing spawn is a
 * result here, not a thrown test, because the assertion is about the failure. */
const run = (args) => simtCli(args, { maxBuffer: 8 << 20 }).then(({ code, stdout, stderr }) => ({ code, out: code === 0 ? stdout : `${stdout}${stderr}` }));

/**
 * `-h` means help wherever it appears, and every command answers it with its own page.
 *
 * The defect this exists for: the alias was matched only at the first positional word,
 * so `simt check -h` ran the check with `-h` as an argument, `simt plan next -h` looked
 * for a slice by that name, and `simt hooks install -h` used `-h` as the root path. The
 * suite missed it because its one `-h` test passed `-h` as the whole command line, which
 * was the one shape that worked.
 */
test('help: every spec path answers --help and -h with its own page', async () => {
  const { SPEC } = await import('../src/commands/spec.mjs');
  // One spawn per path, the two spellings alternating. The dispatcher routes both to help
  // before it resolves a path, and the agent-hook entry hands both to it, so no path can
  // answer one spelling and not the other; what a path can get wrong is its page. The
  // alternation still drives each spelling through the binary at one- and two-word paths,
  // which the guard below holds, at half the spawns of asking every path both.
  const queue = SPEC.map((row, index) => [row.path, index % 2 === 0 ? '--help' : '-h']);
  for (const flag of ['--help', '-h']) {
    for (const words of [1, 2]) {
      assert.ok(
        queue.some(([path, used]) => used === flag && path.split(' ').length === words),
        `no ${words}-word path is asked with ${flag}`,
      );
    }
  }
  const broken = [];
  // Bounded fan-out: 150 node spawns at once is a resource test, not a help test.
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const [path, flag] = queue[next++];
      const { code, out } = await run([...path.split(' '), flag]);
      if (code !== 0 || !out.startsWith(`simt ${path}`)) {
        broken.push(`${path} ${flag} (exit ${code}): ${out.split('\n')[0].slice(0, 80)}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  broken.sort();
  assert.deepEqual(broken, [], `commands that do not answer a help flag:\n${broken.join('\n')}`);
});

/**
 * A bare group is a question about the group, and its answer is the group's subcommands.
 *
 * The defect this exists for: `simt plan --help`, `simt hooks --help` and every other
 * group printed the whole top-level page, so the commands the reader had just named were
 * absent from the page and 40 screens of the rest were in their place.
 */
test('help: a bare group lists its own subcommands, not the whole surface', async () => {
  const { SPEC } = await import('../src/commands/spec.mjs');
  const { CLI } = await import('../src/name.mjs');
  const groups = [
    ...new Set(SPEC.filter((row) => row.path.includes(' ')).map((row) => row.path.split(' ')[0])),
    // A group whose name is also a bare command is answered by the command's own page.
  ].filter((group) => !SPEC.some((row) => row.path === group));
  for (const group of groups) {
    const { code, out } = await run([group, '--help']);
    assert.equal(code, 0, `${group} --help exited ${code}`);
    assert.ok(out.startsWith(`${CLI} ${group} <subcommand>`), `${group}: ${out.split('\n')[0]}`);
    for (const row of SPEC.filter((r) => r.path.startsWith(`${group} `))) {
      assert.ok(out.includes(row.path.slice(group.length + 1)), `${group} omits ${row.path}`);
    }
    assert.doesNotMatch(out, /rules, skills and gates for AI coding agents/, `${group} printed the top-level page`);
    assert.ok(Buffer.byteLength(out) <= 2048, `${group}: ${Buffer.byteLength(out)} bytes`);
  }
});

test('help: one command is one page, not the whole surface', async () => {
  const { stdout } = await exec(process.execPath, [BIN, 'help', 'gate'], { maxBuffer: 8 << 20 });
  assert.match(stdout, /^simt gate /);
  assert.ok(Buffer.byteLength(stdout) <= 1536, `${Buffer.byteLength(stdout)} bytes`);
});

test('help: --json emits the spec a UI reads', async () => {
  const { stdout } = await exec(process.execPath, [BIN, 'help', '--json'], { maxBuffer: 8 << 20 });
  const doc = JSON.parse(stdout);
  // Compared as a set: the document follows the spec's own order, which is grouped by
  // subject rather than alphabetical, and a UI parses the rows it needs. Order is not
  // part of the contract; membership is, and a missing or extra path still fails here.
  assert.deepEqual(doc.map((row) => row.path).sort(), [...COMMANDS].sort());
});

test('no flag is in more than one of the three flag tables', () => {
  // They are consulted in order and a name in two of them resolves by position rather
  // than by declaration, so an overlap is a silent behavioural change rather than a
  // parse error.
  const overlap = (a, b) => [...a].filter((x) => b.has(x));
  assert.deepEqual(overlap(BOOL_FLAGS, VALUE_FLAGS), []);
  assert.deepEqual(overlap(BOOL_FLAGS, REPEATABLE_FLAGS), []);
  // A repeatable flag is a value flag; being in both is the design, not an accident.
  for (const name of REPEATABLE_FLAGS) assert.ok(VALUE_FLAGS.has(name), `${name} is not a value flag`);
});

test('every flag the parser accepts is described in --help', async () => {
  // The mirror of the command test, for the same reason. `--help` documents the flags
  // a caller will reach for; a flag that works but is undescribed is a flag nobody
  // types, and a described flag that does not parse is a promise the CLI breaks.
  const text = await helpAll();
  // A boolean flag parses under both spellings - `--X` and, through the parser's `no-`
  // convention, `--no-X` - so either one in the text documents the flag. `agents` is
  // reachable as `--no-agents`; listing a no-op `--agents` (the default) would be noise.
  const undocumented = [...VALUE_FLAGS, ...BOOL_FLAGS, ...REPEATABLE_FLAGS]
    .filter((name) => !text.includes(`--${name}`) && !text.includes(`--no-${name}`))
    .sort();
  assert.deepEqual(undocumented, [], `undocumented flags: ${undocumented.join(', ')}`);
});

/**
 * The core page names the commands a first week runs, and `distill` is not one (Q84).
 *
 * It writes a proposal into `.simt/local/distilled/` for a human to merge and its quality
 * bar has never been measured, so it holds no line on a page capped at 2 KB. Both
 * directions are pinned: promoting it back to core, or dropping it from `--all`, fails here
 * rather than passing because the other page happens to carry it (ADR-129).
 */
test('help: --all says packs are experimental, and why (Q84)', async () => {
  // ADR-130 freezes the group; a reader who never learns that scaffolds a pack expecting
  // support. The record's number is on the page so `simt rules why ADR-130` resolves.
  const all = await helpAll();
  assert.match(all, /pack is experimental/);
  assert.match(all, /ADR-130/);
});

test('help: distill is on --all and off the core page', async () => {
  const core = await help();
  assert.ok(!core.includes('distill'), 'the core page spends its 2 KB on distill');
  const all = await helpAll();
  assert.ok(all.includes(`${'simt'} distill`), '--all no longer documents distill');
});