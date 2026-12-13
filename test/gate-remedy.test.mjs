// The remedy for a declared gate that is not a gate.
//
// An unknown gate name reached `gateRemedy` as null and the text fell back to a literal,
// so the finding told its reader to remove "the gate". Kept apart from `init.test.mjs`,
// which is at the file-length ceiling.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import * as gateModule from '../src/projection/manifest.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';

test('CL10: a misspelt gate names itself in the finding and its remedy, and suggests the nearest gate', () => {
  const manifest = { gates: { preCommit: ['lintt'], prePush: ['test'] } };
  const [finding] = gateModule.unrunnableGates(manifest, {
    scripts: { test: 'x' },
    binaries: [],
    commands: {},
  });
  assert.equal(finding.status, 'unrunnable');
  assert.equal(finding.gate, 'lintt');
  assert.match(finding.detail, /"lintt"/);
  assert.doesNotMatch(`${finding.detail} ${finding.remedy}`, /the gate"|"the gate/, 'no literal stands in for the name');
  assert.match(finding.remedy, /"lintt"/);
  assert.match(finding.remedy, /"lint"/, 'the nearest gate this tool knows is offered');
  assert.match(finding.remedy, /gates\.preCommit/);
  assert.doesNotMatch(finding.remedy, /gates\.prePush/, 'only the list that declares it is named');
  assert.ok(finding.remedy.includes(MANIFEST_FILE));
});

test('CL10: a declared command is a candidate for the suggestion', () => {
  const manifest = { gates: { preCommit: ['i18n-completness'], prePush: [] } };
  const [finding] = gateModule.unrunnableGates(manifest, {
    scripts: {},
    binaries: [],
    commands: { 'schema-drift': 'node scripts/drift.mjs' },
  });
  assert.match(finding.remedy, /"i18n-completeness"/);
  const [far] = gateModule.unrunnableGates(
    { gates: { preCommit: [], prePush: ['schema-drfit'] } },
    { scripts: {}, binaries: [], commands: { 'schema-drift': 'node scripts/drift.mjs' } },
  );
  assert.match(far.remedy, /"schema-drift"/, 'a gate declared under gates.commands is suggested too');
});

test('CL10: a gate nothing resembles lists what is defined and names gates.commands', () => {
  const [finding] = gateModule.unrunnableGates(
    { gates: { preCommit: ['zzzzzzzz'], prePush: ['zzzzzzzz'] } },
    { scripts: {}, binaries: [], commands: {} },
  );
  assert.match(finding.remedy, /"zzzzzzzz"/);
  assert.match(finding.remedy, /gates\.preCommit and gates\.prePush/);
  assert.match(finding.remedy, /gates\.commands/);
  assert.match(finding.detail, /format, .*lint/, 'the gates this tool knows are listed so the reader can pick one');
  assert.doesNotMatch(finding.remedy, /the gate"|"the gate/);
});
