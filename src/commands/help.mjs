import { emit, emitJson, fail, jsonFailMode } from '../output/index.mjs';
import { SPEC, SPEC_PATHS, tierOf } from './spec.mjs';
import { domainOf, groupedCommands } from '../docs/capabilities.mjs';
import { parse, rawJsonFlag } from '../argv.mjs';
import { CLI, MANIFEST_FILE, STATE_DIR } from '../name.mjs';
import { SESSION_ENV } from '../agenthooks/policy.mjs';
import { DEFAULT_DIRECTORIES, DEFAULT_TEMPLATE } from '../plan/template.mjs';
import { commandRoot } from '../repo-root.mjs';
import { readManifest } from '../projection/manifest.mjs';
import { assertVersionPin } from '../package-version.mjs';

/**
 * Each command's entry on `help --all`, keyed by its spec path and kept sorted by it.
 * The page prints them grouped by capability domain, the grouping `help --json` and the
 * command reference already use. They were one string in the order commands happened to
 * land, so `knowledge rank` sat between `action status` and `knowledge impact`, and
 * nothing tied an entry to the command it described. A spec row with no entry here still
 * gets a line, built from its usage and summary; a key that names no spec row fails the
 * spec tests.
 */
export const ENTRIES = {
  'action review': `${CLI} action review --input  a reviewable bundle of contract, delta, target, authorization and postconditions`,
  'action status': `${CLI} action status --journal  where an operation stands from its journal,
                           and what the state permits next`,
  'adapter check': `${CLI} adapter check --input  validate adapter descriptors as data, and separate observe-only from execute`,
  'agent-hook': `${CLI} agent-hook <event>      the entry point a harness calls: pre-tool-use decides,
                            prompt-submit delivers the packet as prompt context
                           (reads one JSON payload on stdin and answers in that
                            harness's dialect; exit 2 blocks; needs --harness)`,
  'agent-hooks explain': `${CLI} agent-hooks explain     what one harness payload is judged to be, and how the
                            boundary would judge it (--payload <file> or stdin; the
                            same adapter and policy table the hook calls)`,
  'agent-hooks install': `${CLI} agent-hooks install     write this repo's policies into the harnesses that
                            read a hooks file (--harness <id> writes one, not all)
                           (dry-run unless --yes; merges into the file, keeps every
                            key it does not own; Codex needs the hook trusted)`,
  'agent-hooks status': `${CLI} agent-hooks status      what each harness will run, and what is not trusted yet`,
  'agents install': `${CLI} agents install          write the Simt-Agent into the harnesses that read an
                            agents file (--harness <id> writes one, not all; dry-run
                            unless --yes; markdown with a frontmatter the harness
                            documents, TOML for Codex)`,
  'agents status': `${CLI} agents status           what each harness carries, and what is not installed yet`,
  'bench ablate': `${CLI} bench ablate [--yes | --input <file>]   rule ablation or offline retrieval observation replay
                            (dry-run unless --yes; 10-task canary with escalation,
                            value-per-KB ranking and deletion candidates)`,
  'bench calibrate': `${CLI} bench calibrate --input  a judge against expert labels, and the autonomy it
                           does or does not justify`,
  'bench compat': `${CLI} bench compat --input  compare two baselines, or audit the predecessor document`,
  'bench corpus': `${CLI} bench corpus --input  the stratified canary corpus, with gold, noop and wrong graded apart`,
  'bench critic': `${CLI} bench critic          precision and recall of the local critic over a labelled
                            set of historical diffs (.simt/local/critic-labels.jsonl;
                            overrides --labels; labels are human-written verdicts
                            under ADR-008; the critic is advisory until precision
                            reaches 0.8 on 30 labelled diffs)`,
  'bench export': `${CLI} bench export <file> [--yes]
                            sealed export of the mined corpus: every task
                            descriptor and both hidden patches in one signed
                            JSON file, for import on another machine
                            (dry-run unless --yes; --root selects the repository)`,
  'bench import': `${CLI} bench import <file> [--yes]
                            import a sealed corpus: verify the seal, then write
                            the task descriptors and hidden patches into the
                            repository's vault (dry-run unless --yes; --root
                            selects the repository)`,
  'bench mine': `${CLI} bench mine [--yes]     mine verified benchmark tasks from git history
                            (dry-run unless --yes; validates RED and GOLD twice in
                            a temp worktree and stores test patches in the vault)`,
  'bench probes': `${CLI} bench probes [--yes]    12 synthetic rule-compliance probes with deterministic graders
                            (dry-run unless --yes; grades git state, transcript and ledger,
                            and reports compliance per arm)`,
  'bench replay': `${CLI} bench replay --input  counterfactual replay of a sanitized trace`,
  'bench report': `${CLI} bench report           statistical report across benchmark arms (R, Q, C, CPI, cache)
                            (read-only; paired bootstrap 95% CIs; --compare <a> <b>
                            prints deltas with McNemar and Wilcoxon p-values)`,
  'bench run': `${CLI} bench run [--yes]      run benchmark tasks across arms in isolated one-commit exports
                            (dry-run unless --yes; grades against vault test patches
                            and declared gates; --regrade <run> verifies stored runs)`,
  'bench world': `${CLI} bench world --input  run the seeded world model and ask the oracle what the effects should be`,
  brief: `${CLI} brief "<task>"         one packet for a task: the kind, the commands, the
                           likely files, the tests and the decisions that govern
                           them, inside --budget bytes (default 2048; 0 is
                           unlimited). Says how many items it cut; --explain
                           says why each was kept or dropped`,
  check: `${CLI} check                  the gate: projection drift, manifest validity, policy`,
  completions: `${CLI} completions <shell>    print a bash, zsh or fish completion script
                           (generated from the command registry, so every command
                           completes; deterministic bytes; stdout only - redirect
                           or source it)`,
  'conf lint': `${CLI} conf lint             validate decision and plans configuration and source containment`,
  'conf set': `${CLI} conf set <key> <value>  set one decision or plans setting; previewed, --yes writes
                           (structured values are JSON; --diff prints the manifest diff)`,
  'conf show': `${CLI} conf show [key]       show a typed setting, its origin and resolved decision sources`,
  'conf unset': `${CLI} conf unset <key>      remove one decision or plans setting; previewed, --yes writes`,
  'decide lint': `${CLI} decide lint             check every record for the structure a supersession needs
                           (the same question as --check, which is its alias)`,
  'decide new': `${CLI} decide new [<title>]    scaffold an ADR with the next free number, a Status: line,
                           a rulings skeleton, and structured simt-affects +
                           simt-supersedes frontmatter (dry-run unless --yes;
                           --check lints ADRs for prose-only partial supersessions)`,
  distill: `${CLI} distill <skill|doc>     a budgeted proposal summary of a skill body or doc,
                           every claim citing the source line range it rests on
                           (writes .simt/local/distilled/<digest>.md; a proposal a
                           human merges - never projected or committed;
                           deterministic outline by default; --local proposes
                           from the configured chat model instead; the cache is
                           keyed by source digest and budget, --refresh regenerates)`,
  doctor: `${CLI} doctor [--fix]        classify a repo and check config health (with --fix:
                           apply the remedies flagged safe and list the rest;
                           dry-run unless --yes)`,
  evidence: `${CLI} evidence                the runs recorded against the tree on disk`,
  'evidence check': `${CLI} evidence check <file>   a commit message that claims a run this tree does not
                           have: a warning, or a block when gates.evidence is "block"`,
  'evidence validate': `${CLI} evidence validate --input  validate ledger evidence and the chain of custody behind it`,
  explain: `${CLI} explain <CODE>        what a check finding means: the decision behind it, how
                           to fix it, and a concrete trigger (DRIFT, UNMANAGED,
                           PACK-DIGEST-MISMATCH, ...; case-insensitive)`,
  'finetune env': `${CLI} finetune env [--python <path>] [--requirements <path>] [--yes]
                            provision a repo-local Python trainer environment
                            from the pins @simt-dev/embed ships (dry-run unless
                            --yes; the environment lands in .simt/local/finetune-env,
                            gitignored, and a pin that fails to install is reported
                            by name - never papered over with a different pin)`,
  'finetune evaluate': `${CLI} finetune evaluate [--model <name>] [--baseline <name>] [--dataset <dir>] [--limit <n>] [--out <file>] [--yes]
                            measure the fine-tuned model against the bundled
                            baseline on the export's holdout, and report the recall
                            delta with its paired bootstrap interval against the
                            ADR-224 bar (report-only: a below-bar delta is a
                            finding, never a change to the shipped default; the
                            receipt records the cutoff and the leakage counts)`,
  'finetune export': `${CLI} finetune export [--cutoff <sha|date>] [--out <dir>] [--limit <n>] [--yes]
                            mine commit-to-file pairs from git history into a
                            leak-free temporal-holdout fine-tune dataset
                            (dry-run unless --yes; train is the past at the
                            cutoff, eval the future, and the leakage report
                            proves no pair crosses - the frozen bench panel is
                            partitioned leaked/clean by the same cutoff)`,
  'finetune import': `${CLI} finetune import [--name <model>] [--from <dir>] [--yes]
                            validate a trained bundle through its declaration and
                            the runtime, then land it in this repository's own model
                            store and declare it in simt.json (dry-run unless --yes;
                            --name is required, may not shadow a bundled model, and
                            is immutable once declared - different bytes under a
                            declared name are refused, so a clone can re-import the
                            digest the declaration records)`,
  'finetune train': `${CLI} finetune train [--dataset <dir>] [--out <dir>] [--python <path>] [--trainer <path>] [--yes]
                            drive the external trainer over the exported dataset
                            and validate the ONNX + INT8 bundle it produces
                            (dry-run unless --yes; the trainer ships with
                            @simt-dev/embed, invoked never imported -
                            ADR-296, ADR-297)`,
  gate: `${CLI} gate [path...]        the tests a change reaches, and only those
                           (--changed reads the diff instead of the paths)`,
  'graph lint': `${CLI} graph lint [<registry>]  check the skill registry against the skills on disk
                           (byte counts, dangling edges, unresolvable variants;
                           a source whose repository is not in the workspace is
                           reported as not measured, and --strict fails on it;
                           it reads the skill files and the registry, not source code)`,
  'harness detect': `${CLI} harness detect         which harnesses this repo (and, with --user, you)
                           are set up for, and which have a rule channel here
                           (presence only: a directory or an MCP config file
                           found is not a claim about what its owner reads;
                           exits 0 whatever it finds)`,
  'harness loaders': `${CLI} harness loaders        what each reader loads at session start, in bytes,
                            and what its size cap drops
                            (--table prints the vendor facts without measuring;
                            --reader <id> narrows it; every claim cites its source)`,
  'hooks install': `${CLI} hooks install [--yes]   install the shared dispatcher; report what it would run
                           (dry-run unless --yes; refuses to take over routing git
                            already uses, and --yes is that consent)`,
  'hooks run': `${CLI} hooks run <event>       run one event's gates now, as git would
                           (pre-commit, pre-push), or a slice or plan lifecycle event
                           (pre-slice-start, post-plan-archive, ...) rebuilt from
                           --slice <id> or --plan <document>`,
  'hooks status': `${CLI} hooks status            what each git event routes to, and whether it is wired`,
  'hooks timing': `${CLI} hooks timing [--run]    summarise gate timings, skip hits, parallel speedup, and tips`,
  ignore: `${CLI} ignore [--yes]         render the one .simtignore list into .cursorignore,
                           .aiderignore, .geminiignore and Claude's
                           permissions.deny Read(...) entries (dry-run unless
                           --yes; --diff prints the plan as unified diffs; the
                           Claude settings file is merged, never replaced)`,
  impact: `${CLI} impact <file|symbol|file#symbol>... [--retrieval v1|v2|v3]
                           who a change reaches: importers, tests, governance and consumers
                           (--changed uses Git hunks, --task resolves names in a prompt,
                           and --all also shows conceptual matches when dependents exist)`,
  index: `${CLI} index                   rebuild the local file index from git blob hashes`,
  'index overlay': `${CLI} index overlay --input  a working-tree or staged node labelled by its provenance, never both`,
  init: `${CLI} init [path]            adopt or scaffold a repo into the ecosystem
                           (dry-run unless --yes; conflicts block without
                           --accept-conflicts; in place unless --backup;
                           never commits or pushes)`,
  'knowledge build': `${CLI} knowledge build --scope <id>  the sections of one declared scope, built
                           incrementally; previewed, --yes writes under .simt/local`,
  'knowledge debt': `${CLI} knowledge debt --input  stale and unsupported knowledge, ranked by
                           consequence per effort`,
  'knowledge derivations': `${CLI} knowledge derivations --input  which outputs a source or template change
                           puts in question`,
  'knowledge export': `${CLI} knowledge export --input  a bounded, permission-filtered packet for
                           another repository to read offline`,
  'knowledge impact': `${CLI} knowledge impact --input  what a change reaches over typed edges, and where
                           the graph is unknown (--refs <id,...>)`,
  'knowledge import': `${CLI} knowledge import --input  validate such a packet as data; it executes nothing`,
  'knowledge rank': `${CLI} knowledge rank       ranked evidence units, and what was excluded or unplaced
                           (reads --input <file>, or --scope <id>, with --query "<question>")`,
  'knowledge sections': `${CLI} knowledge sections <file.md>  the units a long document yields, with anchors`,
  'knowledge why': `${CLI} knowledge why <id>     what a claim derives from, what depends on it,
                           and where another claim contradicts it
                           (reads --claims <file>, or --scope <id> for the built corpus)`,
  lease: `${CLI} lease [<paths>...]    claim files for one session and a TTL, or list the
                           claims (dry-run unless --yes; the session is --session
                           <id> or ${SESSION_ENV}; a pre-edit hook refuses an edit
                           to a path another session holds — ADR-101;
                           release and renew end and extend your own claims)`,
  'lessons capture': `${CLI} lessons capture         scan the ledger and git history for new candidates (the write half of list)`,
  'lessons discover': `${CLI} lessons discover --input  deduplicate discovery candidates and report their authority`,
  'lessons list': `${CLI} lessons list            deterministic lesson candidates in .simt/local/lessons.jsonl
                           and promoted lessons in docs/lessons/*.md (reads nothing else)`,
  'lessons review': `${CLI} lessons review [<id>]   promote a lesson candidate to docs/lessons/NNNN-<slug>.md
                           (dry-run unless --yes; writes the lesson frontmatter)`,
  'local doctor': `${CLI} local doctor            probe configured local model endpoints (chat and embed)
                           (reads local in ${MANIFEST_FILE}; opens no socket when
                           unset; refuses non-loopback URLs without --allow-remote)`,
  map: `${CLI} map [--task "<text>"] [--level outline|names|signatures]
                           the files this task is most likely to touch, within
                           --budget bytes (default 2048; 0 is unlimited). outline
                           is paths, names adds exports, signatures adds the line.
                           --recall reports gold-file recall@10 on mined tasks`,
  mcp: `${CLI} mcp                    the read-only surface as MCP tools over stdio
                           (--list prints it without reading stdin; init, sync,
                           upgrade and the installers stay CLI-only by design)`,
  'mcp install': `${CLI} mcp install            write the registry servers into the selected harnesses'
                           project configs (preview without --yes; a config that
                           cannot be parsed is refused, and no other harness is
                           written; user-scope files are never touched)`,
  'mcp status': `${CLI} mcp status             which servers the selected harnesses have configured,
                           entry-level; a config file is read, an acceptance is
                           never claimed (--harness narrows the scope)`,
  'pack lint': `${CLI} pack lint [dir]        validate a pack: identity, source, rules, and the
                           bench summary (--require-measured rejects a pack with
                           no measured ΔR; a pack vendored under .simt/packs/ is
                           also checked against the manifest's pin)`,
  'pack migrate': `${CLI} pack migrate <name> [--yes]
                           move a pinned pack onto local profiles, byte for byte;
                           the pack directory stays as the provenance record
                           (dry-run unless --yes; refuses a drifted pin)`,
  'pack new': `${CLI} pack new <name> --source <spec>
                           scaffold a versioned pack: pack.json, an unmeasured
                           bench.json, and one stack rule (dry-run unless --yes;
                           refuses a directory that already exists)`,
  'pack publish': `${CLI} pack publish [dir] [--yes]
                           publish an npm-sourced pack to the registry
                           (dry-run unless --yes; skips a version already live;
                           a git-sourced pack names the tag-and-push instead)`,
  'plan add': `${CLI} plan add <doc> <id> "<title>"
                           append a validated slice row and section to a tracked document`,
  'plan archive': `${CLI} plan archive <id>       close a finished plan or review and move it to its
                           archive directory: archive/ unless plans.archiveDirectory
                           names another, and rewrite the links and paths that
                           named it (dry-run lists every change; refuses an
                           unfinished document without --force)`,
  'plan batch': `${CLI} plan batch             select up to N conflict-free ready slices for parallel work`,
  'plan done': `${CLI} plan done <id> [<sha>]  mark one row; dry-run unless --yes`,
  'plan graph': `${CLI} plan graph             render the dependency DAG, critical path, waves and cycles`,
  'plan labels': `${CLI} plan labels             which header each tracker column matched, and
                           the ones it could not place`,
  'plan lint': `${CLI} plan lint              check trackers for malformed rows, cycles, unknown deps and drift`,
  'plan list': `${CLI} plan list [--all|--archived]
                           list available plans, research and reviews; archives
                           are counted by default, named with --all or --archived`,
  'plan new': `${CLI} plan new "<title>"      scaffold a new plan, review or research document;
                           research names milestones (--slices keeps slices)`,
  'plan next': `${CLI} plan next [<id>]        one ready slice's section, or the one named; ~1 KB`,
  'plan show': `${CLI} plan show <id>         inspect one slice with dependencies, metrics, worktree and lease`,
  'plan status': `${CLI} plan status             count rows and the share done
                           (${MANIFEST_FILE} key plans when set, otherwise
                           the ${DEFAULT_TEMPLATE} template:
                           ${DEFAULT_DIRECTORIES.join(' and ')})`,
  plugin: `${CLI} plugin <claude|gemini|cursor|opencode|qoder|pi|vibe>  generate a harness package from the same tables
                           (dry-run unless --yes; writes a self-contained runtime, the
                           hooks and MCP registration, and for cursor the kernel rules;
                           the skill registry is workspace data and is not shipped)`,
  'pr-body': `${CLI} pr-body [--base <ref>]  a pull request body: the evidence block for this tree,
                           the decision records the diff touches, the gate
                           state from the last check, and the residual risk
                           in ADR-008 vocabulary (read-only; the exit code
                           never carries the verdict)`,
  review: `${CLI} review [--local]        an ADR-008 verdict skeleton for the staged diff,
                           the brief listing everything that governs it
                           (deterministic without --local: the brief and its
                           governing ids only; --local proposes from the
                           configured chat model and writes
                           .simt/local/reviews/<digest>.md — a proposal a human
                           reads, verified against the verdict vocabulary and
                           the brief's ids; advisory always, never a gate)`,
  'rules decisions': `${CLI} rules decisions       every known decision, shipped and repo, and which layer each came from`,
  'rules list': `${CLI} rules list             the rule catalogue (--root marks what applies to a repo)`,
  'rules show': `${CLI} rules show <id>        one rule body`,
  'rules why': `${CLI} rules why <id|ADR-NNN> the decision that settled it, and whether it is still in force
                           (--all prints every ruling, not the first two)`,
  'skills brief': `${CLI} skills brief --task    the packet's SKILLS section (brief --only skills)`,
  'skills compile': `${CLI} skills compile [<name>] compile a skill to Agent Skills standard, flag bodies
                           over 5000 tokens with a split plan, and report per-skill
                           trigger recall and precision from bench transcripts`,
  'skills eval': `${CLI} skills eval [corpus]   measure the resolver against a gold corpus
                           (reports precision and recall; exits non-zero on
                            regression; without an argument, the corpus in this
                            checkout)`,
  'skills find': `${CLI} skills find <query>    search across capability and keyword`,
  'skills index': `${CLI} skills index           tier-0 catalog: every skill, one line each`,
  'skills install': `${CLI} skills install <name>  pin a skill into the repo as a local override
                           (dry-run unless --yes; a multi-variant skill needs
                           --variant or --from rather than a guess)`,
  'skills show': `${CLI} skills show <name>     tier-2 body (respects --max-bytes)`,
  'skills why': `${CLI} skills why <name>      the signal chain that selected it`,
  'slice abandon': `${CLI} slice abandon <id>   remove the worktree, delete the branch, and return
                           the row to ready (dry-run unless --yes; refuses from
                           inside the worktree or when unmerged work exists without --force)`,
  'slice block': `${CLI} slice block <id> --reason "<text>"
                           transition a slice to Blocked with a reason (dry-run unless --yes)`,
  'slice brief': `${CLI} slice brief <id>    read or --refresh the section-aware brief for a slice`,
  'slice finish': `${CLI} slice finish <id>    run the pre-commit gates, commit what is staged with a
                           Conventional subject from the row's title, then record
                           the SHA and the --test command on the row (dry-run
                           unless --yes; --type picks the type, default feat;
                           refuses unless HEAD is the slice branch; gates the
                           ledger already proves for this tree are not re-run)`,
  'slice gc': `${CLI} slice gc            preview and prune orphaned clean worktrees, stale admin entries,
                           completed prompt records, dangling briefs, and expired leases`,
  'slice handoff': `${CLI} slice handoff <id>  build or write a secret-free simt.capsule/1 handoff capsule`,
  'slice resume': `${CLI} slice resume <id>   revalidate capsule, drift, stale ledger evidence, and lease`,
  'slice start': `${CLI} slice start <id>     give a slice its own worktree and branch, preload the
                           brief, and mark the row started (dry-run unless
                           --yes; the worktree is ${STATE_DIR}/local/worktrees/<id>
                           on branch slice/<id>, the brief ${STATE_DIR}/local/briefs/<id>.md
                           beside it; --session <id> leases the slice)`,
  'slice status': `${CLI} slice status [<id>]  inspect active slices, worktrees, leases, briefs, and anomalies`,
  'slice sync': `${CLI} slice sync <id>     rebase or merge main into the slice worktree (aborts on conflict)`,
  'slice verify': `${CLI} slice verify <id>   verify slice acceptance items against command spec and ledger`,
  status: `${CLI} status --line         one line from the last check, for prompts and tmux
                           (as of the last check; STALE after new commits)`,
  studio: `${CLI} studio                  the local dashboard: one loopback socket serving this
                           repository's own doors (--port <n> names the port, 0 an
                           ephemeral one; --no-open prints the one-time URL without
                           launching a browser; reads only, nothing is written;
                           Ctrl-C closes the socket)`,
  sync: `${CLI} sync [--yes]           regenerate the projection (idempotent)
                           (prints the plan and exits 1 on drift without --yes,
                           so it also works as a check)`,
  tests: `${CLI} tests <path>          the tests that exercise a file: an import, the conventional
                           source beside the test, or a coverage record that
                           names both (--cochange adds files that only share
                           commits, and only those). --run asks the gate's
                           question instead: the tests a change reaches, which
                           --changed reads from the diff`,
  tokens: `${CLI} tokens [--repos]       what a reader loads at session start, in bytes
                           (read-only; exits 0 whatever it finds, because a
                           measurement is not a verdict; --repos measures every
                           repository under the root and what repeats an earlier)`,
  undo: `${CLI} undo                  restore the last journaled set of writes, but only
                           when every file in it is untouched since (dry-run
                           unless --yes; a touched file refuses the whole undo
                           and nothing is restored)`,
  'verify contracts': `${CLI} verify contracts --input  evaluate obligations against observations, with the result states kept apart`,
  'verify documents': `${CLI} verify documents --input  check a generated document against its template, sections and source scope`,
  'verify plan': `${CLI} verify plan --input    the next observation worth making, from the
                           obligations still unmet`,
  'verify procedures': `${CLI} verify procedures --input  check procedures for missing imports, calls and impossible prerequisites`,
  'verify run': `${CLI} verify run --changed --scope <id>  preview local checks or run them with --yes`,
  'verify select': `${CLI} verify select --input  the narrowest checks that prove a change, and
                           whether a Git hook may run them`,
  'verify status': `${CLI} verify status --input  closure over recorded obligations, and what is
                           unresolved and why`,
  'watch start': `${CLI} watch start [--daemon]  watch repository edits and pre-warm the live index,
                           check cache, diagnostics, and focused gate ledger
                           (--daemon runs detached in the background)`,
  'watch status': `${CLI} watch status            report background watcher PID and cached diagnostics`,
  'watch stop': `${CLI} watch stop              stop a running background watcher daemon`,
  why: `${CLI} why <subject>...     what governs paths, directories and symbols, with witness paths
                           (--changed selects paths from the Git diff).
                           A subject is also ADR-NNN, rule:<id>,
                           skill:<name> or a finding code, and each answers
                           through the command that owned that question. With no
                           subject, the Affects tokens this tree cannot resolve
                           (UNRESOLVED-AFFECTS)`,
  'work graduate': `${CLI} work graduate --input  whether repeated traces can be proposed as a procedure`,
  'work handoff': `${CLI} work handoff --input  a resume capsule built from ids and provenance`,
  'work inspect': `${CLI} work inspect           what this repo's work is: artifacts, activities,
                           and which validations are declared vs available`,
  'work packet': `${CLI} work packet --input  the proof-bearing task packet, inside its byte budget or explicitly incomplete`,
  'work resume': `${CLI} work resume --input  revalidate a capsule before a new session reuses it`,
  'work schedule': `${CLI} work schedule --input  which ready tasks may run together, which serialize`,
  'work setup': `${CLI} work setup --scope <id> --path <dir>  declare one work scope in the manifest
                           (--kind <kind>, --validator "<command>"); previewed, --yes writes`,
  'workspace compare': `${CLI} workspace compare      org-wide matrix across every sibling repo
                           (read-only; exits non-zero on defects, not on
                           repos that have not adopted yet;
                           --concurrency <n> caps the rows built at once)`,
  'workspace install': `${CLI} workspace install [--yes] carry those rules once per reader, at user level,
                           and declare the delta in each repo's manifest (dry-run unless
                           --yes; copies land in files the vendors' own docs name, and a reader
                           with no such file gets the block printed to paste; ${CLI} doctor
                           reports a copy that is missing or stale)`,
  'workspace share': `${CLI} workspace share        what a workspace's repeated rules cost to carry;
                           once: the shared set, its bytes, and every path that would be written
                           (read-only; touches nothing, not even your home directory)`,
  'workspace upgrade': `${CLI} workspace upgrade      move every consumer to this simt-dev SHA, as one set
                           (dry-run unless --yes; moves a pin only - it never
                           adopts or repairs a repo; never commits or pushes)`,
};

