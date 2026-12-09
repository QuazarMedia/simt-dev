import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { loadDecisionAuthority, lintDecisionAuthority } from '../src/decisions/authority.mjs';
import { loadDecisionCatalog } from '../src/decisions/catalog.mjs';
import { rulesWhyFacts, whyCommand as rulesWhyCommand } from '../src/commands/rules.mjs';
import { capture } from './fixture.mjs';

const PACKAGE_ROOT = fileURLToPath(new URL('../', import.meta.url));
const packageCatalog = await loadDecisionCatalog(PACKAGE_ROOT);
const package147 = packageCatalog.records.find((record) => record.key === 'simt:ADR-147');

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'simt-decision-authority-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function put(root, name, body) {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
  return path;
}

function document(id, title, options = {}) {
  const status = options.status ?? 'accepted';
  const declarations = options.supersedes ?? [];
  const frontmatter = declarations.length
    ? `---\nsimt-supersedes: ${JSON.stringify(declarations)}\n---\n\n`
    : '';
  const rulings = options.rulings ?? [
    '1. **First ruling.** This ruling states a repository constraint clearly enough to resolve by number.',
    '2. **Second ruling.** This independent ruling must remain effective when only the first one is replaced.',
  ];
  return [
    `${frontmatter}# ${id} — ${title}`,
    '',
    `Status: ${status}`,
    '',
    '## Rulings',
    '',
    ...rulings,
    '',
  ].join('\n');
}

async function fixture(t, records, decisions = {}) {
  const root = await scratch(t);
  await put(root, 'simt.json', `${JSON.stringify({ id: 'fixture', decisions }, null, 2)}\n`);
  for (const [name, body] of Object.entries(records)) {
    await put(root, `docs/decisions/${name}`, body);
  }
  return root;
}

function hasFinding(authority, code, ...keys) {
  return authority.findings.some((finding) => {
    const findingKeys = finding.keys?.length ? finding.keys : finding.key ? [finding.key] : [];
    return finding.code === code && keys.every((key) => findingKeys.includes(key));
  });
}

function record(authority, key) {
  return authority.records.find((item) => item.key === key);
}

function repositoryConflicts(authority) {
  return authority.conflicts.filter((finding) => finding.keys?.some((key) => key.startsWith('repo:')));
}

test('a repository decision supersedes a package decision regardless of number', async (t) => {
  const root = await fixture(t, {
    'ADR-001-repository-override.md': document('ADR-001', 'Repository override', {
      supersedes: [{ adr: 'ADR-147', source: 'simt', digest: package147.digest }],
    }),
  });
  const authority = await loadDecisionAuthority(root);
  assert.equal(record(authority, 'repo:ADR-001').effective, true);
  assert.equal(record(authority, 'simt:ADR-147').effective, false);
  assert.ok(authority.historical.some((item) => item.key === 'simt:ADR-147'));
  assert.equal(authority.findings.some((finding) => finding.blocking), false);
  assert.equal((await lintDecisionAuthority(root)).ok, true);
});

test('partial edges preserve the record and resolve each ruling by kind', async (t) => {
  const root = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target', {
      rulings: [
        '1. **Narrowed ruling.** This ruling keeps its force within the narrower repository scope.',
        '2. **Superseded ruling.** This ruling is replaced outright by an explicit later decision.',
        '3. **Withdrawn ruling.** This ruling is removed without a replacement policy.',
        '4. **Untouched ruling.** This ruling has no incoming authority edge and remains effective.',
      ],
    }),
    'ADR-002-narrow.md': document('ADR-002', 'Narrow', {
      supersedes: [{ adr: 'ADR-001', ruling: 1, kind: 'narrowed' }],
    }),
    'ADR-003-supersede.md': document('ADR-003', 'Supersede', {
      supersedes: [{ adr: 'ADR-001', ruling: 2, kind: 'superseded' }],
    }),
    'ADR-004-withdraw.md': document('ADR-004', 'Withdraw', {
      supersedes: [{ adr: 'ADR-001', ruling: 3, kind: 'withdrawn' }],
    }),
  });
  const authority = await loadDecisionAuthority(root);
  const target = record(authority, 'repo:ADR-001');
  assert.equal(target.effective, true);
  assert.deepEqual(target.rulings.map(({ number, effective, status }) => ({ number, effective, status })), [
    { number: 1, effective: true, status: 'narrowed' },
    { number: 2, effective: false, status: 'superseded' },
    { number: 3, effective: false, status: 'withdrawn' },
    { number: 4, effective: true, status: 'effective' },
  ]);
  assert.equal(repositoryConflicts(authority).length, 0);
  assert.ok(hasFinding(authority, 'decision-authority-legacy-unpinned', 'repo:ADR-002', 'repo:ADR-001'));
  assert.equal(authority.findings.find((finding) => finding.code === 'decision-authority-legacy-unpinned').blocking, false);
});

