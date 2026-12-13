// A registry that passes is a registry that is true (review 0007 CL19).
//
// Each case below passed `graph lint` and should not have: a skill on disk the registry
// never names, a name no client can address, a name that is not the one in SKILL.md, a
// path that leaves its repository, a node total that is not its body's size. The disk
// errors all ended "registry points at a path that does not exist", whatever the code, and
// a stray `.DS_Store` failed the byte count without a word about the extra file.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { checkSkill } from '../src/graph/spec.mjs';
import { lintRegistry, loadRegistry, registryMembers } from '../src/graph/load.mjs';
import { PACKAGE_NAME } from '../src/name.mjs';
import { git, simt, tempDir } from './fixture.mjs';

const BODY = '---\nname: beta-skill\ndescription: A probe body that stages one measured source for the lint.\n---\n\nBody.\n';
const BYTES = Buffer.byteLength(BODY);

function baseRegistry() {
  return {
    version: 1,
    deferredThreshold: 20000,
    capabilities: [{ id: 'knowledge', summary: 'a capability' }],
    skills: [
      {
        name: 'beta-skill',
        summary: 'a probe skill',
        capabilities: ['knowledge'],
        stack: ['node'],
        paths: ['src/**'],
        keywords: ['probe'],
        bytes: BYTES,
        sources: [{ repo: 'beta', path: 'skills/beta-skill', bytes: BYTES, role: 'canonical' }],
      },
    ],
  };
}

async function cleanEnv() {
  return { NO_COLOR: '1', SIMT_DEV_WORKSPACE: '', XDG_CONFIG_HOME: await tempDir('simt-xdg-') };
}

/**
 * A workspace holding repository `beta` with one body, and a repository `alpha` whose
 * manifest declares it, so every source in the registry is measured.
 */
async function stage(mutate = () => {}) {
  const ws = await tempDir('simt-integrity-ws-');
  const body = join(ws, 'beta', 'skills', 'beta-skill');
  await mkdir(body, { recursive: true });
  await writeFile(join(body, 'SKILL.md'), BODY);
  const alpha = join(ws, 'alpha');
  await mkdir(join(alpha, '.simt'), { recursive: true });
  await writeFile(join(alpha, 'simt.json'), '{"workspace":".."}\n');
  const registry = baseRegistry();
  mutate(registry);
  await writeFile(join(alpha, '.simt', 'skills.graph.json'), JSON.stringify(registry));
  await git(['init', '-q'], { cwd: alpha });
  return { ws, alpha, body, beta: join(ws, 'beta') };
}

async function lint({ alpha }, args = []) {
  const run = await simt(['graph', 'lint', '--json', ...args], { cwd: alpha, env: await cleanEnv() });
  const payload = JSON.parse(run.stdout || '{}');
  return { ...run, payload, errors: (payload.errors ?? []).join('\n'), warnings: (payload.warnings ?? []).join('\n') };
}

test('a clean staged registry is clean, so what follows is the fixture and not the lint', async () => {
  const staged = await stage();
  const run = await lint(staged, ['--spec', 'agentskills']);
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(run.payload.errors, []);
  assert.equal(run.payload.verified, true);
});

test('a skill directory beside a registered one that no source names is an error, with and without --spec', async () => {
  const staged = await stage();
  await mkdir(join(staged.beta, 'skills', 'extra-skill'), { recursive: true });
  await writeFile(join(staged.beta, 'skills', 'extra-skill', 'SKILL.md'), BODY.replace('beta-skill', 'extra-skill'));
  await mkdir(join(staged.beta, 'skills', 'notes'), { recursive: true });
  await writeFile(join(staged.beta, 'skills', 'notes', 'readme.md'), 'not a skill\n');
  await mkdir(join(staged.beta, 'skills', '.cache'), { recursive: true });
  await writeFile(join(staged.beta, 'skills', '.cache', 'SKILL.md'), BODY);
  for (const args of [[], ['--spec', 'agentskills']]) {
    const run = await lint(staged, args);
    assert.equal(run.code, 4, run.stdout);
    assert.match(run.errors, /beta\/skills\/extra-skill: .*SKILL\.md.*no registry source names it/, run.errors);
    assert.doesNotMatch(run.errors, /notes|\.cache/, 'a directory with no SKILL.md, or a hidden one, is not a skill');
  }
});