/** A caveat about a whole group, printed after the group's last entry. */
const NOTES = {
  finetune: `finetune is experimental: export prepares and proves the split, env provisions the
                            repo-local trainer environment from the pins the package
                            ships (ADR-012, ADR-296), train drives the external
                            trainer, import lands the validated bundle in this
                            repository's store and declares it by name, evaluate
                            reports the holdout delta as a finding, and no GPU time
                            is spent on a split the leakage report has not cleared
                            (ADR-224)`,
  pack: `pack is experimental: frozen, no repository vendors one, and removal is a later
                           plan's decision (ADR-130); \`pack migrate\` is the exit`,
};

const FLAGS = `--public               work schedule: withhold private tracker identifiers and paths
--staged               verify select: read the index without working-tree edits
--json                 structured output (compact; one document, one line)
--pretty                indent --json for a human
--max-bytes <n>         hard ceiling on emitted bytes (0 = unlimited, default 0)
--max-hops <n>          impact: cap the importer walk at n hops (a direct importer is 1)
--budget <n>            context budget for a brief (default 2048; slice brief default 4096)
--only <section>        brief: emit only one packet section (files, tests, decisions, skills, lessons, commands, cautions);
                        impact: emit one section (importers, tests, cochange, conceptual, governs, owners, consumers)
--all                   skills brief: the whole packet, no byte ceiling;
                        plan list: include active and archived documents
--archived              plan list|status: select only archived documents, those under
                        the plans.archiveDirectory folder (archive by default); the
                        default plan list counts them without naming them
--active                plan status: show only active (non-archived) documents
--include-archived      plan next: include archived documents when selecting or looking up slices
--task "<text>"         the task text used for capability resolution
--paths <globs>         comma-separated path globs used for path resolution
--proof                 brief --json: report whether the packet proves what it kept
--strict                gate: refuse a change whose tests could not be proven
                        to run (the default answer stays compatible);
                        plan lint: treat warnings as errors;
                        graph lint: fail when a declared source was not
                        measured, instead of reporting structural checks only
--precise              gate and tests --run: use bound symbols from a Git diff when supported
--conservative         gate and tests --run: use the full file import closure
--with-knowledge       impact: report declared knowledge dependencies of the target paths
--root <path>           repository root (default: cwd)
--base <ref>           pr-body / slice start: the ref to diff against or branch the slice worktree from
                        (default: origin/main, then main; falls back to the
                        worktree diff against HEAD when neither exists)
--baseline <model>      finetune evaluate: the model the delta is measured against
                        (default simt-embed-v1-int8, the bundled baseline)
--cutoff <sha|date>     finetune export: the temporal split point - a commit sha,
                        a unix timestamp, or a date; the past at the cutoff
                        trains, the future evaluates (default: the corpus freeze
                        point, else the median author date of the history)
--out <path>            plugin: where the generated package lands (required);
                        finetune export: where the dataset lands (default
                        .simt/local/finetune); finetune train: where the
                        trained bundle lands (default .simt/local/finetune-model)
--dataset <dir>         finetune train: the dataset directory the trainer reads
                        (default .simt/local/finetune, where export writes)
--python <path>         finetune train: the Python interpreter of the provisioned
                        trainer environment; finetune env: the interpreter that
                        provisions the environment (default: python3)
--requirements <path>   finetune env: the pins file pip installs (default: the
                        requirements.txt beside train.py in your installed
                        @simt-dev/embed)
--trainer <path>        finetune train: the trainer script to spawn (default:
                        train.py beside your installed @simt-dev/embed)
--name <model>          finetune import: the name the bundle lands as (required;
                        it must be a name the bundled-model registry declares,
                        and landing different bytes under a landed name is
                        refused)
--ci <mode>             init: auto attaches to a repo that already runs Actions,
                        github writes the workflow there on request, none and
                        external write nothing (external prints the gate contract)
--surfaces <ids>        comma-separated editors to write rule files for;
                         "" means AGENTS.md only (default: opencode,
                         or the "surfaces" list in ${MANIFEST_FILE})
--follow-source         init: the repo runs simt-dev from a live source checkout,
                         so no release pin is recorded (ADR-200);
                         --no-follow-source returns it to a release pin
--workspace <path>      where the skill sources live; "off" declines it
                        (default: SIMT_DEV_WORKSPACE, then the user config
                        file, then the sibling heuristic if it verifies)
--registry <path>       graph lint: the registry to read, the same as its
                        <registry> argument; mcp status / install: the MCP
                        catalog (default: the one this package ships). The
                        skills commands take no flag: they and graph lint
                        read SIMT_REGISTRY, then this repo's
                        .simt/skills.graph.json, then the checkout's own
                        graph/skills.graph.json, then the one member of the
                        workspace that holds one
--concurrency <n>       compare: rows built at once (default 4, or
                        SIMT_CONCURRENCY; order-preserving whatever it is)
--dry-run               report what would change, change nothing
--yes                   assume yes; required in automation, never prompts
--check                 report drift and write nothing (sync)
--diff                  print the plan as unified diffs (every writer;
                        changes nothing about what the run writes)
--line                  status: print the one-line gate summary from the last
                        check (the only mode status has)
--fix                   doctor: apply the remedies flagged safe (local,
                        idempotent, journaled); list the rest (dry-run
                        unless --yes)
--frozen                check: the lock must match this projection; an output
                        change no input change explains fails the gate
--explain               sync: name each line dropped as already inferable, with
                        the fact behind it; brief: name every item and why it
                        was kept or cut, with its section's value
--all                   ignore a cap: every ruling of a record, or the skills budget
--variant <id>          which body of a multi-variant skill to use
--from <repo/path>      install from a declared source by name;
                        finetune import: the trained bundle directory to
                        validate and land (default: where finetune train writes)
--list                  print the MCP tool surface without reading stdin (mcp)
--as-of <YYYY-MM-DD>    knowledge why: the date the question is about
--known-at <YYYY-MM-DD>  knowledge why: what was known when (both dates, or neither)
--open                  index: read what the cache holds instead of rebuilding it
--search <task>         index: BM25 rows for a task, from the open cache
--rank <task>           index: files ranked for a task, from the open cache
--query <text>          knowledge rank: the question the units are ranked against
--retrieval <v1|v2|v3|v4|v5>  select the retrieval policy for brief, map, index, impact, why or knowledge rank
--nash                  brief: enable Nash Social Welfare fair packing across subtasks and facets
--scopes                brief: emit symbol-scope line spans (path:L1-L2 sym) for large files
--seen <paths|ledger>   brief: down-weight unchanged paths, ids or session ledger items already in context
--subtask <n>           brief: open one subtask from a composite packet
--where <k=v,...>       knowledge rank|why --scope: the scope dimensions the question
                        requires, e.g. jurisdiction=DE,product=acme
--refs <ids>            knowledge impact: the changed claim or artifact ids, comma separated
--weights <k=n,...>     knowledge debt: the scoring weights, e.g. obligations=3,effort=1
--limit <n>             knowledge why: how many nodes one page carries (1..100);
                        finetune export: how many commits the walk collects
--page <n>              knowledge why: which page of those nodes to read
--claims <file>         knowledge why: the document of {claims, edges, artifacts}
--input <file>          verify plan/status: the document of obligations and
                        evidence ("-" reads stdin)
--journal <file>        action status: the journal to replay ("-" reads stdin)
--payload <file>        agent-hooks explain: the harness JSON to read (default:
                        stdin)
--mediated              agent-hooks explain: claim the boundary mediates the call
                        instead of reporting that it only observes
--accept-conflicts      init: adopt rules that collide with hand-written ones
--backup                init: tag the pre-adoption commit and branch onto
                        simt-dev/adopt before writing (the undo path)
--no-agents             init: skip the agent files and the agent-hooks in one flag;
                        the standalone agents / agent-hooks install commands remain
--baselines             init, sync: write the .editorconfig and .gitattributes
                        regions into a repository that does not carry them;
                        without it a baseline is maintained only where the
                        repository already has the region
--spec <name>           graph lint: also check every skill against a named
                        specification (one exists: agentskills)
--user                  harness detect: also report the directories in your home
--repos                 tokens: measure every repository under the root, not
                        just the one, and report what repeats an earlier one
--session <path>        tokens: split a local Claude Code or Codex transcript
                        into rules, file reads and tool output
--reader <id>           harness loaders: report one reader (opencode, claude, codex,
                         cursor, antigravity, gemini, copilot, deepseek, qoder,
                         pi, vibe)
--table                 harness loaders: print order, caps, imports, skill dirs and
                         the hook and MCP config files, without measuring a repo
--at <path>             harness loaders: measure as if the agent were working in
                         this directory (default: the root; readers that merge the
                         project root down to the working directory cost more here)
--arm <spec>            bench run: arm to evaluate (bare, current, kernel, brief,
                         or name=path/to/arm.json; repeatable)
--agent                 hooks install / status: write or report each harness's own
                        hooks file instead of the git hooks; agent-hooks is its alias
--harness <id>          bench run: adapter to invoke (claude, codex, gemini, opencode,
                         cursor, aider, gold, noop; default: gold);
                         agent-hook: which dialect to answer in (claude, cursor,
                         codex, antigravity, gemini, opencode, qoder, pi, vibe);
                         agent-hooks / agents install: which reader to write
                         (one, not all); init: narrows the agent files and the
                         agent-hooks to one reader; mcp status / install: which
                         harness's MCP config to read or write
--model <id>            bench run: model identifier recorded and passed to the adapter
--reps <n>              bench run: repetitions per task and arm (default: 3)
--regrade <run>         bench run: re-grade a stored run from its archived agent patch
--compare <a> <b>       bench report: compare two arms with deltas and p-values
--test <cmd>            plan done / slice finish: the test command that closes the row
--note <text>           plan done: free-text annotation recorded in the evidence column
--verify-sha            plan done: verify that the given commit SHA exists in git
--state <name>          plan done / slice finish: target state (default: Complete)
--force                 plan archive: close a document that still has rows open. The
                        refusal is the default, because an archived unfinished
                        document stops being counted as work
--tier <name>           plan next: stay inside one tier, read from the slice's Tier
                        column (the first word, so "L (S)" is an L slice with an S
                        reviewer); a tier no slice carries answers with nothing ready
--wave <name>           plan next: stay inside one wave, read from the wave tables the
                        template names; with --tier, the slice must be in both
--lane <name>           plan next: stay inside one lane, read from the slice's Lane
                        column (the first word). A lane is a subsystem whose files no
                        other lane owns, so two agents can take two lanes at once and
                        not edit the same file
--doc <name>            plan / slice: disambiguate a slice id shared across two
                        tracked documents by naming the one you mean
--strategy <name>       plan next|batch: selection strategy (order, critical-path, unblock, tier-first);
                        slice finish: landing strategy (merge, squash, ff-only, branch);
                        slice sync: sync strategy (rebase, merge)
--review                slice finish: transition into the review state and emit a review summary
--message <text>        slice finish: override the generated ADR-230 commit message
--reason <text>         slice block: explanation recorded on the blocked slice row
--capacity <n>          plan batch: maximum number of conflict-free slices to select (default: 4)
--allow-busy-lane       plan batch: allow selecting slices in lanes with an active slice or worktree
--format <kind>         plan graph: output format (text, mermaid, json)
--kind <name>           work setup / plan new: scope or document kind (plan, review, research)
--template <name>       plan new: built-in preset name or repo-relative template JSON path
--lanes <a,b>           plan new: comma-separated initial lane names
--milestones            plan new: force the milestone shape (research's default)
--slices                plan new: force the slice tracker for small research
--depends <ids>         plan add: dependency slice IDs for the new row
--reviewer <name>       plan add: reviewer name or profile for the new row
--type <name>           slice finish: the Conventional Commits type (default: feat)
--id <name>             slice start: the slice id when -- starts one from a prompt
                        (default: a slug of the prompt text)
--reopen                slice start: allow restarting a Complete, Fixed, Accepted, To review or Blocked slice
--ttl <seconds>         lease / slice start: how long a claim lasts (default: 3600)
--level <name>          map: detail level (outline, names, signatures)
--supersedes <spec>     decide: superseded ADR or ruling (ADR-NNN or ADR-NNN:<ruling>[:<kind>]; repeatable)
--source <spec>         pack new: where the pack's bytes come from
                         (npm:<package> or git+https://…; required)
--require-measured      pack lint: reject a pack with no measured ΔR
                         (a bench.json marked unmeasured, or missing)
--allow-remote          local doctor / distill / review: allow non-loopback model
                         URLs (refused by default)
--embed                 index / map / brief: compute or query optional local vector embeddings
                        (never on by default: --embed is the only switch, and the +10-point
                        recall@10 bar is the precondition for shipping them on, not a switch)
--labels <path>         bench critic: the labelled set of historical diffs to score
                        (default .simt/critic-labels.jsonl; one human-written
                        {sha, verdict} pair per line)
--cross-group           bench ablate: compare across harness, model and experiment
                        groups instead of refusing the comparison
--expires <when>        lessons capture: how long a captured candidate stays eligible
                        (ISO date or duration)
--replace               bench mine: delete task files the current mine does not
                        reproduce (off by default: mining is append-only; a
                        re-mine adds, it does not replace the corpus)
--refresh               distill / review / slice brief: regenerate a cached proposal or brief
--no-index              slice start / brief: assemble SLICE CONTRACT without building a cold index
--learn                 compare: show the estate learning block even when no ledger
                        run, hook denial or no-value section would surface it
--profile <name>        hooks run: select a named gate profile from gates.profiles
--fail-fast             hooks run: stop remaining phases and cancel siblings on first
                        failure (--no-fail-fast runs every declared gate)
--slice <id>            hooks run: the slice a lifecycle event is rebuilt from
--plan <document>       hooks run: the plan document a plan.new or plan.archive event is rebuilt from;
                        plan done --state planned: the plan that carries the row, recorded
                        as its evidence
--run                   hooks timing: run declared pre-commit gates live and report wall time
--local                 distill / review: propose the answer from the configured
                         local chat model (local.chat); off by default, which
                         uses the deterministic path instead
--help, -h              this text, or one command's own page: simt <command> -h
--version               the version, and the SHA it was built from`;

