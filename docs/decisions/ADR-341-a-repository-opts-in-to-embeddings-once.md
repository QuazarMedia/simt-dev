---
simt-affects: ["src/local/config.mjs", "src/brief/assemble.mjs", "src/brief/multi.mjs", "src/commands/map.mjs", "src/agenthooks/prompt.mjs"]
simt-supersedes: [{ adr: "ADR-131", ruling: 2, kind: "narrowed", digest: "sha256:f625ba07caa2c373a147c67252c8127ded224839af1f6435c5dd608474ad53d0" }, { adr: "ADR-278", ruling: 1, kind: "narrowed", digest: "sha256:523742e3181b4a1b91f74160943e9a0c11c873ac16540190628477385574b44e" }, { adr: "ADR-278", ruling: 2, kind: "narrowed", digest: "sha256:523742e3181b4a1b91f74160943e9a0c11c873ac16540190628477385574b44e" }]
---
# ADR-341 — A repository opts in to embeddings once

Status: accepted · 2026-12-24

## Context

ADR-131 ruling 2 and ADR-278 load vectors only for a run that asks for embeddings. The only
way to ask was `--embed` on `simt map`. `simt brief` refuses the flag, and the prompt hook
and MCP have no setting for it, so the packets agents read never used the vectors a
repository had built. Neither the hook nor most agents would pass a flag if there were one.

## Rulings

1. **`local.embed.use` in the manifest is an explicit request for embeddings.** It is a
   boolean and defaults to false. When it is true, every surface that ranks files uses the
   channel: `simt map`, `simt brief`, the prompt hook, and their MCP tools. `--embed` still
   asks for a single run. This narrows ADR-131 ruling 2 and ADR-278 rulings 1 and 2 only in
   what counts as a request.
2. **Configuring a model is not a request.** Without `local.embed.use` or `--embed`, a run
   reads no vector, loads no encoder and opens no socket, and its ranking is unchanged.
3. **The opt-in covers the builtin model and loopback endpoints.** It never contacts a remote
   endpoint. That still takes `--allow-remote` on each run (ADR-075, ADR-204).
4. **An opted-in run always answers.** When the adapter or the vectors are missing, or the
   encoder is not ready within the surface's time limit, the run returns the ranking it would
   return without embeddings and says once why they were not used. Nothing is substituted for
   the missing adapter (ADR-292).

## Consequences

- One committed line changes the ranking for everyone who works in the repository and has the
  adapter and vectors. Someone without them gets the ranking without embeddings, and the
  reason, so two machines can rank the same tree differently. That is why the key is off by
  default.
- Whether embeddings ship on by default is a separate release decision. This record does not
  make it.

## Rejected

- **A flag on every command.** The hook and most agents would never pass it.
- **Treating a configured model as the request.** Repositories that configured one to measure
  it would change ranking on upgrade.
