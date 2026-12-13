// One report and one exit contract for the four lints (review 0007 CL23, ADR-328).
//
// `graph lint`, `plan lint`, `decide lint` and `conf lint` each carried a private report. The
// shared shape is additive, so most of what is pinned here is what did NOT change: each lint
// keeps its exit code, its old JSON keys and its text lines, and every finding of every lint
// can now be read as `{code, severity, subject, detail, remedy}`. The last tests are the
// acceptance for "adding a rule is one row": a throwaway row, handed to the engine through
// the seam each rule table exports, produces a coded finding with no other edit.

import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { EXPLAIN_CODES } from '../src/explain.mjs';
import { KNOWN_TAGS } from '../src/resolve/fingerprint.mjs';
import { REGISTRY_RULES, lintRegistry } from '../src/graph/rules.mjs';
import { SPEC_RULES, checkSkill, checkSkillFindings } from '../src/graph/spec.mjs';
import { EXIT } from '../src/output/index.mjs';
import { REPORT_CONTRACTS, SEVERITIES, detailsOf, finding, runRules, verdict, widen } from '../src/report.mjs';
import { git, simt, tempDir } from './fixture.mjs';

const BODY = (name) => `---\nname: ${name}\ndescription: A probe body that stages one measured source for the lint.\n---\n\nBody of ${name}.\n`;

function registry() {
  const alpha = Buffer.byteLength(BODY('alpha-skill'));
  const skill = (name, bytes, repo = 'consumer') => ({
    name,
    summary: 'a probe',
    capabilities: ['knowledge'],
    stack: ['node'],
    paths: ['src/**'],
    keywords: ['probe'],
    bytes,
    sources: [{ repo, path: `.agents/skills/${name}`, bytes, role: 'canonical' }],
  });
  return {
    version: 1,
    deferredThreshold: 20000,
    capabilities: [
      { id: 'knowledge', summary: 'a capability' },
      { id: 'ghost', summary: 'nothing covers it' },
    ],
    // `alpha-skill` declares a size its body does not have; `beta-skill` names a repository
    // the workspace does not hold, so its source is unmeasured.
    skills: [skill('alpha-skill', alpha - 1), { ...skill('beta-skill', 100, 'elsewhere'), stack: ['node', 'no-such-tag'] }],
  };
}

/** A repository whose registry, tracker, decisions and manifest each have something to report. */
async function staged({ plans = true, brokenManifest = false } = {}) {
  const ws = await tempDir('simt-report-');
  const root = join(ws, 'consumer');
  await mkdir(join(root, '.agents/skills/alpha-skill'), { recursive: true });
  await writeFile(join(root, '.agents/skills/alpha-skill/SKILL.md'), BODY('alpha-skill'));
  await mkdir(join(root, '.simt'), { recursive: true });
  await writeFile(join(root, '.simt/skills.graph.json'), JSON.stringify(registry()));
  const manifest = { id: 'consumer', stack: ['node'], workspace: '..' };
  if (brokenManifest) manifest.plans = { directories: ['/etc'] };
  await writeFile(join(root, 'simt.json'), JSON.stringify(manifest));
  await mkdir(join(root, 'docs/decisions'), { recursive: true });
  const record = (id, slug) => `# ADR-${id} - ${slug}\n\nStatus: accepted\n\nBody.\n`;
  await writeFile(join(root, 'docs/decisions/ADR-001-first.md'), record('001', 'first'));
  await writeFile(join(root, 'docs/decisions/ADR-001-again.md'), record('001', 'again'));
  if (plans) {
    await mkdir(join(root, '.simt/docs/plans'), { recursive: true });
    await writeFile(
      join(root, '.simt/docs/plans/0001-a.md'),
      '# Plan A\n\n| ID | Slice | Depends on | State | SHA |\n| --- | --- | --- | --- | --- |\n' +
        '| A1 | done without a sha | — | Complete | — |\n| A2 | waits on nothing real | NOPE | Queued | — |\n\n' +
        '### A1 — done\n\nBody.\n',
    );
  }
  await git(['init', '-q'], { cwd: root });
  return root;
}