/**
 * The command section of `help --all`: one block per capability domain, in workflow order,
 * each entry as `ENTRIES` words it and each group's caveat after the group's last entry.
 */
function commandsByDomain() {
  const lines = [];
  for (const { domain, rows } of groupedCommands()) {
    lines.push('', `[${domain.name}]`);
    const lastOfGroup = new Map(rows.map((row) => [row.path.split(' ')[0], row.path]));
    for (const row of rows) {
      lines.push(ENTRIES[row.path] ?? `${CLI} ${row.path}${row.usage === undefined ? '' : ` ${row.usage}`}  ${row.summary}`);
      const group = row.path.split(' ')[0];
      if (NOTES[group] !== undefined && lastOfGroup.get(group) === row.path) lines.push(NOTES[group]);
    }
  }
  return lines.join('\n');
}

const PRINCIPLES = `design rules:
  deterministic       same repo + same task = same answer, forever
  explainable         skills why prints the signal chain for any selection;
                      rules why prints the decision behind any rule
  zero dependencies   a DX tool that needs an install step fails on a fresh machine
  bounded output      one fact per line, fixed field order, explicit TRUNCATED lines`;

export async function help(argv, dispatched) {
  // `dispatched` is what `dispatch` already parsed. Called from a test or another
  // command with only argv, help parses it itself.
  const parsed =
    dispatched === undefined
      ? parse(argv)
      : dispatched.parseError === undefined
        ? { ok: true, value: { flags: dispatched.flags, positional: dispatched.positional } }
        : { ok: false, error: dispatched.parseError };
  if (!parsed.ok) {
    jsonFailMode(rawJsonFlag(argv));
    return fail(parsed.error.message, parsed.error.code);
  }
  const { flags, positional } = parsed.value;
  if (flags.version) {
    emit((await version()).trim());
    return 0;
  }
  // A reader who names one command gets that command, not the whole surface (review
  // `simt help gate` and `simt gate --help` both printed 23 KB, so the one
  // fact being asked for was 40 screens down.
  const asked = commandFromHelp(positional);
  if (asked !== null) {
    emit(SPEC_PATHS.includes(asked) ? commandPage(asked) : groupPage(asked));
    return 0;
  }
  if (flags.json === true) {
    emitJson(SPEC.map(specRow));
    return 0;
  }
  // The standard page is where a reader asks "what can this do, and where do I start".
  // A repository that has not been adopted, or that pins a version this binary is not,
  // has a prerequisite worth stating before the catalogue: no manifest means init is the
  // first move, a stale pin means sync is the fix. Fully ready, the page stands on its
  // own and the banner is nothing.
  const banner = await prerequisiteBanner(flags, positional);
  const bannerLines = banner === null ? [] : ['', banner, ''];
  // `--all` prints every command and every flag; the default page lists the core tier and
  // says where the rest is. A reader asking "what can this do" needs the shape, not 23 KB
  // of flag reference.
  if (flags.all === true) {
    emit(
      [
        'simt-dev - rules, skills and gates for AI coding agents, with local retrieval, task briefs and repo memory',
        '',
        `usage: ${CLI} <command> [args] [flags]`,
        ...bannerLines,
        'commands:',
        commandsByDomain(),
        '',
        'flags:',
        FLAGS,
        '',
        PRINCIPLES,
        '',
        `rulings  ${CLI} rules list   the decisions behind the rules you just read`,
      ].join('\n'),
    );
    return 0;
  }
  // One line per group and one per bare command: listing every subcommand with its
  // summary does not fit in the 2 KB a reader will actually read.
  const groups = new Map();
  const bare = [];
  for (const row of SPEC) {
    if (tierOf(row.path) !== 'core') continue;
    const [head, sub] = row.path.split(' ');
    if (sub === undefined) bare.push(row);
    else groups.set(head, [...(groups.get(head) ?? []), sub]);
  }
  emit(
    [
      'simt-dev - rules, skills and gates for AI coding agents, with local retrieval, task briefs and repo memory',
      '',
      `usage: ${CLI} <command> [args] [flags]`,
      ...bannerLines,
      'commands:',
      ...[...groups].map(([group, subs]) => `  ${CLI} ${group} <${subs.join('|')}>`),
      ...bare.map((row) => `  ${CLI} ${row.path.padEnd(8)} ${row.summary.length > 46 ? `${row.summary.slice(0, 43)}...` : row.summary}`),
      '',
      `more      ${CLI} help --all (every command and flag), ${CLI} help <command>`,
      `rulings   ${CLI} rules list (the decisions behind the rules)`,
    ].join('\n'),
  );
  return 0;
}

