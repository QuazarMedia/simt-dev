---
simt-affects: ["src/graph/sources.mjs", "src/graph/pins.mjs", "src/graph/location.mjs", "src/graph/load.mjs", "src/graph/speccheck.mjs", "src/workspace.mjs", "src/commands/graph.mjs", "src/commands/skillsinstall.mjs", "src/projection/disclosure.mjs", "src/explain.mjs", "scripts/docs-commands.mjs", "simt.json", "test/graph-pins.test.mjs"]
simt-supersedes: []
---

# ADR-329 — One verifier measures every pin against the disk, and one context answers where

Status: accepted · 2026-12-13

## Context

A registry source declares a size and sometimes a digest for a body on disk. A `localSkills`
record in `simt.json` declares the same two things for the copy of a skill a repository
installed. The first was measured by `lintSourcesOnDisk`; `locateSource` in `src/graph/` found
it, and `speccheck.mjs` called the same lookup with a different shape of argument; the second
was measured by nothing.

The consequence was in this repository. `simt.json` pinned `simt-commands` at 17439 bytes with
digest `55a3c7624051`; the file on disk held 18546 bytes with digest `63d4a5665107`; and every
gate was green. `skills/simt-commands/SKILL.md` is generated: `node scripts/docs-commands.mjs
--yes` rewrites it, the registry entry that describes it and the copy this repository
installs of it, and not the record, so a pin of its bytes was out of date after the first
regeneration and nothing would ever say so.

Separately, three directories decide what a lint can say about a body - the repository the
reader is in, the registry that repository selects, and the workspace - and each was worked
out where it was first needed. A command that loaded the registry and then ran the
specification pass resolved the workspace in both, and `src/graph/load.mjs` held the cache for
one of them, the lookup tiers for another, the loader, and (until ADR-328) the rules, at 812
lines, over the warning tier.

Contracts that stay as they are:

- ADR-014 ruling 4: an absent workspace is a warning that exits 0, a wrong one a failure.
- ADR-202: identity is a digest; a body of the same size is not the same body.
- ADR-323: `verified` means every declared source was measured; `--strict` makes an unmeasured
  source an error; every disk failure names its own cause.
- ADR-119: the environment variable points into a workspace the repository declared, so the
  repository root and the manifest that declares the workspace are part of what decides the
  answer.
- `docs/reference/exit-codes.md`: `graph lint` fails with exit 4.

## Rulings

1. **A pin is a claim about a body, and one function measures every pin.** `verifyPins(pins,
   resolvers)` in the registry-sources module takes pins of the shape `{kind, label, in, repo, path,
   bytes, digest, followLinks, remedy}` and returns, for each, one of three states: measured,
   unmeasured (the body lives somewhere this machine does not have), or unreadable (it should be
   here and could not be read). A registry source (`sourcePin`) and a `localSkills` record
   (`localPins`) are both pins, so a size and a digest are judged the same way wherever they
   were declared. The finding codes are the pin's `kind` and the fact: `source-bytes-drift` and
   `pin-bytes-drift`, `source-digest-drift` and `pin-digest-drift`, `source-unreadable` and
   `pin-unreadable`. What only a registry can say (the name a SKILL.md gives, the skill
   directories nothing names) stays with the registry and is layered over the verifier.
2. **Where a pin points is one of three resolvers.** `pinResolvers(context)` answers `package`
   (a body this package ships, on disk everywhere), `workspace` (`repo/path` under the
   directory that contains the repositories) and `repository` (a path inside the repository
   being operated on). `lintSourcesOnDisk` and `lintSpec` read the same resolvers, so the two
   passes cannot disagree about which bodies this machine holds.
3. **A `localSkills` pin is measured against the copy the repository holds.** The copy is in
   the skills directory `skills install` writes into, or in whichever other harness directory
   holds it, because the directory install picks can change after a record was written. It is
   not measured against the source it came from: a record may lag its source on purpose, and
   the source is not in a lone clone. `bytes` is the size of the body with links followed, as
   install records it, and `sha` is `entryDigest` of SKILL.md, which `skills install`, the
   generator and the verifier all take from the one function, so the digest cannot mean three
   things. A bare skill id, and a record that declares neither number, declare nothing to
   measure.
4. **A copy that differs from its record fails; a copy that is not there is a warning.** A
   mismatch is an error and `graph lint` exits 4, because a record that says something the
   repository does not is a false statement and the gate that exists to catch it is this one. A
   missing copy is `pin-unmeasured`, a warning, and an error under `--strict`, the rule a
   registry source follows (ADR-323 ruling 4). The `remedy` of a drift finding is `skills
   install <name> --yes` for a copy that is the one to keep, and says to restore a copy that was
   edited by hand, because that command overwrites the copy with its source.
