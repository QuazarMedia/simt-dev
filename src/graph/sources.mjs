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
import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

import { PACKAGE_NAME } from '../name.mjs';
import { detailsOf, finding } from '../report.mjs';
import { readFrontmatter } from '../text/frontmatter.mjs';
import { PACKAGE_ROOT } from '../workspace.mjs';

/** A vendored body that this package ships, and so is read from the package root. */
const isPackageBody = (skill, source) => Boolean(skill.vendored) && source.repo === PACKAGE_NAME;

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
  if (isPackageBody(skill, source)) return { full: join(PACKAGE_ROOT, source.path) };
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
 * What a failed read of a body means, in the reader's words. Every code used to end in
 * "registry points at a path that does not exist", which is the wrong diagnosis for a
 * permission, a loop, a file in the middle of the path and a directory with no SKILL.md,
 * and sends the reader to fix the registry when the repository is what is wrong.
 */
async function diskProblem(error, full) {
  switch (error.code) {
    case 'ENOENT': {
      const link = await lstat(full).catch(() => null);
      return link?.isSymbolicLink()
        ? 'is a symlink whose target does not exist'
        : 'does not exist; the registry names a body the repository does not hold';
    }
    case 'ENOTDIR':
      return 'cannot be reached: a parent of that path is a file, not a directory';
    case 'EACCES':
    case 'EPERM':
      return 'cannot be read: permission denied';
    case 'ELOOP':
      return 'cannot be read: it is a chain of symlinks that loop';
    case 'EISDIR':
      return 'cannot be read as a file: it is a directory';
    case 'NOT_A_SKILL':
      return 'is neither a file nor a directory, so it is not a skill';
    case 'NO_SKILL_MD':
      return 'is a directory with no SKILL.md, so it is not a skill';
    default:
      return `could not be read (${error.code ?? error.message})`;
  }
}

/** Files an operating system or an editor leaves behind, which no author put in a skill. */
const JUNK = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini|\._.+|.+~|.+\.sw[a-p])$/;

/** The name a body's own SKILL.md gives it, or null when it gives none. */
async function bodyName(full, body) {
  try {
    const text = await readFile(body.flat ? full : join(full, 'SKILL.md'), 'utf8');
    const { meta } = readFrontmatter(text);
    return typeof meta.name === 'string' && meta.name.trim() !== '' ? meta.name.trim() : null;
  } catch {
    return null;
  }
}

async function holdsSkillMd(dir) {
  try {
    return (await stat(join(dir, 'SKILL.md'))).isFile();
  } catch {
    return false;
  }
}

/**
 * Compare declared sizes against the filesystem.
 *
 * Every declared source ends in exactly one of three lists: measured, unmeasured (it lives
 * somewhere this machine does not have, which is absence and not drift), or unreadable (it
 * should be here and could not be read, which is an error). A caller that wants to know
 * whether the byte counts were checked reads the lists, not a flag.
 *
 * What is measured is also compared to what the registry says about it: the name its
 * SKILL.md gives it, the entries inside it that are links, and the skill directories that
 * sit beside it and that nothing names.
 *
 * @param {{skills?: object[]}} registry
 * @param {string|null} workspaceRoot
 * @param {{noWorkspace?: string}} [options]
 */
