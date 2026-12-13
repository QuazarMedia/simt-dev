// One pins-versus-disk verifier, and one resolved context (review 0007 CL24, ADR-329).
//
// A registry source and a `localSkills` record are both claims about a body on disk: a size,
// and sometimes a digest. They were measured by different code, and the record was not
// measured at all - this repository's own record of `simt-commands` said 17439 bytes while the
// file held 18546, and nothing noticed, because a byte pin on a generated file is exactly the
// kind of claim that goes stale the first time the file is regenerated. What is pinned here
// is that one verifier judges both, that the three places a pin can name are three resolvers,
// and that the writers of a record and the reader of it agree on what the digest is.

import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { localPins, lintLocalPins } from '../src/graph/pins.mjs';
import { resolveContext, workspace } from '../src/graph/location.mjs';
import { entryDigest, measureSkill, pinResolvers, sourcePin, verifyPins } from '../src/graph/sources.mjs';
import { loadRegistry } from '../src/graph/load.mjs';
import { EXPLAIN_CODES } from '../src/explain.mjs';
import { git, simt, tempDir } from './fixture.mjs';

const BODY = (name, extra = '') => `---\nname: ${name}\ndescription: A probe body that stages one measured source for the lint.\n---\n\nBody of ${name}.\n${extra}`;
const SCRIPT = new URL('../scripts/docs-commands.mjs', import.meta.url).pathname;

const env = async () => ({ NO_COLOR: '1', SIMT_DEV_WORKSPACE: '', XDG_CONFIG_HOME: await tempDir('simt-xdg-') });

/**
 * A repository that holds an installed copy of `alpha-skill` and declares a `localSkills` pin
 * for it, plus a registry that names the skill, so `graph lint` has something to load.
 */
async function consumer({ installed = true, pin = {} } = {}) {
  const ws = await tempDir('simt-pins-');
  const root = join(ws, 'consumer');
  const text = BODY('alpha-skill');
  if (installed) {
    await mkdir(join(root, '.agents/skills/alpha-skill'), { recursive: true });
    await writeFile(join(root, '.agents/skills/alpha-skill/SKILL.md'), text);
  } else {
    await mkdir(join(root, '.agents'), { recursive: true });
  }
  await mkdir(join(root, '.simt'), { recursive: true });
  const bytes = Buffer.byteLength(text);
  await writeFile(
    join(root, '.simt/skills.graph.json'),
    JSON.stringify({
      version: 1,
      capabilities: [{ id: 'knowledge', summary: 'a capability' }],
      skills: [
        {
          name: 'alpha-skill',
          summary: 'a probe',
          capabilities: ['knowledge'],
          stack: ['node'],
          paths: ['src/**'],
          keywords: ['probe'],
          bytes,
          sources: [{ repo: 'consumer', path: '.agents/skills/alpha-skill', bytes, role: 'canonical' }],
        },
      ],
    }),
  );
  const record = {
    name: 'alpha-skill',
    from: 'catalog/skills/alpha-skill',
    variant: null,
    bytes,
    sha: entryDigest(Buffer.from(text)),
    ...pin,
  };
  await writeFile(join(root, 'simt.json'), JSON.stringify({ id: 'consumer', stack: ['node'], workspace: '..', localSkills: ['release-process', record] }));
  await git(['init', '-q'], { cwd: root });
  return { ws, root, record };
}

const lint = async (root, args = []) => {
  const run = await simt(['graph', 'lint', '--json', ...args], { cwd: root, env: await env() });
  return { ...run, payload: JSON.parse(run.stdout || '{}') };
};

// --- the verifier ------------------------------------------------------------

test('one verifier measures a pin in the package, the workspace and the repository', async () => {
  const ws = await tempDir('simt-pins-ws-');
  const repo = await tempDir('simt-pins-repo-');
  const pkg = await tempDir('simt-pins-pkg-');
  for (const [dir, name] of [[join(ws, 'sib/skills/a'), 'a'], [join(repo, '.agents/skills/b'), 'b'], [join(pkg, 'skills/c'), 'c']]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'SKILL.md'), BODY(name));
  }
  const bytes = (name) => Buffer.byteLength(BODY(name));
  const resolvers = pinResolvers({ root: repo, workspace: { root: ws } }, { packageRoot: pkg });
  const pin = (kind, where, path, name, extra = {}) => ({ kind, label: `${name}`, in: where, repo: 'sib', path, bytes: bytes(name), digest: null, followLinks: false, ...extra });

  const results = await verifyPins(
    [
      pin('source', 'workspace', 'skills/a', 'a'),
      pin('pin', 'repository', '.agents/skills/b', 'b'),
      pin('source', 'package', 'skills/c', 'c'),
    ],
    resolvers,
  );
  assert.deepEqual(results.map((r) => r.state), ['measured', 'measured', 'measured']);
  assert.deepEqual(results.map((r) => r.findings), [[], [], []]);

  const off = await verifyPins(
    [
      pin('source', 'workspace', 'skills/a', 'a', { bytes: 1 }),
      pin('pin', 'repository', '.agents/skills/missing', 'b'),
      pin('pin', 'repository', '../outside', 'b'),
    ],
    resolvers,
  );
  assert.deepEqual(off.map((r) => r.state), ['measured', 'unmeasured', 'unmeasured']);
  assert.deepEqual(off[0].findings.map((f) => f.code), ['source-bytes-drift']);
  assert.match(off[1].reason, /does not exist in the repository/);
  assert.match(off[2].reason, /leaves the repository/);
});