const env = async () => ({ NO_COLOR: '1', SIMT_DEV_WORKSPACE: '', XDG_CONFIG_HOME: await tempDir('simt-xdg-') });

const run = async (cwd, args, extra) => {
  const result = await simt(args, { cwd, env: await env(), ...extra });
  let payload = null;
  try {
    payload = JSON.parse(result.stdout);
  } catch {
    // A text run: the caller reads stdout.
  }
  return { ...result, payload };
};

const SHARED_KEYS = ['code', 'severity', 'subject', 'detail', 'remedy'];

// --- the contract table ------------------------------------------------------

test('the exit table gives each lint the exit code it had before the shared report', () => {
  assert.equal(REPORT_CONTRACTS['graph lint'].failure, EXIT.REGISTRY);
  assert.equal(REPORT_CONTRACTS['plan lint'].failure, EXIT.FAIL);
  assert.equal(REPORT_CONTRACTS['decide lint'].failure, EXIT.FAIL);
  assert.equal(REPORT_CONTRACTS['conf lint'].failure, EXIT.CONFIG);
  assert.deepEqual([EXIT.REGISTRY, EXIT.FAIL, EXIT.FAIL, EXIT.CONFIG], [4, 1, 1, 3]);
  assert.ok(Object.isFrozen(REPORT_CONTRACTS), 'a command must not edit another command’s exit at run time');
});

test('a verdict fails on an error, and on a warning only where the contract says so', () => {
  const warning = [finding({ code: 'x', severity: 'warning', detail: 'w' })];
  const error = [finding({ code: 'x', severity: 'error', detail: 'e' })];
  for (const command of Object.keys(REPORT_CONTRACTS)) {
    assert.deepEqual(verdict({ command, findings: [] }), { ok: true, exit: EXIT.OK, errors: 0, warnings: 0 });
    const failed = verdict({ command, findings: error });
    assert.equal(failed.ok, false);
    assert.equal(failed.exit, REPORT_CONTRACTS[command].failure);
    assert.equal(verdict({ command, findings: warning }).ok, true, `${command}: a warning passes without --strict`);
  }
  assert.equal(verdict({ command: 'plan lint', findings: warning, strict: true }).ok, false, 'plan lint --strict fails on a warning');
  assert.equal(verdict({ command: 'plan lint', findings: warning, strict: true }).exit, EXIT.FAIL);
  for (const command of ['graph lint', 'decide lint', 'conf lint']) {
    assert.equal(verdict({ command, findings: warning, strict: true }).ok, true, `${command}: --strict does not turn a warning into a failure`);
  }
  assert.throws(() => verdict({ command: 'pack lint', findings: [] }), /no entry in REPORT_CONTRACTS/);
});

test('a finding has the shared shape, and refuses one it cannot report', () => {
  const made = finding({ code: 'a-code', detail: 'it', line: 7 });
  assert.deepEqual(Object.keys(made), [...SHARED_KEYS, 'line']);
  assert.equal(made.severity, 'error');
  assert.equal(made.remedy, null);
  assert.throws(() => finding({ detail: 'no code' }), /needs a code/);
  assert.throws(() => finding({ code: 'a', severity: 'fatal', detail: 'x' }), /unknown severity/);
  assert.throws(() => finding({ code: 'a' }), /detail must be a string/);
  assert.deepEqual(SEVERITIES, ['error', 'warning', 'info']);
  assert.deepEqual(widen({ file: 'f', message: 'm' }, { subject: 's', detail: 'm' }), { file: 'f', message: 'm', subject: 's', detail: 'm', remedy: null });
});

// --- each lint, through the binary -------------------------------------------

