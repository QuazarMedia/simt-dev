// What this file guards: a name that is written down in a hundred places instead of
// one. `CLI` exists so that renaming the command is a one-line edit, and that promise
// is worth nothing unless something fails when it is not kept - so this walks the
// source tree and fails on any command string that spells the name instead of
// interpolating it.
//
// The verb list is the same one the rewrite used. A looser pattern was tried and it
// flagged prose: `simt-dev will not remove a file it wrote` is the project talking
// about itself, not a command anyone can run, and the project keeps its name on
// purpose. Anything that reads as a command is spelled `CLI` instead.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BIN_ENV, BIN_REL, CLI, CONFIG_DIR, MANIFEST_FILE, MANIFEST_LEGACY, MARKER_PREFIX, MARKER_PREFIX_LEGACY, PACKAGE_NAME, PROJECT, WORKFLOW_FILE_NAME, cmd } from '../src/name.mjs';
import { BOOL_FLAGS } from '../src/argv.mjs';
import { GLOBAL_FLAGS, GROUPS, normalizeCommandPath } from '../src/commands/index.mjs';
import { ALIASES, SPEC } from '../src/commands/spec.mjs';
import { EXPLAIN_CODES } from '../src/explain.mjs';
import { FINDING_ROWS, remedyFor } from '../src/kernel/finding-registry.mjs';
import { manifestPath, writeManifest } from '../src/projection/manifest.mjs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';

/** A scratch directory holding the named files, removed when the test ends. */
async function scratch(files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'simt-naming-'));
  for (const [name, body] of Object.entries(files)) await writeFile(join(root, name), body);
  return root;
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..');
const SRC = join(HERE, '..', 'src');
const pkg = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'));

const VERBS = [
  'init', 'doctor', 'check', 'sync', 'upgrade', 'compare',
  'hooks', 'mcp', 'rules', 'skills', 'graph', 'tokens', 'harness', 'bench', 'plan', 'shared', 'evidence', 'index',
  'map', 'tests', 'why', 'gate', 'impact', 'local',
];

// What follows the project name when the project name is standing in for a PROGRAM
// someone would type, rather than for the project talking about itself.
//
// The verb list was the original rule, and it was too narrow in a way that let four
// shipped strings through - all four live: `simt-dev --help` on every bad invocation,
// `simt-dev <command>` in the usage line, `Yours from here: simt-dev` at the end of a
// line, and `simt-dev on PATH` in the shim every adopting repository reads. Not one of
// them is followed by a verb, and that is exactly why the verb list never saw them: it
// asked one shape of the question and treated every other shape as prose.
//
// `on PATH` is here because a resolution list is the one place these artifacts put a
// program name inside prose. It is narrow on purpose - the alternative is flagging
// "Written by simt-dev when this repo was adopted" and every other sentence where the
// project is the subject, which is prose this file already learned not to flag.
// Narrow and explainable beats broad and noisy, and a guard nobody tolerates is a
// guard that gets deleted.
//
// What is deliberately NOT here is "ends the sentence". `Canonical X rule managed by
// simt-dev` and `this repository, not simt-dev` are grammatical, and so is `Yours from
// here: simt-dev` - which means a suffix rule cannot separate the two, and a rule that
// flags the prose flags a legitimate spelling. The one shipped string in that shape is
// caught by a different assertion below, and for the reason it actually went wrong:
// it disagreed with the other template, not because it spelled the project.
const AFTER_PROGRAM = `(?=(?:${VERBS.join('|')})\\b|--\\S|<|on PATH\\b)`;

/** The project name occupying the position of a command, in source or in a shipped artifact. */
const SPELLED = new RegExp(`\\b${PROJECT}(?:\\s${AFTER_PROGRAM}|\\s*$)`);

function walk(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p));
    else if (e.name.endsWith('.mjs')) out.push(p);
  }
  return out;
}

