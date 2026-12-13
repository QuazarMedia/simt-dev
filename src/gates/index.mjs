import { GATES, gateCommandSpec, getGate } from '../hooks/gates.mjs';
import { runScript } from '../ecosystem/node-runner.mjs';
import { ecosystemGateRows } from '../ecosystem/records.mjs';
import { MANIFEST_FILE } from '../name.mjs';
import { gateList } from '../manifest/schema.mjs';
import { CLI } from '../name.mjs';
import { nearMatches } from '../resolve/near.mjs';

// The gates a repository declares: what each one runs, and whether it can run at all.
//
// Moved out of projection/manifest.mjs. A gate is a claim about what a commit will run,
// and the manifest is where the claim is written down; keeping the two in one module meant
// a change to the gate table was a change to the manifest writer. `manifest.mjs` still
// re-exports every name here, so a caller imports the surface it always did.

const GATES_BY_STACK = [
  {
    when: ['gradle', 'kotlin', 'connectiq'],
    preCommit: ['format', 'lint', 'i18n-completeness'],
    prePush: ['test'],
  },
  {
    when: ['python'],
    preCommit: ['format', 'lint', 'i18n-completeness'],
    prePush: ['test', 'coverage'],
  },
  {
    when: ['node', 'node-web', 'cloudflare-workers', 'typescript'],
    preCommit: ['format', 'lint'],
    prePush: ['test', 'typecheck'],
  },
];

/** Extra gate implied by a specific tag, applied after the table above. */
const TAG_GATES = [
  { tag: 'connectiq', preCommit: ['memory', 'codegen-drift'] },
  { tag: 'hono', preCommit: ['i18n-completeness'] },
];

/**
 * The ecosystems that produce a fact rather than a stack tag, and what a fresh
 * adoption of one should declare.
 *
 * Read from the ecosystem records (ADR-013: content is data, the engine is code), not
 * written here. A row proposes gates the way `GATES_BY_STACK` does, and the fact it keys
 * on is the same signal a profile's `simt-applies` names, so one marker file reaches
 * both: the region this repo reads and the gates its commits run.
 *
 * The row keys on the fact that proves the command's root entrypoint; a broader ecosystem
 * fact may still select guidance or Dependabot for nested projects without seeding a root
 * command that cannot run.
 *
 * `commands` is what a FRESH manifest declares for each proposed gate, and it is written
 * only when the probe in `readCapability` found `tool` where the record says it lives.
 * A declared gate that cannot run blocks every commit, so a command is never declared on
 * the faith of a marker file: the marker says the ecosystem is here, the probe says its
 * program can run (ADR-017). A command the repo already declared wins over the seed.
 *
 * `file` marks a tool that is a file in the repository rather than a binary on PATH: the
 * Maven wrapper, probed the way this tool already probes `gradlew`.
 *
 * The shipped set, read without a root, is what the const-iterating tests pin; a
 * repository's own `.simt/ecosystems/` overrides arrive through the views' `root` argument.
 */
export const ECOSYSTEMS = ecosystemGateRows();

/**
 * Can this repo actually run the gate?
 *
 * A declared gate that cannot run is worse than an absent one. Absent, an author sees
 * nothing and knows nothing is being checked; declared-and-unrunnable, the dispatcher
 * fails closed on every commit and the only exit an author can find is `--no-verify`,
 * which teaches the whole team that the gate is theatre. The dispatcher is right to
 * fail closed — the defect is declaring a gate this repo has no way to run.
 *
 * The check mirrors what the dispatcher actually attempts:
 *   - `script` gates  run `<manager> run <script>`, so the script must exist
 *   - `staged` gates  look for each named tool in `node_modules/.bin`, so it must be
 *     installed, not merely declared as a dependency
 *   - `command` gates run whatever the manifest's `gates.commands` declares, so a
 *     command gate with no declared command is unrunnable by definition
 *
 * @param {object} gate an entry from GATES in src/hooks/gates.mjs
 * @param {{scripts?: Record<string,string>, binaries?: string[], commands?: Record<string,string>}} capability
 */