/**
 * The prerequisite line for the standard help page, or null when the repository is fully
 * ready. No manifest (or one that cannot be read) means the adoption has not happened and
 * `init` is the first move; a manifest that pins a version the running binary is not means
 * `sync` is the fix. These are the two states in which a reader opening help is about to
 * run a command that would fail in a predictable way, so the page says so before it lists
 * the commands.
 */
async function prerequisiteBanner(flags, positional) {
  const root = commandRoot(flags, positional);
  const { manifest, exists, error } = await readManifest(root);
  if (!exists) {
    return `prerequisite  no ${MANIFEST_FILE} here; run: ${CLI} init <path>`;
  }
  if (error !== null) {
    return `prerequisite  ${MANIFEST_FILE} cannot be read (${error}); run: ${CLI} init <path>`;
  }
  const stale = assertVersionPin(manifest);
  if (stale !== null) {
    return `prerequisite  ${stale}; run: ${CLI} sync`;
  }
  return null;
}

async function version() {
  const { describeVersion } = await import('../package-version.mjs');
  return `${describeVersion()}\n`;
}

/**
 * The command or group a help request names, or null when it names neither.
 *
 * A group used to match nothing here and fell through to the top-level page, so
 * `simt plan --help` answered a different question than the one asked — with 23 KB
 * instead of the group's own commands.
 */