test('whole-record narrowing keeps policy while withdrawal removes it', async (t) => {
  const narrowed = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-narrow.md': document('ADR-002', 'Narrow', {
      supersedes: [{ adr: 'ADR-001', kind: 'narrowed' }],
    }),
  });
  const narrowAuthority = await loadDecisionAuthority(narrowed);
  assert.equal(record(narrowAuthority, 'repo:ADR-001').effective, true);
  assert.equal(record(narrowAuthority, 'repo:ADR-002').effective, true);
  assert.deepEqual(record(narrowAuthority, 'repo:ADR-001').rulings.map(({ status, effective }) => ({ status, effective })), [
    { status: 'narrowed', effective: true },
    { status: 'narrowed', effective: true },
  ]);
  assert.equal(repositoryConflicts(narrowAuthority).length, 0);

  const withdrawn = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-withdraw.md': document('ADR-002', 'Withdraw', {
      supersedes: [{ adr: 'ADR-001', kind: 'withdrawn' }],
    }),
  });
  const withdrawnAuthority = await loadDecisionAuthority(withdrawn);
  assert.equal(record(withdrawnAuthority, 'repo:ADR-001').effective, false);
  assert.equal(record(withdrawnAuthority, 'repo:ADR-002').effective, true);
  assert.equal(repositoryConflicts(withdrawnAuthority).length, 0);
});

test('whole-record replacement chains leave only the unordered tip effective', async (t) => {
  const root = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-middle.md': document('ADR-002', 'Middle', {
      supersedes: [{ adr: 'ADR-001' }],
    }),
    'ADR-003-tip.md': document('ADR-003', 'Tip', {
      supersedes: [{ adr: 'ADR-002' }],
    }),
  });
  const authority = await loadDecisionAuthority(root);
  assert.equal(record(authority, 'repo:ADR-001').effective, false);
  assert.equal(record(authority, 'repo:ADR-002').effective, false);
  assert.equal(record(authority, 'repo:ADR-003').effective, true);
  assert.equal(repositoryConflicts(authority).length, 0);
});

test('draft and proposed edges stay visible without selecting authority', async (t) => {
  const root = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-proposal.md': document('ADR-002', 'Proposal', {
      status: 'proposed',
      supersedes: [{ adr: 'ADR-001' }],
    }),
  });
  const authority = await loadDecisionAuthority(root);
  assert.equal(record(authority, 'repo:ADR-001').effective, true);
  assert.equal(record(authority, 'repo:ADR-002').effective, false);
  assert.ok(authority.proposals.some((item) => item.key === 'repo:ADR-002'));
  assert.ok(hasFinding(authority, 'decision-proposal-edge', 'repo:ADR-002', 'repo:ADR-001'));
  assert.equal(authority.findings.find((finding) => finding.code === 'decision-proposal-edge').blocking, false);

  const rejected = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-rejected.md': document('ADR-002', 'Rejected', {
      status: 'rejected',
      supersedes: [{ adr: 'ADR-001' }],
    }),
  });
  const rejectedAuthority = await loadDecisionAuthority(rejected);
  assert.equal(record(rejectedAuthority, 'repo:ADR-001').effective, true);
  assert.equal(record(rejectedAuthority, 'repo:ADR-002').effective, false);
  assert.equal(rejectedAuthority.proposals.some((item) => item.key === 'repo:ADR-002'), false);
  assert.ok(hasFinding(rejectedAuthority, 'decision-inactive-edge', 'repo:ADR-002', 'repo:ADR-001'));
});

