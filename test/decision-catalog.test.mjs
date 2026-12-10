import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { byKey, decisionRecords, loadDecisionCatalog, readDecisionSource } from '../src/decisions/catalog.mjs';
import {
  citations,
  decisionKey,
  loadDecisionsCached,
  parseDecision,
  parseDecisionKey,
  redactInternalPaths,
} from '../src/decisions/index.mjs';
import { loadDecisionProfile, validateDecisionProfile } from '../src/decisions/profile.mjs';
import { parseDecisionFrontmatter } from '../src/memory/decision-frontmatter.mjs';

async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), 'simt-decision-catalog-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function put(root, name, body) {
  const path = join(root, name);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body);
  return path;
}

function source(root, { id = 'repo', dir = 'docs/decisions', profile = 'simt', profilePath = null } = {}) {
  return {
    id,
    kind: 'repository',
    root,
    dir,
    path: join(root, dir),
    profile,
    profilePath,
    template: null,
    templatePath: null,
    historicalCutoff: 0,
  };
}

function simtDocument(id = 'ADR-001', title = 'Shared title', extra = '') {
  return [
    `# ${id} — ${title}`,
    '',
    'Status: accepted · 2026-11-28',
    '',
    '## Rulings',
    '',
    '1. **Keep this ruling.** It states a constraint clearly enough to be cited by number.',
    '',
    extra,
  ].join('\n');
}

function numberedDocument(id = '001', title = 'Shared title') {
  return [
    `# ADR ${id}: ${title}`,
    '',
    'Status: accepted · 2026-11-28',
    '',
    '## Decision',
    '',
    '1. **Keep this ruling.** It states a constraint clearly enough to be cited by number.',
    '',
  ].join('\n');
}

async function manifest(root, decisions) {
  await put(root, 'simt.json', `${JSON.stringify({ id: 'fixture', decisions }, null, 2)}\n`);
}

test('simt and numbered profiles parse equivalent records and normalize the same local identity', async (t) => {
  const root = await scratch(t);
  await put(root, 'docs/simt/ADR-001-shared.md', simtDocument());
  await put(root, 'docs/numbered/001-shared.md', numberedDocument());
  const [simt, numbered] = await Promise.all([
    readDecisionSource(source(root, { id: 'simt-style', dir: 'docs/simt', profile: 'simt' })),
    readDecisionSource(source(root, { id: 'numbered-style', dir: 'docs/numbered', profile: 'numbered' })),
  ]);
  assert.deepEqual(simt.findings, []);
  assert.deepEqual(numbered.findings, []);
  assert.equal(simt.records[0].key, 'simt-style:ADR-001');
  assert.equal(numbered.records[0].key, 'numbered-style:ADR-001');
  for (const field of ['localId', 'title', 'status', 'accepted']) {
    assert.equal(simt.records[0][field], numbered.records[0][field], field);
  }
  assert.deepEqual(simt.records[0].summary.rulingNumbers, [1]);
  assert.deepEqual(numbered.records[0].summary.rulingNumbers, [1]);
});

test('numbered profiles load simt-social-style 001-*.md working-tree records unchanged', async (t) => {
  const root = await scratch(t);
  const text = numberedDocument('042', 'Repository runbook decision');
  await put(root, 'docs/adr/001-earlier.md', numberedDocument('001', 'Earlier'));
  await put(root, 'docs/adr/042-repository-runbook.md', text);
  await manifest(root, { dir: 'docs/adr', profile: 'numbered' });
  const catalog = await loadDecisionCatalog(root);
  assert.equal(catalog.ok, true, catalog.errors.join('; '));
  const record = catalog.records.find((item) => item.key === 'repo:ADR-042');
  assert.equal(record.file, '042-repository-runbook.md');
  assert.equal(record.path, 'docs/adr/042-repository-runbook.md');
  assert.equal(record.text, text);
  assert.equal(record.title, 'Repository runbook decision');
});