5. **`loadRegistry` does not measure pins.** Its `ok`, `errors`, `verified` and `sources` stay
   the registry's alone. `skills install` refuses a registry that does not load, and it is the
   command that re-records a pin; a pin that failed the load would refuse the command that
   repairs it. `graph lint` measures the pins on top of the loaded registry, and does so
   whether or not one loaded, because the records are the repository's own claims.
6. **A pin on a generated file is kept current by the thing that writes the file.**
   `skills install <name> --yes` is the writer of a record and re-records it. The one
   generated skill in this repository, `simt-commands`, is rewritten by `scripts/docs-commands.mjs`,
   which now re-records its record in the same plan, with the same two functions install uses.
   The current record was refreshed with `skills install simt-commands --yes`, not by hand, and
   the manifest diff is that one record. A byte pin on a file that something rewrites cannot be
   kept current by the pin: it holds only while every writer of the file also re-records it.
   A repository with another generated skill must do the same, or leave that record without
   `bytes` and `sha`, which declares nothing to measure.
7. **The repository, the registry and the workspace are resolved once per command.**
   `resolveContext(flags, {path})` in `src/graph/location.mjs` answers `{root, registry,
   workspace, explicit}`; `loadRegistry(path, flags, {context})` reads it instead of
   resolving again, and `graph lint` passes the one it resolved to the registry pass, the
   specification pass and the pin pass. Callers that do not pass one get the same answer
   `resolveContext` would give them. `registryLocation` still resolves only what its tiers
   need, so a caller that wants the path alone does not pay for the workspace.
8. **The workspace cache lives with the workspace.** `memoisedWorkspace` in `src/workspace.mjs`
   holds the memo, its key (the flag, the environment, the user-config location, the
   repository root and the revision of the manifest and the user config, because the manifest
   decides whether the variable applies, ADR-119) and its bound; `workspace` is still exported
   from `src/graph/load.mjs`.

## Consequences

- **A repository whose `localSkills` pin is stale now fails `graph lint` with exit 4.** That is
  the intended hardening and a release note must say it: the first run after upgrading can turn
  red in a repository whose record had already drifted, and the finding names the command that
  records it again. No other exit code changes.
- `graph lint --json` gains `pins` (`declared`, `measured`, `unmeasured`, `unreadable`), and
  `findings` carries the `pin-*` codes. The text report gains one line, `pins`, in a
  repository whose manifest declares a pin; a repository without one prints what it printed.
  `sources`, `verified` and `errors` are counted as before.
- `lintSourcesOnDisk(registry, resolvers)` and `locateSource(skill, source, resolvers)` take the
  resolvers where they took a workspace directory. `lintSpec(registry, where)` takes either a
  workspace directory or the resolvers, so a caller that passed a directory is unaffected.
- `measureSkill` returns `entrySha`, and `skills install` records it where it computed a second
  copy of the same digest.
- `src/graph/load.mjs` is 240 lines where it was 812: the rules went to `rules.mjs` (ADR-328),
  and the location tiers and the context to `location.mjs`.
- A flat `<name>.md` install records the size of the flat source, and the copy it writes is the
  wrapped `<name>/SKILL.md` (ADR-009), so its record is measured against bytes it did not
  describe. The registry holds no flat skill, and the install path for one is exercised through
  `wrapFlat` alone; a repository that adopts one will see the drift, and the remedy it is
  offered would record the same size again. Making install record what it writes is the fix,
  and it is not made here.

## Rejected

- **Measure the pin against the source.** The source is not in a lone clone, and a record that
  lags its source on purpose would fail for the one reason it exists.
- **A drifted pin as a warning.** A gate that reports a false claim and passes does not stop
  the next regeneration from leaving another.
- **Fail `loadRegistry` on a stale pin.** See ruling 5: it refuses the command that repairs it.
- **Hand-edit the record.** `skills install --yes` is the writer, and a hand edit leaves the
  file in a shape the next run calls drift.
- **Fold `src/resolve/source.mjs` into the verifier.** It chooses among candidate locations by
  trust rules and digest for an install; the verifier says what is on disk against what a pin
  declares. They share `measureSkill`, and they answer different questions.
- **Resolve the workspace in `workspace.mjs` and the registry tiers in `load.mjs`.** The tiers
  need the workspace and the loader needs the tiers, so the two would import each other;
  `location.mjs` is the one place that holds both.