test('invalid record identity or digest declarations cannot assert authority', async (t) => {
  const target = { adr: 'ADR-147', source: 'simt', digest: package147.digest };
  const invalidSource = await fixture(t, {
    'ADR-001-invalid-source.md': [
      '---',
      'source: "other"',
      `simt-supersedes: ${JSON.stringify([target])}`,
      '---',
      '',
      '# ADR-001 — Invalid source',
      '',
      'Status: accepted',
      '',
      '## Rulings',
      '',
      '1. **Invalid declaration.** This record cannot bind a different source identity.',
      '',
    ].join('\n'),
  });
  const sourceAuthority = await loadDecisionAuthority(invalidSource);
  assert.ok(hasFinding(sourceAuthority, 'decision-id-mismatch', 'repo:ADR-001'));
  assert.equal(record(sourceAuthority, 'repo:ADR-001').effective, false);
  assert.equal(record(sourceAuthority, 'simt:ADR-147').effective, true);

  const invalidDigest = await fixture(t, {
    'ADR-001-invalid-digest.md': [
      '---',
      `digest: "sha256:${'a'.repeat(64)}"`,
      `simt-supersedes: ${JSON.stringify([target])}`,
      '---',
      '',
      '# ADR-001 — Invalid digest',
      '',
      'Status: accepted',
      '',
      '## Rulings',
      '',
      '1. **Invalid declaration.** This record cannot pin its own bytes incorrectly.',
      '',
    ].join('\n'),
  });
  const digestAuthority = await loadDecisionAuthority(invalidDigest);
  assert.ok(hasFinding(digestAuthority, 'decision-target-drift', 'repo:ADR-001'));
  assert.equal(record(digestAuthority, 'repo:ADR-001').effective, false);
  assert.equal(record(digestAuthority, 'simt:ADR-147').effective, true);
});

test('duplicate source identities and inactive prose replacements cannot select authority', async (t) => {
  const duplicate = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-one.md': document('ADR-002', 'One', { supersedes: [{ adr: 'ADR-001' }] }),
    'ADR-002-two.md': document('ADR-002', 'Two', { supersedes: [{ adr: 'ADR-001' }] }),
  });
  const duplicateAuthority = await loadDecisionAuthority(duplicate);
  assert.ok(hasFinding(duplicateAuthority, 'decision-duplicate-key', 'repo:ADR-002'));
  assert.equal(record(duplicateAuthority, 'repo:ADR-001').effective, true);
  assert.equal(duplicateAuthority.records.filter((item) => item.key === 'repo:ADR-002').every((item) => !item.effective), true);

  const prose = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target', { status: 'accepted · ruling 1 narrowed by ADR-002' }),
    'ADR-002-proposal.md': document('ADR-002', 'Proposal', { status: 'proposed' }),
  }, { historicalCutoff: 10 });
  const proseAuthority = await loadDecisionAuthority(prose);
  assert.equal(record(proseAuthority, 'repo:ADR-001').rulings[0].effective, true);
  assert.ok(hasFinding(proseAuthority, 'decision-proposal-edge', 'repo:ADR-002', 'repo:ADR-001'));
});

test('same-record whole and partial declarations conflict instead of choosing a winner', async (t) => {
  const root = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-003-unrelated.md': document('ADR-003', 'Unrelated target'),
    'ADR-002-overlap.md': document('ADR-002', 'Overlap', {
      supersedes: [{ adr: 'ADR-001' }, { adr: 'ADR-001', ruling: 1 }, { adr: 'ADR-003' }],
    }),
  });
  const authority = await loadDecisionAuthority(root);
  assert.ok(hasFinding(authority, 'decision-authority-conflict', 'repo:ADR-001', 'repo:ADR-002'));
  assert.equal(record(authority, 'repo:ADR-001').effective, false);
  assert.equal(record(authority, 'repo:ADR-002').effective, false);
  assert.equal(record(authority, 'repo:ADR-003').effective, true);
  assert.equal((await lintDecisionAuthority(root)).ok, false);
});

