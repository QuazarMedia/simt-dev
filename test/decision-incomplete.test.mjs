// One unreadable record is a finding against that record (ADR-340 ruling 5). These run
// the CLI with `cwd` inside a staged consumer and never pass `--root` (dev:ADR-031).
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import test, { before } from 'node:test';

import { DEFAULT_MAX_RECORD_BYTES } from '../src/decisions/config.mjs';
import { TOOLS } from '../src/mcp/tools.mjs';
import { cmd, ensureGit, simt, tempDir } from './fixture.mjs';

const rulesWhyTool = TOOLS.find((t) => t.name === 'rules_why');

async function consumer(files) {
  const root = await tempDir('simt-incomplete-');
  for (const [name, body] of Object.entries(files)) {
    const path = join(root, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body);
  }
  await ensureGit(root);
  return root;
}

const good = '# ADR 001: Good record\n\nStatus: accepted · 2026-11-01\n';
const bad = '# ADR 002: Bad record\n';
const manifest = (decisions) => JSON.stringify({ decisions });
const records = { 'docs/adr/001-good.md': good, 'docs/adr/002-bad.md': bad, 'src/a.mjs': 'export default 1;\n' };

let root;
before(async () => {
  root = await consumer({
    ...records,
    'simt.json': manifest({ dir: 'docs/adr', profile: 'numbered' }),
    '.simt/profiles/a-rule.md': '---\nsimt-id: a-rule\nsimt-title: Local\nsimt-applies: always\n---\n\nDo it (ADR-002).\n',
  });
});

const incompleteLine = /^incomplete +docs\/adr\/002-bad\.md +\S/m;
const remedyLine = cmd('run: {cli} decide lint');

async function run(args, cwd = root) {
  return simt(args, { cwd });
}

async function ok(args, cwd) {
  const result = await run(args, cwd);
  assert.equal(result.code, 0, `${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}

test('a lookup of another record answers and names the unread one', async () => {
  for (const args of [['rules', 'why', 'repo:ADR-001'], ['why', 'repo:ADR-001'], ['rules', 'why', 'ADR-001']]) {
    const out = await ok(args);
    assert.match(out, /^repo:ADR-001 - Good record$/m);
    assert.match(out, incompleteLine);
    assert.match(out, remedyLine);
  }
});

test('a rule that cites the unread record says it is unread, not missing', async () => {
  const out = await ok(['rules', 'why', 'a-rule']);
  assert.match(out, /^ {2}repo:ADR-002 {2}UNREAD/m);
  assert.doesNotMatch(out, /MISSING/);
  assert.match(out, incompleteLine);
});

test('a path, several subjects and the bare listing are marked incomplete too', async () => {
  for (const args of [['why', 'src/a.mjs'], ['why', '--retrieval', 'v1', 'src/a.mjs'], ['why', 'src'], ['why']]) {
    const out = await ok(args);
    assert.match(out, incompleteLine, args.join(' '));
    assert.match(out, remedyLine);
    const doc = JSON.parse(await ok([...args, '--json']));
    assert.equal(doc.incomplete[0].path, 'docs/adr/002-bad.md', args.join(' '));
  }
});

test('--json and MCP rules_why carry the same incomplete list', async (t) => {
  const cli = JSON.parse(await ok(['rules', 'why', 'repo:ADR-001', '--json']));
  assert.equal(cli.incomplete.length, 1);
  const [entry] = cli.incomplete;
  assert.deepEqual(Object.keys(entry), ['key', 'path', 'detail']);
  assert.equal(entry.key, 'repo:ADR-002');
  assert.equal(entry.path, 'docs/adr/002-bad.md');
  assert.ok(entry.detail);
  assert.deepEqual(JSON.parse(await ok(['rules', 'why', 'a-rule', '--json'])).incomplete, cli.incomplete);

  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  process.chdir(root);
  assert.deepEqual((await rulesWhyTool.run({ what: 'repo:ADR-001' })).incomplete, cli.incomplete);
});

test('a lookup of the unread record is a usage error that names its parse error', async () => {
  const [{ detail }] = JSON.parse(await ok(['rules', 'why', 'repo:ADR-001', '--json'])).incomplete;
  for (const args of [['rules', 'why', 'repo:ADR-002'], ['why', 'repo:ADR-002'], ['rules', 'why', 'ADR-002']]) {
    const result = await run(args);
    assert.equal(result.code, 2, args.join(' '));
    assert.ok(result.stderr.includes(detail), result.stderr);
    assert.match(result.stderr, /docs\/adr\/002-bad\.md/);
    assert.doesNotMatch(result.stderr, /no decision record/);
    assert.match(result.stderr, remedyLine);
  }
});

test('a corpus that reads whole reports an empty list and no incomplete line', async () => {
  const whole = await consumer({ 'docs/decisions/ADR-001-a.md': good.replace('ADR 001:', 'ADR-001 —') });
  assert.deepEqual(JSON.parse(await ok(['rules', 'why', 'repo:ADR-001', '--json'], whole)).incomplete, []);
  assert.doesNotMatch(await ok(['rules', 'why', 'repo:ADR-001'], whole), /^incomplete/m);
});

test('decide lint, check and the decision listing still fail', async () => {
  for (const args of [['decide', 'lint'], ['check'], ['rules', 'decisions']]) {
    const result = await run(args);
    assert.notEqual(result.code, 0, args.join(' '));
    assert.match(`${result.stdout}${result.stderr}`, /002-bad|heading|status/i, args.join(' '));
  }
});

test('an invalid declaration refuses repository records and keeps package records', async () => {
  const invalid = await consumer({ ...records, 'simt.json': manifest({ dir: '../outside', profile: 'numbered' }) });
  for (const args of [['rules', 'why', 'repo:ADR-001'], ['rules', 'why', 'ADR-001'], ['why', 'repo:ADR-001'], ['why', 'src/a.mjs']]) {
    const result = await run(args, invalid);
    assert.equal(result.code, 3, `${args.join(' ')}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /decisions\.dir/);
    assert.match(result.stderr, remedyLine);
  }
  for (const args of [['rules', 'why', 'simt:ADR-001'], ['why', 'simt:ADR-001']]) {
    assert.match(await ok(args, invalid), /^simt:ADR-001 - /m);
  }
});

test('a record over the per-record bound counts against that record only', async () => {
  const many = 'x'.repeat(DEFAULT_MAX_RECORD_BYTES);
  const bounded = await consumer({
    'docs/adr/001-good.md': good,
    'docs/adr/002-large.md': `# ADR 002: Large\n\nStatus: accepted · 2026-11-01\n\n${many}\n`,
    'simt.json': manifest({ dir: 'docs/adr', profile: 'numbered' }),
  });
  const doc = JSON.parse(await ok(['rules', 'why', 'repo:ADR-001', '--json'], bounded));
  assert.equal(doc.incomplete[0].key, 'repo:ADR-002');
});
