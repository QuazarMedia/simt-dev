// Measuring the bodies a registry declares, and saying which ones could not be measured.
//
// Sizing rule: a skill's `bytes` is SKILL.md plus every reference file beneath it.
// Measured, never asserted. `.cursor/skills`, `.claude/skills` and `.agents/skills`
// are frequently symlink pairs, so the same body is reachable by two paths; sources
// are measured once per declared source and never double-counted.
//
// One question is answered here and nowhere else: where does a declared source live on
// THIS machine? The byte check and the conformance pass both need the answer, and each
// used to work it out for itself, which is how one of them came to depend on what the
// checkout directory was called.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';

import { PACKAGE_NAME } from '../name.mjs';
import { PACKAGE_ROOT } from '../workspace.mjs';

/**
 * Where a declared source is on this machine, or why it is not anywhere.
 *
 * A vendored skill's source lives in a workspace member - a path that will not exist in a
 * lone clone of this package, so verifying it against the workspace filesystem is the
 * wrong check there. The exception is a source whose repo is this package itself: that body
 * ships with the package root, which is on disk on every machine, so its declared bytes
 * are verifiable everywhere. Skipping every vendored node was how a 4161-byte declaration
 * outlived a 6689-byte body (simt-commands, 2026-11) and `skills install` refused every
 * consumer.
 *
 * @param {object} skill
 * @param {{repo: string, path: string}} source
 * @param {string|null} workspaceRoot
 * @param {string} [noWorkspace] what to say when there is no workspace to look in
 * @returns {{full: string}|{reason: string}}
 */
export function locateSource(skill, source, workspaceRoot, noWorkspace = 'no workspace is configured') {
  if (skill.vendored && source.repo === PACKAGE_NAME) return { full: join(PACKAGE_ROOT, source.path) };
  if (workspaceRoot === null || workspaceRoot === undefined) return { reason: noWorkspace };
  if (!existsSync(workspaceRoot)) return { reason: `the workspace ${workspaceRoot} does not exist` };
  // A repository the workspace does not hold cannot be measured: its absence is absence,
  // not drift - the lone-clone rule, per repository.
  if (!existsSync(join(workspaceRoot, source.repo))) return { reason: `repository ${source.repo} is not in the workspace` };
  const full = resolve(workspaceRoot, source.repo, source.path);
  const inside = relative(workspaceRoot, full);
  if (inside === '' || inside.startsWith('..') || isAbsolute(inside)) {
    return { reason: `its path leaves the workspace (${source.repo}/${source.path})` };
  }
  return { full };
}

/**
 * Compare declared sizes against the filesystem.
 *
 * Every declared source ends in exactly one of three lists: measured, unmeasured (it lives
 * somewhere this machine does not have, which is absence and not drift), or unreadable (it
 * should be here and could not be read, which is an error). A caller that wants to know
 * whether the byte counts were checked reads the lists, not a flag.
 *
 * @param {{skills?: object[]}} registry
 * @param {string|null} workspaceRoot
 * @param {{noWorkspace?: string}} [options]
 */