test('cross-source edges require a digest and digest drift blocks inferred authority', async (t) => {
  const missingPin = await fixture(t, {
    'ADR-002-local-target.md': document('ADR-002', 'Local target'),
    'ADR-001-unpinned.md': document('ADR-001', 'Unpinned', {
      supersedes: [{ adr: 'ADR-147', source: 'simt' }, { adr: 'ADR-002' }],
    }),
  });
  const unpinned = await loadDecisionAuthority(missingPin);
  assert.ok(hasFinding(unpinned, 'decision-authority-missing-pin', 'repo:ADR-001', 'simt:ADR-147'));
  assert.equal(record(unpinned, 'repo:ADR-001').effective, false);
  assert.equal(record(unpinned, 'simt:ADR-147').effective, false);
  assert.equal(record(unpinned, 'repo:ADR-002').effective, true);
  assert.equal((await lintDecisionAuthority(missingPin)).ok, false);

  const drifted = await fixture(t, {
    'ADR-001-drifted.md': document('ADR-001', 'Drifted', {
      supersedes: [{ adr: 'ADR-147', source: 'simt', digest: `sha256:${'a'.repeat(64)}` }],
    }),
  });
  const drift = await loadDecisionAuthority(drifted);
  assert.ok(hasFinding(drift, 'decision-authority-digest-drift', 'repo:ADR-001', 'simt:ADR-147'));
  assert.equal(record(drift, 'repo:ADR-001').effective, false);
  assert.equal(record(drift, 'simt:ADR-147').effective, false);
});

test('legacy prose cannot create an unpinned cross-source override', async (t) => {
  const root = await fixture(t, {
    'ADR-001-prose.md': document('ADR-001', 'Prose override', {
      status: 'accepted · supersedes simt:ADR-147',
    }),
  }, { historicalCutoff: 10 });
  const authority = await loadDecisionAuthority(root);
  assert.ok(hasFinding(authority, 'decision-authority-missing-pin', 'repo:ADR-001', 'simt:ADR-147'));
  assert.equal(record(authority, 'repo:ADR-001').effective, false);
  assert.equal(record(authority, 'simt:ADR-147').effective, false);
  assert.equal((await lintDecisionAuthority(root)).ok, false);
});

test('missing targets, ambiguous targets and missing rulings are blocking findings', async (t) => {
  const missing = await fixture(t, {
    'ADR-001-missing.md': document('ADR-001', 'Missing', {
      supersedes: [{ adr: 'ADR-999' }],
    }),
  });
  const missingAuthority = await loadDecisionAuthority(missing);
  assert.ok(hasFinding(missingAuthority, 'decision-authority-missing-target', 'repo:ADR-001', 'repo:ADR-999'));
  assert.equal((await lintDecisionAuthority(missing)).ok, false);

  const ambiguous = await fixture(t, {
    'ADR-001-one.md': document('ADR-001', 'One'),
    'ADR-001-two.md': document('ADR-001', 'Two'),
    'ADR-002-replacement.md': document('ADR-002', 'Replacement', {
      supersedes: [{ adr: 'ADR-001' }],
    }),
  });
  const ambiguousAuthority = await loadDecisionAuthority(ambiguous);
  assert.ok(hasFinding(ambiguousAuthority, 'decision-authority-ambiguous-target', 'repo:ADR-002', 'repo:ADR-001'));
  assert.equal(ambiguousAuthority.records.filter((item) => item.key === 'repo:ADR-001').every((item) => !item.effective), true);

  const missingRuling = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-replacement.md': document('ADR-002', 'Replacement', {
      supersedes: [{ adr: 'ADR-001', ruling: 3 }],
    }),
  });
  const rulingAuthority = await loadDecisionAuthority(missingRuling);
  assert.ok(hasFinding(rulingAuthority, 'decision-authority-missing-ruling', 'repo:ADR-002', 'repo:ADR-001'));
  assert.equal((await lintDecisionAuthority(missingRuling)).ok, false);
});