test('a symlink to a registered body is that body, not a second skill', async () => {
  const staged = await stage();
  await symlink('beta-skill', join(staged.beta, 'skills', 'alias'));
  const run = await lint(staged);
  assert.equal(run.code, 0, run.stdout);
  assert.doesNotMatch(run.errors, /alias/);
});

test('the package directory a vendored source lives in is the package\'s to list, not the registry author\'s', async () => {
  // A consumer that vendors one skill this package ships must not be told to register the
  // others: that directory is not theirs.
  const staged = await stage((registry) => {
    const [skill] = registry.skills;
    skill.name = 'simt-commands';
    skill.vendored = true;
    skill.sources = [{ repo: PACKAGE_NAME, path: 'skills/simt-commands', bytes: 1, role: 'canonical' }];
    skill.bytes = 1;
  });
  const run = await lint(staged);
  assert.ok(run.payload.sources.measured.some((entry) => entry.skill === 'simt-commands'), 'the body was located');
  assert.doesNotMatch(run.errors, /harness-records/, run.errors);
});

test('a skill with no name, or a name no client can address, is an error that says why', () => {
  const lintOf = (name) => {
    const registry = baseRegistry();
    if (name === undefined) delete registry.skills[0].name;
    else registry.skills[0].name = name;
    return lintRegistry(registry).sync.join('\n');
  };
  assert.match(lintOf(undefined), /skills\[0\]: has no name/);
  assert.match(lintOf('../evil name'), /skills\[0\]: name "\.\.\/evil name" is not lowercase letters, digits and hyphens/);
  assert.match(lintOf('Good_Skill'), /skills\[0\]: name "Good_Skill" is not lowercase letters, digits and hyphens/);
  assert.equal(lintOf('good-skill'), '');
});

test('the registry name and the SKILL.md name must be the same', async () => {
  const other = BODY.replace('name: beta-skill', 'name: other-skill');
  const staged = await stage((registry) => {
    registry.skills[0].bytes = registry.skills[0].sources[0].bytes = Buffer.byteLength(other);
  });
  await writeFile(join(staged.body, 'SKILL.md'), other);
  const run = await lint(staged);
  assert.equal(run.code, 4, run.stdout);
  assert.match(run.errors, /beta-skill: .*calls this skill "beta-skill".*SKILL\.md calls it "other-skill"/, run.errors);
});

test('a capability id declared twice is an error', () => {
  const registry = baseRegistry();
  registry.capabilities.push({ id: 'knowledge', summary: 'again' });
  assert.match(lintRegistry(registry).sync.join('\n'), /capability "knowledge" is declared twice/);
});

test('a source that leaves its repository is an error', () => {
  for (const [repo, path, pattern] of [
    ['beta', '../beta/skills/other', /source path "\.\.\/beta\/skills\/other".*inside its repository/],
    ['beta', '/etc/skills/x', /source path "\/etc\/skills\/x".*inside its repository/],
    ['..', 'skills/x', /source repo "\.\.".*one directory name/],
    ['a/b', 'skills/x', /source repo "a\/b".*one directory name/],
  ]) {
    const registry = baseRegistry();
    Object.assign(registry.skills[0].sources[0], { repo, path });
    assert.match(lintRegistry(registry).sync.join('\n'), pattern, `${repo}/${path}`);
  }
});

test('the node total is its canonical body, when it has no variants', () => {
  const registry = baseRegistry();
  registry.skills[0].bytes = 5;
  assert.match(lintRegistry(registry).sync.join('\n'), new RegExp(`beta-skill: bytes 5 is not its canonical source's ${BYTES}`));
  registry.skills[0].variants = [{ id: 'v', stack: ['node'], bytes: 3 }];
  assert.doesNotMatch(lintRegistry(registry).sync.join('\n'), /canonical source/, 'a node with variants totals more than one body');
});