export async function lintSourcesOnDisk(registry, workspaceRoot, { noWorkspace } = {}) {
  const errors = [];
  const warnings = [];
  const measured = [];
  const unmeasured = [];
  const unreadable = [];

  for (const skill of registry.skills ?? []) {
    for (const source of skill.sources ?? []) {
      if (!source.repo || !source.path) continue;
      const at = `${skill.name}: ${source.repo}/${source.path}`;
      const entry = { skill: skill.name, repo: source.repo, path: source.path };
      const found = locateSource(skill, source, workspaceRoot, noWorkspace);
      if (found.full === undefined) {
        unmeasured.push({ ...entry, reason: found.reason });
        continue;
      }

      let body;
      try {
        body = await measureSkill(found.full);
      } catch (error) {
        errors.push(`${at}: ${error.code ?? error.message} (registry points at a path that does not exist)`);
        unreadable.push({ ...entry, reason: String(error.code ?? error.message) });
        continue;
      }
      measured.push({ ...entry, bytes: body.bytes, sha256: body.sha256 });
      if (typeof source.bytes === 'number' && source.bytes !== body.bytes) {
        // The delta is computed here, not in `measureSkill`: that function measures
        // one path and knows nothing about the declaration it is being compared with.
        const delta = body.bytes - source.bytes;
        errors.push(
          `${at}: declared ${source.bytes} bytes, on disk ${body.bytes} (${delta > 0 ? '+' : ''}${delta})`,
        );
      }
      // A digest is the identity when one is declared: two bodies of the same size are
      // the case a byte count cannot separate, and this is the check that does.
      if (typeof source.sha256 === 'string' && source.sha256 !== body.sha256) {
        errors.push(
          `${at}: declared sha256 ${source.sha256.slice(0, 12)}…, on disk ${body.sha256.slice(0, 12)}…`,
        );
      }
      if (!source.bytes) warnings.push(`${at}: no declared bytes to compare against`);
    }
  }

  // What was not measured is one warning for the file, named by skill: a repository label
  // with no source attached is not something a reader can act on, and one line per source
  // is the 38-ENOENT wall ADR-014 rules out.
  if (unmeasured.length > 0) {
    const declared = measured.length + unmeasured.length + unreadable.length;
    const skills = [...new Set(unmeasured.map((entry) => entry.skill))].sort();
    const absent = [...new Set(unmeasured.filter((e) => e.reason.startsWith('repository ')).map((e) => e.repo))].sort();
    warnings.push(
      `${unmeasured.length} of ${declared} declared sources were not measured, so their byte counts are unchecked: ` +
        `${skills.join(', ')}${absent.length > 0 ? ` (repositories not in the workspace: ${absent.join(', ')})` : ''}`,
    );
  }
  return { errors, warnings, measured, unmeasured, unreadable };
}

/**
 * SKILL.md plus every file beneath the skill directory.
 * Handles both layouts: a directory containing SKILL.md, and the flat
 * `skills/<name>.md` form one repository still uses (ADR-009 says that will be
 * wrapped, so lint reports it rather than accepting it silently).
 */
export async function measureSkill(full) {
  const info = await stat(full);

  if (info.isFile()) {
    const data = await readFile(full);
    return { bytes: data.byteLength, files: 1, flat: true, sha256: digestOfFiles([['', data]]) };
  }
  if (!info.isDirectory()) {
    throw Object.assign(new Error(`${full} is neither a file nor a directory`), { code: 'NOT_A_SKILL' });
  }

  const contents = [];
  const walk = async (dir, prefix) => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const child = join(dir, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        await walk(child, rel);
        continue;
      }
      contents.push([rel, await readFile(child)]);
    }
  };
  await walk(full, '');
  const bytes = contents.reduce((sum, [, data]) => sum + data.byteLength, 0);
  const files = contents.length;
  const sha256 = digestOfFiles(contents);

  // Confirm the entry point exists, because a directory of reference files
  // without SKILL.md is not a skill.
  //
  // `flat` means one thing only: this entry has no SKILL.md to read. It is NOT
  // "has a .md file sitting beside SKILL.md" - a `checklist.md` reference in the
  // same directory is a reference, and treating it as a flat layout made install
  // try to readFile() a directory.
  let hasEntry = false;
  try {
    await stat(join(full, 'SKILL.md'));
    hasEntry = true;
  } catch {
    hasEntry = false;
  }
  if (!hasEntry) {
    throw Object.assign(new Error(`${full} has no SKILL.md entry point`), { code: 'NO_SKILL_MD' });
  }

  return { bytes, files, flat: false, sha256 };
}

/**
 * One digest over a skill body: every file's relative path, length and bytes, in sorted
 * order. Path and length are in the hash so moving a byte between two files or renaming
 * one changes it; the content is in the hash so two same-size bodies do not collide.
 */
export function digestOfFiles(files) {
  const hash = createHash('sha256');
  for (const [rel, data] of [...files].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    hash.update(`${rel}\0${data.byteLength}\0`, 'utf8');
    hash.update(data);
  }
  return hash.digest('hex');
}