test('graph lint: findings are additive, coded, and carry the sentences errors and warnings always had', async () => {
  const root = await staged();
  const result = await run(root, ['graph', 'lint', '--json']);
  assert.equal(result.code, 4, result.stdout + result.stderr);
  const { payload } = result;
  assert.equal(payload.ok, false);
  for (const key of ['registry', 'capabilities', 'skills', 'verified', 'strict', 'sources', 'workspace', 'spec', 'errors', 'warnings']) {
    assert.ok(key in payload, `the old key ${key} is gone`);
  }
  assert.ok(payload.findings.length > 0);
  for (const entry of payload.findings) {
    assert.deepEqual(Object.keys(entry), SHARED_KEYS, JSON.stringify(entry));
    assert.ok(entry.code in EXPLAIN_CODES, `${entry.code} has no explain entry`);
  }
  assert.deepEqual(payload.errors, detailsOf(payload.findings, 'error'));
  assert.deepEqual(payload.warnings, detailsOf(payload.findings, 'warning'));
  const codes = new Set(payload.findings.map((entry) => entry.code));
  for (const expected of ['stack-tag-invalid', 'capability-orphan', 'source-bytes-drift']) {
    assert.ok(codes.has(expected), `${expected} is not among ${[...codes].join(', ')}`);
  }
  const drift = payload.findings.find((entry) => entry.code === 'source-bytes-drift');
  assert.match(drift.subject, /alpha-skill/);
});

test('graph lint: the text report prints exactly the sentences the findings carry', async () => {
  const root = await staged();
  const { payload } = await run(root, ['graph', 'lint', '--json']);
  const text = await run(root, ['graph', 'lint']);
  assert.equal(text.code, 4);
  for (const entry of payload.findings) assert.ok(text.stdout.includes(`  ${entry.detail}\n`), `text lacks: ${entry.detail}`);
  assert.match(text.stdout, new RegExp(`FAIL ${payload.errors.length}\\n`));
  assert.match(text.stdout, new RegExp(`WARN ${payload.warnings.length}\\n`));
});

test('graph lint --strict adds one coded error per unmeasured source', async () => {
  const root = await staged();
  const loose = await run(root, ['graph', 'lint', '--json']);
  const strict = await run(root, ['graph', 'lint', '--strict', '--json']);
  assert.equal(strict.code, 4);
  const added = strict.payload.findings.filter((entry) => entry.code === 'source-unmeasured');
  assert.equal(added.length, strict.payload.sources.unmeasured.length);
  assert.ok(added.length > 0);
  assert.equal(loose.payload.findings.some((entry) => entry.code === 'source-unmeasured'), false);
});

test('graph lint on a file that is not a registry is coded, and still exits 4', async () => {
  const root = await staged();
  await writeFile(join(root, 'not-json'), '{');
  const result = await run(root, ['graph', 'lint', 'not-json', '--json']);
  assert.equal(result.code, 4);
  assert.deepEqual(result.payload.findings.map((entry) => entry.code), ['registry-unreadable']);
  await writeFile(join(root, 'shape.json'), JSON.stringify({ version: 1, skills: 'no', capabilities: [] }));
  const shaped = await run(root, ['graph', 'lint', 'shape.json', '--json']);
  assert.equal(shaped.code, 4);
  assert.ok(shaped.payload.findings.every((entry) => ['registry-shape', 'registry-version'].includes(entry.code)));
  const text = await run(root, ['graph', 'lint', 'not-json']);
  assert.equal(text.code, 4);
});

test('plan lint keeps its keys and exit code, and each finding gains subject and detail', async () => {
  const root = await staged();
  const result = await run(root, ['plan', 'lint', '--json']);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.deepEqual(Object.keys(result.payload).slice(0, 9), ['schemaVersion', 'ok', 'command', 'root', 'doc', 'includeArchived', 'strict', 'summary', 'findings']);
  assert.ok(result.payload.findings.length > 0);
  for (const entry of result.payload.findings) {
    for (const key of [...SHARED_KEYS, 'message', 'path', 'line', 'doc']) assert.ok(key in entry, `${entry.code} lost ${key}`);
    assert.equal(entry.detail, entry.message);
  }
  const text = await run(root, ['plan', 'lint']);
  assert.equal(text.code, 1);
  for (const entry of result.payload.findings) assert.ok(text.stdout.includes(entry.message));
});

