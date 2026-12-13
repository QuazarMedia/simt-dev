// The finding-code table behind `simt explain <CODE>`.
//
// A code that is a status `simt check` emits or an id `simt doctor` reports has its row in the
// finding table (`src/kernel/finding-rows/`), next to the weight and the slot it is classified
// by, and this module derives its entry from there. What stays here are the codes that belong to no
// check status: the graph-registry and workspace lint, the pin findings, the hook-policy codes and
// the two legacy decision-lint codes. Each is what the reader is looking at, which decision settled
// that it is a finding (the `why` an agent needs before it "fixes" something that is working as
// designed), how to fix it, and a concrete trigger.
//
// Keys are the canonical lowercase codes. `check` prints them uppercased; the
// command folds case before lookup, so DRIFT and drift are the same question.

import { CLI, MANIFEST_FILE } from './name.mjs';
import { explainEntries } from './kernel/finding-rows.mjs';

/**
 * @typedef {{what: string, why: string, fix: string, example: string}} CodeRow
 */

/** @type {Record<string, CodeRow>} */
const OWN_CODES = {
  generated: {
    what: 'The path carries bytes this tool generates, so a write there is discarded by the next sync instead of applied.',
    why: 'ADR-036: the region is generated text and the repository owns the prose around it. An edit inside the markers is an edit the next writer overwrites, which is why the hook refuses the write and names the source rather than letting the work disappear quietly.',
    fix: `Edit the source the region comes from - the rule body, or this repository manifest - then run: ${CLI} sync --yes.`,
    example: 'A hand edit inside the simt region of AGENTS.md: the write is refused with this code.',
  },
  'hooks-disable': {
    what: 'The command removes or reroutes the git hooks the gates run in: core.hooksPath is unset or repointed, or the hooks directory is deleted.',
    why: 'ADR-104: the gates run from the hooks, so a quiet reroute turns every declared gate into a suggestion while check still reports the repository as adopted. The policy reports it before the command runs, not after the gates have stopped.',
    fix: `If the reroute is deliberate, run: ${CLI} hooks install --yes afterwards, so the gates keep running.`,
    example: 'git config core.hooksPath .git/hooks: refused, naming the config key that matched.',
  },
  'invalid-decision-frontmatter': {
    what: 'An ADR\u2019s structured frontmatter does not parse: simt-supersedes names a record or ruling that does not exist, or the shape is not [{ adr, ruling }].',
    why: 'Plan 0003 R34: supersession is data the tooling reads (`rules why`, `why`), and frontmatter that almost parses is a claim no reader can verify. Failing here is what keeps a typo from rewriting history silently.',
    fix: 'Fix the simt-supersedes entry to [{ adr: "ADR-NNN", ruling: N }], with a real record and ruling number.',
    example: 'simt-supersedes: [{ adr: "ADR-999", ruling: 1 }] when no ADR-999 exists.',
  },
  'duplicate-decision-id': {
    what: 'Two decision records claim one number: the index only sees the first, so the second is a record no provenance answer can reach.',
    why: 'Review 0003 Q55: byId keeps one silently, and a reader of the other gets a decision the tooling cannot resolve. Failing names both files while the collision is still a rename, not a rewrite of history.',
    fix: 'Renumber the newer record to a free number, then rerun the check.',
    example: 'ADR-002-first.md and ADR-002-second.md: DUPLICATE-DECISION-ID names both.',
  },
  lease: {
    what: 'The path is leased by another session, so a write here collides with work happening right now.',
    why: 'ADR-101: two sessions editing one file is the conflict no merge repairs. The lease makes the collision visible before the edit, and the report names the holder and the expiry so a wait is a number rather than a guess.',
    fix: 'Wait for the lease TTL, edit a different file, or ask the holder to release the claim.',
    example: 'A write to a file another session holds until 12:04: the message names the holder and the time.',
  },
  'pack-migrate-refused': {
    what: 'A pinned pack could not be moved onto local profiles: the manifest is unreadable, the pack is undeclared or missing, its bytes no longer digest to the pin, a rule has no id, two rules collide, or a profile already holds different bytes.',
    why: 'ADR-208: the migration copies the pack byte for byte, so every refusal is a case where copying would change the effective rules, launder an edit nobody reviewed, or overwrite a rule the repository wrote. Guessing in any of them is worse than the pack staying where it is.',
    fix: `Read the remedy on the finding: restore the pinned bytes, declare the pack, add the missing id, rename a colliding rule, or move the existing profile aside; then run: ${CLI} pack migrate <name> --yes.`,
    example: 'A pack edited after it was pinned: PACK-MIGRATE-REFUSED names the pin and the digest, and writes nothing.',
  },
  push: {
    what: 'The command pushes: a remote mutation, which needs explicit approval before it runs.',
    why: 'ADR-001: a push can deploy, migrate, or rewrite a branch the remote treats as production, and the agent that ran the tests is not the one who decides to publish them.',
    fix: 'Ask for approval first; commit locally and report the SHA in the meantime.',
    example: 'git push origin main: refused before it runs, with the approval line to ask for.',
  },
  rewrite: {
    what: 'The command amends, rebases, resets --hard, force-pushes or passes --no-verify: each one rewrites history or skips a declared gate.',
    why: 'ADR-017: the gates are the contract, and every one of these forms is the escape that turns them into a suggestion. A skipped gate leaves no trace for the next reader, which is why the policy refuses rather than warns.',
    fix: 'Commit a new commit instead, or ask for approval before rewriting history.',
    example: 'git commit --amend, git reset --hard, git push --force: each reports this code and the flag that matched.',
  },
  'registry-version': {
    what: 'The registry’s `version` is missing or is not the one this lint reads.',
    why: 'ADR-323: the lint reads exactly one registry format. A file written for another version would be checked against rules it was never written to, and every finding after it would be noise.',
    fix: 'Set `"version": 1` once the file follows that format; for a file written for a later version, upgrade the tool.',
    example: 'A registry with `"version": 2` is refused with the version it found and the one supported.',
  },
  'registry-shape': {
    what: 'The registry file parses as JSON but is not shaped like a registry: `skills` or `capabilities` is not a list of objects, or a list field holds something other than strings.',
    why: 'ADR-323: a registry that is not shaped like one has no skills to count, so the loader returns none and names the field instead of crashing on the first dereference.',
    fix: 'Open the registry at the field the finding names and make it the shape the neighbouring entries have.',
    example: '`skills[3] (cloudflare): sources[0]: expected an object, found a string`.',
  },
  'registry-unreadable': {
    what: 'The registry file could not be read as JSON: it is a directory, it does not parse, or the operating system refused it.',
    why: 'ADR-323: a named path that cannot be read is a different fact from a registry that is absent, and the sentence names the path the reader gave.',
    fix: `Name the registry file, a JSON file and not a directory: \`${CLI} graph lint <path-to-registry>\`; fix the JSON the finding quotes.`,
    example: '`graph lint .simt` on a directory: ".simt is a directory; name the registry, a JSON file".',
  },
  'registry-not-found': {
    what: 'No skill registry exists where the lint looked: the repository has none, the package ships none, and the workspace holds none.',
    why: 'ADR-061: the registry is workspace data that a repository owns, so its absence is a fact about the repository and not a defect of the tool.',
    fix: `Create \`.simt/skills.graph.json\` in the repository, or name one: \`${CLI} graph lint <path-to-registry>\`.`,
    example: 'A repository with no `.simt/skills.graph.json` and no workspace: "no skill registry at ...".',
  },
  'registry-ambiguous': {
    what: 'More than one member of the workspace holds a `graph/skills.graph.json`, and nothing says which one to lint.',
    why: 'ADR-061: guessing among registries would lint the wrong catalogue and report it as the right one.',
    fix: `Name one explicitly: \`${CLI} graph lint <path-to-registry>\`.`,
    example: 'Two workspace members each carrying `graph/skills.graph.json`.',
  },
  'registry-empty': {
    what: 'The registry declares no capabilities or no skills.',
    why: 'Every later check assumes both lists have entries. A registry with none is fully described by that, and continuing past it would trade one true finding for secondary noise.',
    fix: 'Add the capabilities and skills the registry exists to describe.',
    example: '`"skills": []`.',
  },
  'registry-threshold': {
    what: '`deferredThreshold` is present and is not a number of bytes.',
    why: 'The threshold decides which skills are deferred out of the context window. A value that is not a number would make the size comparison false for every skill.',
    fix: 'Set `deferredThreshold` to the byte size above which a skill is deferred, or remove it to use the default.',
    example: '`"deferredThreshold": "abc"`.',
  },
  'capability-invalid': {
    what: 'A capability is missing its `id` or `summary`, or two capabilities share an id.',
    why: 'A capability is what a task is routed by. One that cannot be named, or that is declared twice, makes the routing ambiguous.',
    fix: 'Give the capability an id and a summary, and merge or rename the duplicate.',
    example: 'Two entries with `"id": "deploy"`.',
  },
  'capability-orphan': {
    what: 'A declared capability has no skill covering it.',
    why: 'A capability with no skill can be asked for and never answered, which is a promise the registry cannot keep.',
    fix: 'Add the capability to a skill that covers it, or remove the capability.',
    example: 'Capability `observability` declared with no skill listing it.',
  },
  'capability-undeclared': {
    what: 'A skill, or a sibling group, names a capability the registry does not declare.',
    why: 'A skill routed by a capability nobody declared can never be selected by it.',
    fix: 'Declare the capability, or correct the name on the skill.',
    example: 'A skill listing `observabilty`, a typo for `observability`.',
  },
  'skill-name-invalid': {
    what: 'A skill has no name, a name no client can address, or a name another skill already has.',
    why: 'ADR-069: a skill is addressed by the name its SKILL.md declares, and a client resolves it by that name and no other.',
    fix: 'Rename the skill and its directory to a lowercase name of letters, digits and single hyphens, and make each name unique.',
    example: '`Deploy_Helper` is refused: the specification allows lowercase letters, digits and hyphens.',
  },
  'skill-field-missing': {
    what: 'A skill lacks a field the resolver needs: a summary, at least one capability, a stack, keywords, or a source.',
    why: 'Each of these is how the skill is found. A skill without keywords is unreachable from a task description; one without a source is a claim with nothing behind it.',
    fix: 'Add the field the finding names to the skill’s entry.',
    example: '`alpha-skill: needs keywords, otherwise it is unreachable from a task description`.',
  },
  'skill-paths-missing': {
    what: 'A skill declares no `paths`, so it can only be found by keyword or capability.',
    why: 'Paths are how a skill is selected by the files a task touches. Their absence is allowed, and worth saying once.',
    fix: 'Add `paths` globs if the skill should be selected by the files in play; leave it if keyword routing is enough.',
    example: 'A skill with `"paths"` omitted.',
  },
  'stack-tag-invalid': {
    what: 'A skill’s `stack` carries a tag the detector cannot emit, or repeats a tag.',
    why: 'ADR-013: the vocabulary is stack tags plus emitted facts. A tag the detector never produces matches nothing, forever, with no error at resolution time.',
    fix: 'Use a tag from the list the finding prints, or add the fact that emits it.',
    example: '`"stack": ["pythn"]`.',
  },
  'path-glob-dead': {
    what: 'A declared path glob matches no path, including the paths built from itself.',
    why: 'ADR-042: a glob that matches nothing can never select its skill and costs nothing to declare, so only compiling it catches one.',
    fix: 'Rewrite the glob so it matches the files the skill is for.',
    example: '`"paths": ["src/**/**.["]` expands to no path.',
  },
  'keyword-unreachable': {
    what: 'A keyword is made only of words the tokenizer drops, so no task description can produce it.',
    why: 'ADR-043: a keyword is reachable only if the tokenizer keeps at least one of its words. Needing keywords is satisfied by a list nobody can match.',
    fix: 'Replace the keyword with a word a task would use.',
    example: '`"keywords": ["the", "of"]`.',
  },
  'skill-deferred-missing': {
    what: 'A skill is over `deferredThreshold` bytes and is not marked `deferred`.',
    why: 'A hand-edited `deferred: false` on a large skill would let its whole body land in a context window, which is the failure deferral exists to prevent.',
    fix: 'Set `"deferred": true` on the skill, or raise `deferredThreshold` if the size is intended.',
    example: 'A 40 KB skill with `deferred` omitted and a 20000-byte threshold.',
  },
  'skill-deferred-surplus': {
    what: 'A skill is marked `deferred` and is under `deferredThreshold` bytes.',
    why: 'The flag is derived from the size. One that disagrees with it means the size changed and the flag was left behind.',
    fix: 'Remove `deferred` from the skill, or lower `deferredThreshold`.',
    example: 'A 2 KB skill with `"deferred": true`.',
  },
  'requires-invalid': {
    what: 'A skill requires a skill that does not exist, requires itself, or is part of a requires cycle.',
    why: 'A requirement that cannot be resolved leaves the skill half-loaded, and a cycle has no order to load in.',
    fix: 'Name an existing skill, or remove the requirement; break the cycle at one edge.',
    example: '`requires cycle: a -> b -> a`.',
  },
  'alias-invalid': {
    what: 'An alias points at a skill that does not exist, at another alias, or at a skill that requires it back.',
    why: 'An alias is a retired name that delegates in one hop. A chain, or an unknown target, is a name nobody resolves.',
    fix: 'Point `aliasOf` at the final skill directly.',
    example: '`a -> b -> c` where both `a` and `b` are aliases.',
  },
  'variant-invalid': {
    what: 'A skill’s variants are malformed: a missing or duplicate id, a stack tag the parent does not admit, a missing or oversize byte count, or two variants no stack can tell apart.',
    why: 'A variant the parent does not admit could still be selected because the parent stack gates the node; one that cannot be told from another can never be chosen between.',
    fix: 'Give each variant an id, bytes no larger than the node, and a stack that discriminates it.',
    example: 'Two variants with `"stack": ["node"]`.',
  },
  'source-invalid': {
    what: 'A source is malformed: a repo that is a path, a path that climbs out of its repository, an unknown role, a missing field, a `sha256` that is not 64 hex characters, or the wrong number of canonical sources.',
    why: 'A source is `repo/path` under the workspace. One that names another repository’s tree, or has no canonical body, makes the measurement read the wrong file without a word.',
    fix: 'Make the source `repo` one directory name, the `path` relative with no `..`, the role one of the listed roles, and give each skill exactly one canonical source unless it is an alias.',
    example: '`"path": "../other/SKILL.md"`.',
  },
  'skill-bytes-mismatch': {
    what: 'A skill’s `bytes` is not its only canonical source’s byte count, and it has no variants to account for the difference.',
    why: 'The node’s size is what resolution budgets with. A node that says 5 bytes over a 126-byte body budgets a context window with a number nobody measured.',
    fix: 'Set the skill’s `bytes` to the canonical source’s.',
    example: 'A skill declaring 131 bytes over a 126-byte body.',
  },
  'source-duplicate': {
    what: 'A skill declares the same source path twice.',
    why: 'Two entries for one file double-count it and make a later edit to one of them look like drift.',
    fix: 'Remove one of the entries.',
    example: 'Two sources both `repo/skills/a/SKILL.md`.',
  },
  'sibling-group-invalid': {
    what: 'A sibling group is malformed: a duplicate name, an unknown capability or member, a discriminator other than `stack`, members that do not declare it, or members no stack can tell apart; or a skill names a `variantOf` with no group.',
    why: 'Siblings that resolve identically defeat the purpose of having siblings, and only a stack discriminator is deterministic (ADR-013).',
    fix: 'Declare the group, set each member’s `variantOf`, and give the members distinct stacks.',
    example: 'A skill with `"variantOf": "databases"` and no `siblingGroups` entry of that name.',
  },
  'source-unreadable': {
    what: 'A declared source exists in the workspace and the lint could not read it: a permission, a loop, a dangling link, or the path is missing.',
    why: 'ADR-323: every disk failure names its own cause. Calling a permission error a missing file sends the reader to the wrong fix.',
    fix: 'Read the cause the finding names: restore the file, repair the permission, or correct the source path in the registry.',
    example: '`alpha-skill: elsewhere/skills/a: permission denied (EACCES)`.',
  },
  'source-bytes-drift': {
    what: 'The bytes of a source on disk are not the bytes the registry declares.',
    why: 'ADR-202: the registry is a description of reality, and a count that no longer matches the body is a catalogue that has stopped describing it.',
    fix: 'Update the declared `bytes` to the number the finding prints, after confirming the change to the file was intended.',
    example: '`declared 100 bytes, on disk 131 (+31)`.',
  },
  'source-digest-drift': {
    what: 'The sha256 of a source on disk is not the digest the registry declares.',
    why: 'ADR-202: identity is a digest, because a byte count cannot tell two bodies of one size apart.',
    fix: `Update the declared \`sha256\` to the digest \`${CLI} graph lint --json\` lists under sources.measured, after confirming the change was intended.`,
    example: '`declared sha256 aa11bb22cc33..., on disk 0f9e8d7c6b5a...`.',
  },
  'source-link': {
    what: 'A source body contains a symbolic link.',
    why: 'ADR-323: a body is counted by the files inside it, and a link points at bytes outside it, so the count would change when something outside the body does.',
    fix: 'Replace each link with the file it points at.',
    example: '`alpha-skill: contains a symlink (notes.md)`.',
  },
  'source-name-mismatch': {
    what: 'The skill’s name in the registry is not the name its SKILL.md declares.',
    why: 'ADR-069: a client resolves a skill by the SKILL.md name, so a registry that calls it something else describes a skill nobody can ask for.',
    fix: 'Make the registry name and the SKILL.md `name` the same.',
    example: 'Registry `alpha-skill`, SKILL.md `name: alpha`.',
  },
  'skill-unregistered': {
    what: 'A directory under a registered skills directory holds a SKILL.md that no registry source names.',
    why: 'ADR-323: a skill on disk that the registry does not describe is installed, loaded by clients, and invisible to every check this lint runs.',
    fix: 'Add the skill to the registry, or move the directory out of the skills directory.',
    example: '`.agents/skills/stray: it holds a SKILL.md, but no registry source names it`.',
  },
  'sources-unmeasured': {
    what: 'Some declared sources were not measured because their repository is not in the workspace; their byte counts are unchecked.',
    why: 'ADR-014 and ADR-323: an absent workspace is a fact reported once, not a failure, and the lint must not claim a count was checked when nobody checked it.',
    fix: `Name the workspace with \`--workspace <path>\` or a "workspace" entry in ${MANIFEST_FILE}; \`${CLI} graph lint --strict\` fails until every declared source is measured.`,
    example: '`2 of 3 declared sources were not measured`.',
  },
  'source-unmeasured': {
    what: 'With `--strict`, a declared source was not measured, so the gate cannot say its byte count is right.',
    why: 'ADR-323 ruling 4: a gate that asks for the measurement fails when there is none, because "nobody looked" and "the counts are right" are different answers.',
    fix: 'Make the source’s repository available in the workspace, then run the lint again.',
    example: '`alpha-skill: elsewhere/skills/a was not measured: repository not in the workspace`.',
  },
  'sources-no-digest': {
    what: 'Some declared sources carry no `sha256`, so their identity is a byte count a same-size body could satisfy.',
    why: 'ADR-202: the migration path from byte-only registries is a warning, one for the file and not one per source.',
    fix: `Add the digest \`${CLI} graph lint --json\` lists for each source under sources.measured, as "sha256".`,
    example: '`3 of 3 declared sources carry no sha256`.',
  },
  'workspace-config-invalid': {
    what: 'A workspace configuration file exists and does not parse, or names a workspace the tool cannot resolve.',
    why: 'ADR-014: an absent workspace is a warning, and a wrong one is an error. A config the author wrote and got wrong is theirs to fix.',
    fix: `Correct the file the finding names, or pass \`--workspace <path>\`.`,
    example: `A ${MANIFEST_FILE} whose JSON does not parse.`,
  },
  'workspace-unconfigured': {
    what: 'No workspace is configured, so the byte counts of workspace-member sources were not verified.',
    why: 'ADR-014 ruling 4: not configured is not broken. The lint says what it did not check, once, and does not turn it into a failure.',
    fix: `Name the workspace with \`--workspace <path>\`, a "workspace" entry in ${MANIFEST_FILE}, or one in the user configuration.`,
    example: 'A fresh clone with no sibling repositories and no workspace entry.',
  },
  'workspace-unusable': {
    what: 'A workspace is configured, and it is missing or holds none of the repositories the registry names.',
    why: 'ADR-014: a configured directory that has moved, or the wrong one, is one fact with one remedy, and it must not read as 38 missing files.',
    fix: 'Point the workspace at the directory that holds the repositories, or clone them there.',
    example: '`--workspace ~` on a machine whose repositories are under `~/code`.',
  },
  'spec-frontmatter': {
    what: 'A skill file breaks a rule the Agent Skills specification states as a requirement: the file is not named SKILL.md, the `name` or `description` is missing, mistyped or too long, or `compatibility` is empty or too long.',
    why: 'ADR-069: the conformance lint checks the published specification, so a skill a conforming client would refuse fails here before a client does.',
    fix: 'Edit the frontmatter to meet the rule the finding names; rename the file to SKILL.md.',
    example: '`name "Alpha" does not match its directory "alpha"`.',
  },
  'spec-recommendation': {
    what: 'A skill file departs from something the Agent Skills specification recommends rather than requires: a short description, a field it does not define, a non-string metadata value, or a body past the suggested size.',
    why: 'ADR-069: recommendations are warnings. A client that reads them strictly will drop the field or the detail, and the reader should know before it does.',
    fix: 'Follow the recommendation, or move detail into reference files that load only when asked.',
    example: '`description is 12 characters; it should say what the skill does AND when to use it`.',
  },
  'spec-unchecked': {
    what: 'The conformance pass could not check a skill: its canonical source is not on this machine, it could not be read, or it has no SKILL.md; or there was no registry to name the skills.',
    why: 'ADR-069 and ADR-014: the pass says what it did not read instead of reporting conformance nobody checked.',
    fix: 'Make the skill’s repository available in the workspace so its body can be read, and run the lint again.',
    example: '`2 skills were not checked against the specification`.',
  },
  'pin-bytes-drift': {
    what: 'The size of the copy of a skill this repository holds is not the size its `localSkills` record in the manifest declares.',
    why: 'ADR-329: a `localSkills` record is a claim about the installed copy, and a claim nothing measures goes stale the first time the copy is regenerated. The copy is measured, not the source it came from, because a record may lag its source on purpose.',
    fix: `If the installed copy is the one to keep, record it again with \`${CLI} skills install <name> --yes\`; if it was edited by hand, restore it first.`,
    example: '`localSkills simt-commands: .agents/skills/simt-commands: declared 17439 bytes, on disk 18546 (+1107)`.',
  },
  'pin-digest-drift': {
    what: 'The digest of SKILL.md in the installed copy is not the one the `localSkills` record declares, which is what a changed body of the same size looks like.',
    why: 'ADR-329: the record keeps the first twelve characters of the sha256 of the entry point, the same value `skills install` writes, so a byte count alone cannot hide a body that changed.',
    fix: `Record the copy again with \`${CLI} skills install <name> --yes\` if it is the one to keep, or restore it.`,
    example: '`declared sha 55a3c7624051, on disk 63d4a5665107`.',
  },
  'pin-unreadable': {
    what: 'The installed copy a `localSkills` record names exists and could not be read: a permission, a loop, or a directory with no SKILL.md.',
    why: 'ADR-329 and ADR-323: every disk failure names its own cause, so a permission error is not reported as a missing file.',
    fix: 'Read the cause the finding names and repair the copy, then run the lint again.',
    example: '`localSkills alpha: .agents/skills/alpha: is a directory with no SKILL.md, so it is not a skill`.',
  },
  'pin-unmeasured': {
    what: 'A `localSkills` record declares a size or a digest, and the repository holds no installed copy to measure it against.',
    why: 'ADR-329: absence is a warning and not drift, the rule a registry source follows (ADR-014); under `--strict` the gate asked for the measurement and a record nobody could check fails.',
    fix: `Install the skill with \`${CLI} skills install <name> --yes\`, or remove the record from \`localSkills\` if the repository no longer carries it.`,
    example: '`localSkills alpha: .agents/skills/alpha was not measured: it does not exist in the repository`.',
  },
};

/** @type {Record<string, CodeRow>} */
export const EXPLAIN_CODES = { ...explainEntries(), ...OWN_CODES };