test('a kind of pin names its own codes, and a digest is compared the way it was declared', async () => {
  const repo = await tempDir('simt-pins-repo-');
  await mkdir(join(repo, 's'), { recursive: true });
  await writeFile(join(repo, 's/SKILL.md'), BODY('s'));
  const resolvers = pinResolvers({ root: repo });
  const base = { label: 'l', in: 'repository', path: 's', followLinks: true };
  const [pinned, sourced] = await verifyPins(
    [
      { ...base, kind: 'pin', bytes: 1, digest: { key: 'entrySha', label: 'sha', value: 'deadbeefdead', abbreviate: false } },
      { ...base, kind: 'source', bytes: 1, digest: { key: 'sha256', label: 'sha256', value: 'ab'.repeat(32), abbreviate: true } },
    ],
    resolvers,
  );
  assert.deepEqual(pinned.findings.map((f) => f.code), ['pin-bytes-drift', 'pin-digest-drift']);
  assert.deepEqual(sourced.findings.map((f) => f.code), ['source-bytes-drift', 'source-digest-drift']);
  assert.match(pinned.findings[1].detail, /declared sha deadbeefdead, on disk [0-9a-f]{12}$/);
  assert.match(sourced.findings[1].detail, /declared sha256 abababababab…, on disk [0-9a-f]{12}…$/);
});

test('a registry source is a pin, in the package when it is vendored from it', () => {
  const hosted = sourcePin({ name: 'a', vendored: true }, { repo: 'simt-dev', path: 'skills/a', bytes: 5 });
  assert.equal(hosted.in, 'package');
  assert.equal(sourcePin({ name: 'a' }, { repo: 'simt-dev', path: 'skills/a', bytes: 5 }).in, 'workspace');
  assert.equal(sourcePin({ name: 'a', vendored: true }, { repo: 'elsewhere', path: 'skills/a', bytes: 5 }).in, 'workspace');
});

test('a workspace that could not be resolved is not a directory to look in', () => {
  const resolvers = pinResolvers({ workspace: { root: '/somewhere', error: 'unparseable' } });
  assert.match(resolvers.workspace({ repo: 'r', path: 'p' }).reason, /could not be resolved/);
  assert.match(pinResolvers({}).workspace({ repo: 'r', path: 'p' }).reason, /no workspace is configured/);
});

test('the digest a record keeps is the one the installer, the generator and the verifier compute', async () => {
  const dir = await tempDir('simt-pins-body-');
  await mkdir(join(dir, 'refs'), { recursive: true });
  await writeFile(join(dir, 'SKILL.md'), BODY('s'));
  await writeFile(join(dir, 'refs/more.md'), 'reference text\n');
  const body = await measureSkill(dir);
  assert.equal(body.entrySha, entryDigest(await readFile(join(dir, 'SKILL.md'))));
  assert.match(body.entrySha, /^[0-9a-f]{12}$/);
  const flat = await measureSkill(join(dir, 'refs/more.md'));
  assert.equal(flat.entrySha, entryDigest(Buffer.from('reference text\n')));
});

test('every code the verifier builds from a pin\u2019s kind has an explanation', () => {
  const built = ['source', 'pin'].flatMap((kind) => ['unreadable', 'bytes-drift', 'digest-drift'].map((what) => `${kind}-${what}`));
  const unexplained = [...built, 'source-link', 'pin-unmeasured'].filter((code) => !(code in EXPLAIN_CODES));
  assert.deepEqual(unexplained, []);
});

// --- local pins --------------------------------------------------------------

test('only a record that declares a size or a digest is a pin', () => {
  const pins = localPins(
    {
      localSkills: [
        'release-process',
        { name: 'bare', from: 'x/y' },
        { name: 'sized', bytes: 5 },
        { name: 'digested', sha: 'abcdabcdabcd' },
        { bytes: 5 },
        null,
      ],
    },
    () => '.agents/skills',
  );
  assert.deepEqual(pins.map((p) => p.name), ['sized', 'digested']);
  assert.deepEqual(pins.map((p) => p.path), ['.agents/skills/sized', '.agents/skills/digested']);
  assert.ok(pins.every((p) => p.in === 'repository' && p.followLinks === true));
  assert.deepEqual(localPins(null, () => '.agents/skills'), []);
});

