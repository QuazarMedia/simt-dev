// The spec is the registry (review 0003 Q60).
//
// Four copies of the command list had already disagreed when the review found them:
// README lacked `bench critic`, `ci` and `plugin`; help named seven `--reader` values
// where the binary knew eight. A list nothing checks drifts, so the check is this file:
// the spec and the dispatch map must name the same paths, in both directions, and a
// default must point at a path that exists.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

import { ALIASES, GROUP_DEFAULTS, SPEC, SPEC_PATHS } from '../src/commands/spec.mjs';
import {
  API_EXPORTS,
  DEPRECATIONS,
  DISPOSITIONS,
  NAMED_SURFACES,
  PACKAGE_EXPORTS,
  STABILITY,
  aliasInventory,
  commandInventory,
  dispositionOf,
} from '../src/surface.mjs';
import { GLOBAL_FLAGS as PARSER_GLOBALS, GROUPS, IMPLEMENTED, ROUTES } from '../src/commands/index.mjs';
import { GLOBAL_FLAGS as HELP_GLOBALS } from '../src/commands/help.mjs';
import { BOOL_FLAGS, REPEATABLE_FLAGS, VALUE_FLAGS } from '../src/argv.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const exec = promisify(execFile);

test('spec: the registry and the spec name the same commands, both directions', () => {
  assert.deepEqual(SPEC_PATHS, Object.keys(IMPLEMENTED).sort());
  assert.equal(new Set(SPEC_PATHS).size, SPEC.length, 'a path is declared twice');
});

