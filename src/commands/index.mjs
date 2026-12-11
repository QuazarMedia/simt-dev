// Command registry and dispatch.
//
// `spec.mjs` declares what each path is; `ROUTES` below says where its handler lives and
// how it is called; `dispatch` resolves an argv to one path, checks its flags against the
// row, and runs it. A path is declared in both or in neither: a declared command with no
// route would be documented and fail, and a routed one with no row would work and be
// undiscoverable, so `test/spec.test.mjs` holds the two key sets equal.

import {
  EXIT,
  jsonCaptureStart,
  jsonCaptureTake,
  jsonCommand,
  emitJson,
  fail,
  clearWarnings,
  note,
  warn,
  isJson,
  jsonFailMode,
  jsonIndentDefault,
  maxBytesExceeded,
  maxBytesLimit,
  withOutputState,
} from '../output/index.mjs';
import { help } from './help.mjs';
import { ALIASES, GROUP_DEFAULTS, SPEC, SPEC_PATHS } from './spec.mjs';
import { parse, rawJsonFlag } from '../argv.mjs';
import { finaliseJson } from '../output/envelope.mjs';
import { startProgress } from '../output/progress.mjs';
import { packageVersion } from '../package-version.mjs';

/**
 * Groups whose subcommand may be omitted, and the default for each. Read from the spec
 * rather than kept here: this was the second copy of a fact the spec
 * owns, and the reason for each default now sits on the row that declares it.
 */
export const GROUPS = GROUP_DEFAULTS;

/** path -> the flags the spec declares for it. The parser knows every flag; this is
 * what one command reads, and the difference is what the caller is told. */
const DECLARED = new Map(SPEC.map((row) => [row.path, new Set(row.flags ?? [])]));

/** path -> the values a flag of that path accepts, where the set is closed. */
const VALUES = new Map(SPEC.map((row) => [row.path, row.values ?? {}]));

// Flags dispatch reads for every command: the envelope and the guard rails.
// `dashdash` is the parser's record that `--` appeared, not a flag any reader typed:
// it is an envelope fact like `root`, so the per-command declaration check skips it
// and lets the one command that reads it (slice start) act on it.
export const GLOBAL_FLAGS = new Set(['root', 'json', 'pretty', 'help', 'version', 'maxBytes', 'dashdash']);

/**
 * The module behind each command, one literal import per file.
 *
 * Literal on purpose: the import closure `gate --changed` and `impact` walk, and the lazy
 * route check in `test/deadcode.test.mjs`, read these specifiers. A computed
 * `import(`./${name}.mjs`)` would hide every command from both. A key is the file's own
 * name, and `test/spec.test.mjs` holds the two together.
 *
 * A route imports only the module its path names, so a command pays for its own module
 * graph and not for the other seventy-five: the registry used to import every command's
 * graph before dispatch began, which cost 36.5 ms on a `status --line` that reads one file.
 */