test('a missing legacy replacement is reported without inferring authority', async (t) => {
  const root = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target', {
      status: 'accepted · ruling 1 superseded by ADR-999 · 2026-01-01',
    }),
  }, { historicalCutoff: 10 });
  const authority = await loadDecisionAuthority(root);
  assert.ok(hasFinding(authority, 'decision-authority-missing-target', 'repo:ADR-001', 'repo:ADR-999'));
  assert.equal(record(authority, 'repo:ADR-001').effective, false);
  assert.equal(authority.effective.some((item) => item.key === 'repo:ADR-001'), false);
  assert.equal((await lintDecisionAuthority(root)).ok, true);
});

test('cycles and incomparable replacements are visible conflicts with no winner', async (t) => {
  const cycle = await fixture(t, {
    'ADR-001-one.md': document('ADR-001', 'One', {
      supersedes: [{ adr: 'ADR-002', ruling: 1 }],
    }),
    'ADR-002-two.md': document('ADR-002', 'Two', {
      supersedes: [{ adr: 'ADR-001', ruling: 1 }],
    }),
  });
  const cycleAuthority = await loadDecisionAuthority(cycle);
  assert.ok(hasFinding(cycleAuthority, 'decision-authority-cycle', 'repo:ADR-001', 'repo:ADR-002'));
  assert.equal(record(cycleAuthority, 'repo:ADR-001').effective, false);
  assert.equal(record(cycleAuthority, 'repo:ADR-002').effective, false);

  const incomparable = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-one.md': document('ADR-002', 'One', { supersedes: [{ adr: 'ADR-001' }] }),
    'ADR-003-two.md': document('ADR-003', 'Two', { supersedes: [{ adr: 'ADR-001' }] }),
  });
  const incomparableAuthority = await loadDecisionAuthority(incomparable);
  assert.ok(hasFinding(incomparableAuthority, 'decision-incomparable-replacements', 'repo:ADR-001', 'repo:ADR-002', 'repo:ADR-003'));
  assert.equal(incomparableAuthority.effective.some((item) => ['repo:ADR-001', 'repo:ADR-002', 'repo:ADR-003'].includes(item.key)), false);
});

test('rule provenance follows explicit replacement chains and refuses ambiguous winners', async (t) => {
  const chained = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target', { rulings: ['1. **Dead ruling.** This historical instruction must not print as current policy.'] }),
    'ADR-002-middle.md': document('ADR-002', 'Middle', { supersedes: [{ adr: 'ADR-001' }] }),
    'ADR-003-tip.md': document('ADR-003', 'Tip', { supersedes: [{ adr: 'ADR-001' }, { adr: 'ADR-002' }] }),
  });
  const facts = await rulesWhyFacts(chained, 'repo:ADR-001');
  assert.equal(facts.adr.effective, false);
  assert.equal(facts.inForce.key, 'repo:ADR-003');
  assert.deepEqual(facts.adr.chain.map((record) => record.key), ['repo:ADR-002', 'repo:ADR-003']);
  const text = await capture(() => rulesWhyCommand(['repo:ADR-001'], { root: chained }, []));
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /instead\s+repo:ADR-003/);
  assert.doesNotMatch(text.stdout, /Dead ruling/);
  const json = await capture(() => rulesWhyCommand(['repo:ADR-001'], { root: chained, json: true }, []));
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).adr, facts.adr, 'text and JSON are rendered from the same replacement facts');

  const ambiguous = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-one.md': document('ADR-002', 'One', { supersedes: [{ adr: 'ADR-001' }] }),
    'ADR-003-two.md': document('ADR-003', 'Two', { supersedes: [{ adr: 'ADR-001' }] }),
  });
  const refused = await rulesWhyFacts(ambiguous, 'repo:ADR-001');
  assert.equal(refused.inForce, null);
  assert.ok(refused.adr.conflicts.includes('decision-incomparable-replacements'));
  const refusedText = await capture(() => rulesWhyCommand(['repo:ADR-001'], { root: ambiguous }, []));
  assert.match(refusedText.stdout, /in force\s+NONE/);
  assert.doesNotMatch(refusedText.stdout, /First ruling/);
});

