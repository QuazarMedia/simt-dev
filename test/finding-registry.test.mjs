// The finding table is the one place a status is classified, so these tests pin what it must
// agree with: the sets `check` held before the table existed, the statuses the producers spell
// out in source, the slots of the `--line` record, and the weights a decision finding reports.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkStatuses } from '../src/kernel/checks.mjs';
import {
  advisoryStatuses, blockingStatuses, decisionBlocks, decisionSeverity, decisionStatus, DECISION_ADVISORY,
  FINDING_ROWS, findingRow, isAdvisory, isBlocking, registryProblems, remedyFor, severityOf, slotOf, statusesInSlot, weightOf,
} from '../src/kernel/finding-registry.mjs';
import { EXPLAIN_CODES } from '../src/explain.mjs';
import {
  DECISION_SOURCES, EXPLAIN_ONLY, PROJECTION_PHASE, producedDoctorIds, producedStatuses, withoutRow,
} from './finding-scan.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// The statuses `check` reported and did not fail on before the table existed: the hand-kept
// set in `sync.mjs`, written out so a reclassification in a row is a failure here and a
// decision in a record, not an edit nobody reads.
const ALWAYS_ADVISORY = [
  'budget', 'budget-cut', 'check-unbuilt', 'dead-export', 'decision-authority-warning', 'file-lines-warn',
  'graph-coverage-warn', 'hub-fanin-warn', 'hub-fanout-warn', 'inconsistent', 'inert', 'manifest-unknown-key',
  'optional', 'orphaned', 'pack-unpinned',
];

// Statuses that blocked, chosen because each was once argued advisory or was one test away from it.
const ALWAYS_BLOCKING = [
  'pointer-unread', 'pointer-blocked', 'pack-digest-mismatch', 'pack-missing', 'drift', 'unmanaged', 'unresolvable',
  'import-cycle', 'broken-relative-import', 'file-lines', 'version-mismatch', 'unrunnable', 'unknown-gate-cwd',
  'manifest-invalid', 'lock-unreadable', 'plan-config-invalid', 'invalid', 'git-unreadable', 'diff-overflow',
];

test('the table composes with no status classified twice and none left out', () => {
  assert.deepEqual(registryProblems(), []);
});

test('the advisory statuses are the set check has always failed open on', () => {
  assert.deepEqual([...advisoryStatuses()].sort(), ALWAYS_ADVISORY);
});

test('the statuses that block still block, and none is both', () => {
  for (const status of ALWAYS_BLOCKING) assert.ok(isBlocking(status) && !isAdvisory(status), `${status} no longer blocks`);
  assert.deepEqual([...blockingStatuses()].filter((status) => advisoryStatuses().has(status)), []);
});

test('a status nobody classified blocks, and a pass is neither blocking nor advisory', () => {
  assert.equal(weightOf('a-status-no-row-holds'), 'blocking');
  assert.ok(isBlocking('a-status-no-row-holds'));
  assert.equal(weightOf('current'), 'pass');
  assert.ok(!isBlocking('current') && !isAdvisory('current'));
});

test('a checker or graph status takes the weight its own table declares', () => {
  for (const [status, weight] of checkStatuses()) {
    assert.equal(weightOf(status), weight, status);
    assert.equal(findingRow(status).weight, undefined, `${status} restates a weight its table owns`);
  }
});

test('every status a producer spells out has a row', async () => {
  const emitted = (await producedStatuses()).filter((status) => !EXPLAIN_ONLY.has(status));
  assert.deepEqual(withoutRow(emitted, (status) => FINDING_ROWS.has(status)), []);
  for (const status of ['drift', 'mismatched', 'pack-missing', 'lock-absent']) {
    assert.ok(emitted.includes(status), `the scan no longer finds ${status}`);
  }
});

test('a status that has no row fails the scan', async () => {
  const emitted = (await producedStatuses()).filter((status) => !EXPLAIN_ONLY.has(status));
  assert.deepEqual(withoutRow(emitted, (status) => status !== 'drift' && FINDING_ROWS.has(status)), ['drift']);
});

test('every id doctor can report has a row, and a missing row fails the scan', async () => {
  const ids = await producedDoctorIds();
  assert.deepEqual(withoutRow(ids, (id) => FINDING_ROWS.has(id)), []);
  assert.deepEqual(withoutRow(ids, (id) => id !== 'hooks-incomplete' && FINDING_ROWS.has(id)), ['hooks-incomplete']);
});