const MODULES = {
  action: () => import('./action.mjs'),
  agent: () => import('./agent.mjs'),
  agenthook: () => import('./agenthook.mjs'),
  'agenthooks-explain': () => import('./agenthooks-explain.mjs'),
  bench: () => import('./bench.mjs'),
  brief: () => import('./brief.mjs'),
  compare: () => import('./compare.mjs'),
  completions: () => import('./completions.mjs'),
  conf: () => import('./conf.mjs'),
  decide: () => import('./decide.mjs'),
  distill: () => import('./distill.mjs'),
  doctor: () => import('./doctor.mjs'),
  evidence: () => import('./evidence.mjs'),
  explain: () => import('./explain.mjs'),
  finetune: () => import('./finetune.mjs'),
  gate: () => import('./gate.mjs'),
  graph: () => import('./graph.mjs'),
  harness: () => import('./harness.mjs'),
  hooks: () => import('./hooks.mjs'),
  ignore: () => import('./ignore.mjs'),
  impact: () => import('./impact.mjs'),
  init: () => import('./init.mjs'),
  knowledge: () => import('./knowledge.mjs'),
  lease: () => import('./lease.mjs'),
  lessons: () => import('./lessons.mjs'),
  local: () => import('./local.mjs'),
  map: () => import('./map.mjs'),
  mcp: () => import('./mcp.mjs'),
  pack: () => import('./pack.mjs'),
  plan: () => import('./plan.mjs'),
  plugin: () => import('./plugin.mjs'),
  prbody: () => import('./prbody.mjs'),
  repoindex: () => import('./repoindex.mjs'),
  review: () => import('./review.mjs'),
  rules: () => import('./rules.mjs'),
  shared: () => import('./shared.mjs'),
  skills: () => import('./skills.mjs'),
  skillscompile: () => import('./skillscompile.mjs'),
  skillsinstall: () => import('./skillsinstall.mjs'),
  slice: () => import('./slice.mjs'),
  status: () => import('./status.mjs'),
  studio: () => import('./studio.mjs'),
  sync: () => import('./sync.mjs'),
  tests: () => import('./tests.mjs'),
  tokens: () => import('./tokens.mjs'),
  undo: () => import('./undo.mjs'),
  upgrade: () => import('./upgrade.mjs'),
  verify: () => import('./verify.mjs'),
  watch: () => import('./watch.mjs'),
  why: () => import('./why.mjs'),
  wires: () => import('./wires.mjs'),
  work: () => import('./work.mjs'),
};

/**
 * How a module's handler is called. Most take `(args, flags)`; a group served by one
 * handler takes the subcommand first; a handler serving paths in several groups takes the
 * whole path; and a command that resolves command names it is handed (`why`, `impact`,
 * `review`) takes the registry as well, so it keeps no second copy of it.
 */
const CALLS = {
  args: (handler) => handler,
  sub: (handler, path) => (args, flags) => handler(path.slice(path.indexOf(' ') + 1), args, flags),
  path: (handler, path) => (args, flags) => handler(path, args, flags),
  registry: (handler) => (args, flags) => handler(args, flags, COMMANDS),
};

/**
 * `agent-hooks install|status` are `hooks install|status --agent` under the name a reader
 * looking at harness hooks types. One implementation, two spellings, and the report and
 * the remedy name the spelling that was typed.
 */
const agentHooks = (handler, path) => (args, flags) =>
  handler(path.split(' ')[1], args, flags, { agent: true, command: path, install: 'agent-hooks install' });

/**
 * path -> [module, export, call]: where each command's handler lives and how it is called.
 *
 * Sorted like the spec, and the same key set as the spec: `test/spec.test.mjs` fails when
 * a path is declared and not routed, or routed and not declared. `call` defaults to
 * `args`; a function in its place adapts a handler that answers more than one path.
 *
 * @type {Record<string, [keyof MODULES, string, (keyof CALLS | ((handler: Function, path: string) => Function))?]>}
 */