test('no command string spells the command; every one interpolates CLI', () => {
  const offenders = [];
  for (const file of walk(SRC)) {
    // name.mjs is the definition, and naming the thing you are defining is the job.
    if (file.endsWith('name.mjs')) continue;
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      const trimmed = line.trimStart();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;
      if (SPELLED.test(line)) offenders.push(`${file.replace(`${SRC}/`, '')}:${i + 1}  ${line.trim().slice(0, 80)}`);
    });
  }
  assert.deepEqual(offenders, [], `these spell a command instead of interpolating CLI:\n${offenders.join('\n')}`);
});

test('package.json and name.mjs cannot disagree about the command', () => {
  // The single defect this arrangement invites: the bin map says one command and the
  // constant says another, and every remedy string then names a program that is not
  // installed. Cheap to assert, and it is the whole reason both live in one place.
  assert.deepEqual(Object.keys(pkg.bin), [CLI], `package.json bin must expose exactly the command: ${CLI}`);
  assert.equal(pkg.name, PACKAGE_NAME, 'the package name is defined once, in name.mjs');
});

test('the names already on an adopting repository do not move', () => {
  // These are on disk in repositories this tool does not own. They are pinned here as
  // literals precisely so that renaming one is a deliberate edit to this test rather
  // than a constant change that looks harmless.
  //
  // `MANIFEST_FILE` and `MARKER_PREFIX` are the exceptions, tracked separately below:
  // they moved, and they moved with a fallback. The other five did not, because nothing
  // on their reader's disk had a second spelling to fall back to.
  assert.equal(MANIFEST_LEGACY, 'simt-dev.json');
  assert.equal(MARKER_PREFIX_LEGACY, 'simt-dev');
  assert.equal(WORKFLOW_FILE_NAME, 'simt-dev-check.yml');
  assert.equal(CONFIG_DIR, 'simt-dev');
  assert.equal(BIN_ENV, 'SIMT_DEV_BIN');
  assert.equal(PROJECT, 'simt-dev');
  assert.equal(BIN_REL, 'bin/simt.mjs');
});

test('a renamed manifest is read as both spellings, and the new one is written', async () => {
  // The manifest was the one identity that did move, `simt-dev.json` to `simt.json`, and
  // it moved only because the fallback below makes the move safe. Fourteen repositories
  // have the old name on disk: without the fallback, "no manifest" would have read as
  // "never adopted", which is the answer that offers to re-adopt a finished repo.
  //
  // The fallback is asserted rather than assumed, because the failure it prevents is
  // silent — the tool would simply stop seeing a repo it has been managing.
  const root = await scratch({
    'simt.json': `${JSON.stringify({ version: 1 }, null, 2)}\n`,
    'ignored.txt': 'x\n',
  });
  assert.match(await manifestPath(root), /simt\.json$/, 'the new name wins when both exist');

  const legacy = await scratch({
    'simt-dev.json': `${JSON.stringify({ gates: { preCommit: [] } }, null, 2)}\n`,
  });
  assert.match(await manifestPath(legacy), /simt-dev\.json$/, 'the old name is still read, so an adopted repo is not reported as unadopted');

  const aged = await scratch({ 'package.json': '{"name":"a"}\n', 'simt-dev.json': `${JSON.stringify({ version: 1 }, null, 2)}\n` });
  const written = await writeManifest(aged, { version: 1, touched: true });
  assert.match(written, /simt\.json$/, 'the write goes to the new name');
  assert.equal(existsSync(join(aged, 'simt-dev.json')), false, 'the old file is moved, not left beside the new one as a shadow nobody reads');
});

test('the manifest is no longer the project name, and that is asserted', () => {
  // The other two groups can agree; this one cannot. A manifest name derived from the
  // project is what made the rename a migration, and this is the test that would notice
  // if someone re-derived it.
  assert.notEqual(MANIFEST_FILE, `${PROJECT}.json`);
  assert.equal(MANIFEST_FILE, `${CLI}.json`);
});