test('replacement chains follow authority edges rather than ADR number order', async (t) => {
  const root = await fixture(t, {
    'ADR-010-target.md': document('ADR-010', 'Target'),
    'ADR-002-middle.md': document('ADR-002', 'Middle', { supersedes: [{ adr: 'ADR-010' }] }),
    'ADR-001-tip.md': document('ADR-001', 'Tip', { supersedes: [{ adr: 'ADR-010' }, { adr: 'ADR-002' }] }),
  });
  const facts = await rulesWhyFacts(root, 'repo:ADR-010');
  assert.equal(facts.inForce.key, 'repo:ADR-001');
  assert.deepEqual(facts.adr.chain.map((record) => record.key), ['repo:ADR-002', 'repo:ADR-001']);
});

test('an explicit chain orders replacements, while distinct ruling targets do not conflict', async (t) => {
  const chained = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-middle.md': document('ADR-002', 'Middle', { supersedes: [{ adr: 'ADR-001' }] }),
    'ADR-003-tip.md': document('ADR-003', 'Tip', { supersedes: [{ adr: 'ADR-001' }, { adr: 'ADR-002' }] }),
  });
  const chainedAuthority = await loadDecisionAuthority(chained);
  assert.equal(repositoryConflicts(chainedAuthority).length, 0);
  assert.equal(record(chainedAuthority, 'repo:ADR-003').effective, true);
  assert.equal(record(chainedAuthority, 'repo:ADR-002').effective, false);

  const distinct = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-one.md': document('ADR-002', 'One', { supersedes: [{ adr: 'ADR-001', ruling: 1 }] }),
    'ADR-003-two.md': document('ADR-003', 'Two', { supersedes: [{ adr: 'ADR-001', ruling: 2 }] }),
  });
  const distinctAuthority = await loadDecisionAuthority(distinct);
  assert.equal(repositoryConflicts(distinctAuthority).length, 0);
  assert.equal(record(distinctAuthority, 'repo:ADR-001').rulings.every((ruling) => !ruling.effective), true);
  assert.equal(record(distinctAuthority, 'repo:ADR-001').effective, false);
});

test('whole-record and overlapping partial replacements conflict unless explicitly ordered', async (t) => {
  const root = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-whole.md': document('ADR-002', 'Whole', { supersedes: [{ adr: 'ADR-001' }] }),
    'ADR-003-partial.md': document('ADR-003', 'Partial', { supersedes: [{ adr: 'ADR-001', ruling: 1 }] }),
  });
  const authority = await loadDecisionAuthority(root);
  assert.ok(hasFinding(authority, 'decision-incomparable-replacements', 'repo:ADR-001', 'repo:ADR-002', 'repo:ADR-003'));
  assert.equal(record(authority, 'repo:ADR-001').effective, false);
});

test('post-cutoff prose is evidence only and cannot create an authority edge', async (t) => {
  const root = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-011-prose.md': document('ADR-011', 'Prose', { status: 'accepted · supersedes ADR-001' }),
  }, { historicalCutoff: 10 });
  const authority = await loadDecisionAuthority(root);
  assert.equal(record(authority, 'repo:ADR-001').effective, false);
  assert.equal(record(authority, 'repo:ADR-011').effective, false);
  assert.ok(hasFinding(authority, 'decision-authority-prose-only', 'repo:ADR-011', 'repo:ADR-001'));
  assert.equal(authority.findings.find((finding) => (
    finding.code === 'decision-authority-prose-only' && finding.keys?.includes('repo:ADR-011')
  )).blocking, true);
  assert.equal(authority.basis.proseEdgesBySource.repo ?? 0, 0);
  assert.equal((await lintDecisionAuthority(root)).ok, false);
});

test('a prose-only authority defect cannot authorize an unrelated structured edge', async (t) => {
  const root = await fixture(t, {
    'ADR-001-prose-target.md': document('ADR-001', 'Prose target'),
    'ADR-002-structured-target.md': document('ADR-002', 'Structured target'),
    'ADR-011-defect.md': document('ADR-011', 'Defect', {
      status: 'accepted · supersedes ADR-001',
      supersedes: [{ adr: 'ADR-002' }],
    }),
  }, { historicalCutoff: 10 });
  const authority = await loadDecisionAuthority(root);
  assert.ok(hasFinding(authority, 'decision-authority-prose-only', 'repo:ADR-011', 'repo:ADR-001'));
  assert.equal(record(authority, 'repo:ADR-011').effective, false);
  assert.equal(record(authority, 'repo:ADR-002').effective, true);
});