test('same-number package and repository records coexist under canonical keys', async (t) => {
  const root = await scratch(t);
  // ADR-001, because the number must also exist in the shipped baseline; a record that
  // lives only in a repository source has no `simt:` counterpart to collide with.
  await put(root, 'docs/decisions/ADR-001-repository-override.md', simtDocument('ADR-001', 'Repository override'));
  await manifest(root, { dir: 'docs/decisions' });
  const catalog = await loadDecisionCatalog(root);
  assert.equal(catalog.ok, true, catalog.errors.join('; '));
  const index = byKey(catalog.records);
  assert.equal(index.get('simt:ADR-001').length, 1);
  assert.equal(index.get('repo:ADR-001').length, 1);
  assert.notEqual(index.get('simt:ADR-001')[0].text, index.get('repo:ADR-001')[0].text);
  const legacy = await decisionRecords(root);
  assert.equal(legacy.filter((record) => record.localId === 'ADR-001').length, 1);
  assert.equal(legacy.find((record) => record.localId === 'ADR-001').source, 'repo');
  assert.ok(legacy.every((record) => record.id === record.localId && record.sourceKind === 'repository'));
});

test('bare supersession targets bind to their own source while explicit targets keep theirs', async (t) => {
  const root = await scratch(t);
  await put(root, 'docs/decisions/ADR-151-target.md', simtDocument('ADR-151', 'Target'));
  await put(root, 'docs/decisions/ADR-900-replacement.md', [
    '---',
    'simt-supersedes:',
    '  - adr: "ADR-151"',
    '    ruling: 1',
    '  - { adr: "ADR-151", source: "simt", digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }',
    '---',
    '# ADR-900 — Replacement',
    '',
    'Status: accepted · supersedes ADR-151',
    '',
    '## Rulings',
    '',
    '1. **Replacement ruling.** This explicitly replaces the repository target without relying on number order.',
    '',
  ].join('\n'));
  await put(root, 'docs/decisions/ADR-901-cross-source-prose.md', [
    '# ADR-901 — Cross-source prose',
    '',
    'Status: superseded by simt:ADR-151 · ruling 1 narrowed by simt:ADR-151',
    '',
    '## Rulings',
    '',
    '1. **Old ruling.** This records the explicitly qualified target named by its status prose.',
    '',
  ].join('\n'));
  const result = await readDecisionSource(source(root));
  assert.equal(result.findings.length, 0, result.findings.map((item) => item.detail).join('; '));
  const record = result.records.find((item) => item.localId === 'ADR-900');
  assert.deepEqual([...record.supersedes].sort(), ['repo:ADR-151', 'simt:ADR-151']);
  assert.deepEqual(record.supersedesRulings.map(({ source, targetKey }) => ({ source, targetKey })), [
    { source: 'repo', targetKey: 'repo:ADR-151' },
    { source: 'simt', targetKey: 'simt:ADR-151' },
  ]);
  const prose = result.records.find((item) => item.localId === 'ADR-901');
  assert.equal(prose.supersededBy, 'simt:ADR-151');
  assert.deepEqual(prose.partial, [{ ruling: 1, kind: 'narrowed', by: 'simt:ADR-151' }]);
});

test('duplicate canonical keys are findings and every claiming record remains visible', async (t) => {
  const root = await scratch(t);
  await put(root, 'docs/decisions/ADR-001-first.md', simtDocument('ADR-001', 'First'));
  await put(root, 'docs/decisions/ADR-001-second.md', simtDocument('ADR-001', 'Second'));
  const catalog = await loadDecisionCatalog(root, { sources: [source(root)] });
  assert.equal(catalog.ok, false);
  assert.equal(catalog.records.length, 2);
  assert.equal(byKey(catalog.records).get('repo:ADR-001').length, 2);
  const finding = catalog.findings.find((item) => item.code === 'decision-duplicate-key');
  assert.ok(finding);
  assert.match(finding.detail, /ADR-001-first\.md.*ADR-001-second\.md/);
  assert.ok(catalog.records.every((record) => record.conflicts.includes('decision-duplicate-key')));
});