test('graph lint measures a localSkills pin against the installed copy, and a matching one is silent', async () => {
  const { root } = await consumer();
  const result = await lint(root, ['--workspace', join(root, '..')]);
  assert.equal(result.code, 0, result.stdout + result.stderr);
  assert.equal(result.payload.pins.declared, 1);
  assert.equal(result.payload.pins.measured[0].skill, 'alpha-skill');
  assert.deepEqual(result.payload.findings.filter((f) => f.code.startsWith('pin-')), []);
  const text = await simt(['graph', 'lint'], { cwd: root, env: await env() });
  assert.match(text.stdout, /pins {6}1 localSkills record checked against the installed copy/);
});

test('a pin that no longer matches its copy fails with the command that records it again', async () => {
  const { root } = await consumer();
  await writeFile(join(root, '.agents/skills/alpha-skill/SKILL.md'), BODY('alpha-skill', 'an edit made after the pin was recorded\n'));
  const result = await lint(root);
  assert.equal(result.code, 4, result.stdout);
  const drift = result.payload.findings.filter((f) => f.code.startsWith('pin-'));
  assert.deepEqual(drift.map((f) => f.code), ['pin-bytes-drift', 'pin-digest-drift']);
  assert.ok(drift.every((f) => f.severity === 'error' && f.subject.startsWith('localSkills alpha-skill')));
  assert.match(drift[0].remedy, /skills install alpha-skill --yes/);
  assert.match(drift[0].detail, /^localSkills alpha-skill: \.agents\/skills\/alpha-skill: declared \d+ bytes, on disk \d+ \(\+/);
  // The registry's own source is this same file, so it reports its drift under its own code.
  assert.deepEqual(result.payload.findings.filter((f) => f.severity === 'error').map((f) => f.code).sort(), ['pin-bytes-drift', 'pin-digest-drift', 'source-bytes-drift']);
});

test('a copy kept in another harness directory is still found', async () => {
  const { root } = await consumer();
  await mkdir(join(root, '.claude/skills'), { recursive: true });
  const { rename } = await import('node:fs/promises');
  await rename(join(root, '.agents/skills/alpha-skill'), join(root, '.claude/skills/alpha-skill'));
  const context = await resolveContext({ root, workspace: join(root, '..') });
  const { findings, pins } = await lintLocalPins(context);
  assert.deepEqual(findings, []);
  assert.equal(pins.measured[0].path, '.claude/skills/alpha-skill');
});

test('a pin whose copy is missing is a warning, and an error under --strict', async () => {
  const { root } = await consumer({ installed: false });
  const loose = await lint(root);
  const missing = loose.payload.findings.find((f) => f.code === 'pin-unmeasured');
  assert.ok(missing, JSON.stringify(loose.payload.findings.map((f) => f.code)));
  assert.equal(missing.severity, 'warning');
  assert.match(missing.detail, /was not measured: it does not exist in the repository/);
  assert.equal(loose.payload.pins.unmeasured.length, 1);

  const strict = await lint(root, ['--strict']);
  assert.equal(strict.code, 4);
  assert.equal(strict.payload.findings.find((f) => f.code === 'pin-unmeasured').severity, 'error');
});

test('the registry’s own `sources` and `verified` still describe the registry alone', async () => {
  const { root } = await consumer();
  const { payload } = await lint(root, ['--workspace', join(root, '..')]);
  assert.equal(payload.sources.declared, 1);
  assert.equal(payload.verified, true);
});

test('what `skills install` records is what `graph lint` accepts, and a regenerated copy is caught', async () => {
  const ws = await tempDir('simt-pins-install-');
  const catalog = join(ws, 'catalog');
  const app = join(ws, 'app');
  const text = BODY('alpha-skill');
  const bytes = Buffer.byteLength(text);
  await mkdir(join(catalog, 'skills/alpha-skill'), { recursive: true });
  await writeFile(join(catalog, 'skills/alpha-skill/SKILL.md'), text);
  await mkdir(join(app, '.simt'), { recursive: true });
  await writeFile(
    join(app, '.simt/skills.graph.json'),
    JSON.stringify({
      version: 1,
      capabilities: [{ id: 'knowledge', summary: 'a capability' }],
      skills: [
        {
          name: 'alpha-skill',
          summary: 'a probe',
          capabilities: ['knowledge'],
          stack: ['node'],
          paths: ['src/**'],
          keywords: ['probe'],
          bytes,
          sources: [{ repo: 'catalog', path: 'skills/alpha-skill', bytes, role: 'canonical' }],
        },
      ],
    }),
  );
  await writeFile(join(app, 'simt.json'), JSON.stringify({ id: 'app', stack: ['node'], workspace: '..' }));
  await git(['init', '-q'], { cwd: app });

  const installed = await simt(['skills', 'install', 'alpha-skill', '--yes'], { cwd: app, env: await env() });
  assert.equal(installed.code, 0, installed.stdout + installed.stderr);
  const recorded = JSON.parse(await readFile(join(app, 'simt.json'), 'utf8')).localSkills.find((r) => r.name === 'alpha-skill');
  assert.deepEqual([recorded.bytes, recorded.sha], [bytes, entryDigest(Buffer.from(text))]);

  const clean = await lint(app);
  assert.equal(clean.code, 0, clean.stdout);
  assert.equal(clean.payload.pins.measured.length, 1);

  await writeFile(join(app, '.agents/skills/alpha-skill/SKILL.md'), BODY('alpha-skill', 'regenerated\n'));
  const stale = await lint(app);
  assert.equal(stale.code, 4);
  const recordedAgain = await simt(['skills', 'install', 'alpha-skill', '--yes'], { cwd: app, env: await env() });
  assert.equal(recordedAgain.code, 0, recordedAgain.stdout + recordedAgain.stderr);
  assert.equal((await lint(app)).code, 0, 'the command the finding names clears it');
});

// --- the generator keeps its own pin current --------------------------------

test('regenerating the reference re-records the pin of the skill it rewrites', async () => {
  const { root, record } = await consumer({ installed: false });
  await rm(join(root, '.simt'), { recursive: true });
  await mkdir(join(root, '.agents/skills/simt-commands'), { recursive: true });
  await writeFile(join(root, '.agents/skills/simt-commands/SKILL.md'), 'an older rendering\n');
  const manifest = JSON.parse(await readFile(join(root, 'simt.json'), 'utf8'));
  manifest.localSkills = [
    'release-process',
    { name: 'simt-commands', from: 'simt-dev/skills/simt-commands', variant: null, bytes: 17439, sha: '55a3c7624051' },
    record,
  ];
  await writeFile(join(root, 'simt.json'), JSON.stringify(manifest, null, 2) + '\n');

  const run = await runScript(root);
  assert.equal(run.code, 0, run.stdout + run.stderr);

  const written = await readFile(join(root, '.agents/skills/simt-commands/SKILL.md'));
  const after = JSON.parse(await readFile(join(root, 'simt.json'), 'utf8')).localSkills;
  const pin = after.find((entry) => entry.name === 'simt-commands');
  assert.deepEqual([pin.bytes, pin.sha], [written.byteLength, entryDigest(written)]);
  assert.deepEqual(after.find((entry) => entry.name === 'alpha-skill'), record, 'a record the script does not own is untouched');
  assert.equal(after[0], 'release-process');
  const again = await runScript(root, ['--check']);
  assert.equal(again.code, 0, again.stdout);
});

async function runScript(root, extra = ['--yes']) {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  try {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, [SCRIPT, '--root', root, ...extra], { maxBuffer: 32 << 20 });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

// --- the context -------------------------------------------------------------

test('the context answers repository, registry and workspace once, and loadRegistry reads that answer', async () => {
  const { root } = await consumer();
  const flags = { root, workspace: join(root, '..') };
  const context = await resolveContext(flags);
  assert.equal(context.root, root);
  assert.equal(context.registry.where, join(root, '.simt/skills.graph.json'));
  assert.equal(context.workspace.root, join(root, '..'));
  assert.equal(context.explicit, false);

  const direct = await loadRegistry(null, flags);
  const shared = await loadRegistry(null, flags, { context });
  assert.deepEqual(shared, direct);
  assert.equal(await workspace(flags, { repoRoot: root }), context.workspace, 'the workspace is resolved once for these inputs');

  const named = await resolveContext(flags, { path: '/tmp/named.json' });
  assert.equal(named.registry.where, '/tmp/named.json');
  assert.equal(named.explicit, true);
});

test('local pins are checked without a registry, because they are the repository’s claims', async () => {
  const { root } = await consumer();
  await rm(join(root, '.simt'), { recursive: true });
  await writeFile(join(root, '.agents/skills/alpha-skill/SKILL.md'), BODY('alpha-skill', 'changed\n'));
  const context = await resolveContext({ root, workspace: join(root, '..') });
  const { findings, pins } = await lintLocalPins(context);
  assert.deepEqual(findings.map((f) => f.code), ['pin-bytes-drift', 'pin-digest-drift']);
  assert.equal(pins.declared, 1);
});