test('a deferredThreshold that is not a number is an error, and the report still prints a number', async () => {
  const registry = baseRegistry();
  registry.deferredThreshold = 'abc';
  assert.match(lintRegistry(registry).sync.join('\n'), /deferredThreshold "abc" is not a number of bytes/);

  const dir = await tempDir('simt-integrity-report-');
  const none = baseRegistry();
  delete none.deferredThreshold;
  none.skills[0].bytes = none.skills[0].sources[0].bytes = 25000;
  await writeFile(join(dir, 'omitted.json'), JSON.stringify(none));
  const env = { ...(await cleanEnv()), SIMT_DEV_WORKSPACE: 'off' };
  const run = await simt(['graph', 'lint', join(dir, 'omitted.json')], { env });
  assert.match(run.stdout, /deferred {2}1 over 20000 bytes \(beta-skill\)/, run.stdout);
  assert.doesNotMatch(run.stdout, /undefined/);
  assert.match(run.stdout, /bytes 25000 .*deferred is not true|25000 bytes exceeds deferredThreshold 20000/);
});

test('the report counts deferred skills by bytes, not by the flag it is checking', async () => {
  const dir = await tempDir('simt-integrity-count-');
  const registry = baseRegistry();
  registry.deferredThreshold = 100;
  registry.skills[0].bytes = registry.skills[0].sources[0].bytes = 500;
  await writeFile(join(dir, 'registry.json'), JSON.stringify(registry));
  const run = await simt(['graph', 'lint', join(dir, 'registry.json')], { env: { ...(await cleanEnv()), SIMT_DEV_WORKSPACE: 'off' } });
  assert.match(run.stdout, /deferred {2}1 over 100 bytes \(beta-skill\)/, run.stdout);
});

test('a declared size of zero is one finding, not two', async () => {
  const staged = await stage((registry) => {
    registry.skills[0].bytes = 0;
    registry.skills[0].sources[0].bytes = 0;
  });
  const run = await lint(staged);
  assert.match(run.errors, new RegExp(`declared 0 bytes, on disk ${BYTES}`), run.errors);
  assert.doesNotMatch(run.warnings, /no declared bytes to compare against/);
});

test('a workspace that holds none of the registry\'s repositories says what the registry names', async () => {
  const empty = await tempDir('simt-integrity-empty-');
  const none = baseRegistry();
  none.skills[0].sources = [];
  const file = join(await tempDir('simt-integrity-none-'), 'registry.json');
  await writeFile(file, JSON.stringify(none));
  const loaded = await loadRegistry(file, { workspace: empty });
  assert.doesNotMatch(loaded.warnings.join('\n'), /names \(\)/);
  assert.match(loaded.warnings.join('\n'), /registry names no repository/);
});

test('ambiguous registry holders are listed in sorted order', async () => {
  const ws = await tempDir('simt-integrity-members-');
  for (const name of ['zeta', 'mid', 'alpha', 'omega', 'beta']) {
    await mkdir(join(ws, name, 'graph'), { recursive: true });
    await writeFile(join(ws, name, 'graph', 'skills.graph.json'), '{}');
  }
  assert.deepEqual(await registryMembers(ws), ['alpha', 'beta', 'mid', 'omega', 'zeta']);
});

test('a path the registry names that is not a readable skill says what is wrong with it', async () => {
  const cases = [
    ['a path that is not there', async () => undefined, (r) => { r.skills[0].sources[0].path = 'skills/missing'; }, /does not exist/],
    [
      'a dangling symlink',
      async ({ beta }) => symlink(join(beta, 'nowhere'), join(beta, 'skills', 'dangling')),
      (r) => { r.skills[0].sources[0].path = 'skills/dangling'; },
      /symlink whose target does not exist/,
    ],
    [
      'a path through a file',
      async () => undefined,
      (r) => { r.skills[0].sources[0].path = 'skills/beta-skill/SKILL.md/inner'; },
      /a parent of that path is a file/,
    ],
    [
      'a directory with no SKILL.md',
      async ({ beta }) => mkdir(join(beta, 'skills', 'empty'), { recursive: true }),
      (r) => { r.skills[0].sources[0].path = 'skills/empty'; },
      /no SKILL\.md, so it is not a skill/,
    ],
    [
      'a symlink loop',
      async ({ beta }) => symlink(join(beta, 'skills', 'loop'), join(beta, 'skills', 'loop')),
      (r) => { r.skills[0].sources[0].path = 'skills/loop'; },
      /symlinks that loop/,
    ],
  ];
  for (const [label, prepare, mutate, pattern] of cases) {
    const staged = await stage(mutate);
    await prepare(staged);
    const run = await lint(staged);
    assert.equal(run.code, 4, `${label}: ${run.stdout}`);
    assert.match(run.errors, pattern, `${label}: ${run.errors}`);
    assert.doesNotMatch(run.errors, /\(registry points at a path that does not exist\)/, `${label}: the same suffix for every code`);
  }
});