test('plan lint --strict is the one lint where a warning fails', async () => {
  const root = await staged();
  const result = await run(root, ['plan', 'lint', '--json']);
  const onlyWarnings = result.payload.findings.every((entry) => entry.severity === 'warning');
  if (onlyWarnings) {
    assert.equal(result.code, 0);
    assert.equal((await run(root, ['plan', 'lint', '--strict', '--json'])).code, 1);
  } else {
    assert.equal(result.code, 1);
  }
});

test('decide lint keeps its exit and keys, and each finding gains a subject', async () => {
  const root = await staged();
  const result = await run(root, ['decide', 'lint', '--json']);
  assert.equal(result.code, 1, result.stdout + result.stderr);
  assert.deepEqual(Object.keys(result.payload).slice(0, 4), ['schemaVersion', 'ok', 'command', 'root']);
  assert.equal(result.payload.command, 'decide lint');
  assert.ok(result.payload.findings.length > 0);
  for (const entry of result.payload.findings) {
    for (const key of [...SHARED_KEYS, 'status', 'blocking']) assert.ok(key in entry, `${entry.code} lost ${key}`);
  }
  const text = await run(root, ['decide', 'lint']);
  assert.equal(text.code, 1);
  for (const entry of result.payload.findings) assert.ok(text.stdout.includes(entry.detail));
});

test('conf lint exits 3, keeps `problems`, and reports the same problems as findings', async () => {
  const root = await staged({ brokenManifest: true });
  const result = await run(root, ['conf', 'lint', '--json']);
  assert.equal(result.code, 3, result.stdout + result.stderr);
  assert.deepEqual(Object.keys(result.payload).slice(0, 6), ['schemaVersion', 'ok', 'command', 'root', 'problems', 'resolved']);
  assert.ok(result.payload.problems.length > 0);
  assert.deepEqual(result.payload.findings.map((entry) => entry.detail), result.payload.problems);
  for (const entry of result.payload.findings) {
    assert.deepEqual(Object.keys(entry), SHARED_KEYS);
    assert.ok(entry.code in EXPLAIN_CODES, `${entry.code} has no explain entry`);
  }
  const clean = await run(await staged(), ['conf', 'lint', '--json']);
  assert.equal(clean.code, 0);
  assert.deepEqual(clean.payload.findings, []);
  assert.deepEqual(clean.payload.problems, []);
});

// --- every code a graph lint can emit is explained ---------------------------

const GRAPH_SOURCES = [
  'src/graph/rules.mjs',
  'src/graph/spec.mjs',
  'src/graph/load.mjs',
  'src/graph/sources.mjs',
  'src/graph/speccheck.mjs',
  'src/graph/location.mjs',
  'src/graph/pins.mjs',
  'src/commands/graph.mjs',
];
const GRAPH_CODE = /'((?:registry|skill|source|sources|capability|workspace|spec|stack|path|keyword|requires|alias|variant|sibling|pin)-[a-z-]+)'/g;

test('every code the graph lint modules can emit has an explain entry', async () => {
  const emitted = new Set([...REGISTRY_RULES, ...SPEC_RULES].map((rule) => rule.code));
  for (const file of GRAPH_SOURCES) {
    const text = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const match of text.matchAll(GRAPH_CODE)) emitted.add(match[1]);
  }
  assert.ok(emitted.size >= 35, `only ${emitted.size} codes found; the scan is not reading the modules`);
  const unexplained = [...emitted].filter((code) => !(code in EXPLAIN_CODES));
  assert.deepEqual(unexplained.sort(), [], `graph lint can emit codes with no \`explain\` entry: ${unexplained.join(', ')}`);
});

// --- adding a rule is adding a row -------------------------------------------

const VALID = () => {
  const reg = registry();
  reg.skills = [reg.skills[0], { ...reg.skills[0], name: 'gamma-skill' }];
  reg.skills[0].sources[0].bytes = reg.skills[0].bytes;
  reg.skills[1].sources[0] = { ...reg.skills[1].sources[0], path: '.agents/skills/gamma-skill', bytes: reg.skills[1].bytes };
  reg.capabilities = reg.capabilities.slice(0, 1);
  return reg;
};