export async function lintSourcesOnDisk(registry, workspaceRoot, { noWorkspace } = {}) {
  const findings = [];
  const measured = [];
  const unmeasured = [];
  const unreadable = [];
  const located = [];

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
      located.push({ ...entry, full: found.full, owned: !isPackageBody(skill, source) });

      let body;
      try {
        body = await measureSkill(found.full, { followLinks: false });
      } catch (error) {
        findings.push(finding({ code: 'source-unreadable', subject: at, detail: `${at}: ${await diskProblem(error, found.full)}` }));
        unreadable.push({ ...entry, reason: String(error.code ?? error.message) });
        continue;
      }
      measured.push({ ...entry, bytes: body.bytes, sha256: body.sha256 });

      // The estate fans a body out through symlinks, so the entry point may be one; what
      // may not be is a link INSIDE the body, whose bytes live somewhere the registry's
      // count and digest do not reach.
      if (body.links.length > 0) {
        findings.push(
          finding({
            code: 'source-link',
            subject: at,
            detail:
              `${at}: contains ${body.links.length === 1 ? 'a symlink' : 'symlinks'} (${body.links.join(', ')}); ` +
              'a body is counted by the files inside it and a link points at bytes outside it, so replace each with the file it points at',
          }),
        );
      }
      const junk = body.listing.filter((file) => JUNK.test(basename(file.path)));
      const hint =
        junk.length === 0
          ? ''
          : `; the body includes ${junk.map((file) => `${file.path} (${file.bytes} bytes)`).join(', ')}, which is probably the difference, so delete it`;
      if (typeof source.bytes === 'number' && source.bytes !== body.bytes) {
        // The delta is computed here, not in `measureSkill`: that function measures
        // one path and knows nothing about the declaration it is being compared with.
        const delta = body.bytes - source.bytes;
        findings.push(
          finding({
            code: 'source-bytes-drift',
            subject: at,
            detail: `${at}: declared ${source.bytes} bytes, on disk ${body.bytes} (${delta > 0 ? '+' : ''}${delta})${hint}`,
          }),
        );
      }
      // A digest is the identity when one is declared: two bodies of the same size are
      // the case a byte count cannot separate, and this is the check that does.
      if (typeof source.sha256 === 'string' && source.sha256 !== body.sha256) {
        findings.push(
          finding({
            code: 'source-digest-drift',
            subject: at,
            detail: `${at}: declared sha256 ${source.sha256.slice(0, 12)}…, on disk ${body.sha256.slice(0, 12)}…${hint}`,
          }),
        );
      }
      // Only the roles that are this skill's own body: a stub or a deprecated source is
      // the retired name it points away from, and carries the old one on purpose.
      if (['canonical', 'variant', 'duplicate'].includes(source.role)) {
        const named = await bodyName(found.full, body);
        if (named !== null && named !== skill.name) {
          findings.push(
            finding({
              code: 'source-name-mismatch',
              subject: at,
              detail:
                `${at}: the registry calls this skill "${skill.name}" and its SKILL.md calls it "${named}"; ` +
                'a client resolves the SKILL.md name, so make the two the same',
            }),
          );
        }
      }
    }
  }

  findings.push(...(await unregisteredSkills(located)));

  // What was not measured is one warning for the file, named by skill: a repository label
  // with no source attached is not something a reader can act on, and one line per source
  // is the 38-ENOENT wall ADR-014 rules out.
  if (unmeasured.length > 0) {
    const declared = measured.length + unmeasured.length + unreadable.length;
    const skills = [...new Set(unmeasured.map((entry) => entry.skill))].sort();
    const absent = [...new Set(unmeasured.filter((e) => e.reason.startsWith('repository ')).map((e) => e.repo))].sort();
    findings.push(
      finding({
        code: 'sources-unmeasured',
        severity: 'warning',
        subject: skills.join(', '),
        detail:
          `${unmeasured.length} of ${declared} declared sources were not measured, so their byte counts are unchecked: ` +
          `${skills.join(', ')}${absent.length > 0 ? ` (repositories not in the workspace: ${absent.join(', ')})` : ''}`,
      }),
    );
  }
  return { findings, errors: detailsOf(findings, 'error'), warnings: detailsOf(findings, 'warning'), measured, unmeasured, unreadable };
}

/**
 * The skill directories that sit beside a registered body and that no source names.
 *
 * A registry that says which skills a workspace holds is false the moment one is added
 * without it, and the skill is then unreachable by resolution with nothing to say so. Only
 * the directories next to a body that was located are looked at, so a repository the
 * workspace does not hold is not searched, and only a directory holding a SKILL.md counts,
 * so a folder of notes beside the skills is not a finding. A body this package ships is
 * not looked beside: a consumer vendoring one of them does not own the directory the
 * others live in. A link to a registered body is that body, so the comparison is on the
 * real path - the estate keeps the same skill under several agents' directories.
 */
async function unregisteredSkills(located) {
  const real = async (path) => realpath(path).catch(() => path);
  const named = new Set(await Promise.all(located.map((entry) => real(entry.full))));
  const parents = new Map();
  for (const entry of located) {
    if (!entry.owned) continue;
    const parent = dirname(entry.full);
    if (!parents.has(parent)) parents.set(parent, { repo: entry.repo, rel: dirname(entry.path) });
  }
  const findings = [];
  for (const [parent, { repo, rel }] of [...parents].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    let entries;
    try {
      entries = await readdir(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = join(parent, entry.name);
      if (!(await holdsSkillMd(full)) || named.has(await real(full))) continue;
      const where = rel === '.' ? repo : `${repo}/${rel}`;
      findings.push(
        finding({
          code: 'skill-unregistered',
          subject: `${where}/${entry.name}`,
          detail: `${where}/${entry.name}: it holds a SKILL.md, but no registry source names it; add it to the registry or move it out of ${where}`,
        }),
      );
    }
  }
  return findings;
}

/**
 * SKILL.md plus every file beneath the skill directory.
 *
 * A link inside the body is followed by default, because that is what installing it copies;
 * `followLinks: false` leaves it out of the count and the digest and names it in `links`,
 * which is what the lint needs, since a link points at bytes that are not in the body.
 * Handles both layouts: a directory containing SKILL.md, and the flat
 * `skills/<name>.md` form one repository still uses (ADR-009 says that will be
 * wrapped, so lint reports it rather than accepting it silently).
 */
export async function measureSkill(full, { followLinks = true } = {}) {
  const info = await stat(full);

  if (info.isFile()) {
    const data = await readFile(full);
    return {
      bytes: data.byteLength,
      files: 1,
      flat: true,
      sha256: digestOfFiles([['', data]]),
      links: [],
      listing: [{ path: basename(full), bytes: data.byteLength }],
    };
  }
  if (!info.isDirectory()) {
    throw Object.assign(new Error(`${full} is neither a file nor a directory`), { code: 'NOT_A_SKILL' });
  }

  const contents = [];
  const links = [];
  const walk = async (dir, prefix) => {
    const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const child = join(dir, entry.name);
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isSymbolicLink() && !followLinks) {
        links.push(rel);
        continue;
      }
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
  const listing = contents.map(([path, data]) => ({ path, bytes: data.byteLength }));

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

  return { bytes, files, flat: false, sha256, links, listing };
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