test('filename and heading identity disagreements are findings, not ordering choices', async (t) => {
  const root = await scratch(t);
  await put(root, 'docs/decisions/ADR-001-file.md', simtDocument('ADR-002', 'Wrong heading'));
  const result = await readDecisionSource(source(root));
  assert.equal(result.records.length, 0);
  assert.ok(result.findings.some((item) => item.code === 'decision-id-mismatch' && /filename identifies ADR-001, heading identifies ADR-002/.test(item.detail)));
});

test('four-digit identities remain intact and sort after three-digit identities', async (t) => {
  const root = await scratch(t);
  await put(root, 'docs/decisions/ADR-1000-late.md', simtDocument('ADR-1000', 'Four digits'));
  await put(root, 'docs/decisions/ADR-999-early.md', simtDocument('ADR-999', 'Three digits'));
  const result = await readDecisionSource(source(root));
  assert.deepEqual(result.records.map((record) => record.key), ['repo:ADR-999', 'repo:ADR-1000']);
  assert.deepEqual(parseDecisionKey('repo:ADR-1000'), { source: 'repo', localId: 'ADR-1000' });
});

test('per-record, per-source and whole-catalog bounds accept exact limits and report truncation', async (t) => {
  const root = await scratch(t);
  const first = simtDocument('ADR-001', 'First');
  const second = simtDocument('ADR-002', 'Second');
  await put(root, 'docs/decisions/ADR-001-first.md', first);
  await put(root, 'docs/decisions/ADR-002-second.md', second);
  const declared = source(root);
  const bytes = Buffer.byteLength(first) + Buffer.byteLength(second);

  const recordBytes = Math.max(Buffer.byteLength(first), Buffer.byteLength(second));
  const exactRecord = await readDecisionSource(declared, { maxRecordBytes: recordBytes });
  assert.equal(exactRecord.findings.length, 0);
  const smallRecord = await readDecisionSource(declared, { maxRecordBytes: recordBytes - 1 });
  assert.ok(smallRecord.records.length < exactRecord.records.length);
  assert.ok(smallRecord.findings.some((item) => item.code === 'decision-read-bound-exceeded'));

  const exactSource = await readDecisionSource(declared, { maxRecords: 2, maxTextBytes: bytes });
  assert.equal(exactSource.findings.length, 0);
  assert.equal(exactSource.records.length, 2);
  const smallSource = await readDecisionSource(declared, { maxRecords: 1 });
  assert.equal(smallSource.records.length, 1);
  assert.equal(smallSource.truncated, true);

  const exactCatalog = await loadDecisionCatalog(root, { sources: [declared], maxRecords: 2, maxTextBytes: bytes });
  assert.equal(exactCatalog.ok, true, exactCatalog.errors.join('; '));
  assert.equal(exactCatalog.records.length, 2);
  const smallCatalog = await loadDecisionCatalog(root, { sources: [declared], maxRecords: 1 });
  assert.equal(smallCatalog.ok, false);
  assert.equal(smallCatalog.records.length, 1);
  assert.ok(smallCatalog.findings.some((item) => item.code === 'decision-read-bound-exceeded'));
});

test('global bounds span sources without treating an exact boundary as exhaustion', async (t) => {
  const root = await scratch(t);
  const first = simtDocument('ADR-001', 'First');
  const second = numberedDocument('002', 'Second');
  await put(root, 'docs/first/ADR-001-first.md', first);
  await put(root, 'docs/second/002-second.md', second);
  const sources = [
    source(root, { id: 'first', dir: 'docs/first' }),
    source(root, { id: 'second', dir: 'docs/second', profile: 'numbered' }),
  ];
  const bytes = Buffer.byteLength(first) + Buffer.byteLength(second);
  const exact = await loadDecisionCatalog(root, { sources, maxRecords: 2, maxTextBytes: bytes });
  assert.equal(exact.ok, true, exact.errors.join('; '));
  assert.deepEqual(exact.records.map((record) => record.key), ['first:ADR-001', 'second:ADR-002']);
  const truncated = await loadDecisionCatalog(root, { sources, maxRecords: 1 });
  assert.equal(truncated.records.length, 1);
  assert.ok(truncated.findings.some((item) => item.code === 'decision-read-bound-exceeded'));
});

