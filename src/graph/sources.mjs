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

/**
 * Which resolver answers for a registry source: a vendored body that this package ships is read
 * from the package root, any other from the workspace member that holds it.
 */
const isPackageBody = (skill, source) => Boolean(skill.vendored) && source.repo === PACKAGE_NAME;

/**
 * The three places a pin can name, each as a function from a pin to where it is on this
 * machine, or why it is not anywhere.
 *
 * - `package`: a body this package ships, which is on disk on every machine. Skipping every
 *   vendored node was how a 4161-byte declaration outlived a 6689-byte body (simt-commands,
 *   2026-11) and `skills install` refused every consumer.
 * - `workspace`: `repo/path` under the directory that CONTAINS the repositories. A repository
 *   the workspace does not hold cannot be measured: its absence is absence, not drift - the
 *   lone-clone rule, per repository.
 * - `repository`: a path inside the repository being operated on, such as the copy of a skill
 *   `skills install` wrote.
 *
 * Built from the resolved context, so one run asks every pin the same question.
 *
 * @param {{root?: string|null, workspace?: {root: string|null, error?: string|null}|null}} [context]
 * @param {{packageRoot?: string}} [options]
 */
export function pinResolvers({ root = null, workspace = null } = {}, { packageRoot = PACKAGE_ROOT } = {}) {
  // A workspace that could not be resolved is not a directory to look in, and the reader has
  // already been told why.
  const unresolved = Boolean(workspace?.error);
  const workspaceRoot = unresolved ? null : (workspace?.root ?? null);
  const noWorkspace = unresolved ? 'the workspace could not be resolved (see the error above)' : 'no workspace is configured';
  const inside = (base, full) => {
    const rel = relative(base, full);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  return {
    package: ({ path }) => ({ full: join(packageRoot, path) }),
    workspace: ({ repo, path }) => {
      if (workspaceRoot === null) return { reason: noWorkspace };
      if (!existsSync(workspaceRoot)) return { reason: `the workspace ${workspaceRoot} does not exist` };
      if (!existsSync(join(workspaceRoot, repo))) return { reason: `repository ${repo} is not in the workspace` };
      const full = resolve(workspaceRoot, repo, path);
      if (!inside(workspaceRoot, full)) return { reason: `its path leaves the workspace (${repo}/${path})` };
      return { full };
    },
    repository: ({ path }) => {
      if (root === null) return { reason: 'no repository is resolved' };
      const full = resolve(root, path);
      if (!inside(root, full)) return { reason: `its path leaves the repository (${path})` };
      if (!existsSync(full)) return { reason: 'it does not exist in the repository' };
      return { full };
    },
  };
}

/**
 * A registry source as a pin: what it is, where it is read from, and what it declares.
 *
 * `kind` names the finding codes (`source-bytes-drift`), `label` is how the reader's words
 * name it, and `digest` is the declared identity the measurement is compared to, when one
 * is declared.
 */
export function sourcePin(skill, source) {
  return {
    kind: 'source',
    label: `${skill.name}: ${source.repo}/${source.path}`,
    in: isPackageBody(skill, source) ? 'package' : 'workspace',
    repo: source.repo,
    path: source.path,
    bytes: source.bytes,
    digest: typeof source.sha256 === 'string' ? { key: 'sha256', label: 'sha256', value: source.sha256, abbreviate: true } : null,
    followLinks: false,
  };
}

/**
 * Where a registry source is on this machine, or why it is not anywhere.
 *
 * @returns {{full: string}|{reason: string}}
 */
export function locateSource(skill, source, resolvers) {
  const pin = sourcePin(skill, source);
  return resolvers[pin.in](pin);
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
 * Measure every pin against the body it names, and say which could not be measured.
 *
 * A pin is `{kind, label, in, repo, path, bytes, digest, followLinks, remedy}`: where it points
 * (the resolver `in` answers for it), what it declares, how to measure what it points at, and
 * what to do when it has drifted.
 * Every pin ends in exactly one of three states: measured, unmeasured (it lives somewhere this
 * machine does not have, which is absence and not drift), or unreadable (it should be here
 * and could not be read, which is an error). A caller that wants to know whether the byte
 * counts were checked reads the states, not a flag.
 *
 * The registry's sources and a repository's `localSkills` records are both pins, and this is
 * the one place either is compared with a body on disk, so a size or a digest is judged the
 * same way wherever it was declared.
 *
 * @param {object[]} pins
 * @param {Record<string, (pin: object) => ({full: string}|{reason: string})>} resolvers
 * @returns {Promise<{pin: object, state: 'measured'|'unmeasured'|'unreadable', full?: string,
 *   body?: object, reason?: string, findings: object[]}[]>}
 */
export async function verifyPins(pins, resolvers) {
  const results = [];
  for (const pin of pins) {
    const found = resolvers[pin.in](pin);
    if (found.full === undefined) {
      results.push({ pin, state: 'unmeasured', reason: found.reason, findings: [] });
      continue;
    }

    let body;
    try {
      body = await measureSkill(found.full, { followLinks: pin.followLinks });
    } catch (error) {
      results.push({
        pin,
        state: 'unreadable',
        full: found.full,
        reason: String(error.code ?? error.message),
        findings: [
          finding({
            code: `${pin.kind}-unreadable`,
            subject: pin.label,
            detail: `${pin.label}: ${await diskProblem(error, found.full)}`,
            remedy: pin.remedy ?? null,
          }),
        ],
      });
      continue;
    }

    const findings = [];
    // The estate fans a body out through symlinks, so the entry point may be one; what
    // may not be is a link INSIDE the body, whose bytes live somewhere the registry's
    // count and digest do not reach.
    if (body.links.length > 0) {
      findings.push(
        finding({
          code: `${pin.kind}-link`,
          subject: pin.label,
          detail:
            `${pin.label}: contains ${body.links.length === 1 ? 'a symlink' : 'symlinks'} (${body.links.join(', ')}); ` +
            'a body is counted by the files inside it and a link points at bytes outside it, so replace each with the file it points at',
        }),
      );
    }
    const junk = body.listing.filter((file) => JUNK.test(basename(file.path)));
    const hint =
      junk.length === 0
        ? ''
        : `; the body includes ${junk.map((file) => `${file.path} (${file.bytes} bytes)`).join(', ')}, which is probably the difference, so delete it`;
    if (typeof pin.bytes === 'number' && pin.bytes !== body.bytes) {
      // The delta is computed here, not in `measureSkill`: that function measures
      // one path and knows nothing about the declaration it is being compared with.
      const delta = body.bytes - pin.bytes;
      findings.push(
        finding({
          code: `${pin.kind}-bytes-drift`,
          subject: pin.label,
          detail: `${pin.label}: declared ${pin.bytes} bytes, on disk ${body.bytes} (${delta > 0 ? '+' : ''}${delta})${hint}`,
          remedy: pin.remedy ?? null,
        }),
      );
    }
    // A digest is the identity when one is declared: two bodies of the same size are
    // the case a byte count cannot separate, and this is the check that does.
    if (pin.digest !== null && pin.digest.value !== body[pin.digest.key]) {
      // A full-length digest is shown by its first twelve characters, which is what a reader
      // compares by eye; a pin that is already that short is shown whole.
      const shown = (digest) => (pin.digest.abbreviate ? `${digest.slice(0, 12)}…` : digest);
      findings.push(
        finding({
          code: `${pin.kind}-digest-drift`,
          subject: pin.label,
          detail: `${pin.label}: declared ${pin.digest.label} ${shown(pin.digest.value)}, on disk ${shown(body[pin.digest.key])}${hint}`,
          remedy: pin.remedy ?? null,
        }),
      );
    }
    results.push({ pin, state: 'measured', full: found.full, body, findings });
  }
  return results;
}

/**
 * Compare the registry's declared sizes and digests against the filesystem.
 *
 * Each declared source is a pin (`verifyPins`). What is measured is also compared to what the
 * registry says about it: the name its SKILL.md gives it, and the skill directories that sit
 * beside it and that nothing names.
 *
 * @param {{skills?: object[]}} registry
 * @param {Record<string, Function>} resolvers from `pinResolvers`
 */
export async function lintSourcesOnDisk(registry, resolvers) {
  const findings = [];
  const measured = [];
  const unmeasured = [];
  const unreadable = [];
  const located = [];

  const declared = [];
  for (const skill of registry.skills ?? []) {
    for (const source of skill.sources ?? []) {
      if (source.repo && source.path) declared.push({ skill, source, pin: sourcePin(skill, source) });
    }
  }
  const results = await verifyPins(declared.map((entry) => entry.pin), resolvers);

  for (const [index, result] of results.entries()) {
    const { skill, source } = declared[index];
    const entry = { skill: skill.name, repo: source.repo, path: source.path };
    if (result.state === 'unmeasured') {
      unmeasured.push({ ...entry, reason: result.reason });
      continue;
    }
    located.push({ ...entry, full: result.full, owned: result.pin.in !== 'package' });
    findings.push(...result.findings);
    if (result.state === 'unreadable') {
      unreadable.push({ ...entry, reason: result.reason });
      continue;
    }
    const { body } = result;
    measured.push({ ...entry, bytes: body.bytes, sha256: body.sha256 });

    // Only the roles that are this skill's own body: a stub or a deprecated source is
    // the retired name it points away from, and carries the old one on purpose.
    if (['canonical', 'variant', 'duplicate'].includes(source.role)) {
      const named = await bodyName(result.full, body);
      if (named !== null && named !== skill.name) {
        findings.push(
          finding({
            code: 'source-name-mismatch',
            subject: result.pin.label,
            detail:
              `${result.pin.label}: the registry calls this skill "${skill.name}" and its SKILL.md calls it "${named}"; ` +
              'a client resolves the SKILL.md name, so make the two the same',
          }),
        );
      }
    }
  }

  findings.push(...(await unregisteredSkills(located)));

  // What was not measured is one warning for the file, named by skill: a repository label
  // with no source attached is not something a reader can act on, and one line per source
  // is the 38-ENOENT wall ADR-014 rules out.
  if (unmeasured.length > 0) {
    const total = measured.length + unmeasured.length + unreadable.length;
    const skills = [...new Set(unmeasured.map((entry) => entry.skill))].sort();
    const absent = [...new Set(unmeasured.filter((e) => e.reason.startsWith('repository ')).map((e) => e.repo))].sort();
    findings.push(
      finding({
        code: 'sources-unmeasured',
        severity: 'warning',
        subject: skills.join(', '),
        detail:
          `${unmeasured.length} of ${total} declared sources were not measured, so their byte counts are unchecked: ` +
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
 * The twelve-character digest a `localSkills` record keeps of a skill's entry point.
 *
 * The entry point alone, not the body: the record's `bytes` already counts the whole body,
 * and this is the cheap way to see that SKILL.md itself is the one that was recorded. Every
 * writer and reader of the record calls this, so the digest cannot mean two things.
 */
export const entryDigest = (data) => createHash('sha256').update(data).digest('hex').slice(0, 12);

/**
 * SKILL.md plus every file beneath the skill directory.
 *
 * A link inside the body is followed by default, because that is what installing it copies;
 * `followLinks: false` leaves it out of the count and the digest and names it in `links`,
 * which is what the lint needs, since a link points at bytes that are not in the body.
 * `entrySha` is the `localSkills` digest (`entryDigest`) of SKILL.md, or of the flat file itself.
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
      entrySha: entryDigest(data),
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

  // A SKILL.md that is itself a link is left out of `contents` when links are not followed,
  // and it is still the entry point the record's digest is of.
  const entry = contents.find(([rel]) => rel === 'SKILL.md')?.[1] ?? (await readFile(join(full, 'SKILL.md')));
  return { bytes, files, flat: false, sha256, entrySha: entryDigest(entry), links, listing };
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
