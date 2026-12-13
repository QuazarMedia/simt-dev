// The pins a repository keeps in its own manifest, measured by the verifier the registry uses.
//
// `skills install` writes a `localSkills` record: the skill's name, where it came from, and the
// size and entry-point digest of the body it installed. That record is a claim about the copy
// in this repository, and until it was measured nothing noticed the copy and the claim part
// company - a regenerated skill kept its old record for as long as nobody looked. The copy is
// what is measured, not the source it came from: a record may lag its source on purpose, and
// the repository answers for what it holds.

import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { loadManifest } from '../manifest/schema.mjs';
import { CLI } from '../name.mjs';
import { SKILL_DIRS, skillsDir } from '../projection/disclosure.mjs';
import { finding } from '../report.mjs';
import { pinResolvers, verifyPins } from './sources.mjs';

/**
 * The records of `localSkills` that declare a size or a digest, as pins on the installed copy.
 *
 * A bare skill id, and a record with neither number, declare nothing to measure.
 *
 * @param {object|null} manifest
 * @param {(name: string) => string} installedIn the skills directory a record's copy is in,
 *   repository-relative
 */
export function localPins(manifest, installedIn) {
  const records = Array.isArray(manifest?.localSkills) ? manifest.localSkills : [];
  return records
    .filter((record) => record !== null && typeof record === 'object' && typeof record.name === 'string')
    .filter((record) => typeof record.bytes === 'number' || typeof record.sha === 'string')
    .map((record) => {
      const path = `${installedIn(record.name)}/${record.name}`;
      return {
        kind: 'pin',
        name: record.name,
        label: `localSkills ${record.name}: ${path}`,
        in: 'repository',
        path,
        bytes: typeof record.bytes === 'number' ? record.bytes : undefined,
        digest: typeof record.sha === 'string' ? { key: 'entrySha', label: 'sha', value: record.sha, abbreviate: false } : null,
        followLinks: true,
        remedy:
          `if the installed copy is the one to keep, record it with: ${CLI} skills install ${record.name} --yes; ` +
          'if it was edited by hand, restore it first',
      };
    });
}

/**
 * Measure the repository's `localSkills` pins against the copies it holds.
 *
 * A copy that is not there is unmeasured, which is a warning, and an error under `--strict`,
 * the same rule a registry source follows (ADR-323 ruling 4). A copy that is there and
 * differs from its record is an error: the record says something the repository does not.
 *
 * @param {{root: string, workspace: object}} context from `resolveContext`
 * @param {{strict?: boolean}} [options]
 */
export async function lintLocalPins(context, { strict = false } = {}) {
  const { manifest } = await loadManifest(context.root);
  // `skills install` writes into the directory `skillsDir` picks, and the directory it picks
  // can change after a record was written (adopting a harness adds one that outranks the
  // first). A copy is looked for where it is, and only a copy that is nowhere is missing.
  const preferred = skillsDir(context.root, await readdir(context.root).catch(() => []));
  const pins = localPins(manifest, (name) => [preferred, ...SKILL_DIRS].find((dir) => existsSync(join(context.root, dir, name))) ?? preferred);
  const results = await verifyPins(pins, pinResolvers(context));

  const findings = [];
  const measured = [];
  const unmeasured = [];
  const unreadable = [];
  for (const result of results) {
    const entry = { skill: result.pin.name, path: result.pin.path };
    if (result.state === 'unmeasured') {
      unmeasured.push({ ...entry, reason: result.reason });
      findings.push(
        finding({
          code: 'pin-unmeasured',
          severity: strict ? 'error' : 'warning',
          subject: result.pin.label,
          detail: `${result.pin.label} was not measured: ${result.reason}`,
        }),
      );
      continue;
    }
    findings.push(...result.findings);
    if (result.state === 'unreadable') unreadable.push({ ...entry, reason: result.reason });
    else measured.push({ ...entry, bytes: result.body.bytes, sha: result.body.entrySha });
  }
  return { findings, pins: { declared: pins.length, measured, unmeasured, unreadable } };
}