test('the table refuses a row that restates a weight, or states none', () => {
  const owned = new Map([['made-up', 'blocking']]);
  const explain = { what: 'w', why: 'y', fix: 'f', example: 'e' };
  const rows = (table) => new Map(Object.entries(table));
  assert.match(registryProblems(rows({ 'made-up': { weight: 'advisory', explain } }), owned)[0], /already own/u);
  assert.match(registryProblems(rows({ other: { explain } }), new Map())[0], /neither a weight nor a severity/u);
  assert.match(registryProblems(rows({ other: { weight: 'blocking', severity: 'error', explain } }), new Map())[0], /two answers/u);
  assert.match(registryProblems(rows({ other: { weight: 'maybe', explain } }), new Map())[0], /not blocking, advisory or pass/u);
  assert.match(registryProblems(rows({ other: { weight: 'blocking', slot: 'hooks', explain } }), new Map())[0], /not rules or gates/u);
  assert.match(registryProblems(rows({ other: { weight: 'blocking', explain: { what: 'w' } } }), new Map())[0], /no why/u);
  assert.match(registryProblems(new Map(), owned)[0], /no row for it/u);
});

test('every row explains itself, and explain derives from the rows', () => {
  for (const status of FINDING_ROWS.keys()) {
    for (const field of ['what', 'why', 'fix', 'example']) {
      assert.equal(typeof EXPLAIN_CODES[status]?.[field], 'string', `${status} has no ${field}`);
    }
  }
});

test('a status that feeds a gate slot is one the line can count', async () => {
  assert.deepEqual(statusesInSlot('gates').sort(), ['gate-cwd-missing', 'gate-cwd-outside', 'unrunnable']);
  for (const status of ['unknown-gate-cwd', 'version-mismatch', 'lock-absent']) assert.equal(slotOf(status), null, status);
});

test('every status the projection phase can emit feeds the rules slot', async () => {
  // `rulesOk` is read where `checkTargets` and the rule-source loop have finished, so the
  // statuses those emit are the rules slot; one added there without a slot would be a
  // projection defect the line did not name.
  const projection = await producedStatuses(PROJECTION_PHASE);
  const outside = projection.filter((status) => slotOf(status) !== 'rules');
  assert.deepEqual(outside, []);
  for (const status of ['current', 'drift', 'pointer-unread', 'mismatched', 'invalid']) {
    assert.ok(statusesInSlot('rules').includes(status), `${status} is not in the rules slot`);
  }
});

test('doctor-only ids declare a severity, and a check status derives it from its weight', () => {
  assert.equal(severityOf('hooks-incomplete'), 'warning');
  assert.equal(severityOf('manifest-stale'), 'error');
  assert.equal(severityOf('workspace-config'), 'error');
  assert.equal(severityOf('manifest-unknown-key'), 'warning');
  assert.equal(severityOf('manifest-invalid'), 'error');
  for (const [status, row] of FINDING_ROWS) {
    if (row.severity !== undefined) assert.equal(row.weight, undefined, `${status} states a weight beside a severity`);
  }
});

function finding(code, blocking) {
  return { code, status: code, blocking };
}

test('a decision finding is reported under its own name only when it blocks', () => {
  assert.equal(decisionStatus(finding('decision-authority-missing-target', true)), 'decision-authority-missing-target');
  assert.equal(decisionStatus(finding('decision-authority-missing-target', false)), DECISION_ADVISORY);
  assert.equal(decisionStatus(finding('decision-config-invalid', true)), 'manifest-invalid');
  assert.equal(decisionSeverity(finding('decision-authority-missing-target', true)), 'error');
  assert.equal(decisionSeverity(finding('decision-authority-missing-target', false)), 'warning');
});

test('a decision finding never exceeds the weight its code is held to', () => {
  const advisoryCodes = [...FINDING_ROWS].filter(([status, row]) => row.family === 'decisions' && row.weight === 'advisory'
    && status !== DECISION_ADVISORY).map(([status]) => status);
  assert.ok(advisoryCodes.length >= 5, advisoryCodes.join(' '));
  for (const code of advisoryCodes) {
    assert.ok(!decisionBlocks(finding(code, true)), `${code} blocked`);
    assert.equal(decisionStatus(finding(code, true)), DECISION_ADVISORY);
  }
});

/** Where the producer call enclosing `index` opens: the authority's `report(` or the catalogue's `finding(`. */
function producerBefore(text, index) {
  return Math.max(text.lastIndexOf('report(', index), text.lastIndexOf('finding(', index));
}

/** The text of the producer call that opens before `index`, string-aware so a parenthesis in a message does not end it. */
function callAround(text, index) {
  const open = producerBefore(text, index);
  let depth = 0;
  let quote = null;
  for (let at = text.indexOf('(', open); at < text.length; at += 1) {
    const char = text[at];
    if (quote !== null) {
      if (char === '\\') at += 1;
      else if (char === quote) quote = null;
    } else if (char === '\'' || char === '"' || char === '`') quote = char;
    else if (char === '(') depth += 1;
    else if (char === ')' && (depth -= 1) === 0) return text.slice(open, at + 1);
  }
  throw new Error(`no end of the producer call at ${index}`);
}