test('spec: rows and routes are sorted by path, and every row states its flags', () => {
  // Rows were appended wherever their author stood, so `work inspect` sat between `check`
  // and `workspace compare` and a group's subcommands were scattered over the file. Sorted,
  // a group reads as one block and a new command has exactly one place to go.
  const sorted = (keys) => [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const paths = SPEC.map((row) => row.path);
  assert.deepEqual(paths, sorted(paths), 'SPEC is not sorted by path');
  assert.deepEqual(Object.keys(ROUTES), sorted(Object.keys(ROUTES)), 'ROUTES is not sorted by path');
  // An absent `flags` and an empty one mean the same to dispatch, so a row that omits it
  // reads as unfinished rather than as a command that takes no flags.
  assert.deepEqual(SPEC.filter((row) => !Array.isArray(row.flags)).map((row) => row.path), []);
});

test('spec: a route names its module by the file it imports', () => {
  // The flag check below and the import closure both go from a route to a file, so a key
  // that differs from its file would point either one at the wrong module.
  const registry = readFileSync(new URL('../src/commands/index.mjs', import.meta.url), 'utf8');
  const loaders = [...registry.matchAll(/^  '?([a-z][\w-]*)'?: \(\) => import\('\.\/([^']+)\.mjs'\),$/gm)];
  assert.ok(loaders.length > 40, 'the module table was not found');
  for (const [, key, file] of loaders) assert.equal(key, file, `module ${key} imports ./${file}.mjs`);
  const modules = new Set(loaders.map(([, key]) => key));
  for (const [path, [module]] of Object.entries(ROUTES)) assert.ok(modules.has(module), `${path} routes to unknown module ${module}`);
});

test('spec: every path has a loader that resolves to a handler', async () => {
  // The registry holds loaders, not handlers: a value that is not callable, or that
  // resolves to a module without the export it names, is a command that fails at the
  // moment a reader runs it - and only then (review 0003 Q64).
  for (const [path, load] of Object.entries(IMPLEMENTED)) {
    assert.equal(typeof load, 'function', `${path} is not a loader`);
    assert.equal(typeof (await load()), 'function', `${path} does not load a handler`);
  }
});

test('spec: the registry imports no command module at load time', () => {
  // A static import of one command module pulls its whole graph on every invocation,
  // which is what made `status --line` 36.5 ms slower than the one file it reads.
  // `spec` and `help` are exempt because dispatch needs both before it can route.
  const source = readFileSync(new URL('../src/commands/index.mjs', import.meta.url), 'utf8');
  const staticImports = [...source.matchAll(/^import[^;]*?from '(\.\/[^']+)';/gm)].map((m) => m[1]);
  assert.deepEqual(
    staticImports.filter((spec) => spec !== './spec.mjs' && spec !== './help.mjs'),
    [],
    'a command module is imported statically again',
  );
});

test('spec: the globals help hides are globals the parser and the rows agree on (A43)', () => {
  const kebab = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
  const parserGlobals = new Set([...PARSER_GLOBALS].map(kebab));

  for (const flag of HELP_GLOBALS) {
    assert.ok(parserGlobals.has(flag), `help hides ${flag}, which is not a global the parser accepts`);
    assert.ok(BOOL_FLAGS.has(flag) || VALUE_FLAGS.has(flag), `help hides ${flag}, which argv does not parse`);
  }

  // A row that declares a global is the case the filter exists for: if help stops
  // hiding it, the page prints one flag twice.
  for (const row of SPEC) {
    for (const flag of row.flags ?? []) {
      if (!parserGlobals.has(flag)) continue;
      assert.ok(HELP_GLOBALS.has(flag), `${row.path} declares global ${flag}, which help does not hide`);
    }
  }
});

test('spec: every group default is a real subcommand of the group it names', () => {
  for (const [group, sub] of GROUP_DEFAULTS) {
    assert.ok(SPEC_PATHS.includes(`${group} ${sub}`), `${group} defaults to ${sub}, which is not a path`);
  }
  for (const row of SPEC) {
    if (row.defaultFor === undefined) continue;
    assert.equal(row.path.split(' ')[0], row.defaultFor, `${row.path} declares a default for ${row.defaultFor}`);
  }
});

test('spec: dispatch reads the same defaults the spec declares', () => {
  assert.deepEqual([...GROUPS], [...GROUP_DEFAULTS]);
});

test('spec: every declared flag is one the parser accepts', () => {
  const known = new Set([...BOOL_FLAGS, ...VALUE_FLAGS, ...REPEATABLE_FLAGS].map((n) => n.replace(/-([a-z])/g, (_, c) => c.toUpperCase())));
  for (const row of SPEC) {
    for (const flag of row.flags ?? []) {
      const camel = flag.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      assert.ok(known.has(camel), `${row.path} declares --${flag}, which the parser does not accept`);
    }
  }
});

test('spec: a command declares every flag its own module reads', () => {
  // One module can serve several paths, so the unit is the module: every flag a module
  // reads must be declared by some path that uses it. The converse is not true - a
  // command may hand its flags to a facts function that reads keys the module text
  // never names - and asserting it failed for exactly that reason (review 0003 Q62).
  const moduleOf = new Map(Object.entries(ROUTES).map(([path, [module]]) => [path, `${module}.mjs`]));
  const GLOBAL = new Set(['root', 'json', 'pretty', 'help', 'version', 'maxBytes', 'dashdash']);
  const byPath = new Map(SPEC.map((row) => [row.path, new Set(row.flags ?? [])]));
  const byModule = new Map();
  for (const [path, file] of moduleOf) byModule.set(file, [...(byModule.get(file) ?? []), path]);

  for (const [file, paths] of byModule) {
    const source = readFileSync(new URL(`../src/commands/${file}`, import.meta.url), 'utf8');
    const read = new Set(
      [...source.matchAll(/\bflags\.([a-zA-Z][\w]*)/g)]
        .map((m) => m[1])
        .filter((n) => !GLOBAL.has(n))
        .map((n) => n.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)),
    );
    const declared = new Set(paths.flatMap((path) => [...byPath.get(path)]));
    // Subset, not equality: a path may declare a flag this module reads through a
    // parameter indirection, and the failure that matters is a flag read and declared
    // nowhere - it is silently accepted and ignored (review 0003 Q62).
    // A path may declare a flag this file never names: `skills brief` passes its flags
    // to `brief`, which reads them. The rule that holds is the one below - nothing a
    // module reads may go undeclared - not its converse.
    for (const flag of read) assert.ok(declared.has(flag), `${file} reads --${flag}, and no path declares it`);
  }
});
test('spec: a summary is one phrase, not a placeholder', () => {
  for (const row of SPEC) {
    assert.ok(row.summary.length > 10 && row.summary.length <= 95, `${row.path}: ${row.summary.length} chars`);
    assert.doesNotMatch(row.summary, /\.$/, `${row.path} ends with a period`);
  }
});

test('spec: no MCP tool can reach a write, and the writes tier is what says so', () => {
  // `writes` is the field that makes the tool list safe: `src/mcp/tools.mjs` exposes a
  // command to a model, and a model cannot review a diff it was never shown (ADR-126).
  //
  // The rule is not "a row with an MCP name may not write" - `doctor` writes, under
  // `--fix`, and its tool is a reader because the tool is handed no flags at all. The rule
  // is that no tool may be handed the flag that writes: an empty `mcp.flags` on a writing
  // row is the proof, and a flag list naming `yes` or `fix` is the defect.
  const WRITING = new Set(['yes', 'fix']);
  for (const row of SPEC) {
    if (row.mcp === undefined) continue;
    const handed = row.mcp.flags ?? [];
    assert.deepEqual(
      handed.filter((flag) => WRITING.has(flag)),
      [],
      `${row.path} hands ${JSON.stringify(row.mcp.flags)} to its MCP tool`,
    );
    if (row.writes !== undefined) {
      assert.deepEqual(handed, [], `${row.path} writes and gives its MCP tool anything to pass`);
    }
  }
});

test('spec: the writes tier is declared exactly where --yes is', () => {
  // The two lists were empty when this test was written, which is the state to keep: a
  // command that takes `--yes` writes something, and a command that writes is applied by
  // `--yes`. Either one alone is a claim the other half does not hold.
  assert.deepEqual(
    SPEC.filter((r) => (r.flags ?? []).includes('yes') && r.writes === undefined).map((r) => r.path),
    [],
    'these take --yes without declaring writes',
  );
  assert.deepEqual(
    SPEC.filter((r) => r.writes !== undefined && !(r.flags ?? []).includes('yes')).map((r) => r.path),
    [],
    'these declare writes without taking --yes',
  );
});

test('spec: no command module derives the repository root itself', () => {
  // Thirty-four copies of `flags.root ?? positional[0] ?? process.cwd()` disagreed about
  // resolution and about which positional they read, so the same argv could name two
  // directories depending on which command read it (review 0003 Q65). `commandRoot` is the
  // one answer; `?? null` is exempt because `rules` passes null deliberately to ask for
  // "whatever the loader's default is", which is not a root resolution.
  const offenders = [];
  for (const file of readdirSync(new URL('../src/commands', import.meta.url))) {
    if (!file.endsWith('.mjs')) continue;
    const source = readFileSync(new URL(`../src/commands/${file}`, import.meta.url), 'utf8');
    for (const match of source.matchAll(/flags\.root \?\? ([^\n;]+)/g)) {
      if (match[1].startsWith('null')) continue;
      offenders.push(`${file}: flags.root ?? ${match[1].trim()}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test('spec: a bare group resolves to the read, not the writer', () => {
  // A reader who types a group name has asked a question, not given consent. A row that
  // writes still previews without --yes, so the property that holds for every default is
  // the weaker one; the ruling that changed a default is asserted directly (review 0003
  // Q81: bare `simt bench` mined tasks into the vault).
  assert.equal(GROUP_DEFAULTS.get('bench'), 'report', 'bare bench must summarise, not mine');
});

test('surface: every path has exactly one disposition, and no group is classified by omission (PR29)', () => {
  // A group the table does not name throws rather than defaulting to stable: a stability
  // promise made by omission is the defect this slice exists to end.
  for (const path of SPEC_PATHS) assert.ok(dispositionOf(path), path);
  const groups = new Set(SPEC.map((row) => row.path.split(' ')[0]));
  const covered = new Set(DISPOSITIONS.flatMap((entry) => entry.groups ?? []));
  assert.deepEqual([...groups].filter((group) => !covered.has(group)), [], 'these groups have no disposition');
  for (const entry of DISPOSITIONS) assert.ok(STABILITY.includes(entry.stability), `${entry.id}: ${entry.stability}`);

  // Every group is claimed once: two rows saying "stable" and "prototype" for one group
  // would make the answer depend on table order.
  const seen = new Map();
  for (const entry of DISPOSITIONS) {
    for (const group of entry.groups ?? []) {
      assert.equal(seen.get(group), undefined, `${group} is claimed by ${seen.get(group)} and ${entry.id}`);
      seen.set(group, entry.id);
    }
  }
});

test('surface: the review\'s named surfaces each have an explicit disposition (PR29)', () => {
  const ids = new Set(DISPOSITIONS.map((entry) => entry.id));
  for (const [name, id] of NAMED_SURFACES) assert.ok(ids.has(id), `${name} is settled by ${id}, which does not exist`);
  const named = new Set(NAMED_SURFACES.map(([, id]) => id));
  for (const id of ['bench', 'pack', 'distill', 'work', 'action', 'verify', 'federation', 'workspace-sharing', 'aliases']) {
    assert.ok(named.has(id), `${id} is not in NAMED_SURFACES`);
  }
});

test('surface: the inventory is derived from the spec, one row per command', () => {
  const rows = commandInventory();
  assert.deepEqual(rows.map((row) => row.path), SPEC.map((row) => row.path));
  for (const row of rows) {
    assert.ok(STABILITY.includes(row.stability), row.path);
    assert.ok(row.owner.length > 0, `${row.path} has no owner`);
  }
  // The alias column is the spec's alias table, not a second copy of it.
  assert.deepEqual(aliasInventory(), [...ALIASES].map(([alias, target]) => ({ alias, target })));
  for (const [alias, target] of ALIASES) {
    assert.ok(rows.find((row) => row.path === target)?.aliases.includes(alias), `${alias} is missing from ${target}`);
  }
});

test('surface: the library and package exports carry a decision, and deprecations name a replacement', () => {
  assert.equal(new Set(API_EXPORTS.map((entry) => entry.name)).size, API_EXPORTS.length, 'an export is listed twice');
  for (const entry of API_EXPORTS) assert.ok(entry.module.length > 0, `${entry.name} has no module`);
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(PACKAGE_EXPORTS.map((entry) => entry.key), Object.keys(pkg.exports), 'the surface page and package.json disagree');
  assert.equal(PACKAGE_EXPORTS.some((entry) => entry.key.includes('*')), false, 'a wildcard export remains');
  assert.ok(PACKAGE_EXPORTS.filter((entry) => entry.key.startsWith('./src/')).length > 0, 'the bench migration list is empty');
  assert.ok(DEPRECATIONS.length > 0);
  for (const entry of DEPRECATIONS) {
    assert.ok(entry.replacedBy.length > 0, `${entry.what} names no replacement`);
    assert.ok(entry.window.length > 0, `${entry.what} names no window`);
  }
});

test('spec: every alias resolves to a path, and none shadows one', () => {
  // An alias is a second spelling of a dispatch key, never a second key: one that
  // shadowed a path would make the registry and the argv disagree about what ran, and
  // one that pointed at nothing would be a spelling that fails after the docs promise it
  // (review 0003 Q81).
  for (const [alias, path] of ALIASES) {
    assert.ok(!SPEC_PATHS.includes(alias), `${alias} is both an alias and a path`);
    assert.ok(SPEC_PATHS.includes(path), `${alias} points at ${path}, which is not a path`);
  }
});

test('spec: an alias dispatches, and no alias spelling reaches help', async () => {
  const helped = await runCli(['--help']);
  assert.equal(helped.code, 0, helped.stderr);
  for (const [alias] of ALIASES) {
    assert.ok(!helped.stdout.includes(alias), `${alias} is listed in --help`);
  }
  // `skills lint` is an alias of a read that holds in this repository, so exercising it
  // costs one registry read and writes nothing: a name that resolves and then fails is a
  // name that does not resolve.
  const lint = await runCli(['skills', 'lint', '--json']);
  assert.equal(lint.code, 0, lint.stderr);
  assert.doesNotMatch(lint.stderr, /unknown command/);
  const cost = await runCli(['harness', 'cost', '--json']);
  assert.doesNotMatch(cost.stderr, /unknown command/);
});

test('PS13: plan and slice specs carry all new subcommands and zero dead flags', () => {
  const byPath = new Map(SPEC.map((row) => [row.path, row]));
  for (const required of [
    'plan batch', 'plan lint', 'plan graph', 'plan show', 'plan new', 'plan add',
    'slice status', 'slice block', 'slice gc', 'slice brief',
    'slice handoff', 'slice resume', 'slice sync', 'slice verify',
  ]) {
    assert.ok(byPath.has(required), `missing spec row for ${required}`);
  }
  for (const flag of ['diff', 'state', 'test']) {
    assert.ok(!byPath.get('plan status').flags.includes(flag), `plan status still declares dead flag --${flag}`);
    assert.ok(!byPath.get('plan next').flags.includes(flag), `plan next still declares dead flag --${flag}`);
  }
  for (const flag of ['test', 'type']) {
    assert.ok(!byPath.get('slice start').flags.includes(flag), `slice start still declares dead flag --${flag}`);
    assert.ok(!byPath.get('slice abandon').flags.includes(flag), `slice abandon still declares dead flag --${flag}`);
  }
  for (const row of SPEC) {
    if ((row.path.startsWith('plan ') || row.path.startsWith('slice ')) && row.writes === 'repo') {
      assert.ok((row.flags ?? []).includes('dry-run'), `${row.path} writes to repo without --dry-run`);
    }
  }
});

async function runCli(args) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [resolve(HERE, '..', 'bin', 'simt.mjs'), ...args], {
      maxBuffer: 32 << 20,
      env: { ...process.env, NO_COLOR: '1', SIMT_DEV_WORKSPACE: 'off' },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}
