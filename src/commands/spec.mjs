// The command spec: one row per path this binary dispatches.
//
// The list of commands existed in four places that disagreed - the dispatch map, a
// hand-written `--help` template, the completions table and the README - so a command
// could work and be undiscoverable, or be documented and absent. A row here is the one
// place a command is declared; `src/commands/index.mjs` derives its dispatchable paths
// and group defaults from it, and `test/spec.test.mjs` fails when the registry and the
// spec stop agreeing in either direction.
//
// A field arrives with the code that reads it: help, flag validation, the MCP tool list
// and the generated reference each read the fields named in `SpecRow` below. A field no
// code reads is a field that drifts, and a wrong `writes` claim is worse than none.
//
// Rows are sorted by path, so a group's subcommands sit together and a new command has
// exactly one place to go; `test/spec.test.mjs` holds the order. A path belongs here only
// if a repository that adopts the tool can use it. A writer that only maintains this
// package's own source checkout is a script there instead, outside the shipped files:
// as a command it would ship to every adopter and only ever describe this package.
//
// `defaultFor` marks the subcommand a bare group resolves to. It sits on the row that
// IS the default rather than on a separate map, so the reason for a default lives beside
// the command it names - `skills` alone indexes because the read is the safe default,
// `slice` alone starts because an id-less `start` fails before it writes anything.

/**
 * @typedef {object} SpecRow
 * @property {string} path the dispatch key: `status`, or `group subcommand`
 * @property {string} [usage] the arguments after the path, as help and the reference print them
 * @property {string} summary one phrase, printed by help and by the generated docs
 * @property {string} [defaultFor] the group whose bare form resolves to this row
 * @property {string[]} [aliases] spellings that resolve to this row, never listed in help
 * @property {{ name: string, flags: string[] }} [mcp] the MCP tool that answers this row,
 *   and the flags the tool may pass; a writing row hands its tool none
 * @property {string} [progress] the line the loading indicator shows while this row runs.
 *   A row without it is fast and stays silent; the text is for a reader deciding whether
 *   the command is alive, so it names the work, not the mechanism.
 * @property {'repo'|'registry'} [writes] what `--yes` writes; declared exactly where `--yes` is
 * @property {'experimental'} [stability] a row whose promise is weaker than its group's
 * @property {Record<string, string>} [deprecated] superseded flag -> the spelling that answers it
 * @property {string[]} flags the flags this path reads; any other is a usage error
 * @property {Record<string, string[]>} [values] the closed set a flag accepts, refused before the command runs
 */