test('every site that reports an advisory decision code says it does not block', async () => {
  const advisoryCodes = [...FINDING_ROWS].filter(([status, row]) => row.family === 'decisions' && row.weight === 'advisory'
    && status !== DECISION_ADVISORY).map(([status]) => status);
  const sites = new Map(advisoryCodes.map((code) => [code, []]));
  for (const file of DECISION_SOURCES) {
    const text = await readFile(resolve(ROOT, file), 'utf8');
    for (const code of advisoryCodes) {
      for (let at = text.indexOf(`'${code}'`); at !== -1; at = text.indexOf(`'${code}'`, at + 1)) {
        if (producerBefore(text, at) === -1 || at - producerBefore(text, at) > 400) continue;
        sites.get(code).push(callAround(text, at));
      }
    }
  }
  for (const [code, calls] of sites) {
    assert.ok(calls.length > 0, `no report site found for ${code}`);
    for (const call of calls) assert.match(call, /blocking: false|advisory: true/u, `${code} is reported without saying it does not block:\n${call}`);
  }
});

// What each producer printed before its remedy moved into the row, written out so a reworded
// remedy is a failure here and not a quiet change to the output of `check` and `doctor`.
const ROOT_DIR = '/repo';
const OLD_REMEDIES = [
  ['lock-absent', {}, 'run: simt sync --yes'],
  ['lock-stale', {}, 'run: simt sync --yes'],
  ['lock-unexplained', {}, 'run: simt sync --yes'],
  ['stale-generated-field', {}, 'run: simt sync --yes'],
  ['version-mismatch', {}, 'run: simt upgrade --yes'],
  ['manifest-unknown-key', { key: 'k' }, 'rename it to `x-k` to keep it as an extension key, or remove it'],
  ['plan-config-invalid', {}, 'fix `plans` in simt.json by hand'],
  ['pack-declared-twice', {}, 'remove the duplicate entry, then: simt sync --yes'],
  ['pack-name-invalid', {}, 'correct or remove the entry, then: simt sync --yes'],
  ['reformatted', {}, 'add simt.json to .prettierignore (a generated file is not prose), then: simt sync --yes'],
  ['manifest-unreadable', {}, 'fix simt.json by hand, or restore it from version control'],
  ['manifest-absent', { root: ROOT_DIR }, `run: simt init --root ${ROOT_DIR} --yes`],
  ['manifest-stale', { root: ROOT_DIR }, `run: simt sync --root ${ROOT_DIR} --yes`],
  ['hooks-incomplete', { root: ROOT_DIR }, `run: simt hooks install --root ${ROOT_DIR} --yes`],
  ['hooks-takeover', { root: ROOT_DIR }, `inspect the existing hooks, then run: simt hooks install --root ${ROOT_DIR} --yes`],
  ['shared-copy', {}, 'run: simt shared install --yes'],
  ['workspace-config', {}, 'fix the JSON, or remove the file'],
  ['slice-orphaned-worktree', { clean: true, path: 'wt/a' }, 'run: simt slice gc --yes (or simt doctor --fix --yes)'],
  ['slice-orphaned-worktree', { clean: false, path: 'wt/a' }, 'inspect wt/a and commit, finish, or remove it manually'],
  ['slice-lease-expired', {}, 'run: simt slice gc --yes (or simt doctor --fix --yes)'],
  ['slice-status-unreadable', {}, 'run: simt slice status'],
  ['decision-index-stale', {}, 'run: simt rules decisions --yes'],
  ['decision-authority-package-over-repository', {}, 'Withdraw the edge; only a repository decision may supersede a package decision, never the reverse.'],
  ['file-lines', {}, 'split the file, or name it in limits.fileLines.exclude'],
  ['diff-overflow', {}, 'commit this file\'s change on its own: `simt check` reads only uncommitted changes, so a committed file leaves the diff'],
];

test('a row remedy says what its producer always said', () => {
  for (const [status, params, printed] of OLD_REMEDIES) assert.equal(remedyFor(status, params), printed, status);
});

test('a producer cannot ask for a remedy the table does not hold', () => {
  assert.throws(() => remedyFor('current'), /declares no remedy/u);
  assert.throws(() => remedyFor('a-status-no-row-holds'), /declares no remedy/u);
});

test('an explanation that restates a remedy contains it', () => {
  const restating = [...FINDING_ROWS].filter(([, row]) => typeof row.explain.fix === 'function');
  assert.ok(restating.length >= 20, `only ${restating.length} explanations derive from a remedy`);
  for (const [status, row] of restating) {
    assert.ok(EXPLAIN_CODES[status].fix.toLowerCase().includes(row.remedy().toLowerCase()), `${status}: ${EXPLAIN_CODES[status].fix}`);
  }
});