test('the region namespace is the command, and that is asserted', () => {
  // The marker is the second on-disk name to follow the command (ADR-056). Same argument
  // as the manifest: a region is the command's footprint in files the repo owns, and a
  // prefix re-derived from the project would turn the next rename into a silent
  // migration of every adopted repository. The read-both fallback that makes the move
  // safe is asserted in test/markers.test.mjs, where the mechanism lives.
  assert.notEqual(MARKER_PREFIX, PROJECT);
  assert.equal(MARKER_PREFIX, CLI);
});

test('the command is not the project name, and the package is not the command', () => {
  // Worth stating because it is the thing that makes this arrangement work. The command
  // moved; the project did not. A test that only passed while the two agreed would not
  // have noticed the rename.
  assert.notEqual(CLI, PROJECT, 'the reader-facing command and the project may differ, and today they do');
  assert.equal(PACKAGE_NAME, PROJECT, 'the package keeps the project name, so a rename does not orphan a reserved name');
});
test('the guard above catches the shapes that shipped, and only those shapes', () => {
  // A guard is a claim about a set, and a set held only in a regex is a value nobody
  // executes. These three are the ones that shipped inside a sentence a reader could
  // only read as a command: each was live in 0.2.0, and each named a program the
  // package does not install, so a reader typing it got `unknown command` - from the
  // very help that printed it.
  //
  // The fourth is not here because SPELLED cannot catch it and should not pretend to;
  // `Yours from here: simt-dev` is a grammatical sentence about the project. It has
  // its own test below, on the ground it actually broke.
  const caught = [
    `REMEDY run: ${PROJECT} --help`,
    `usage: ${PROJECT} <command> [args] [flags]`,
    `#   3. ${PROJECT} on PATH    a global install`,
  ];
  for (const line of caught) assert.ok(SPELLED.test(line), `the guard misses its own case: ${line}`);

  // And the prose it must NOT flag, because the project as the subject is the
  // legitimate spelling. A guard that flags these gets deleted rather than widened.
  const allowed = [
    'Written by simt-dev when this repo was adopted. Yours from here:',
    'simt-dev will not remove a file it wrote',
    'projection is current but this simt-dev is newer',
    'whether a simt-dev manifest is present',
  ];
  for (const line of allowed) assert.ok(!SPELLED.test(line), `the guard flags prose: ${line}`);
});

test('no shipped artifact names the package as a program to run', async () => {
  // The source scan above reads src/ one line at a time. It cannot see a string that
  // arrives from two places, and it cannot read a rendered artifact as the reader
  // will. These four bytes go into files an adopting repository keeps and a CI job
  // executes, so they are checked as the bytes they become.
  const { renderShim } = await import('../src/hooks/shim.mjs');
  const { renderWorkflow } = await import('../src/ci/workflow.mjs');
  const { renderDependabot } = await import('../src/ci/dependabot.mjs');
  const { help } = await import('../src/commands/help.mjs');

  const artifacts = {
    'the hook shim': renderShim('pre-commit'),
    'the adopting gate': renderWorkflow(),
    'the dependabot file': renderDependabot([], { stack: ['node'] }),
  };

  // Help goes through the process because it is assembled from argv, and the question
  // it has to answer is the one a reader answers on a bad invocation: what now?
  const helpText = await new Promise((resolve_) => {
    const chunks = [];
    const original = process.stdout.write;
    process.stdout.write = (c) => { chunks.push(c); return true; };
    help(['--help']).then(() => { process.stdout.write = original; resolve_(chunks.join('')); });
  });
  artifacts['the help'] = helpText;

  const offenders = Object.entries(artifacts)
    .filter(([, text]) => SPELLED.test(text))
    .map(([what]) => what);
  assert.deepEqual(offenders, [], `these ship the package name as a command:\n${offenders.join('\n')}`);
});