export const ROUTES = {
  'action review': ['wires', 'wireCommand', 'path'],
  'action status': ['action', 'actionStatusCommand'],
  'adapter check': ['wires', 'wireCommand', 'path'],
  'agent-hook': ['agenthook', 'agentHookCommand'],
  'agent-hooks explain': ['agenthooks-explain', 'agentHooksExplainCommand'],
  'agent-hooks install': ['hooks', 'hooksCommand', agentHooks],
  'agent-hooks status': ['hooks', 'hooksCommand', agentHooks],
  'agents install': ['agent', 'agentsCommand', 'sub'],
  'agents status': ['agent', 'agentsCommand', 'sub'],
  'bench ablate': ['bench', 'benchAblateCommand'],
  'bench calibrate': ['bench', 'benchCalibrateCommand'],
  'bench compat': ['bench', 'benchCompatCommand'],
  'bench corpus': ['bench', 'benchCorpusCommand'],
  // The critic's brief resolves `Affects` command tokens the way `why` does.
  'bench critic': ['bench', 'benchCriticCommand', 'registry'],
  'bench export': ['bench', 'benchExportCommand'],
  'bench import': ['bench', 'benchImportCommand'],
  'bench mine': ['bench', 'benchMineCommand'],
  'bench probes': ['bench', 'benchProbesCommand'],
  'bench replay': ['bench', 'benchReplayCommand'],
  'bench report': ['bench', 'benchReportCommand'],
  'bench run': ['bench', 'benchRunCommand'],
  'bench world': ['bench', 'benchWorldCommand'],
  brief: ['brief', 'briefCommand', 'registry'],
  check: ['sync', 'checkCommand'],
  completions: ['completions', 'completionsCommand', 'registry'],
  'conf lint': ['conf', 'confLintCommand'],
  'conf set': ['conf', 'confSetCommand'],
  'conf show': ['conf', 'confShowCommand'],
  'conf unset': ['conf', 'confUnsetCommand'],
  // The check that used to be `decide --check`, through the same handler with the flag
  // set, so the two spellings cannot answer differently.
  'decide lint': ['decide', 'decideCommand', (handler) => (args, flags) => handler(args, { ...flags, check: true })],
  'decide new': ['decide', 'decideCommand'],
  distill: ['distill', 'distillCommand'],
  doctor: ['doctor', 'runDoctor'],
  evidence: ['evidence', 'evidenceCommand'],
  'evidence check': ['evidence', 'evidenceCommand', (handler) => (args, flags) => handler(['check', ...args], flags)],
  'evidence validate': ['wires', 'wireCommand', 'path'],
  explain: ['explain', 'explainCommand'],
  'finetune env': ['finetune', 'finetuneEnvCommand'],
  'finetune evaluate': ['finetune', 'finetuneEvaluateCommand'],
  'finetune export': ['finetune', 'finetuneExportCommand'],
  'finetune import': ['finetune', 'finetuneImportCommand'],
  'finetune train': ['finetune', 'finetuneTrainCommand'],
  gate: ['gate', 'gateCommand'],
  'graph lint': ['graph', 'lintCommand'],
  'harness detect': ['harness', 'harnessCommand'],
  'harness loaders': ['harness', 'harnessLoadersCommand'],
  'hooks install': ['hooks', 'hooksCommand', 'sub'],
  'hooks run': ['hooks', 'hooksCommand', 'sub'],
  'hooks status': ['hooks', 'hooksCommand', 'sub'],
  'hooks timing': ['hooks', 'hooksCommand', 'sub'],
  ignore: ['ignore', 'ignoreCommand'],
  impact: ['impact', 'impactCommand', 'registry'],
  index: ['repoindex', 'indexCommand'],
  'index overlay': ['wires', 'wireCommand', 'path'],
  init: ['init', 'initCommand'],
  'knowledge build': ['knowledge', 'knowledgeCommand', 'sub'],
  'knowledge debt': ['knowledge', 'knowledgeCommand', 'sub'],
  'knowledge derivations': ['knowledge', 'knowledgeCommand', 'sub'],
  'knowledge export': ['knowledge', 'knowledgeCommand', 'sub'],
  'knowledge impact': ['knowledge', 'knowledgeCommand', 'sub'],
  'knowledge import': ['knowledge', 'knowledgeCommand', 'sub'],
  'knowledge rank': ['knowledge', 'knowledgeCommand', 'sub'],
  'knowledge sections': ['knowledge', 'knowledgeCommand', 'sub'],
  'knowledge why': ['knowledge', 'knowledgeCommand', 'sub'],
  lease: ['lease', 'leaseCommand'],
  'lessons capture': ['lessons', 'lessonsCaptureCommand'],
  'lessons discover': ['wires', 'wireCommand', 'path'],
  'lessons list': ['lessons', 'lessonsListCommand'],
  'lessons review': ['lessons', 'lessonsReviewCommand'],
  'local doctor': ['local', 'localDoctorCommand'],
  map: ['map', 'mapCommand'],
  // Bare `mcp` serves stdio, the form an editor's config names; the two subcommands are
  // the same handler asked for its report or its install instead.
  mcp: ['mcp', 'mcpCommand'],
  'mcp install': ['mcp', 'mcpCommand', (handler) => (args, flags) => handler(['install'], flags)],
  'mcp status': ['mcp', 'mcpCommand', (handler) => (args, flags) => handler(['status'], flags)],
  'pack lint': ['pack', 'packCommand', 'sub'],
  'pack migrate': ['pack', 'packCommand', 'sub'],
  'pack new': ['pack', 'packCommand', 'sub'],
  'pack publish': ['pack', 'packCommand', 'sub'],
  'plan add': ['plan', 'planCommand', 'sub'],
  'plan archive': ['plan', 'planCommand', 'sub'],
  'plan batch': ['plan', 'planCommand', 'sub'],
  'plan done': ['plan', 'planCommand', 'sub'],
  'plan graph': ['plan', 'planCommand', 'sub'],
  'plan labels': ['plan', 'planCommand', 'sub'],
  'plan lint': ['plan', 'planCommand', 'sub'],
  'plan list': ['plan', 'planCommand', 'sub'],
  'plan new': ['plan', 'planCommand', 'sub'],
  'plan next': ['plan', 'planCommand', 'sub'],
  'plan show': ['plan', 'planCommand', 'sub'],
  'plan status': ['plan', 'planCommand', 'sub'],
  plugin: ['plugin', 'pluginCommand'],
  'pr-body': ['prbody', 'prBodyCommand'],
  review: ['review', 'reviewCommand', 'registry'],
  'rules decisions': ['rules', 'decisionsCommand'],
  'rules list': ['rules', 'listCommand'],
  'rules show': ['rules', 'showCommand'],
  'rules why': ['rules', 'whyCommand'],
  'skills brief': ['skills', 'briefCommand'],
  'skills compile': ['skillscompile', 'compileCommand'],
  'skills eval': ['skills', 'evalCommand'],
  'skills find': ['skills', 'findCommand'],
  'skills index': ['skills', 'indexCommand'],
  'skills install': ['skillsinstall', 'installCommand'],
  'skills show': ['skills', 'showCommand'],
  'skills why': ['skills', 'whyCommand'],
  'slice abandon': ['slice', 'sliceCommand', 'sub'],
  'slice block': ['slice', 'sliceCommand', 'sub'],
  'slice brief': ['slice', 'sliceCommand', 'sub'],
  'slice finish': ['slice', 'sliceCommand', 'sub'],
  'slice gc': ['slice', 'sliceCommand', 'sub'],
  'slice handoff': ['slice', 'sliceCommand', 'sub'],
  'slice resume': ['slice', 'sliceCommand', 'sub'],
  'slice start': ['slice', 'sliceCommand', 'sub'],
  'slice status': ['slice', 'sliceCommand', 'sub'],
  'slice sync': ['slice', 'sliceCommand', 'sub'],
  'slice verify': ['slice', 'sliceCommand', 'sub'],
  status: ['status', 'statusCommand'],
  studio: ['studio', 'studioCommand'],
  sync: ['sync', 'syncCommand'],
  tests: ['tests', 'testsCommand'],
  tokens: ['tokens', 'tokensCommand'],
  undo: ['undo', 'undoCommand'],
  'verify contracts': ['wires', 'wireCommand', 'path'],
  'verify documents': ['wires', 'wireCommand', 'path'],
  'verify plan': ['verify', 'verifyCommand', 'sub'],
  'verify procedures': ['wires', 'wireCommand', 'path'],
  'verify run': ['verify', 'verifyCommand', 'sub'],
  'verify select': ['verify', 'verifyCommand', 'sub'],
  'verify status': ['verify', 'verifyCommand', 'sub'],
  'watch start': ['watch', 'watchStartCommand'],
  'watch status': ['watch', 'watchStatusCommand'],
  'watch stop': ['watch', 'watchStopCommand'],
  why: ['why', 'whyCommand', 'registry'],
  'work graduate': ['work', 'workGraduateCommand'],
  'work handoff': ['work', 'workHandoffCommand'],
  'work inspect': ['work', 'workInspectCommand'],
  'work packet': ['wires', 'wireCommand', 'path'],
  'work resume': ['work', 'workResumeCommand'],
  'work schedule': ['work', 'workScheduleCommand'],
  'work setup': ['work', 'workSetupCommand'],
  'workspace compare': ['compare', 'compareCommand'],
  'workspace install': ['shared', 'sharedInstallCommand'],
  'workspace share': ['shared', 'sharedPlanCommand'],
  'workspace upgrade': ['upgrade', 'upgradeCommand'],
};