test('the shipped table finds nothing in a valid registry, and the same table with one more row finds one more thing', () => {
  const reg = VALID();
  const baseline = lintRegistry(reg, KNOWN_TAGS);
  assert.deepEqual(baseline.sync, []);

  const short = {
    code: 'skill-field-missing',
    severity: 'warning',
    subject: 'skill',
    check: (skill, _context, at) => (skill.name.length < 12 ? [`${at}: the name is under twelve characters`] : []),
  };
  const grown = lintRegistry(reg, KNOWN_TAGS, { rules: [...REGISTRY_RULES, short] });
  assert.deepEqual(grown.sync, [], 'a warning row must not fail the lint');
  assert.equal(grown.warnings.length, baseline.warnings.length + 2, 'one finding per skill the row looked at');
  const added = grown.findings.filter((entry) => entry.detail.endsWith('the name is under twelve characters'));
  assert.deepEqual(added.map((entry) => entry.subject), ['alpha-skill', 'gamma-skill']);
  assert.ok(added.every((entry) => entry.code === 'skill-field-missing' && entry.severity === 'warning'));

  const loud = { ...short, severity: 'error' };
  const failing = lintRegistry(reg, KNOWN_TAGS, { rules: [...REGISTRY_RULES, loud] });
  assert.equal(failing.sync.length, 2, 'the same row at error severity is what fails');

  const registryWide = {
    code: 'registry-empty',
    severity: 'error',
    subject: 'registry',
    check: (r) => (r.skills.length > 1 ? ['a registry-wide row ran once'] : []),
  };
  assert.deepEqual(lintRegistry(reg, KNOWN_TAGS, { rules: [registryWide] }).sync, ['a registry-wide row ran once']);
});

test('a row is a table entry for the specification pass too', () => {
  const input = { directoryName: 'alpha', fileName: 'SKILL.md', at: 'alpha', text: BODY('alpha') };
  assert.deepEqual(checkSkill(input), { errors: [], warnings: [] });
  const extra = {
    code: 'spec-recommendation',
    severity: 'warning',
    subject: 'skill',
    check: ({ body }) => (body.includes('Body') ? ['the body says Body'] : []),
  };
  const found = checkSkillFindings(input, { rules: [...SPEC_RULES, extra] });
  assert.deepEqual(found.map((entry) => [entry.code, entry.severity, entry.detail]), [['spec-recommendation', 'warning', 'the body says Body']]);
  assert.deepEqual(checkSkill(input, { rules: [...SPEC_RULES, extra] }), { errors: [], warnings: ['the body says Body'] });
});

test('the engine groups a skill’s findings, halts where a row says to, and refuses a subject it cannot iterate', () => {
  const scopes = { skill: { each: ({ items }) => items.map((item) => [item, item]) } };
  const rules = [
    { code: 'one', severity: 'error', subject: 'skill', check: (item) => [`${item}:1`] },
    { code: 'two', severity: 'warning', subject: 'skill', check: (item) => [`${item}:2`] },
  ];
  const order = runRules(rules, { items: ['a', 'b'] }, scopes).map((entry) => entry.detail);
  assert.deepEqual(order, ['a:1', 'a:2', 'b:1', 'b:2'], 'a skill’s findings sit together, as a reader fixes them');

  const halting = [{ ...rules[0], halts: true }, rules[1]];
  assert.deepEqual(runRules(halting, { items: ['a', 'b'] }, scopes).map((entry) => entry.detail), ['a:1']);
  assert.throws(() => runRules([{ code: 'x', severity: 'error', subject: 'moon', check: () => [] }], {}, scopes), /no scope for rules about "moon"/);

  const spoken = runRules(
    [{ code: 'x', severity: 'error', subject: 'skill', check: (item) => [{ detail: 'd', subject: 'elsewhere', remedy: 'r', severity: 'warning' }] }],
    { items: ['a'] },
    scopes,
  );
  assert.deepEqual(spoken, [{ code: 'x', severity: 'warning', subject: 'elsewhere', detail: 'd', remedy: 'r' }]);
});