test('both .github templates hand the same command to the reader', async () => {
  // The fourth string was not a wrong word in a sentence; it was the two templates
  // disagreeing. `.github/workflows/simt-dev-check.yml` said "Yours from here: simt"
  // and `.github/dependabot.yml` said "Yours from here: simt-dev", from the same
  // commit, in the same position, to the same reader - and the package installs
  // exactly one of them.
  //
  // No spelling rule can separate that from "Canonical X rule managed by simt-dev",
  // which is correct prose, so the assertion is on the agreement instead: both files
  // are written into repositories this tool does not own, and a sentence they share
  // is one contract with two implementations until something executes it.
  const { renderWorkflow } = await import('../src/ci/workflow.mjs');
  const { renderDependabot } = await import('../src/ci/dependabot.mjs');

  const handover = (text) => {
    const match = /Yours from here: (\S+)/.exec(text);
    assert.ok(match, 'both templates hand the file over to a reader, and this one does not');
    return match[1];
  };

  assert.equal(handover(renderWorkflow()), CLI);
  assert.equal(
    handover(renderDependabot([], { stack: ['node'] })),
    CLI,
    'the dependabot file names a different program than the gate next to it',
  );
});


// What follows guards the other half of a command reference: that the command exists and
// takes the flags the reference passes. `CLI` fixes the name; nothing fixed the words after
// it, so a remedy could tell a reader to run a command this binary has not had since a
// refactor, or to pass a flag it never read. Both fail the reader at the worst moment, with
// "unknown command" from the tool whose advice it was.
//
// The words are resolved the way the dispatcher resolves them (`normalizeCommandPath`) and
// the flags against the spec row's own list, so there is no second table to keep in step.
// Prose is the hard part: `simt on PATH` is a sentence and `simt sync --yes` is a command,
// and nothing in their syntax separates them. A word after the program name is therefore a
// command, or one of the words `PROSE` lists - the ones a sentence puts there when the
// program is its subject or object. The list is closed on purpose: an unlisted word is
// read as a command, so a misspelling or a command that was removed fails instead of
// passing as prose, and a new sentence of the first kind costs one word here.