/**
 * Every command this binary dispatches: path -> a loader that resolves to its handler.
 *
 * Derived from `ROUTES`, so nothing can be routed without a module and an export, and a
 * loader whose module lacks the export it names throws when it is loaded rather than
 * answering with a handler that fails at the moment a reader runs it.
 * `--help`, completions, `why` and the library `run` all read this one table; the list
 * was once a literal inside `dispatch`, so nothing could enumerate it and `--help` drifted.
 *
 * A plain object, because `test/run.test.mjs` routes a path of its own through it.
 */
export const IMPLEMENTED = Object.fromEntries(
  Object.entries(ROUTES).map(([path, [module, name, call = 'args']]) => [
    path,
    async () => {
      const handler = (await MODULES[module]())[name];
      if (typeof handler !== 'function') throw new Error(`\`${path}\`: ./${module}.mjs exports no ${name}`);
      return (typeof call === 'function' ? call : CALLS[call])(handler, path);
    },
  ]),
);

/**
 * The canonical dispatch key for a command spelling, or null.
 *
 * The CLI resolves aliases and group defaults before it looks a handler up; `run` used
 * to look the caller's spelling up directly, so `run('compare')` and `run('skills')`
 * were unknown commands while the same words worked in a terminal. One resolver answers
 * both surfaces, and a two-word spelling that a group default would read as an argument
 * (`decide <title>`) is refused rather than silently reinterpreted: `run` takes its
 * arguments separately.
 */