test('record digests hash raw bytes and source/digest declarations are preserved and checked', async (t) => {
  const root = await scratch(t);
  const text = `${simtDocument('ADR-001', 'Unicode — café')}\n`;
  await put(root, 'docs/decisions/ADR-001-unicode.md', text);
  const result = await readDecisionSource(source(root));
  const expected = `sha256:${createHash('sha256').update(Buffer.from(text)).digest('hex')}`;
  assert.equal(result.records[0].digest, expected);
  assert.equal(result.records[0].bytes, Buffer.byteLength(text));

  const declared = '---\nsource: repo\ndigest: sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n---\n' + simtDocument();
  const frontmatter = parseDecisionFrontmatter(declared);
  assert.equal(frontmatter.source, 'repo');
  assert.equal(frontmatter.digest, `sha256:${'a'.repeat(64)}`);
  await put(root, 'docs/declared/ADR-001-declared.md', declared);
  const checked = await readDecisionSource(source(root, { dir: 'docs/declared' }));
  assert.ok(checked.findings.some((item) => item.code === 'decision-target-drift'));
  assert.ok(checked.records[0].conflicts.includes('decision-target-drift'));
});

test('citations and internal-path redaction are source-aware without changing bare citations', () => {
  assert.deepEqual(citations('ADR-001 repo:ADR-002 simt:ADR-003', 'repo'), [
    'repo:ADR-001',
    'repo:ADR-002',
    'simt:ADR-003',
  ]);
  assert.deepEqual(citations('ADR-001 repo:ADR-002'), ['ADR-001', 'repo:ADR-002']);
  assert.equal(decisionKey('Repo', 'adr-1000'), 'repo:ADR-1000');
  assert.equal(redactInternalPaths('src/example.mjs', { source: 'repo' }), 'src/example.mjs');
  assert.equal(redactInternalPaths('src/example.mjs', { source: 'simt' }), 'a file in this tool');
  assert.equal(redactInternalPaths('src/example.mjs', { source: 'SIMT' }), 'a file in this tool');
});

test('custom profiles are validated data and drive filename, heading, status and section parsing', async (t) => {
  const root = await scratch(t);
  const profile = {
    version: 1,
    file: { style: 'numbered-dashed' },
    heading: { style: 'adr-space-colon', prefix: 'DECISION' },
    status: { label: 'State' },
    sections: { rulings: ['Resolution'], rejected: ['Refused'], consequences: ['Effects'] },
  };
  const profilePath = await put(root, 'profiles/adr.json', `${JSON.stringify(profile)}\n`);
  await put(root, 'docs/adr/001-custom.md', [
    '# DECISION 001: Custom profile',
    '',
    'State: accepted',
    '',
    '## Resolution',
    '',
    '1. **Custom ruling.** This section name comes from data rather than a product-specific parser branch.',
    '',
  ].join('\n'));
  const declared = source(root, { dir: 'docs/adr', profile: 'profiles/adr.json', profilePath });
  const loaded = await loadDecisionProfile(declared);
  assert.equal(loaded.ok, true, loaded.problems.join('; '));
  assert.match(loaded.profile.digest, /^sha256:[0-9a-f]{64}$/);
  const result = await readDecisionSource(declared);
  assert.equal(result.findings.length, 0, result.findings.map((item) => item.detail).join('; '));
  assert.equal(result.records[0].title, 'Custom profile');
  assert.deepEqual(result.records[0].summary.rulingNumbers, [1]);

  const invalid = validateDecisionProfile({ ...profile, file: { style: '.*' }, sections: { rulings: ['Same'], rejected: ['Same'], consequences: [] } });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.problems.some((problem) => /unknown profile\.file\.style/.test(problem)));
  assert.ok(invalid.problems.some((problem) => /unique across kinds/.test(problem)));
});