const ROWS = new Map(SPEC.map((row) => [row.path, row]));
// `help` is dispatched before the spec is read (`positional[0] === 'help'`), so it has no
// row; its one flag is declared where it is read.
const HELP = { path: 'help', flags: ['all'] };
const kebab = (key) => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const GLOBAL = new Set([...GLOBAL_FLAGS].map(kebab));
const OPAQUE = '\u0001';
const WORD = /^[a-z][a-z0-9-]*$/;
const CLOSER = /(?:\\?[`'",;:.)}\]])+$/;
const PROSE = new Set([
  'is', 'are', 'was', 'were', 'will', 'would', 'does', 'did', 'has', 'have', 'can', 'cannot', 'could', 'must', 'should', 'may',
  'not', 'no', 'never', 'still', 'also', 'only', 'on', 'in', 'to', 'of', 'from', 'with', 'and', 'or',
  'binary', 'build', 'process', 'tools', 'region', 'key', 'installed', 'checked',
]);

/** `${...}` replaced by one character, so a token with an interpolation in it stays one token. */
function opaque(text) {
  let out = '';
  let depth = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (depth === 0 && text[i] === '$' && text[i + 1] === '{') { depth = 1; i += 1; out += OPAQUE; continue; }
    if (depth > 0) { if (text[i] === '{') depth += 1; else if (text[i] === '}') depth -= 1; continue; }
    out += text[i];
  }
  return out;
}

/** Whether a path is a whole command: a path that more words can extend is not. */
function completes(words) {
  if (words.length === 2) return ROWS.has(normalizeCommandPath(words.join(' ')));
  if (words.length !== 1) return false;
  const only = normalizeCommandPath(words[0]);
  return ROWS.has(only) && !GROUPS.has(words[0]) && !SPEC.some((row) => row.path.startsWith(`${words[0]} `));
}

/** The command path and flags a run of text names, read the way a reader would type them. */
function parseReference(text) {
  const tokens = opaque(text).trim().split(/\s+/).filter(Boolean);
  const ref = { words: [], flags: [], dynamic: false, opens: 'other' };
  let i = 0;
  const take = () => {
    const [head, ...rest] = tokens[i].split('\\n');
    i += 1;
    return [head.replace(CLOSER, ''), rest.length > 0 || CLOSER.test(head)];
  };
  let done = false;
  while (!done && i < tokens.length && ref.words.length < 2 && !tokens[i].startsWith('(')) {
    const [token, closes] = take();
    const gap = token.indexOf(OPAQUE);
    if (gap >= 0) {
      if (WORD.test(token.slice(0, gap))) ref.words.push(token.slice(0, gap));
      ref.dynamic = !completes(ref.words);
      if (ref.dynamic) done = true;
      break;
    }
    if (!WORD.test(token)) { i -= 1; break; }
    ref.words.push(token);
    done = closes;
  }
  ref.opens = ref.words.length > 0 ? 'word' : (tokens[i] ?? '').startsWith('--') ? 'flag' : 'other';
  while (!done && !ref.dynamic && i < tokens.length && !tokens[i].startsWith('(')) {
    const [token, closes] = take();
    const named = /^--([a-z][a-z0-9-]*)(?:=(.*))?$/.exec(token);
    if (named) {
      const flag = { name: named[1], value: named[2] };
      if (flag.value === undefined && !BOOL_FLAGS.has(flag.name.replace(/^no-/, '')) && !closes && i < tokens.length) {
        const [value, valueCloses] = take();
        flag.value = value;
        done = valueCloses;
      }
      ref.flags.push(flag);
    }
    if (closes) done = true;
  }
  return ref;
}

/** Whether some command or alias begins with these words. */
const extendable = (words) => [...ROWS.keys(), ...ALIASES.keys()].some((path) => path === words.join(' ') || path.startsWith(`${words.join(' ')} `));

/** What is wrong with one reference, as sentences; empty when it names a real command. */
function referenceProblems(ref) {
  const named = `${CLI} ${ref.words.join(' ')}`.trim();
  if (ref.dynamic) return ref.words.length > 0 && !extendable(ref.words) ? [`\`${named}\` begins no command`] : [];
  let row = null;
  if (ref.words.length > 0) {
    if (ref.words[0] === 'help') row = HELP;
    else if (ref.words.length === 2 && ROWS.has(normalizeCommandPath(ref.words.join(' ')))) row = ROWS.get(normalizeCommandPath(ref.words.join(' ')));
    else if (!(ref.words.length === 2 && GROUPS.has(ref.words[0])) && ROWS.has(normalizeCommandPath(ref.words[0]))) row = ROWS.get(normalizeCommandPath(ref.words[0]));
    if (row === null) return PROSE.has(ref.words[0]) && ref.flags.length === 0 ? [] : [`\`${named}\` is not a command`];
  } else if (ref.opens !== 'flag') {
    return [];
  }
  const declared = new Set(row?.flags ?? []);
  const problems = [];
  for (const { name, value } of ref.flags) {
    const positive = name.replace(/^no-/, '');
    const negated = positive !== name && BOOL_FLAGS.has(positive);
    if (!declared.has(negated ? positive : name) && !GLOBAL.has(name)) {
      problems.push(`\`${row ? row.path : CLI}\` has no flag --${name}`);
      continue;
    }
    const closed = row?.values?.[name];
    if (closed && value !== undefined && WORD.test(value) && !closed.includes(value)) problems.push(`--${name} takes ${closed.join(', ')}, not ${value}`);
  }
  return problems;
}