export function normalizeCommandPath(command) {
  if (typeof command !== 'string') return null;
  const words = command.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || words.length > 2) return null;
  const resolved = resolveCommandPath(words[0], words[1]);
  return resolved !== null && resolved.consumed === words.length ? resolved.path : null;
}

/**
 * Resolve one command path to its handler, its declared flags and its closed value sets.
 *
 * The library surface needs the same answer `dispatch` gets and must not build a second
 * registry to get it: a command reachable from the CLI and absent from `run` is the drift
 * `test/spec.test.mjs` exists to catch, and it would be invisible here.
 */
export async function resolveCommand(path) {
  const canonical = normalizeCommandPath(path);
  if (canonical === null) return null;
  const load = IMPLEMENTED[canonical];
  if (!load) return null;
  return {
    path: canonical,
    run: await load(),
    declared: DECLARED.get(canonical) ?? new Set(),
    values: VALUES.get(canonical) ?? {},
  };
}

/** The release that turns the tolerated flag into a usage error. */
export const DEPRECATION_RELEASE = '0.9.0';

/**
 * The spellings a command superseded, per path: flag -> the form that replaced it.
 *
 * A superseded spelling keeps working and says what replaced it, because the reader who
 * has it in a script did not change anything and should not have to discover the rename
 * from a failure. The note is one line on stderr and one field in the JSON document, so a
 * caller can see it without reading prose.
 */
const DEPRECATED = new Map(SPEC.filter((row) => row.deprecated !== undefined).map((row) => [row.path, row.deprecated]));

