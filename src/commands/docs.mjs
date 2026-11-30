// `simt docs commands` — put the command reference, reference pages, and shipped command
// skill back in step with the spec and MCP registries.
//
// Every generated page is derived from `src/commands/spec.mjs`, `src/docs/capabilities.mjs`,
// and `src/mcp/*.mjs`. When run inside this repository (where `graph/skills.graph.json` and
// `.agents/skills/simt-commands/SKILL.md` exist), those two synced artefacts update in the
// same atomic, previewable, journaled plan so a new command never leaves the skill registry
// or self-adopted copy stale.

import { join } from 'node:path';

import { EXIT, fail, present, writeMode } from '../output/index.mjs';
import { CLI } from '../name.mjs';
import { applyPlan, change, pending } from '../write/plan.mjs';
import { diffField, emitDiffs, readBefore } from '../diff.mjs';
import { commandRoot } from '../repo-root.mjs';
import { DOCS_DIR, renderCommandPages, renderReferencePages } from '../docs/commands.mjs';
import { SKILL_PATH } from '../docs/skill.mjs';
import { digestOfFiles } from '../graph/load.mjs';

const REGISTRY_PATH = 'graph/skills.graph.json';
const ADOPTED_SKILL_PATH = '.agents/skills/simt-commands/SKILL.md';

/** Update the vendored `simt-commands` bytes and sha256 in the registry when present. */
function syncSkillRegistry(rawRegistry, skillText) {
  let doc;
  try {
    doc = JSON.parse(rawRegistry);
  } catch {
    return null;
  }
  const entry = doc?.skills?.find((skill) => skill?.name === 'simt-commands');
  const source = entry?.sources?.find((src) => src?.repo === 'simt-dev' && src?.path === 'skills/simt-commands');
  if (!entry || !source) return null;
  const buf = Buffer.from(skillText, 'utf8');
  const bytes = buf.byteLength;
  const sha256 = digestOfFiles([['SKILL.md', buf]]);
  entry.bytes = bytes;
  source.bytes = bytes;
  source.sha256 = sha256;
  return `${JSON.stringify(doc, null, 2)}\n`;
}

export async function docsCommand(sub, args, flags) {
  if (sub !== 'commands') {
    return fail(
      `unknown docs page \`${sub}\``,
      EXIT.USAGE,
      `run: ${CLI} docs commands`,
    );
  }
  const root = commandRoot(flags);
  const pages = new Map([...renderCommandPages(), ...renderReferencePages()]);
  const skillText = pages.get(SKILL_PATH);

  // Sync the vendored skill registry digest and self-adopted copy only when those files
  // already exist in `root`, keeping clean temp-dir runs focused on rendered pages.
  if (skillText !== undefined) {
    const rawRegistry = await readBefore(join(root, REGISTRY_PATH)).catch(() => null);
    if (rawRegistry !== null) {
      const updatedRegistry = syncSkillRegistry(rawRegistry, skillText);
      if (updatedRegistry !== null) pages.set(REGISTRY_PATH, updatedRegistry);
    }
    const adoptedSkill = await readBefore(join(root, ADOPTED_SKILL_PATH)).catch(() => null);
    if (adoptedSkill !== null) pages.set(ADOPTED_SKILL_PATH, skillText);
  }

  const changes = [];
  for (const [path, after] of pages) {
    let before;
    try {
      before = await readBefore(join(root, path));
    } catch (error) {
      return fail(
        `${path} could not be read: ${error.message}`,
        EXIT.FAIL,
        `fix the file's permissions, then re-run: ${CLI} docs commands`,
      );
    }
    changes.push(
      change({
        path,
        before,
        after,
        owner: 'docs commands',
        reason: 'the command reference follows the spec',
      }),
    );
  }

  const stale = pending(changes);
  const mode = writeMode(flags);
  const payload = {
    ok: true,
    command: 'docs',
    page: 'commands',
    root,
    files: [...pages.keys()],
    action: stale.length === 0 ? 'unchanged' : 'write',
    written: mode.apply && stale.length > 0,
  };

  if (stale.length === 0) {
    present(payload, () => `current  ${DOCS_DIR}`, flags);
    return EXIT.OK;
  }

  if (!mode.apply) {
    present(
      { ...payload, ...diffField(changes, flags) },
      () =>
        `plan  ${DOCS_DIR}: ${stale.map((c) => c.path).join(', ')}${
          mode.dryRun ? ' (--dry-run)' : ' (re-run with --yes to write)'
        }`,
      flags,
    );
    emitDiffs(changes, flags);
    return EXIT.OK;
  }

  await applyPlan(root, changes, { mode, label: 'docs commands' });
  present(
    { ...payload, ...diffField(changes, flags) },
    () => `write  ${DOCS_DIR}  (${stale.length} file${stale.length === 1 ? '' : 's'})`,
    flags,
  );
  emitDiffs(changes, flags);
  return EXIT.OK;
}