test('editing a custom profile invalidates parsed records even when record bytes are unchanged', async (t) => {
  const root = await scratch(t);
  const profile = {
    version: 1,
    file: { style: 'numbered-dashed' },
    heading: { style: 'adr-space-colon', prefix: 'ADR' },
    status: { label: 'Status' },
    sections: { rulings: ['Decision'], rejected: ['Rejected'], consequences: ['Consequences'] },
  };
  const profilePath = await put(root, 'profiles/adr.json', JSON.stringify(profile));
  await put(root, 'docs/adr/001-stable.md', numberedDocument());
  const declared = source(root, { dir: 'docs/adr', profile: 'profiles/adr.json', profilePath });
  const first = await readDecisionSource(declared);
  assert.equal(first.records.length, 1);
  profile.heading.prefix = 'DECISION';
  await writeFile(profilePath, JSON.stringify(profile));
  const second = await readDecisionSource(declared);
  assert.equal(second.records.length, 0);
  assert.ok(second.findings.some((item) => item.code === 'decision-profile-invalid'));
});

test('frontmatter validates source and digest vocabularies on records and supersession entries', () => {
  const valid = parseDecisionFrontmatter([
    '---',
    'source: repo',
    'digest: sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'simt-supersedes:',
    '  - { adr: "ADR-151", source: "simt", digest: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }',
    '---',
  ].join('\n'));
  assert.deepEqual(valid.errors, []);
  assert.deepEqual(valid.supersedes[0], {
    adr: 'ADR-151',
    ruling: null,
    kind: 'superseded',
    source: 'simt',
    digest: `sha256:${'b'.repeat(64)}`,
  });
  const invalid = parseDecisionFrontmatter([
    '---',
    'source: Repo',
    'digest: sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'simt-supersedes: [{ adr: "ADR-151", source: "simt", digest: "md5:no" }]',
    '---',
  ].join('\n'));
  assert.equal(invalid.errors.length, 3);
});

test('legacy string supersession lists normalize to whole-record edges', () => {
  for (const frontmatter of [
    'simt-supersedes: ["ADR-151"]',
    'simt-supersedes:\n  - ADR-151',
    'simt-supersedes: ["ADR-151", { adr: "ADR-152", ruling: 1 }]',
  ]) {
    const parsed = parseDecisionFrontmatter(`---\n${frontmatter}\n---\n`);
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.supersedes[0].adr, 'ADR-151');
    assert.equal(parsed.supersedes[0].ruling, null);
  }
});

test('a record symlink cannot make the catalog read outside the repository', async (t) => {
  const root = await scratch(t);
  const outside = await scratch(t);
  const target = await put(outside, 'ADR-001-outside.md', simtDocument());
  await mkdir(join(root, 'docs/decisions'), { recursive: true });
  await symlink(target, join(root, 'docs/decisions/ADR-001-link.md'));
  const result = await readDecisionSource(source(root));
  assert.equal(result.records.length, 0);
  assert.ok(result.findings.some((item) => item.code === 'decision-source-escape'));
});

test('catalog and legacy cached reads create no machine-local decision cache', async (t) => {
  const root = await scratch(t);
  await put(root, 'docs/decisions/ADR-001-only.md', simtDocument());
  await manifest(root, { dir: 'docs/decisions' });
  assert.equal((await loadDecisionCatalog(root)).records.some((record) => record.key === 'repo:ADR-001'), true);
  assert.equal((await decisionRecords(root)).some((record) => record.key === 'repo:ADR-001'), true);
  const cached = await loadDecisionsCached({ root, dir: join(root, 'docs/decisions') });
  assert.equal(cached.ok, true, cached.errors.join('; '));
  await assert.rejects(stat(join(root, '.simt/local/decisions.index.json')), { code: 'ENOENT' });
});

test('legacy parseDecision accepts title-only shipped headings but rejects explicit identity mismatches', () => {
  const titleOnly = parseDecision('ADR-018-title-only.md', '# An unset hooks path is not an absent hook\n\nStatus: accepted\n\n## Rulings\n\n1. **A ruling.** This is long enough to survive the summary threshold.\n');
  assert.equal(titleOnly.ok, true, titleOnly.error);
  assert.equal(titleOnly.decision.title, 'An unset hooks path is not an absent hook');
  const mismatch = parseDecision('ADR-018-title-only.md', '# ADR-019 — Wrong identity\n\nStatus: accepted\n');
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /filename identifies ADR-018, heading identifies ADR-019/);
});