/**
 * The superseded flags set for `path`, mapped to what answers them now.
 *
 * One reader of `DEPRECATED`, because `dispatch` and `run` must agree about which flags
 * were tolerated: the CLI's notice and the library's `deprecated` field are the same fact.
 *
 * @param {string} path the resolved command path
 * @param {object} flags the parsed flags
 * @returns {Map<string, string>} flag name -> the spelling that answers it
 */
export function deprecatedFlags(path, flags) {
  const renamed = new Map();
  for (const [flag, use] of Object.entries(DEPRECATED.get(path) ?? {})) {
    const key = flag.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (flags[key] === true) renamed.set(flag, use);
  }
  return renamed;
}

/**
 * Whether a tolerance that ends at `removedIn` has ended, comparing the way versions
 * are numbered rather than the way strings are ordered: 0.10.0 is later than 0.9.0, and
 * a string comparison says the opposite. An unreadable version refuses nothing - a build
 * whose version cannot be read has not outlived anything, and guessing would break it.
 */
export function refusesAt(removedIn, version) {
  const parse = (value) => {
    const parts = String(value ?? '').split('.');
    if (parts.length < 2 || parts.some((part) => !/^\d+$/.test(part))) return null;
    return parts.map(Number);
  };
  const limit = parse(removedIn);
  const current = parse(version);
  if (limit === null || current === null) return false;
  const [a, b] = [current[0] - limit[0], current[1] - limit[1]];
  if (a !== 0) return a > 0;
  return b >= 0;
}

/**
 * The dispatchable command paths, sorted. The authoritative answer to "what can this
 * binary do", as opposed to the answer `--help` gives - and the same list the spec
 * declares, so a command cannot be dispatchable and undeclared.
 */
export const COMMANDS = SPEC_PATHS;

/**
 * Dispatch one argv.
 *
 * The state is per call: an MCP server and the tests both dispatch more than once in a
 * process, and a shared envelope let one run's ceiling, notices and command path land in
 * another run's document.
 */
export async function dispatch(argv) {
  return withOutputState(() => dispatchInState(argv));
}