export function gateRunnable(gate, capability = {}) {
  if (!gate) return { runnable: false, why: 'unknown gate' };
  // Only a KNOWN non-npm runner changes the wording. A capability that does not report
  // its runner (a hand-built one, a caller from an older version) is treated as npm,
  // because claiming a repo has no package.json is a much worse guess than assuming it.
  const foreign = isForeignRunner(capability.runner);

  // A declared command satisfies the gate whatever its kind, because that is the
  // dispatcher's own precedence and the two must never disagree about one manifest.
  const declared = capability.commands?.[gate.name];
  if (declared !== undefined) {
    const spec = gateCommandSpec(declared);
    return spec === null
      ? { runnable: false, why: `gates.commands["${gate.name}"] is empty` }
      : { runnable: true, why: `runs: ${spec.cmd}` };
  }

  if (gate.kind === 'builtin') {
    // The one kind with no external requirement: the implementation ships inside
    // the binary that is reading this manifest (ADR-100). Saying otherwise would
    // make `check` report a gate as unrunnable that runs on every commit.
    return { runnable: true, why: 'runs inside the tool itself; nothing to install' };
  }
  if (gate.kind === 'command') {
    return { runnable: false, why: `no command is declared for it in gates.commands` };
  }
  if (gate.kind === 'script') {
    const script = gate.script ?? gate.name;
    // the runnable sentence names the repo's own runner, never a bare npm
    // assumption — the card, the dispatcher and this check read one resolver.
    const spell = runScript(capability.runner ?? 'npm', script);
    if (capability.scripts?.[script]) return { runnable: true, why: `runs: ${spell}` };
    // Saying "no script in package.json" about a repo with no package.json states a
    // fact about a file that does not exist and implies a fix that cannot be taken.
    return {
      runnable: false,
      ...(capability.error ? {
        cause: { id: 'runner-manifest', detail: 'package.json cannot be read for gate scripts',
          remedy: 'repair package.json or restore it from version control' },
      } : foreign ? {
        cause: { id: `runner:${capability.runner}`, detail: `the configured gates require npm scripts and the repository runs ${runnerName(capability.runner)}`,
          remedy: 'configure gates.commands for the repository runner' },
      } : {}),
      why: foreign
        ? `this repo runs ${runnerName(capability.runner)}, not npm, so "${spell}" cannot run here`
        : `no "${script}" script in package.json`,
    };
  }
  // staged: a formatter must actually be installed
  const acceptedTools = new Set([...(gate.tools ?? []), 'biome', 'oxfmt', 'prettier']);
  const binaries = capability.binaries ?? [];
  if (binaries.some((b) => acceptedTools.has(b))) {
    const found = binaries.filter((b) => acceptedTools.has(b));
    return { runnable: true, why: `formats staged files with ${found.join(', ')}` };
  }
  for (const tool of gate.tools ?? []) {
    return {
      runnable: false,
      cause: { id: `tool:${tool}`, detail: `${tool} is unavailable to the configured gates`,
        remedy: 'install the declared tool or configure the gate command for the repository runner' },
      why: foreign
        ? `${tool} is not installed, and this repo has no node_modules/.bin to install it into`
        : `${tool} is not installed in node_modules/.bin`,
    };
  }
  return { runnable: true, why: `formats staged files with ${(gate.tools ?? []).join(', ')}` };
}

/**
 * What the reader has to do to make a dropped gate runnable.
 *
 * A drop is a decision the tool made on the repo's behalf, so it owes the reader the
 * undo. Every remedy is one of three real choices — install the tool, add the script,
 * or name the command — because "this repo cannot run format" with no next step reads
 * as simt-dev deciding formatting does not matter here.
 *
 * The two npm-shaped remedies only apply where npm is the runner. In a Gradle, Python or
 * Rust repo the honest undo is the `command` gate: the repo names its own program, which
 * is the same escape hatch ConnectIQ memory budgets already use.
 *
 * `name` is the gate as the manifest spells it, passed in and not read off `gate`: a name
 * this tool does not know has no gate to read it from, and the remedy for exactly that
 * case once printed `remove "the gate"`, naming nothing the reader had written.
 */
