// Which files of a decision directory are records. The reader, the index digest and the
// detection of an undeclared source share this, so they cannot disagree about what a
// directory holds and a file one of them sees is never silently absent from another (ADR-340).

import { readdir } from 'node:fs/promises';

import { decisionFileId, decisionFileForm } from './profile.mjs';

// A name that opens with a date numbers nothing: the year would make every record of one year
// a duplicate of the others.
const RECORD_NAME = /^(?!\d{4}-\d{2}-\d{2}(?!\d))(?:adr[-_ ]?)?(\d+).*\.md$/i;

/** The number a record-shaped name carries; 0 for a template, a dated note and any other file. */
function recordNumber(name) {
  return Number(RECORD_NAME.exec(name)?.[1] ?? 0);
}

/** The record-shaped names of a directory, in number order. Names only: no file is opened. */
export async function recordFileNames(dir) {
  return (await readdir(dir))
    .filter((name) => recordNumber(name) > 0)
    .sort((a, b) => recordNumber(a) - recordNumber(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** Each record-shaped file with its identity under `profile`, or the reason it has none. */
export async function recordFiles(dir, profile) {
  return (await recordFileNames(dir)).map((name) => {
    const identity = profile === null ? { ok: false, localId: null } : decisionFileId(profile, name);
    return identity.ok
      ? { name, ...identity }
      : { name, ...identity, reason: profile === null ? 'no usable profile' : `the \`${profile.id}\` profile reads ${decisionFileForm(profile)}` };
  });
}