test('whole-record prose must match the structured authority kind', async (t) => {
  const active = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-011-mismatch.md': document('ADR-011', 'Mismatch', {
      status: 'accepted · supersedes ADR-001',
      supersedes: [{ adr: 'ADR-001', kind: 'narrowed' }],
    }),
  }, { historicalCutoff: 10 });
  const activeAuthority = await loadDecisionAuthority(active);
  assert.ok(hasFinding(activeAuthority, 'decision-authority-prose-only', 'repo:ADR-011', 'repo:ADR-001'));
  assert.equal(record(activeAuthority, 'repo:ADR-001').effective, false);
  assert.equal(record(activeAuthority, 'repo:ADR-011').effective, false);

  const passive = await fixture(t, {
    'ADR-002-narrow.md': document('ADR-002', 'Narrow', {
      supersedes: [{ adr: 'ADR-011', kind: 'narrowed' }],
    }),
    'ADR-011-target.md': document('ADR-011', 'Target', {
      status: 'superseded by ADR-002',
    }),
  }, { historicalCutoff: 10 });
  const passiveAuthority = await loadDecisionAuthority(passive);
  assert.ok(hasFinding(passiveAuthority, 'decision-authority-prose-only', 'repo:ADR-011', 'repo:ADR-002'));
  assert.equal(record(passiveAuthority, 'repo:ADR-011').effective, false);
  assert.equal(record(passiveAuthority, 'repo:ADR-002').effective, false);
});

test('pre-cutoff prose remains legacy evidence and can order historical records', async (t) => {
  const root = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-legacy.md': document('ADR-002', 'Legacy', { status: 'accepted · supersedes ADR-001' }),
  }, { historicalCutoff: 10 });
  const authority = await loadDecisionAuthority(root);
  assert.equal(record(authority, 'repo:ADR-001').effective, false);
  assert.equal(record(authority, 'repo:ADR-002').effective, true);
  assert.equal(authority.basis.proseEdgesBySource.repo ?? 0, 1);
  assert.equal(repositoryConflicts(authority).length, 0);
});

test('legacy amendment prose does not replace a record and superseded records are historical', async (t) => {
  const root = await fixture(t, {
    'ADR-001-target.md': document('ADR-001', 'Target'),
    'ADR-002-amendment.md': document('ADR-002', 'Amendment', {
      status: 'accepted · amends ADR-001',
    }),
    'ADR-003-retired.md': document('ADR-003', 'Retired', {
      status: 'superseded by ADR-002 · 2026-10-01',
    }),
  }, { historicalCutoff: 10 });
  const authority = await loadDecisionAuthority(root);
  assert.equal(record(authority, 'repo:ADR-001').effective, true);
  assert.equal(record(authority, 'repo:ADR-002').effective, true);
  assert.equal(record(authority, 'repo:ADR-003').effective, false);
  assert.ok(authority.historical.some((item) => item.key === 'repo:ADR-003'));
  assert.equal(authority.proposals.some((item) => item.key === 'repo:ADR-003'), false);
  assert.equal(repositoryConflicts(authority).length, 0);
});

test('bullet rulings have implicit numbers for ruling-level authority', async (t) => {
  const root = await fixture(t, {
    'ADR-001-target.md': [
      '# ADR-001 — Bullet target',
      '',
      'Status: accepted',
      '',
      '## Ruling',
      '',
      '- **First bullet.** This bullet is the first ruling even though the source does not print a digit.',
      '',
      '- **Second bullet.** This bullet is the second ruling and remains independently addressable.',
      '',
    ].join('\n'),
    'ADR-002-replacement.md': document('ADR-002', 'Replacement', {
      supersedes: [{ adr: 'ADR-001', ruling: 2 }],
    }),
  });
  const authority = await loadDecisionAuthority(root);
  assert.deepEqual(record(authority, 'repo:ADR-001').rulings.map((ruling) => ruling.status), ['effective', 'superseded']);
  assert.equal(repositoryConflicts(authority).length, 0);
});