async function dispatchInState(argv) {
  const { flags, positional, parseError } = parseOrExit(argv);
  // One run, one set of notices: a process can dispatch repeatedly.
  clearWarnings();
  // Cleared per run for the same reason the notices are: a process can dispatch twice.
  jsonCommand(null);

  // The JSON shape is decided once, here, and every command inherits it. Threading a
  // `--pretty` through twenty-five call sites would mean twenty-five places to forget,
  // and the one that forgot would be the one a reader pipes into a script.
  //
  // Both halves are set before anything can fail, because a command that fails under
  // `--json` has still produced a result: the reason it failed. Set here, an unknown
  // command answers in the same shape a working one does, and the caller's parse
  // never sees an empty document.
  jsonIndentDefault(flags.pretty === true);
  // The envelope owns both presentation flags. A command that decided its own ceiling or
  // its own indentation could disagree with the flag the caller passed, and the caller has
  // no way to see which one won.
  maxBytesLimit(flags.maxBytes);
  jsonFailMode(flags.json === true);

  // A parse failure is already the whole answer: report it once, in the asked-for
  // shape, rather than falling through to `unknown command` on the empty path.
  if (parseError !== undefined) return fail(parseError.message, parseError.code);

  // Help is shown only when explicitly asked for. An unknown command must fail with
  // a usage code, not print 40 lines of prose and exit 0 — an agent that mistyped
  // needs to be told so, not handed a wall of text it may misread as output.
  // `-h` is the alias a reader types first. Matched anywhere in the positional words,
  // not just first: `simt check -h` used to run the check with `-h` as an argument and
  // `simt plan next -h` looked for a slice by that name, both instead of printing a page.
  if (flags.help || flags.version || positional[0] === 'help' || positional.includes('-h')) {
    // The argv is parsed once, here, and help renders what that parse produced: it used
    // to parse the same argv again, so `simt --help` paid for two parses and could in
    // principle answer a different question than the dispatcher asked.
    return help(argv, { flags, positional, parseError });
  }

  const [first, second] = positional;
  const resolution = resolveCommandPath(first, second);
  if (resolution === null) {
    return fail(`unknown command \`${[first, second].filter(Boolean).join(' ')}\``, EXIT.USAGE);
  }
  // Arguments after the command path. A group consumed two tokens (`graph lint`); a group
  // whose default reads the rest of the line (`decide "<title>"`) consumed one.
  const { path, consumed } = resolution;
  const offset = consumed;

  // One path, stated once, by the only code that knows which one resolved.
  jsonCommand(path);

  const args = positional.slice(offset);

  // deprecation window. The parser accepts every flag for every
  // command, so `status --frozen` ran, ignored the flag and reported success - the
  // caller's intent discarded with nothing to notice. A flag the spec does not declare
  // for this path is named on stderr and still runs for one release; the next release
  // makes it EXIT.USAGE.
  const declared = DECLARED.get(path);
  const refusing = refusesAt(DEPRECATION_RELEASE, packageVersion());
  for (const key of Object.keys(flags)) {
    if (!declared || GLOBAL_FLAGS.has(key)) continue;
    const name = key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
    if (declared.has(name)) continue;
    if (refusing) {
      return fail(`--${name} is not a flag of \`${path}\`; it was tolerated until ${DEPRECATION_RELEASE} and is refused now`, EXIT.USAGE);
    }
    const message = `--${name} is not a flag of \`${path}\`; it was ignored, and naming one this command does not take is a usage error from ${DEPRECATION_RELEASE}`;
    warn(message);
    if (!isJson(flags)) note(message);
  }
  // A superseded flag is declared, so the loop above is silent about it; the note belongs
  // here, where the path it belongs to is known.
  const renamed = deprecatedFlags(path, flags);
  for (const [flag, use] of renamed) {
    const message = `--${flag} is deprecated for \`${path}\`; \`${use}\` already answers it`;
    warn(message);
    if (!isJson(flags)) note(message);
  }
  const load = IMPLEMENTED[path];
  if (!load) return fail(`unknown command \`${path}\``, EXIT.USAGE);

  // The loading indicator: one wiring point for every command, because a spinner added
  // per command is a spinner that misses the command someone adds next. `--json` is the
  // machine-reading mode and gets nothing; the message itself comes from the spec row, so
  // a fast command declares no `progress` field and stays exactly as quiet as before.
  const progressRow = SPEC.find((row) => row.path === path);
  const stopProgress = startProgress(progressRow?.progress, {
    enabled: !isJson(flags) && process.env.SIMT_PROGRESS !== 'off',
  });
  try {
    return await runCommand(load, path, args, flags, renamed);
  } finally {
    stopProgress();
  }
}

async function runCommand(load, path, args, flags, renamed) {
  // Import only the module the matched path needs. The registry used to pull every
  // command's module graph - detection, projection, the bench corpus - before dispatch
  // began, which cost 36.5 ms on a `status --line` that reads one file.
  // A closed set is refused before the command runs, so the caller learns the valid
  // values from the refusal and every reader of the spec sees the same set (review
  // Unset is not the same as invalid: the default stays the command's.
  for (const [flag, allowed] of Object.entries(VALUES.get(path) ?? {})) {
    const value = flags[flag.replace(/-([a-z])/g, (_, c) => c.toUpperCase())];
    if (value !== undefined && !allowed.includes(value)) {
      return fail(`--${flag} takes ${allowed.join(', ')}; received ${value}`, EXIT.USAGE);
    }
  }

  const run = await load();
  if (!isJson(flags)) return run(args, flags);
  // Capture, then write once: the envelope names an exit code that does not exist until
  // the command returns, and a document written before it is a document that can lie.
  jsonCaptureStart();
  const code = await run(args, flags);
  const docs = jsonCaptureTake() ?? [];
  const finalised = finaliseJson(docs.map((doc) => doc.value), {
    code,
    deprecated: renamed.size === 0 ? undefined : Object.fromEntries(renamed),
  });
  // A stream of documents (NDJSON) has no single place for one exit code; each is written
  // as the command produced it, and the process exit status still carries the code.
  for (const doc of finalised.documents) emitJson(doc);
  // The envelope written in place of the document says failure; the process must too.
  return maxBytesExceeded() ? EXIT.FAIL : finalised.code;
}