/** @type {SpecRow[]} */
export const SPEC = [
  { path: 'action review', usage: '--input <file>', summary: 'a reviewable bundle of contract, delta, target, authorization and postconditions', mcp: { name: 'action_review', flags: [] }, flags: ['input'] },
  // A read-only door, like `verify plan`, `verify status` and `work inspect`: it
  // answers a question about a document the caller holds, and MCP exposes the same fact
  // function the command renders.
  { path: 'action status', usage: '--journal <file>', summary: 'where an operation stands from its journal, and what the state permits next', mcp: { name: 'action_status', flags: [] }, flags: ['journal'] },
  { path: 'adapter check', usage: '--input <file>', summary: 'validate adapter descriptors as data, and separate observe-only from execute', mcp: { name: 'adapter_check', flags: [] }, flags: ['input'] },
  { path: 'agent-hook', usage: '<event> --harness', summary: 'the harness entry point: decide one tool call, or deliver the prompt packet', aliases: ['harness hook'], flags: ['diff', 'harness'] },
  // The read of the same surface `install` writes: what a payload is judged to be, rather
  // than what was installed (ADR-190). It writes nothing, so it needs no --yes.
  { path: 'agent-hooks explain', usage: '--harness <id> [--payload <file>] [--mediated]', summary: 'what one harness payload is in the policy table terms, and how the boundary would judge it', flags: ['harness', 'mediated', 'payload'] },
  { path: 'agent-hooks install', usage: '--yes', summary: "write this repository's policies into each harness hooks file", aliases: ['harness install'], writes: 'repo', flags: ['yes', 'diff', 'harness', 'dry-run'] },
  { path: 'agent-hooks status', summary: 'what each harness will run, and what is not trusted yet', defaultFor: 'agent-hooks', flags: ['diff', 'harness'] },
  { path: 'agents install', usage: '--yes', summary: 'write the Simt-Agent into each harness agents file', writes: 'repo', flags: ['yes', 'diff', 'harness'] },
  // A group like `agent-hooks`: `install` writes the agent file into each harness's own
  // directory and `status` reports what a harness carries. The default is the read.
  { path: 'agents status', summary: 'what each harness carries, and what is not installed yet', defaultFor: 'agents', flags: ['diff', 'harness'] },
  { path: 'bench ablate', usage: '[--yes] [--input <file>]', summary: 'measure rule ablations or replay retrieval observations', progress: 'running bench ablations — this can take a while', flags: ['all', 'arm', 'compare', 'cross-group', 'harness', 'input', 'labels', 'model', 'regrade', 'replace', 'reps', 'task'] },
  { path: 'bench calibrate', usage: '--input <file>', summary: 'false-accept rate against expert labels, and the autonomy it does or does not justify', flags: ['input'] },
  { path: 'bench compat', usage: '--input <file>', summary: 'compare two baselines, or audit the predecessor document', flags: ['input'] },
  { path: 'bench corpus', usage: '--input <file>', summary: 'the stratified canary corpus, with gold, noop and wrong graded apart', flags: ['input'] },
  { path: 'bench critic', summary: 'score the review critic against the labelled bench set', progress: 'scoring the review critic against the bench set — this can take a while', flags: ['all', 'arm', 'compare', 'cross-group', 'harness', 'labels', 'model', 'regrade', 'replace', 'reps', 'task'] },
  { path: 'bench export', usage: '--yes', summary: 'write the sealed bench corpus as one signed document', writes: 'repo', flags: ['yes', 'all', 'arm', 'compare', 'cross-group', 'harness', 'labels', 'model', 'regrade', 'replace', 'reps', 'task'] },
  { path: 'bench import', summary: 'verify a sealed corpus and load it into the vault', flags: ['all', 'arm', 'compare', 'cross-group', 'harness', 'labels', 'model', 'regrade', 'replace', 'reps', 'task'] },
  { path: 'bench mine', usage: '--yes', summary: 'mine tasks out of a repository history', progress: 'mining tasks out of repository history — this can take a while', writes: 'repo', flags: ['yes', 'all', 'arm', 'compare', 'cross-group', 'harness', 'labels', 'model', 'regrade', 'replace', 'reps', 'task'] },
  { path: 'bench probes', usage: '--yes', summary: 'run the deterministic probes against a workspace', writes: 'repo', flags: ['all', 'arm', 'compare', 'cross-group', 'harness', 'labels', 'model', 'regrade', 'replace', 'reps', 'task', 'yes'] },
  { path: 'bench replay', usage: '--input <file>', summary: 'counterfactual replay: did an irrelevant change move the outcome?', flags: ['input'] },
  { path: 'bench report', usage: '[--compare a b]', summary: 'summarise the runs recorded in the vault', defaultFor: 'bench', flags: ['all', 'arm', 'compare', 'cross-group', 'harness', 'labels', 'model', 'regrade', 'replace', 'reps', 'task'] },
  { path: 'bench run', usage: '--yes', summary: 'run agents against the mined tasks', progress: 'running agents against the mined tasks — this can take a while', writes: 'repo', flags: ['all', 'arm', 'compare', 'cross-group', 'harness', 'labels', 'model', 'regrade', 'replace', 'reps', 'task', 'yes'] },
  { path: 'bench world', usage: '--input <file>', summary: 'run the seeded world model and ask the oracle what the effects should be', flags: ['input'] },
  { path: 'brief', usage: '"<task>" [--only <section>] [--scope <id>] [--retrieval v1|v2|v3|v4|v5] [--subtask <n>] [--scopes] [--nash] [--seen <paths|ledger>]', summary: 'the packet for a task: rules, skills and the files it names, within a budget', mcp: { name: 'brief', flags: ['budget', 'nash', 'only', 'paths', 'retrieval', 'scopes', 'seen', 'subtask', 'task'] }, progress: 'assembling brief — index, decisions, and file map', flags: ['budget', 'explain', 'nash', 'only', 'paths', 'proof', 'task', 'scope', 'scopes', 'retrieval', 'seen', 'subtask'], values: { retrieval: ['v1', 'v2', 'v3', 'v4', 'v5'] } },
  { path: 'check', usage: '[--changed]', summary: 'report stale or missing generated regions and every check finding', mcp: { name: 'check', flags: ['changed'] }, flags: ['changed', 'check', 'diff', 'dry-run', 'frozen', 'surfaces'] },
  { path: 'completions', usage: '<bash|zsh|fish>', summary: 'print a bash, zsh or fish completion script generated from this spec', flags: [] },
  { path: 'conf lint', summary: 'validate decision and plan configuration and source containment', flags: [] },
  { path: 'conf set', usage: '<key> <value> [--yes]', summary: 'set one typed decision or plan setting, previewed before it writes', writes: 'repo', flags: ['yes', 'diff', 'dry-run'] },
  { path: 'conf show', usage: '[key]', summary: 'show typed decision and plan settings, origins and resolved sources', defaultFor: 'conf', flags: [] },
  { path: 'conf unset', usage: '<key> [--yes]', summary: 'remove one typed decision or plan setting, previewed before it writes', writes: 'repo', flags: ['yes', 'diff', 'dry-run'] },
  { path: 'decide lint', summary: 'check every decision record for the structure a supersession needs', flags: ['check', 'diff'] },
  // The scaffold is the group's default, and it reads the rest of the line as its title:
  // `decide "a title"` is a title, never a subcommand, which is why the group declares
  // that its default takes arguments.
  { path: 'decide new', usage: '"<title>" [--source <id>] --yes', summary: 'scaffold a numbered decision record with its frontmatter, and keep the decision index current', defaultFor: 'decide', writes: 'repo', flags: ['yes', 'check', 'diff', 'dry-run', 'paths', 'source', 'supersedes', 'task'] },
  { path: 'distill', usage: '<skill|doc>', summary: 'turn a repository into a skill or rule proposal', flags: ['local'] },
  { path: 'doctor', usage: '[--fix]', summary: 'report what is wrong with this installation', mcp: { name: 'doctor', flags: [] }, progress: 'diagnosing the installation', writes: 'repo', flags: ['yes', 'diff', 'fix', 'workspace'] },
  { path: 'evidence', summary: 'the runs recorded against the tree on disk', aliases: ['evidence show'], flags: [] },
  { path: 'evidence check', usage: '<msg-file>', summary: 'a commit message claiming a run this tree does not have', flags: [] },
  { path: 'evidence validate', usage: '--input <file>', summary: 'validate ledger evidence and the chain of custody behind it', mcp: { name: 'evidence_validate', flags: [] }, flags: ['input'] },
  { path: 'explain', usage: '<CODE>', summary: 'what one check finding code means, and how to fix it', flags: [] },
  { path: 'finetune env', usage: '[--python <path>] [--requirements <path>] [--yes]', summary: 'provision a repo-local Python trainer environment from the pins @simt-dev/embed ships', writes: 'repo', flags: ['yes', 'dry-run', 'python', 'requirements'] },
  { path: 'finetune evaluate', usage: '[--model <name>] [--baseline <name>] [--dataset <dir>] [--limit <n>] [--out <file>] [--yes]', summary: 'measure the fine-tuned model against the baseline and report the paired recall delta', writes: 'repo', flags: ['yes', 'dry-run', 'model', 'baseline', 'dataset', 'limit', 'out'] },
  { path: 'finetune export', usage: '[--cutoff <sha|date>] [--out <dir>] [--limit <n>] [--yes]', summary: 'mine commit history into a leak-free temporal-holdout fine-tune dataset of the text the index embeds', writes: 'repo', flags: ['yes', 'dry-run', 'cutoff', 'out', 'limit'] },
  { path: 'finetune import', usage: '[--name <model>] [--from <dir>] [--yes]', summary: 'validate a trained bundle and declare it in the repository model store', writes: 'repo', flags: ['yes', 'dry-run', 'name', 'from'] },
  { path: 'finetune train', usage: '[--dataset <dir>] [--out <dir>] [--python <path>] [--trainer <path>] [--yes]', summary: 'drive the external trainer over the fine-tune dataset and validate the bundle it produced', writes: 'repo', flags: ['yes', 'dry-run', 'dataset', 'out', 'python', 'trainer'] },
  { path: 'gate', usage: '--changed [--precise | --conservative]', summary: 'the tests a change reaches over the import closure, and only those', progress: 'running focused tests — this can take a while', flags: ['changed', 'conservative', 'precise', 'strict'] },
  { path: 'graph lint', usage: '[<registry>] [--spec agentskills] [--strict]', summary: 'check the skill registry against the skills on disk', defaultFor: 'graph', aliases: ['skills lint'], flags: ['registry', 'spec', 'strict', 'workspace'] },
  { path: 'harness detect', usage: '[--user]', summary: 'which harness is installed, and what it carries', defaultFor: 'harness', flags: ['at', 'reader', 'table', 'user'] },
  { path: 'harness loaders', usage: '[--table]', summary: 'the instruction files each harness loads, and what they cost', flags: ['at', 'reader', 'table', 'user'] },
  { path: 'hooks install', usage: '--yes', summary: 'install the shared dispatcher; --agent writes each harness hooks file', writes: 'repo', flags: ['yes', 'agent', 'diff', 'dry-run'] },
  { path: 'hooks run', usage: '<git-event|lifecycle-event> [--slice <id> | --plan <document>]', summary: "run one event's gates now: a git event as git would, or a slice or plan lifecycle event", progress: 'running the gates for this event', writes: 'repo', flags: ['yes', 'diff', 'dry-run', 'agent', 'profile', 'fail-fast', 'slice', 'plan'] },
  { path: 'hooks status', summary: 'what each git event routes to; --agent reports each harness instead', defaultFor: 'hooks', flags: ['agent', 'diff', 'dry-run'] },
  { path: 'hooks timing', usage: '[--run]', summary: 'summarise gate timings, skip hits, parallel speedup, and optimization tips', aliases: ['hooks bench'], mcp: { name: 'gate_timing', flags: [] }, flags: ['run'] },
  { path: 'ignore', usage: '[--yes] [--diff]', summary: 'render the one ignore list into every harness ignore file', writes: 'repo', flags: ['diff', 'yes'] },
  // `--only <section>` answers with one section of the report; the set mirrors IMPACT_SECTIONS
  // in src/commands/impact.mjs, which this file cannot import without pulling the command's
  // whole graph into the registry (spec.test.mjs refuses that for index.mjs).
  { path: 'impact', usage: '<file|symbol|file#symbol>... | --changed | --task "<prompt>" [--only <section>] [--max-hops <n>]', summary: 'trace the import closure, tests and related evidence for a change', mcp: { name: 'impact', flags: ['all', 'changed', 'max-hops', 'only', 'retrieval', 'task', 'with-knowledge'] }, flags: ['all', 'changed', 'max-hops', 'only', 'retrieval', 'task', 'with-knowledge'], values: { retrieval: ['v1', 'v2', 'v3', 'v4', 'v5'], only: ['importers', 'tests', 'cochange', 'conceptual', 'governs', 'owners', 'consumers'] } },
  { path: 'index', usage: '[--open] [--search <task>] [--embed] [--retrieval v1|v2|v3|v4|v5]', summary: 'rebuild the index, or ask the open cache for rows and ranks', progress: 'rebuilding the index', flags: ['allow-remote', 'embed', 'limit', 'open', 'rank', 'retrieval', 'search'], values: { retrieval: ['v1', 'v2', 'v3', 'v4', 'v5'] } },
  { path: 'index overlay', usage: '--input <file>', summary: 'a working-tree or staged node labelled by its provenance, never both', mcp: { name: 'index_overlay', flags: [] }, flags: ['input'] },
  // "hooks" used to be in this sentence and `init` never installed one: the promise and the
  // effect disagreed, and a reader who trusted the help believed their commits were gated.
  // Git hooks are a separate, explicit install.
  { path: 'init', usage: '[path]', summary: 'adopt this repository: manifest, region, agents, agent-hooks; git hooks install separately', progress: 'adopting the repository', writes: 'repo', flags: ['yes', 'accept-conflicts', 'backup', 'baselines', 'ci', 'diff', 'follow-source', 'harness', 'agents', 'surfaces'] },
  // The one knowledge writer: it derives a corpus from files the repository already declared,
  // so it takes the scope, not a file list - an undeclared path has no authority to enter it.
  { path: 'knowledge build', usage: '--scope <id> [--yes]', summary: 'build the scoped corpus of declared sections under the ignored local area', progress: 'building the scoped corpus', writes: 'repo', flags: ['yes', 'diff', 'scope'] },
  { path: 'knowledge debt', usage: '(--input <file> | --scope <id>)', summary: 'rank stale and unsupported knowledge by consequence per effort', flags: ['input', 'weights', 'scope'] },
  { path: 'knowledge derivations', usage: '--input <file>', summary: 'which outputs a source, template or skill change puts in question', flags: ['input'] },
  { path: 'knowledge export', usage: '(--input <file> | --scope <id>)', summary: 'a bounded, permission-filtered packet another repository can read offline', mcp: { name: 'knowledge_export', flags: [] }, flags: ['input', 'scope', 'limit', 'page'] },
  { path: 'knowledge impact', usage: '(--input <file> --refs <ids> | --changed [--scope <id>])', summary: 'what a change reaches over typed edges, and where the graph is unknown', flags: ['input', 'limit', 'refs', 'changed', 'scope'] },
  { path: 'knowledge import', usage: '--input <file> [--scope <id>]', summary: 'validate an exported packet as data, and never execute it', mcp: { name: 'knowledge_import', flags: [] }, flags: ['input', 'scope'] },
  { path: 'knowledge rank', usage: '(--input <file> | --scope <id>) --query "<question>"', summary: 'rank evidence units by authority and quality, and report what was excluded', flags: ['input', 'limit', 'query', 'scope', 'where', 'retrieval'] },
  { path: 'knowledge sections', usage: '<file.md>', summary: 'the retrieval units a long document yields, with anchors and byte ranges', flags: ['limit'] },
  { path: 'knowledge why', usage: '<claim-id> (--claims <file> | --scope <id>) [--limit <n>] [--page <n>]', summary: 'what a claim derives from, what depends on it, what applied at a date, and where it conflicts', defaultFor: 'knowledge', mcp: { name: 'knowledge_why', flags: ['as-of', 'known-at', 'limit', 'page'] }, flags: ['as-of', 'claims', 'known-at', 'limit', 'page', 'scope', 'where'] },
  { path: 'lease', usage: '[<paths>] --session', summary: 'claim files for one session, or list the claims', writes: 'repo', flags: ['harness', 'session', 'ttl', 'yes'] },
  { path: 'lessons capture', summary: 'scan the ledger and history for new lesson candidates', progress: 'scanning the ledger and history', flags: ['diff', 'expires', 'paths', 'task'] },
  { path: 'lessons discover', usage: '--input <file>', summary: 'deduplicate discovery candidates and report their authority', mcp: { name: 'lessons_discover', flags: [] }, flags: ['input'] },
  { path: 'lessons list', summary: 'deterministic lesson candidates and the promoted lessons', defaultFor: 'lessons', flags: ['diff', 'expires', 'paths', 'task'] },
  { path: 'lessons review', usage: '<id> --yes', summary: 'promote one lesson candidate into docs/lessons', writes: 'repo', flags: ['diff', 'expires', 'paths', 'task', 'yes'] },
  { path: 'local doctor', usage: '[--allow-remote]', summary: 'the local model endpoints, and whether they answer', defaultFor: 'local', flags: ['allow-remote'] },
  { path: 'map', usage: '[--task "<task>"] [--retrieval v1|v2|v3|v4|v5] [--explain]', summary: 'the files a task is most likely to touch, within a byte budget', flags: ['allow-remote', 'budget', 'embed', 'explain', 'level', 'recall', 'retrieval', 'task'], values: { retrieval: ['v1', 'v2', 'v3', 'v4', 'v5'], level: ['outline', 'names', 'signatures'] } },
  { path: 'mcp', usage: '[--list]', summary: 'serve the read-only MCP surface over stdio', flags: ['list'] },
  { path: 'mcp install', usage: '--harness <id> --yes', summary: 'write the registry servers into the selected harnesses project configs', writes: 'repo', flags: ['harness', 'registry', 'yes'] },
  { path: 'mcp status', usage: '--harness <id>', summary: 'which servers the selected harnesses have configured, entry-level', flags: ['harness', 'registry'] },
  // The default is the read: `pack` alone lints the working directory,
  // the way `skills` alone indexes and `graph` alone lints.
  // No sibling repository vendors a pack, so the group is frozen: it works, it is
  // documented, and it gains no feature until one is adopted somewhere real (ADR-130).
  { path: 'pack lint', usage: '[dir] [--require-measured]', summary: 'lint a rule pack in the working directory', defaultFor: 'pack', stability: 'experimental', flags: ['diff', 'require-measured', 'source'] },
  // The supported way off the frozen path: the pack's own bytes become local profiles,
  // the declaration leaves the manifest, and the directory stays as provenance (ADR-208).
  { path: 'pack migrate', usage: '<name> --yes', summary: 'move a pinned pack onto local profiles byte for byte, keeping the pin auditable', writes: 'repo', stability: 'experimental', flags: ['diff', 'require-measured', 'source', 'yes', 'dry-run'] },
  { path: 'pack new', usage: '<name> --source <spec>', summary: 'scaffold a rule pack', writes: 'repo', stability: 'experimental', flags: ['diff', 'require-measured', 'source', 'yes', 'dry-run'] },
  { path: 'pack publish', usage: '[dir] --yes', summary: 'publish a rule pack', writes: 'registry', stability: 'experimental', flags: ['diff', 'require-measured', 'source', 'yes'] },
  { path: 'plan add', usage: '<doc> <id> "<title>" [--depends <ids>] [--tier <t>] [--lane <l>] [--reviewer <r>] [--wave <w>] [--yes]', summary: 'append a validated slice row and section to a tracked document', writes: 'repo', flags: ['depends', 'tier', 'lane', 'reviewer', 'wave', 'force', 'diff', 'yes', 'dry-run'] },
  { path: 'plan archive', usage: '<id>', summary: 'close a finished plan or review: move it to its archive and rewrite the links to it', writes: 'repo', flags: ['force', 'doc', 'yes', 'dry-run'] },
  { path: 'plan batch', usage: '[--capacity <n>] [--tier <name>] [--wave <name>] [--lane <name>] [--doc <name>] [--strategy <name>] [--allow-busy-lane]', summary: 'select up to N conflict-free ready slices for parallel work', mcp: { name: 'plan_batch', flags: ['capacity', 'tier', 'wave', 'lane', 'doc', 'strategy', 'allow-busy-lane'] }, flags: ['capacity', 'tier', 'wave', 'lane', 'doc', 'strategy', 'allow-busy-lane'], values: { strategy: ['order', 'critical-path', 'unblock', 'tier-first'] } },
  { path: 'plan done', usage: '<id> [<sha>] [--doc <name>] --yes', summary: 'mark one tracker row complete, with its SHA and its evidence', mcp: { name: 'plan_done', flags: [] }, writes: 'repo', flags: ['diff', 'state', 'plan', 'test', 'note', 'verify-sha', 'doc', 'yes', 'dry-run'] },
  { path: 'plan graph', usage: '[--doc <name>] [--format text|mermaid|json] [--include-archived]', summary: 'render the dependency DAG, critical path, waves and cycles', flags: ['doc', 'format', 'include-archived'], values: { format: ['text', 'mermaid', 'json'] } },
  { path: 'plan labels', summary: 'the header each tracker column matched, and the labels this repository configured', flags: [] },
  { path: 'plan lint', usage: '[--doc <name>] [--include-archived] [--strict]', summary: 'check trackers for malformed rows, cycles, unknown deps and drift', mcp: { name: 'plan_lint', flags: ['doc', 'include-archived', 'strict'] }, flags: ['doc', 'include-archived', 'strict'] },
  { path: 'plan list', usage: '[--all | --archived]', summary: 'list available plans, research and reviews, with archives counted unless requested', flags: ['all', 'archived'] },
  { path: 'plan new', usage: '"<title>" [--kind <kind>] [--template <name>] [--lanes <a,b>] [--milestones | --slices] [--yes]', summary: 'scaffold a new plan, review or research document; research defaults to milestones', writes: 'repo', flags: ['kind', 'template', 'lanes', 'milestones', 'slices', 'diff', 'yes', 'dry-run'] },
  { path: 'plan next', usage: '[<id>] [--tier <name>] [--wave <name>] [--lane <name>] [--doc <name>] [--strategy <name>]', summary: "one ready slice's section, or the one named, inside a tier, a wave or a lane", mcp: { name: 'plan_next', flags: ['tier', 'wave', 'lane', 'doc', 'strategy'] }, flags: ['tier', 'wave', 'lane', 'doc', 'strategy', 'include-archived'], values: { strategy: ['order', 'critical-path', 'unblock', 'tier-first'] } },
  { path: 'plan show', usage: '<id> [--doc <name>] [--include-archived]', summary: 'inspect one slice with its dependencies, metrics, worktree and lease', flags: ['doc', 'include-archived'] },
  { path: 'plan status', summary: 'count the tracker rows, the share of the plan done, and its tiers, waves and lanes', defaultFor: 'plan', mcp: { name: 'plan_status', flags: ['active', 'archived', 'doc'] }, flags: ['active', 'archived', 'doc'] },
  { path: 'plugin', usage: '<claude|gemini|cursor|opencode|qoder|pi|vibe>', summary: 'generate a harness package from the same tables the hooks use', aliases: ['harness plugin'], writes: 'repo', flags: ['diff', 'out', 'yes'] },
  { path: 'pr-body', usage: '[--base <ref>]', summary: 'the pull request body: evidence, decisions, gate state and residual risk', mcp: { name: 'pr_body', flags: ['base'] }, flags: ['base'] },
  { path: 'review', usage: '[--local]', summary: 'review the staged diff against repository rules', flags: ['local', 'refresh'] },
  { path: 'rules decisions', summary: 'every known decision, and which layer each came from', writes: 'repo', flags: ['yes', 'all'] },
  { path: 'rules list', usage: '[--root <path>]', summary: 'the rule catalogue, marked with what applies to this repository', defaultFor: 'rules', mcp: { name: 'rules_list', flags: [] }, flags: ['all'] },
  { path: 'rules show', usage: '<id>', summary: 'one rule body', flags: ['all'] },
  { path: 'rules why', usage: '<id|ADR-NNN> [--all]', summary: 'the decision that settled a rule, and whether it is still in force', mcp: { name: 'rules_why', flags: [] }, flags: ['all'] },
  { path: 'skills brief', usage: '--task "<task>"', summary: "the packet's SKILLS section: names, sizes and why, without bodies", aliases: ['skills select'], mcp: { name: 'skills_brief', flags: ['budget', 'paths', 'task'] }, flags: ['all', 'budget', 'paths', 'task'] },
  { path: 'skills compile', usage: '[<name>]', summary: 'compile a skill to the Agent Skills standard', writes: 'repo', flags: ['yes'] },
  { path: 'skills eval', usage: '[corpus]', summary: 'score the skill registry against transcripts', flags: ['all'] },
  { path: 'skills find', usage: '<query>', summary: 'skills that match a query', mcp: { name: 'skills_find', flags: [] }, flags: ['all'] },
  { path: 'skills index', summary: 'rebuild the skill index', defaultFor: 'skills', aliases: ['skills list'], mcp: { name: 'skills_index', flags: [] }, flags: ['all'] },
  { path: 'skills install', usage: '<name> --yes', summary: 'install skills into the workspace', writes: 'repo', flags: ['yes', 'diff', 'from', 'variant', 'dry-run'] },
  { path: 'skills show', usage: '<name>', summary: 'one skill packet', mcp: { name: 'skills_show', flags: [] }, flags: ['all'] },
  { path: 'skills why', usage: '<name>', summary: 'which skill covers a task', mcp: { name: 'skills_why', flags: [] }, flags: ['all', 'task'] },
  { path: 'slice abandon', usage: '<id> [--doc <name>] [--force] --yes', summary: 'remove a slice worktree, delete its branch, and return the row', aliases: ['plan abandon'], writes: 'repo', flags: ['yes', 'dry-run', 'doc', 'force', 'session'] },
  { path: 'slice block', usage: '<id> --reason "<text>" [--doc <name>] [--force] --yes', summary: 'mark a slice blocked with a reason and optionally release its lease', writes: 'repo', flags: ['yes', 'dry-run', 'reason', 'doc', 'force', 'session'] },
  { path: 'slice brief', usage: '<id> [--refresh] [--budget <n>] [--doc <name>]', summary: 'read or rebuild a section-aware slice brief bounded by briefBudget', flags: ['refresh', 'budget', 'doc', 'index'] },
  { path: 'slice finish', usage: '<id> [--doc <name>] [--strategy merge|squash|ff-only|branch] [--review] [--state <name>] [--message <text>] --yes', summary: 'run the gates, commit or land the slice, record it, merge it and remove its worktree', aliases: ['plan finish'], progress: 'running the gates and landing the slice — this can take a while', writes: 'repo', flags: ['yes', 'dry-run', 'doc', 'strategy', 'review', 'state', 'message', 'session', 'test', 'type'], values: { strategy: ['merge', 'squash', 'ff-only', 'branch'] } },
  { path: 'slice gc', usage: '[--dry-run] --yes', summary: 'preview and prune orphaned worktrees, stale admin entries, dangling briefs, and expired leases', writes: 'repo', flags: ['yes', 'dry-run'] },
  { path: 'slice handoff', usage: '<id> [--doc <name>] [--session <id>] [--yes]', summary: 'build or write a secret-free simt.capsule/1 handoff capsule for a slice', writes: 'repo', flags: ['yes', 'dry-run', 'doc', 'session'] },
  { path: 'slice resume', usage: '<id> [--doc <name>] [--session <id>] [--yes]', summary: 'revalidate a slice capsule or worktree state and optionally renew its lease', writes: 'repo', flags: ['yes', 'dry-run', 'doc', 'session'] },
  // Both halves write, so a bare `slice` has no read to default to.
  // `start` is the default because with the id it is missing it fails with a usage error
  // before anything is created - the one default here that cannot mutate.
  { path: 'slice start', usage: '<id> [--doc <name>] [--base <ref>] [--ttl <seconds>] [--reopen] [--force] --yes  |  -- "<text>"', summary: 'give a slice its worktree, branch and brief; -- starts one from a prompt, no row', defaultFor: 'slice', aliases: ['plan start'], writes: 'repo', flags: ['yes', 'dry-run', 'id', 'doc', 'base', 'ttl', 'reopen', 'force', 'budget', 'index', 'session'] },
  { path: 'slice status', usage: '[<id>] [--doc <name>]', summary: 'inspect active slices, worktrees, leases, briefs, and lifecycle anomalies', mcp: { name: 'slice_status', flags: ['doc'] }, flags: ['doc'] },
  { path: 'slice sync', usage: '<id> [--strategy rebase|merge] [--doc <name>] [--yes]', summary: 'rebase or merge main into a slice worktree, aborting cleanly on conflict', progress: 'reconciling the worktree with main', writes: 'repo', flags: ['yes', 'dry-run', 'doc', 'strategy'], values: { strategy: ['rebase', 'merge'] } },
  { path: 'slice verify', usage: '<id> [--doc <name>]', summary: 'check slice acceptance items against command specs, diffs, and ledger evidence', progress: 'checking acceptance evidence', flags: ['doc'] },
  { path: 'status', usage: '[--line]', summary: 'the repository snapshot, or one line of the last check', flags: ['line'] },
  { path: 'studio', usage: '[--port <n>] [--no-open]', summary: 'serve the local dashboard over a loopback socket, guarded by a one-time token', flags: ['port', 'open'] },
  // `--check` is the spelling bare `sync` replaced: the command already reports before it
  // writes, so the flag asked a question the default answer answers. It keeps working and
  // says what replaced it, rather than disappearing from under a script.
  { path: 'sync', usage: '--yes', summary: 're-render the generated regions from the rule content, and the decision index from the records', writes: 'repo', deprecated: { check: 'sync' }, flags: ['yes', 'baselines', 'check', 'diff', 'dry-run', 'surfaces', 'explain'] },
  { path: 'tests', usage: '<path> [--cochange]  |  --run [--changed] [--precise]', summary: 'the stored test edges that exercise a file; --run asks the gate instead', progress: 'running focused tests — this can take a while', flags: ['changed', 'cochange', 'conservative', 'precise', 'run', 'strict'] },
  { path: 'tokens', usage: '[--repos] [--session]', summary: 'count tokens per instruction file and per skill', aliases: ['harness cost'], flags: ['repos', 'session'] },
  { path: 'undo', usage: '--yes', summary: 'restore the last journaled set of writes, if untouched', writes: 'repo', flags: ['yes', 'diff', 'dry-run'] },
  { path: 'verify contracts', usage: '--input <file>', summary: 'evaluate obligations against observations, with the result states kept apart', mcp: { name: 'verify_contracts', flags: [] }, flags: ['input'] },
  { path: 'verify documents', usage: '--input <file>', summary: 'check a generated document against its template, sections and source scope', mcp: { name: 'verify_documents', flags: [] }, flags: ['input'] },
  { path: 'verify plan', usage: '--input <file>', summary: 'the next observation worth making, and the point at which there is not one', mcp: { name: 'verify_plan', flags: [] }, flags: ['input'] },
  { path: 'verify procedures', usage: '--input <file>', summary: 'check procedures for missing imports, calls and impossible prerequisites', mcp: { name: 'verify_procedures', flags: [] }, flags: ['input'] },
  { path: 'verify run', usage: '--changed --scope <id> [--yes]', summary: 'run selected local validators and record scoped evidence', progress: 'running local validators — this can take a while', writes: 'repo', flags: ['changed', 'scope', 'yes', 'dry-run'] },
  { path: 'verify select', usage: '(--input <file> | (--changed | --staged) --scope <id>)', summary: 'the narrowest checks that prove a change, and whether a Git hook may run them', mcp: { name: 'verify_select', flags: [] }, flags: ['input', 'changed', 'staged', 'scope'] },
  { path: 'verify status', usage: '(--input <file> | --changed --scope <id> [--input <attestations>])', summary: 'closure over recorded obligations, and what is unresolved', defaultFor: 'verify', mcp: { name: 'verify_status', flags: [] }, flags: ['input', 'changed', 'scope'] },
  { path: 'watch start', usage: '[--daemon]', summary: 'watch repository edits and pre-warm index, checks, and focused gates', defaultFor: 'watch', flags: ['daemon'] },
  { path: 'watch status', summary: 'report background watcher state, PID, and cached diagnostics', mcp: { name: 'watch_status', flags: [] }, flags: [] },
  { path: 'watch stop', summary: 'stop a running background watcher daemon', flags: [] },
  { path: 'why', usage: '[<subject>...] | --changed', summary: 'what governs paths, symbols, rules, decisions, skills or finding codes', flags: ['changed', 'retrieval'], values: { retrieval: ['v1', 'v2', 'v3', 'v4', 'v5'] } },
  { path: 'work graduate', usage: '(--input <file> | --scope <id>)', summary: 'whether repeated traces can be proposed as a procedure, and what still blocks it', flags: ['input', 'scope'] },
  { path: 'work handoff', usage: '(--input <file> | --scope <id> --task <id>)', summary: 'build a resume capsule from ids and provenance, never from a transcript', flags: ['input', 'scope', 'task', 'session'] },
  { path: 'work inspect', summary: "what this repository's work consists of, and which validations are actually available", mcp: { name: 'work_inspect', flags: [] }, flags: [] },
  { path: 'work packet', usage: '--input <file>', summary: 'the proof-bearing task packet, inside its byte budget or explicitly incomplete', mcp: { name: 'work_packet', flags: [] }, flags: ['input'] },
  { path: 'work resume', usage: '--input <file> [--scope <id>]', summary: 'revalidate permission, target, dependencies, authorization and lease before reuse', flags: ['input', 'scope', 'session'] },
  { path: 'work schedule', usage: '(--input <file> | --scope <id> [--public])', summary: 'which ready tasks can run together under capacity and resource constraints', flags: ['input', 'scope', 'public'] },
  // The write `work inspect` proposes: one scope, named explicitly, previewed before it
  // lands. It refuses an id or path it did not write, so a re-run is a no-op rather than a
  // second opinion about the same declaration.
  { path: 'work setup', usage: '--scope <id> --path <dir> [--kind <kind>] [--validator "<command>"]', summary: 'declare one work scope in the manifest, previewed before it writes', writes: 'repo', flags: ['yes', 'diff', 'scope', 'path', 'kind', 'validator'] },
  { path: 'workspace compare', summary: 'the adoption and drift matrix across every sibling repository', aliases: ['compare'], mcp: { name: 'compare', flags: [] }, progress: 'comparing sibling repositories', flags: ['learn', 'concurrency'] },
  { path: 'workspace install', usage: '--yes', summary: 'carry those rules once per reader, at user level', aliases: ['shared install'], writes: 'repo', flags: ['yes', 'diff'] },
  // ADR-084. One path for what used to be `shared plan` and `shared install`: they
  // differed only by `--yes`, and the read - "what would this do, and where" - is the
  // form that runs without it.
  { path: 'workspace share', summary: 'what repeated rules in a workspace cost to carry, and where they would go', defaultFor: 'workspace', aliases: ['shared plan'], writes: 'repo', flags: ['yes', 'diff'] },
  { path: 'workspace upgrade', usage: '--yes', summary: 'replace this installation with the pinned release', aliases: ['upgrade'], progress: 'replacing the installation with the pinned release', writes: 'repo', flags: ['yes', 'all', 'diff', 'workspace', 'dry-run'] },
];