const PROGRAM = /\$\{CLI\}(?=[ \t]+\S)|(?<![\w./@$:{}-])simt(?=[ \t]+\S)|\bCLI \+ '(?=[a-z-])/g;
const SHELL_PROGRAM = /(?<![\w./@$:{}-])simt(?=[ \t]+\S)/g;

/**
 * Every command reference in a text, checked.
 *
 * `source` reads a source file: `${CLI}` and a literal `simt` in code, `${CLI}` alone in a
 * comment (a comment may say what a command used to be called). Rendered text has only
 * the literal.
 */
function scanReferences(text, label, { source }) {
  const out = { checked: 0, problems: [] };
  text.split('\n').forEach((line, index) => {
    const comment = /^\s*(?:\/\/|\*|\/\*)/.test(line);
    const program = source ? (comment ? /\$\{CLI\}(?=[ \t]+\S)/g : PROGRAM) : SHELL_PROGRAM;
    for (const match of line.matchAll(program)) {
      const rest = line.slice(match.index + match[0].length).replace(/\$\{CLI\}.*$/, '').replace(/(?<![\w./@$:{}-])simt(?=\s).*$/, '');
      const ref = parseReference(rest);
      const problems = referenceProblems(ref);
      if (ref.words.length > 0 || ref.opens === 'flag') out.checked += 1;
      for (const problem of problems) out.problems.push(`${label}:${index + 1}  ${problem}  | ${line.trim().slice(0, 90)}`);
    }
  });
  return out;
}