/**
 * Normalise argv into a registry key, or null when unrecognised.
 * A group with an omitted subcommand resolves to that group's default, so
 * `simt skills` is `simt skills index`.
 *
 * An alias resolves here rather than as a second registry entry: the spec path stays the
 * one dispatch key, so an alias cannot load a different handler or escape the flag
 * declaration the path carries.
 */
/**
 * Groups whose default subcommand reads the rest of the line as its own argument.
 *
 * `decide` scaffolds from a title, so `simt decide "<title>"` has to keep working now that
 * `decide lint` makes it a group. Naming the group here is the difference between a
 * declared shape and a guess: for every other group a second token that names no
 * subcommand stays the error it already was, so `simt skills nonsense` cannot silently
 * become `simt skills index`.
 */
const GROUP_DEFAULT_TAKES_ARGUMENTS = new Set(['decide']);

/**
 * The path a pair of positionals resolves to, and how many tokens that path consumed.
 *
 * The count is part of the answer: a group default that reads the rest of the line takes
 * one token (`decide "a title"`), every other form takes the tokens it matched. Deriving
 * the argument slice anywhere else would be a second opinion about which shape resolved.
 */
function resolveCommandPath(first, second) {
  if (first === undefined) return null;
  if (!GROUPS.has(first)) {
    // A two-word path whose first word is no longer a group: `shared plan` survives the
    // move to `workspace share` because the pair is looked up before the single word. A
    // spelling from before the merge costs a reader nothing, and the table that keeps it
    // alive is the spec's own alias list rather than a branch here.
    const pairKey = second === undefined ? null : `${first} ${second}`;
    // An implemented pair must dispatch whether or not its group declares a default. This
    // branch used to look only in ALIASES, so `work inspect` and `action status` - declared,
    // implemented and listed by help - answered "unknown command `work`". Looking the pair up
    // in the registry makes "declared" and "dispatchable" the same statement.
    if (pairKey !== null && (pairKey in IMPLEMENTED || ALIASES.has(pairKey))) {
      return { path: ALIASES.get(pairKey) ?? pairKey, consumed: 2 };
    }
    return { path: ALIASES.get(first) ?? first, consumed: 1 };
  }

  const group = GROUPS.get(first);
  if (second === undefined) return { path: `${first} ${group}`, consumed: 1 };
  // Reject a second token that is not a subcommand of this group, rather than
  // silently routing `simt skills nonsense` to the default subcommand.
  //
  // Read from IMPLEMENTED rather than from a second list, because a hand-kept copy of it
  // had already drifted: one carried `doctor`, which this branch can never match, since
  // `doctor` is not a group. Two lists of the same fact is the defect the help text was
  // fixed for.
  const key = `${first} ${second}`;
  if (key in IMPLEMENTED) return { path: key, consumed: 2 };
  const alias = ALIASES.get(key);
  if (alias !== undefined) return { path: alias, consumed: 2 };
  if (GROUP_DEFAULT_TAKES_ARGUMENTS.has(first)) return { path: `${first} ${group}`, consumed: 1 };
  return null;
}

function parseOrExit(argv) {
  // Unreachable from `bin` (it renders the failure itself and exits), but `dispatch`
  // is also called directly: carry the failure as data so the dispatcher reports it
  // once, in the asked-for shape, instead of printing here and again below.
  const parsed = parse(argv);
  if (!parsed.ok) {
    const json = rawJsonFlag(argv);
    return { flags: { json }, positional: [], parseError: parsed.error };
  }
  return parsed.value;
}