function commandFromHelp(positional) {
  const asked = positional[0] === 'help' ? positional.slice(1) : positional;
  const words = asked.filter((word) => word !== '-h');
  const two = words.slice(0, 2).join(' ');
  if (SPEC_PATHS.includes(two)) return two;
  if (SPEC_PATHS.includes(words[0])) return words[0];
  return groupRows(words[0]).length === 0 ? null : words[0];
}

/** The rows of one group, in spec order. */
function groupRows(group) {
  return SPEC.filter((row) => row.path.startsWith(`${group} `));
}

/**
 * One group's page: its subcommands, one per line, and how to read any one of them.
 *
 * It states each subcommand's summary because that is the choice the reader is making;
 * the page that used to answer a bare group listed every command in the tool and left
 * them to guess which of the forty belonged to the group they typed.
 */
function groupPage(group) {
  const rows = groupRows(group);
  if (rows.length === 0) return '';
  const names = rows.map((row) => row.path.slice(group.length + 1));
  const width = Math.max(...names.map((name) => name.length));
  const lines = [`${CLI} ${group} <subcommand>`, ''];
  for (const [index, row] of rows.entries()) {
    lines.push(`  ${names[index].padEnd(width)}  ${row.summary}`);
  }
  const fallback = rows.find((row) => row.defaultFor === group);
  if (fallback !== undefined) lines.push('', `default  ${CLI} ${group} runs ${CLI} ${fallback.path}`);
  lines.push('', `more     ${CLI} ${group} <subcommand> --help   that command's own page`);
  return `${lines.join('\n')}\n`;
}

