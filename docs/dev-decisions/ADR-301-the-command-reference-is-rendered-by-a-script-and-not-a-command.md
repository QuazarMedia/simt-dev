---
simt-affects: ["scripts/docs-commands.mjs", "scripts/docs/commands.mjs", "scripts/docs/reference.mjs", "scripts/docs/skill.mjs", "src/commands/spec.mjs", "src/commands/index.mjs", "src/surface.mjs", "test/docs.test.mjs"]
simt-supersedes: [{ adr: "ADR-136", ruling: 1, kind: "narrowed", source: "simt", digest: "sha256:c59497ecbb0a9ea31346fbece70fbf417e229ac6bd7cf94c251bea2d4207da02" }, { adr: "ADR-284", ruling: 2, kind: "narrowed", source: "simt", digest: "sha256:4a0f441b4da7f6d9c3c2f70cb907433e25075f19bfe8cf794bd83fc5f81f5d40" }, { adr: "ADR-207", ruling: 1, kind: "narrowed", source: "simt", digest: "sha256:d03e8c47a3cc6342d272a0a15e51a0606e490309b455e9289cfd40d33cdfd2cb" }]
---
# ADR-301 — the command reference is rendered by a script and not a command

Status: accepted · 2026-12-11

## Context

`simt docs commands --yes` rendered `docs/commands/`, the four `docs/reference/` pages and
`skills/simt-commands/SKILL.md` from the spec, and synced this repository's skill registry
entry and self-adopted skill copy. Every page it writes describes simt-dev itself. Run in a
repository that adopted the tool, it filled that repository with pages about this tool and
a copy of the shipped skill under `skills/`, which no reader there asked for.

That made it the second command on the surface that only this checkout can use, after `ci`
(dev:ADR-133). It carried what every shipped command carries - a spec row, a dispatch
entry, a help line, a capability domain, a disposition, a line in the shipped skill - and
its three renderers shipped in `src/docs/` with nothing a consumer runs importing them.

The command table was reviewed for the same defect, path by path. No other command qualifies:
`graph lint` reads a repository's own `.simt/skills.graph.json` (simt:ADR-202), `bench` is
the optional package a consumer installs to measure (simt:ADR-211), `plugin` builds a package
for a repository's own harness records, and `rules decisions --yes` writes a repository's
own decision index.

## Ruling

1. **The reference is rendered by `node scripts/docs-commands.mjs`, and the renderers ship
   with it in `scripts/`.** `scripts/docs/{commands,reference,skill}.mjs` are outside
   `files`, so neither the writer nor what renders the pages is in the tarball, the wheel or
   the binary. `src/docs/capabilities.mjs` stays shipped, because `help --json` reads the
   domain of every command from it. This narrows simt:ADR-136 ruling 1, simt:ADR-284 ruling
   2 and simt:ADR-207 ruling 1 only in who renders: the pages, their location and their
   byte-for-byte test are unchanged.

2. **A test stays the gate.** `test/docs.test.mjs`, `test/agent-references.test.mjs` and
   `test/finetune-surface.test.mjs` fail on a stale page, as they did. The script adds
   `--check`, which exits 1 on the same drift without writing, for a gate that runs it
   directly. simt:ADR-136 rejected a script nobody runs in place of the test; this is a
   script beside the test, which is the shape dev:ADR-133 gave `ci`.

3. **A page the spec stops rendering is removed by the same run.** The command rewrote
   the pages it rendered and left every other file in `docs/commands/` alone, so retiring a
   group left a page the suite then failed on. The script plans a removal for each such
   page, journaled with the rest of the write.

4. **The removal takes no deprecation window.** simt:ADR-207 promises a stable name a
   deprecation before it goes. `docs` was listed under the adoption disposition, but no
   adopting repository had a use for it: what it wrote there was wrong for that
   repository. A window would keep shipping a writer whose only effect elsewhere is damage.

## Consequences

- `simt docs commands` answers `unknown command`. It has no spec row, dispatch entry,
  help line, capability path, disposition or line in the shipped skill.
- The shipped `simt-commands` skill shrinks by one command, and the registry digest that
  pins it is re-pinned by the script in the same write.
- Contributor guidance names the script: `docs/contributing/add-a-command.md`,
  `CONTRIBUTING.md`'s release checklist and `AGENTS.md`'s layout table.

## Rejected

- **Deprecate first.** A window ships the writer one more release for no reader it serves.
- **Keep the renderers in `src/` and move only the command.** They would still ship with no
  shipped importer, which is the defect this record removes.
- **Keep the command and refuse outside this checkout.** That is the hidden-row shape
  dev:ADR-133 rejected for `ci`: the row still ships, loads and has to be explained by every
  test that enumerates commands.