function gateRemedy(gate, { name, existing = false, runner = null } = {}) {
  const npmShaped = gate?.kind === 'staged' || gate?.kind === 'script';
  const foreign = isForeignRunner(runner);
  // a missing tool in a Node repo names the repo's own installer —
  // `pnpm add -D`, not `npm i -D` — and anything elsewhere keeps the honest
  // undo: name the program under `gates.commands`.
  const addDev = { npm: 'npm i -D', pnpm: 'pnpm add -D', yarn: 'yarn add -D', bun: 'bun add -d' }[runner] ?? null;
  const fix =
    npmShaped && foreign
      ? `this repo runs ${runnerName(runner)}, not npm; name the program under "gates.commands" in ${MANIFEST_FILE} instead of the npm equivalent`
      : gate?.kind === 'staged'
        ? addDev
          ? `install ${gate.tools.join(', ')} as a dev dependency: ${addDev} ${gate.tools.join(' ')}   (the gate runs from the pinned dependency)`
          : `install ${gate.tools.join(', ')} as a dev dependency`
        : gate?.kind === 'script'
          ? `add a "${gate.script ?? name}" script to package.json`
          : `declare the program under "gates.commands" in ${MANIFEST_FILE}`;
  // A re-init never re-adds a gate to a manifest that already has one, so "install the
  // tool and re-run init" would send the reader round the loop and back to where they
  // started. On an existing manifest the declaration is the second half of the fix.
  const second =
    npmShaped && foreign
      ? `, or add "${name}" to gates.preCommit or gates.prePush in ${MANIFEST_FILE}`
      : existing
        ? `, then add "${name}" to gates.preCommit or gates.prePush in ${MANIFEST_FILE}`
        : `, then re-run: ${CLI} init --yes`;
  return `${fix}${second}`;
}

/**
 * Is this runner one where `npm run` is not how a gate is spelled?
 *
 * `undefined` means "the caller did not report a runner", and every Node manager
 * (`npm`, `pnpm`, `yarn`, `bun`) spells gates as `<manager> run <script>` with
 * scripts living in the same `package.json`. Only a positively identified
 * non-Node runner changes the wording. (pnpm is Node-shaped, not foreign.)
 */
function isForeignRunner(runner) {
  if (runner == null) return false;
  return !['npm', 'pnpm', 'yarn', 'bun'].includes(runner);
}

/** How a reader would name the runner in a sentence. */
function runnerName(runner) {
  return (
    {
      none: 'no recognised runner',
      gradle: 'Gradle',
      python: 'Python',
      npm: 'npm',
      pnpm: 'pnpm',
      yarn: 'yarn',
      bun: 'bun',
      cargo: 'Cargo',
      go: 'Go',
    }[runner] ?? runner
  );
}

/**
 * The stack table, filtered by what this repo can actually run.
 *
 * A declared gate that cannot run is worse than an absent one. Absent, an author sees
 * nothing and knows nothing is being checked; declared-and-unrunnable, the dispatcher
 * fails closed on every commit and the only exit an author can find is `--no-verify`,
 * which teaches the whole team that the gate is theatre. The dispatcher is right to
 * fail closed — the defect is declaring a gate this repo has no way to run.
 *
 * The filter mirrors what the dispatcher actually attempts:
 *   - `script` gates  run `npm run <script>`, so the script must exist
 *   - `staged` gates  look for each named tool in `node_modules/.bin`, so it must be
 *     installed, not merely declared as a dependency
 *   - `command` gates run whatever `gates.commands` declares, so a command gate with
 *     no declared command is unrunnable by definition
 *
 * The seeds are returned alongside the plan because a fresh adoption writes them
 * into `gates.commands` and the reader is owed the line that says so: a command
 * that lands in the manifest without appearing in the plan is a silent write.
 *
 * @returns {{gates: {preCommit: string[], prePush: string[]}, dropped: {gate: string, why: string}[], commands: Record<string,string>}}
 */
export function planGates(stack = [], capability = null, facts = [], root = null) {
  const proposed = defaultGates(stack, facts, root);
  if (!capability) return { gates: proposed, dropped: [], commands: {} };
  const seeds = ecosystemCommands(facts, capability, root);
  // A command the repo already declared wins over a seed: the seed is a default,
  // the declaration is a choice, and a default overwriting a choice is a re-init
  // that edits the repo's mind.
  const effective = { ...capability, commands: { ...seeds, ...capability.commands } };
  const dropped = [];
  const runnable = (list) =>
    list.filter((name) => {
      const gate = getGate(name, effective.commands);
      const verdict = gateRunnable(gate, effective);
      if (!verdict.runnable) {
        dropped.push({ gate: name, why: verdict.why, remedy: gateRemedy(gate, { name, runner: capability.runner }) });
      }
      return verdict.runnable;
    });
  return {
    gates: { preCommit: runnable(proposed.preCommit), prePush: runnable(proposed.prePush) },
    dropped,
    commands: seeds,
  };
}