/**
 * Which tier a command belongs to, decided by its group: the commands a reader reaches
 * for while working are core and appear in `--help`; the rest are advanced and appear
 * under `help --all`. A tier is a presentation fact, not a permission, so a command
 * cannot be missing from both pages - `test/help.test.mjs` checks that every path is on
 * one of them.
 */
const CORE_GROUPS = new Set(['brief', 'check', 'gate', 'graph', 'hooks', 'impact', 'init', 'map', 'plan', 'rules', 'skills', 'slice', 'status', 'sync', 'tests', 'why']);

/**
 * A command whose group is core and whose own work is not: the two that need a corpus, a
 * registry build or a model call to answer at all. They stay reachable and leave the core
 * page, because a tier is where a command is listed, not whether it exists.
 */
const ADVANCED_PATHS = new Set(['skills compile', 'skills eval']);

/** The tier a path is listed under: `core` or `advanced`. */
export function tierOf(path) {
  if (ADVANCED_PATHS.has(path)) return 'advanced';
  return CORE_GROUPS.has(path.split(' ')[0]) ? 'core' : 'advanced';
}

/**
 * The tools that answer a question no command asks.
 *
 * `federation_query` reads the federation config and consults a sibling repository
 * directly (src/federation/query.mjs). There is no CLI verb for it, so giving it a spec
 * row would advertise a command this binary cannot dispatch; leaving it undeclared is
 * how a tool list and a command list drift apart. It is listed here with the reason
 * instead, and test/mcp-spec.test.mjs accepts a tool without a row only when this table
 * says why.
 */
export const MCP_ONLY = [
  { tool: 'federation_query', why: 'a transport-only read: no command in this binary asks a sibling repository a question' },
  { tool: 'gate_diagnostics', why: 'reads cached .simt/local/diagnostics.json from the background watcher without starting a watch loop' },
];

/** The dispatchable paths, sorted - the answer to "what can this binary do". */
export const SPEC_PATHS = SPEC.map((row) => row.path).sort();

/** group -> the subcommand its bare form resolves to. */
export const GROUP_DEFAULTS = new Map(SPEC.filter((row) => row.defaultFor !== undefined).map((row) => [row.defaultFor, row.path.split(' ')[1]]));

/**
 * The spellings this binary answers that are not paths.
 *
 * A rename costs every script and every habit a reader already has, so a new name
 * arrives as an alias instead of a replacement: the path stays the dispatch key, help
 * lists the path, and the alias resolves before the registry is consulted. An alias is
 * deliberately absent from help and from the generated docs — the point of a second
 * spelling is that the reader who already knows it can type it, not that a new reader
 * has to choose between two names for one command.
 */
export const ALIASES = new Map(
  SPEC.flatMap((row) => (row.aliases ?? []).map((alias) => [alias, row.path])),
);
