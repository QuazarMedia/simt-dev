---
simt-affects: ["src/commands/init.mjs", "src/commands/init-render.mjs", "src/projection/project.mjs", "src/ecosystem/records.mjs", "src/ecosystem/schema.mjs", "src/kernel/finding-rows/projection.mjs"]
simt-supersedes: [{ adr: "ADR-026", ruling: 1, kind: "narrowed", source: "simt", digest: "sha256:7bf09038c121e923c9414e817637103fae01d1971f01b1ea408736f89593d853" }, { adr: "ADR-026", ruling: 3, kind: "superseded", source: "simt", digest: "sha256:7bf09038c121e923c9414e817637103fae01d1971f01b1ea408736f89593d853" }, { adr: "ADR-026", ruling: 4, kind: "superseded", source: "simt", digest: "sha256:7bf09038c121e923c9414e817637103fae01d1971f01b1ea408736f89593d853" }, { adr: "ADR-026", ruling: 5, kind: "superseded", source: "simt", digest: "sha256:7bf09038c121e923c9414e817637103fae01d1971f01b1ea408736f89593d853" }, { adr: "ADR-026", ruling: 6, kind: "superseded", source: "simt", digest: "sha256:7bf09038c121e923c9414e817637103fae01d1971f01b1ea408736f89593d853" }, { adr: "ADR-026", ruling: 7, kind: "superseded", source: "simt", digest: "sha256:7bf09038c121e923c9414e817637103fae01d1971f01b1ea408736f89593d853" }, { adr: "ADR-026", ruling: 8, kind: "superseded", source: "simt", digest: "sha256:7bf09038c121e923c9414e817637103fae01d1971f01b1ea408736f89593d853" }]
---

# ADR-342 — simt-dev does not configure dependency updates

Status: accepted · 2026-12-25

## Context

ADR-026 had `simt init` write `.github/dependabot.yml` once, with one entry per manifest it
detected, and had `simt check` offer the file to a repository that ran GitHub Actions without
one. That put a second product's configuration inside this tool: a renderer, a field in every
ecosystem record, and a finding. The owner of this package asked for that support to be
removed.

## Rulings

1. **`simt init` writes no dependency-update configuration (supersedes ADR-026 rulings 3 to 8,
   narrows ruling 1).** The one `.github` file it creates is the workflow
   `simt-dev-check.yml`. Whether and how dependencies are updated is the repository's choice.
2. **`simt check` does not report a missing dependency-update configuration.** `OPTIONAL` is
   about the workflow alone.
3. **An ecosystem record has no `dependabot` field.** One left in a record under
   `.simt/ecosystems/` is ignored, and the rest of that record stays in force.
4. **What ADR-026 says about ownership stands.** A configuration whose grammar cannot hold a
   region is still a whole file the repository owns, and `check` still reports its absence and
   never its contents. `tsconfig.base.json` depends on both.

## Consequences

- A `.github/dependabot.yml` that an earlier version wrote is the repository's file. No
  command changes or deletes it, and it keeps working. Delete it to stop the pull requests.
- `simt init --json` no longer has a `dependabot` key.
- A repository adopted from now on gets no dependency-update pull requests until it sets up
  an updater itself.

## Rejected

- **Keeping the field in the records as unused data.** Nothing would read it, so nothing
  would notice when it was wrong.
- **Deleting the file from repositories that have it.** They own it, and may have edited it.
