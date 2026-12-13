// Walking the registry to the files on disk, so the conformance checker sees text.
//
// `graph lint` already resolves every skill to a path and measures it; this module does
// the same walk for a different reason - it needs the bytes, not the count - and it is
// separate rather than folded into that pass because one of the two questions may run
// without the other. The two share `locateSource`, because a skill is on this machine or
// it is not whichever question is asking.

import { readFile, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';

import { detailsOf, finding } from '../report.mjs';
import { checkSkillFindings } from './spec.mjs';
import { locateSource, pinResolvers } from './sources.mjs';

/**
 * Check every skill the registry names against the Agent Skills specification.
 *
 * Only the canonical source is checked, because a skill with two bodies would give two
 * answers to one question and the reader would have to know which is which. A skill
 * whose body cannot be read is a warning and not an error: the registry pass already
 * reports a path that does not exist as an error, and saying it twice with two exit
 * paths is the "two commands, two answers" defect this repository exists to end.
 *
 * A skill whose source is not on this machine (its repository is not in the workspace)
 * is not read at all, and the skills so skipped are one warning that names them. The
 * number checked is therefore the number of bodies this machine holds, which is the same
 * whatever the checkout directory is called.
 *
 * @param {{skills: object[]}} registry
 * @param {string|null|Record<string, Function>} where a workspace directory, null for none, or
 *   the resolvers the registry pass already used (`pinResolvers`), so both passes read the
 *   same places
 * @returns {Promise<{findings: object[], errors: string[], warnings: string[], checked: number, unchecked: string[]}>}
 */
export async function lintSpec(registry, where) {
  const resolvers = typeof where === 'object' && where !== null ? where : pinResolvers({ workspace: { root: where ?? null } });
  const findings = [];
  const unchecked = [];
  let checked = 0;
  const unreadable = (at, detail) => finding({ code: 'spec-unchecked', severity: 'warning', subject: at, detail: `${at}: ${detail}` });

  for (const skill of registry.skills ?? []) {
    const source = (skill.sources ?? []).find((s) => s.role === 'canonical');
    if (!source?.repo || !source?.path) continue;
    const at = `${skill.name}: ${source.repo}/${source.path}`;
    const located = locateSource(skill, source, resolvers);
    if (located.full === undefined) {
      unchecked.push(skill.name);
      continue;
    }
    const full = located.full;

    let info;
    try {
      info = await stat(full);
    } catch {
      findings.push(unreadable(at, 'the conformance pass could not read it; the registry pass above reports the path'));
      continue;
    }

    // A skill directory holds its instructions in SKILL.md. A single file is the flat
    // form ADR-009 says will be wrapped: it is still checked, because its frontmatter
    // breaks the same rules, and the file name is reported as one of them.
    const file = info.isDirectory() ? join(full, 'SKILL.md') : full;
    let text;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      findings.push(unreadable(at, 'no SKILL.md in the directory, so there is nothing to check'));
      continue;
    }

    findings.push(
      ...checkSkillFindings({
        directoryName: info.isDirectory() ? basename(full) : undefined,
        fileName: basename(file),
        text,
        at,
      }),
    );
    checked += 1;
  }
  if (unchecked.length > 0) {
    const names = [...unchecked].sort().join(', ');
    findings.push(
      finding({
        code: 'spec-unchecked',
        severity: 'warning',
        subject: names,
        detail:
          `${unchecked.length} skills were not checked against the specification, because their canonical source ` +
          `is not on this machine: ${names}`,
      }),
    );
  }
  return { findings, errors: detailsOf(findings, 'error'), warnings: detailsOf(findings, 'warning'), checked, unchecked };
}