/**
 * The canonical `gates.commands` a fresh manifest of this repository should carry.
 *
 * Two probes, and both must pass before a command is declared: the fact says the
 * ecosystem is in the repository, and `capability.tools` says its program can run
 * on this machine. A marker file without a toolchain would otherwise declare a
 * gate that fails closed on every commit — the defect ADR-017 exists to prevent,
 * reached from the ecosystem table rather than the stack table.
 *
 * Pure, so `planGates` and `buildManifest` answer with one implementation.
 */
function ecosystemCommands(facts = [], capability = null, root = null) {
  if (!capability?.tools?.length) return {};
  // A Node runner (npm/pnpm/yarn/bun) already answers "how do I test and format"
  // with its own package.json scripts, and those scripts stay the declaration they are.
  // The mixed repository (package.json AND go.mod) used to get no seed at all, so the
  // Go half never ran; its seeds are scoped instead (`test@go`), which keeps both gates
  // and keeps them distinguishable in the report.
  const node = ['npm', 'pnpm', 'yarn', 'bun'].includes(capability.runner);
  const present = new Set(facts);
  const commands = {};
  // Which ecosystem claimed an unscoped name, so a second one is scoped rather than
  // silently replacing the first (the defect this slice exists to remove).
  const owner = new Map();
  for (const eco of ecosystemGateRows(root)) {
    if (!present.has(eco.fact)) continue;
    if (eco.unless?.some((fact) => present.has(fact))) continue;
    if (!capability.tools.includes(eco.tool)) continue;
    for (const [gate, command] of Object.entries(eco.commands)) {
      if (capability.commands?.[gate]) continue;
      const claimed = owner.get(gate);
      const scoped = node || (claimed !== undefined && claimed !== eco.id);
      const id = scoped ? `${gate}@${eco.id}` : gate;
      if (capability.commands?.[id]) continue;
      commands[id] = command;
      if (!owner.has(gate)) owner.set(gate, eco.id);
    }
  }
  return commands;
}

/**
 * Declared gates this repo cannot run, as findings.
 *
 * `init` no longer writes them, but a manifest written by an older version still
 * carries them and a hand-edited one can add them back. Leaving that to
 * `hooks status` means the repo is green until someone installs hooks, at which
 * point every commit fails and the first exit anyone finds is `--no-verify`.
 * So the check that guards the generated rules also reports the landmine.
 *
 * @returns {{file: string, status: string, gate: string, detail: string, remedy: string}[]}
 */
export function unrunnableGates(manifest, capability) {
  const declared = [...gateList(manifest, 'preCommit'), ...gateList(manifest, 'prePush')];
  const findings = [];
  const seen = new Set();
  // `gates.cwd` names a directory a gate runs in, and a name that is not a declared
  // gate is as much a landmine as one that cannot run: the entry is inert, the reader
  // believes the gate runs in the package it names, and nothing anywhere says so. Same
  // shape as the unknown-gate finding in the dispatcher, so both are repaired the same
  // way.
  const cwds = manifest?.gates?.cwd;
  if (cwds && typeof cwds === 'object' && !Array.isArray(cwds)) {
    for (const name of Object.keys(cwds).sort()) {
      if (declared.includes(name)) continue;
      findings.push({
        file: MANIFEST_FILE,
        status: 'unknown-gate-cwd',
        gate: name,
        detail: `gates.cwd names "${name}", which is not declared in gates.preCommit or gates.prePush, so it is never read`,
        remedy: `declare "${name}" in gates.preCommit or gates.prePush, or remove gates.cwd["${name}"]`,
      });
    }
  }
  for (const name of declared) {
    if (seen.has(name)) continue;
    seen.add(name);
    const gate = getGate(name, capability.commands);
    if (gate === null) {
      findings.push(unknownGateFinding(manifest, name, capability.commands));
      continue;
    }
    const verdict = gateRunnable(gate, capability);
    if (verdict.runnable) continue;
    findings.push({
      file: MANIFEST_FILE,
      status: 'unrunnable',
      gate: name,
      detail: `declares gate "${name}", which this repo cannot run: ${verdict.why}`,
      remedy: gateRemedy(gate, { name, existing: true, runner: capability.runner }),
      ...(verdict.cause ? { cause: verdict.cause } : {}),
    });
  }
  return findings;
}