/** The text a `cmd(...)` call prints, with a `${...}` where an argument is not a literal. */
function cmdCalls(text, label) {
  const out = { checked: 0, problems: [] };
  for (const match of text.matchAll(/(?<![\w.$])(?<!function )cmd\(/g)) {
    const line = text.slice(0, match.index).split('\n').length;
    const args = [];
    let depth = 1;
    let quote = null;
    let current = '';
    for (let i = match.index + match[0].length; i < text.length && depth > 0; i += 1) {
      const char = text[i];
      if (quote) { current += char; if (char === quote && text[i - 1] !== '\\') quote = null; continue; }
      if (char === "'" || char === '"' || char === '`') { quote = char; current += char; continue; }
      if ('([{'.includes(char)) depth += 1;
      if (')]}'.includes(char)) depth -= 1;
      if (depth === 0) break;
      if (char === ',' && depth === 1) { args.push(current.trim()); current = ''; continue; }
      current += char;
    }
    if (current.trim() !== '') args.push(current.trim());
    const literal = (arg) => /^(['"])[^'"`$]*\1$/.test(arg);
    const printed = args.map((arg) => (literal(arg) ? arg.slice(1, -1) : '${x}')).join(' ');
    const nested = args.filter((arg) => !literal(arg)).flatMap((arg) => arg.match(/(['"])--[a-z][a-z0-9-]*\1/g) ?? []).map((arg) => arg.slice(1, -1));
    if (args.length === 0 || !literal(args[0])) {
      out.problems.push(`${label}:${line}  cmd() does not name its command with a literal`);
      continue;
    }
    const ref = parseReference(`${printed} ${nested.join(' ')}`);
    out.checked += 1;
    for (const problem of referenceProblems(ref)) out.problems.push(`${label}:${line}  ${problem}  | cmd(${args.join(', ').slice(0, 80)})`);
  }
  return out;
}

function walkTree(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walkTree(path);
    return entry.name.endsWith('.mjs') ? [path] : [];
  });
}

const SHIPPED_AND_TOOLING = [...walkTree(SRC), ...walkTree(join(REPO, 'scripts')), ...walkTree(join(REPO, 'bin'))];

test('cmd() names the command and nothing else', () => {
  assert.equal(cmd('sync', '--yes'), `${CLI} sync --yes`);
  assert.equal(cmd('hooks', 'install', '--root', '/r', '--yes'), `${CLI} hooks install --root /r --yes`);
  assert.equal(cmd('status'), `${CLI} status`);
});

test('every command a source file tells the reader to run exists, and takes the flags passed to it', () => {
  const found = { checked: 0, problems: [] };
  for (const file of SHIPPED_AND_TOOLING) {
    const text = readFileSync(file, 'utf8');
    const label = file.replace(`${REPO}/`, '');
    for (const part of [scanReferences(text, label, { source: true }), cmdCalls(text, label)]) {
      found.checked += part.checked;
      found.problems.push(...part.problems);
    }
  }
  assert.deepEqual(found.problems, [], `these name a command or flag this binary does not have:\n${found.problems.join('\n')}`);
  // A scan that finds nothing passes by itself; the floor is what makes "no problems" mean
  // the references were read.
  assert.ok(found.checked >= 700, `only ${found.checked} command references were resolved`);
});

test('every command the rendered finding text names exists, and takes the flags passed to it', () => {
  const found = { checked: 0, problems: [] };
  const read = (text, label) => {
    const part = scanReferences(text, label, { source: false });
    found.checked += part.checked;
    found.problems.push(...part.problems);
  };
  for (const [code, entry] of Object.entries(EXPLAIN_CODES)) {
    for (const field of ['what', 'why', 'fix', 'example']) read(entry[field] ?? '', `explain ${code}.${field}`);
  }
  // The remedy a producer prints is a different string from the one `explain` shows, and both
  // are asked of every row that declares one, under each parameter the row reads.
  const params = [{ root: '/repo', key: 'k', clean: true, path: 'wt/a' }, { clean: false, path: 'wt/a' }, {}];
  for (const [status, row] of FINDING_ROWS) {
    if (!row.remedy) continue;
    for (const given of params) read(remedyFor(status, given), `remedy ${status}`);
  }
  assert.deepEqual(found.problems, [], `these name a command or flag this binary does not have:\n${found.problems.join('\n')}`);
  assert.ok(found.checked >= 100, `only ${found.checked} rendered command references were resolved`);
});

test('the shipped templates name commands this binary has', async () => {
  const { renderShim } = await import('../src/hooks/shim.mjs');
  const { renderWorkflow } = await import('../src/ci/workflow.mjs');
  const { renderDependabot } = await import('../src/ci/dependabot.mjs');
  const artifacts = {
    'the pre-commit shim': renderShim('pre-commit'),
    'the adopting gate': renderWorkflow(),
    'the dependabot file': renderDependabot([], { stack: ['node'] }),
  };
  const problems = Object.entries(artifacts).flatMap(([what, text]) => scanReferences(text, what, { source: false }).problems);
  assert.deepEqual(problems, [], `these name a command or flag this binary does not have:\n${problems.join('\n')}`);
});

test('the rule text, skills and agent instructions name commands this binary has', () => {
  // These are the bytes an adopting repository's agent reads and types back: a command in
  // them that is not in the spec is advice that fails at the first attempt to follow it.
  const found = { checked: 0, problems: [], files: 0 };
  const read = (dir) => readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) { read(path); return; }
    if (!/\.(?:md|mdc)$/.test(entry.name)) return;
    const part = scanReferences(readFileSync(path, 'utf8'), path.replace(`${REPO}/`, ''), { source: false });
    found.files += 1;
    found.checked += part.checked;
    found.problems.push(...part.problems);
  });
  for (const dir of ['rules', 'skills', 'agents']) read(join(REPO, dir));
  assert.deepEqual(found.problems, [], `these name a command or flag this binary does not have:\n${found.problems.join('\n')}`);
  assert.ok(found.files >= 30 && found.checked >= 200, `${found.checked} references were resolved in ${found.files} files`);
});

test('a script a source file tells the reader to run exists, and its usage line has the flags passed to it', () => {
  // `node scripts/ci.mjs --yes` reads like a command named `ci` to anything that splits on
  // the verb, and it is a script beside this package that the shipped surface does not carry
  // (the receiving repository never sees it). A script has no spec row, so what can be said
  // is that the file is there and that each flag appears in the text that documents its use.
  const missing = [];
  for (const file of SHIPPED_AND_TOOLING) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/\bnode (scripts\/[A-Za-z0-9._/-]+\.mjs)([^`'"\\\n]*)/g)) {
      const script = join(REPO, match[1]);
      if (!existsSync(script)) { missing.push(`${file.replace(`${REPO}/`, '')}  ${match[1]}`); continue; }
      const source = readFileSync(script, 'utf8');
      for (const [flag] of match[2].matchAll(/--[a-z][a-z0-9-]*/g)) {
        if (!source.includes(flag)) missing.push(`${file.replace(`${REPO}/`, '')}  ${match[1]} has no ${flag}`);
      }
    }
  }
  assert.deepEqual(missing, [], `these name a script or a script flag that is not in this repository:\n${missing.join('\n')}`);
});

test('the command-reference scan fails on the references it exists to catch, and on nothing else', () => {
  const bad = (text, source = true) => scanReferences(text, 'seed', { source }).problems.length;
  // A remedy that names a command the binary does not have, or a flag the command never read.
  assert.equal(bad('remedy: `run: ${CLI} frobnicate --yes`,'), 1);
  assert.equal(bad('then run `${CLI} sycn` again'), 1, 'a misspelled command in backticks');
  assert.equal(bad('remedy: `${CLI} sync --yez`'), 1);
  assert.equal(bad('remedy: `${CLI} check --yes`'), 1, 'a real flag on a command that does not take it');
  assert.equal(bad('remedy: `${CLI} skills nonsense`'), 1, 'a group followed by a word that is not its subcommand is refused by the dispatcher');
  assert.equal(bad('remedy: `${CLI} brief --retrieval v9`'), 1, 'a value outside the closed set');
  assert.equal(bad("remedy: 'run: simt plan nxt'"), 1, 'a literal spelling is read as well as the interpolated one');
  assert.equal(bad(`remedy: ${'`'}\${CLI} sync --yes${'`'} and \${CLI} doctor --fix --yes`), 0);
  // The same words, written so that they are prose, or real.
  assert.equal(bad('the simt binary, or remove the hook'), 0);
  assert.equal(bad('# 4. simt on PATH       a global install'), 0);
  assert.equal(bad('run: ${CLI} sync --yes to write the lock'), 0);
  assert.equal(bad('`${CLI} hooks install${at(root)} --yes`'), 0, 'an interpolation after a whole command does not hide its flags');
  assert.equal(bad('`${CLI} hooks install${at(root)} --nope`'), 1);
  assert.equal(bad('`${CLI} conf ${sub} ${setting} --anything`'), 0, 'a subcommand chosen at run time cannot be resolved');
  assert.equal(bad('`${CLI} --version` and `${CLI} help --all`'), 0, 'the global flags and the help page');
  assert.equal(bad('// it used to be `simt docs commands`, and `${CLI} sync --yes` replaced it'), 0, 'a comment may name what a command used to be');
  // cmd() is checked by its arguments, not by guessing where a sentence stops.
  assert.equal(cmdCalls("cmd('sync', '--yes')", 'seed').problems.length, 0);
  assert.equal(cmdCalls("cmd('syncc', '--yes')", 'seed').problems.length, 1);
  assert.equal(cmdCalls("cmd('sync', '--nope')", 'seed').problems.length, 1);
  assert.equal(cmdCalls("cmd('hooks', 'install', ...at(root), '--yes')", 'seed').problems.length, 0);
  assert.equal(cmdCalls("cmd('init', ...(root === undefined ? [] : ['--root', root]), '--yes')", 'seed').problems.length, 0);
  assert.equal(cmdCalls("cmd(name, '--yes')", 'seed').problems.length, 1, 'a command that is not a literal cannot be checked');
});