test('a body nobody can read says it is unreadable, not that it is missing', async (t) => {
  if (process.getuid?.() === 0) return t.skip('root reads every directory');
  const staged = await stage();
  await chmod(staged.body, 0o000);
  try {
    const run = await lint(staged);
    assert.match(run.errors, /cannot be read: permission denied/, run.errors);
    assert.doesNotMatch(run.errors, /does not exist/);
  } finally {
    await chmod(staged.body, 0o755);
  }
});

test('a path that is neither a file nor a directory says so', async (t) => {
  const staged = await stage((r) => { r.skills[0].sources[0].path = 'skills/pipe'; });
  try {
    execFileSync('mkfifo', [join(staged.beta, 'skills', 'pipe')]);
  } catch {
    return t.skip('mkfifo is not available');
  }
  const run = await lint(staged);
  assert.match(run.errors, /neither a file nor a directory/, run.errors);
});

test('a symlink inside a body is an error, whether it points out of the tree or at a directory', async () => {
  const staged = await stage();
  const outside = join(staged.ws, 'outside.txt');
  await writeFile(outside, 'not part of the skill\n');
  await symlink(outside, join(staged.body, 'linked.txt'));
  await symlink(join(staged.beta, 'skills'), join(staged.body, 'linked-dir'));
  const run = await lint(staged);
  assert.equal(run.code, 4, run.stdout);
  assert.match(run.errors, /beta-skill: .*symlink.*linked\.txt/, run.errors);
  assert.match(run.errors, /beta-skill: .*symlink.*linked-dir/, run.errors);
  assert.doesNotMatch(run.errors, /EISDIR/);
});

test('a stray file that makes the byte count fail is named', async () => {
  const staged = await stage();
  await writeFile(join(staged.body, '.DS_Store'), 'x'.repeat(40));
  const run = await lint(staged);
  assert.match(run.errors, /declared \d+ bytes, on disk \d+/, run.errors);
  assert.match(run.errors, /\.DS_Store \(40 bytes\)/, 'the extra file is the difference, and the message says so');
});

test('the body token estimate leaves the frontmatter out', () => {
  const metadata = Array.from({ length: 30 }, (_, i) => `  key${i}: "${'x'.repeat(700)}"`).join('\n');
  const text = `---\nname: widget\ndescription: Use when editing a widget and say so, with a body that is small.\nmetadata:\n${metadata}\n---\n\nShort body.\n`;
  assert.ok(Buffer.byteLength(text) > 20000, 'the fixture must exceed the budget only through its frontmatter');
  const { warnings } = checkSkill({ directoryName: 'widget', text, at: 'widget' });
  assert.equal(warnings.filter((w) => /body is ~\d+ tokens/.test(w)).length, 0, warnings.join('\n'));
});

test('an empty compatibility is an error, and an absent one is not', () => {
  const base = 'name: widget\ndescription: Use when editing a widget and say so, with a body that is small.';
  for (const field of ['compatibility: ""', 'compatibility:']) {
    const { errors } = checkSkill({ directoryName: 'widget', text: `---\n${base}\n${field}\n---\nBody.\n`, at: 'widget' });
    assert.ok(errors.some((e) => /compatibility is empty/.test(e)), `${field}: ${errors}`);
  }
  assert.deepEqual(checkSkill({ directoryName: 'widget', text: `---\n${base}\n---\nBody.\n`, at: 'widget' }).errors, []);
});