/**
 * The finding for a declared name that is no gate: a typo, or a gate this tool does not ship.
 *
 * Separate from the unrunnable path because every remedy there is about a gate that exists
 * and lacks something, and this one has nothing to install. The reader's likeliest mistake
 * is a misspelling, so the nearest defined name is offered first; the declared commands are
 * candidates alongside the shipped table because `gates.commands` is where a repository
 * defines gates of its own (see `getGate`), and a typo of one of them is the same typo.
 */
function unknownGateFinding(manifest, name, commands) {
  const defined = [...new Set([...Object.keys(GATES), ...Object.keys(commands ?? {})])].sort();
  const [nearest] = nearMatches(name, defined, { limit: 1 });
  const lists = ['preCommit', 'prePush']
    .filter((key) => gateList(manifest, key).includes(name))
    .map((key) => `gates.${key}`)
    .join(' and ');
  const choice = nearest === undefined
    ? `name one of the gates defined here (${Object.keys(GATES).sort().join(', ')})`
    : `replace "${name}" with "${nearest}"`;
  return {
    file: MANIFEST_FILE,
    status: 'unrunnable',
    gate: name,
    detail: `declares gate "${name}", which is not one this tool ships (${Object.keys(GATES).sort().join(', ')}) and has no command under gates.commands`,
    remedy: `in ${lists} in ${MANIFEST_FILE}, ${choice}, or declare a command for "${name}" under "gates.commands", or remove it`,
  };
}

/**
 * Gate names the shared dispatcher knows how to run (step 8). Choosing these from
 * the detected stack rather than asking a human keeps `init` non-interactive.
 */
function defaultGates(stack, facts = [], root = null) {
  // Tags and facts are one signal set for gate purposes: a row in `GATES_BY_STACK`
  // keys on a tag, a row in `ECOSYSTEMS` on a fact, and the two never name each
  // other's vocabulary (facts are `has-*`, tags are not), so one union cannot
  // cross-match.
  const signals = new Set([...stack, ...facts]);
  const gates = { preCommit: [], prePush: [] };

  for (const row of GATES_BY_STACK) {
    if (row.when.some((tag) => signals.has(tag))) {
      gates.preCommit.push(...row.preCommit);
      gates.prePush.push(...row.prePush);
    }
  }
  for (const row of ecosystemGateRows(root)) {
    if (signals.has(row.fact) && !row.unless?.some((fact) => signals.has(fact))) {
      // A row proposes what it has: the Maven row has no preCommit gates, so a
      // missing key is "none", not a defect. Spreading undefined throws.
      //
      // A name another row (or the stack table) already proposed is scoped by this
      // ecosystem's id, so `dedupe` cannot collapse two different programs into one
      // gate. The manifest then carries `test` and `test@go`, each with its own
      // command, and neither pretends to be the other.
      const scope = (name) => (gates.preCommit.includes(name) || gates.prePush.includes(name) ? `${name}@${row.id}` : name);
      gates.preCommit.push(...(row.preCommit ?? []).map(scope));
      gates.prePush.push(...(row.prePush ?? []).map(scope));
    }
  }
  for (const row of TAG_GATES) {
    if (signals.has(row.tag)) gates.preCommit.push(...row.preCommit);
  }

  // A repo with no recognised stack still gets a gate list, because a gate that
  // runs nothing is indistinguishable from a gate that was never installed.
  if (gates.preCommit.length === 0) gates.preCommit.push('format', 'lint');
  if (gates.prePush.length === 0) gates.prePush.push('test');

  return { preCommit: dedupe(gates.preCommit), prePush: dedupe(gates.prePush) };
}

function dedupe(list) {
  return [...new Set(list)];
}

export { defaultGates, dedupe };