/** One spec row as the machine-readable JSON a UI, harness, or agent self-discovery reads. */
function specRow(row) {
  return {
    path: row.path,
    summary: row.summary,
    ...(row.usage === undefined ? {} : { usage: row.usage }),
    domain: domainOf(row.path).id,
    tier: tierOf(row.path),
    writes: row.writes ?? 'none',
    flags: row.flags ?? [],
    ...(row.values === undefined ? {} : { values: row.values }),
    ...(row.mcp === undefined ? {} : { mcp: row.mcp.name }),
    ...(row.defaultFor === undefined ? {} : { defaultFor: row.defaultFor }),
    ...(row.stability === undefined ? {} : { stability: row.stability }),
  };
}

const PAGE_WIDTH = 78;

/** The summary broken to the page width, so a narrow terminal keeps it readable. */
function wrapped(text) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line !== '' && line.length + 1 + word.length > PAGE_WIDTH) {
      lines.push(line);
      line = word;
    } else {
      line = line === '' ? word : `${line} ${word}`;
    }
  }
  if (line !== '') lines.push(line);
  return lines;
}

/**
 * One command's page: what it is, what it takes, and where the rest of the answers are.
 *
 * The page prints the row's own `usage` and the flags that row declares. It used to print
 * `[args] [flags]` and the global list for every command, so `simt help plan next` never
 * showed `--tier` or `--wave` even after the spec declared them: the page was complete
 * about what a command is and silent about what it takes.
 */
export const GLOBAL_FLAGS = new Set(['json', 'pretty', 'root', 'max-bytes']);

export function commandPage(path) {
  const row = SPEC.find((r) => r.path === path);
  if (row === undefined) return '';
  const usage = row.usage === undefined ? '' : ` ${row.usage}`;
  const lines = [`${CLI} ${path}${usage}`, '', ...wrapped(row.summary), ''];
  if (row.defaultFor !== undefined) lines.push(`default  ${CLI} ${row.defaultFor} runs this command`);
  if (row.writes !== undefined) lines.push(`writes   ${row.writes} (previews without --yes)`);
  if (row.mcp !== undefined) lines.push(`mcp      ${row.mcp.name} (read-only tool over ${CLI} mcp)`);
  const own = (row.flags ?? []).filter((flag) => !GLOBAL_FLAGS.has(flag));
  lines.push(own.length === 0
    ? `flags    no flags of its own; the global flags apply (${CLI} --help)`
    : `flags    ${own.map((flag) => `--${flag}`).join(' ')}, and every global flag (${CLI} --help)`);
  lines.push(`all      ${CLI} --help   every command, and every flag it takes`);
  return `${lines.join('\n')}\n`;
}
