import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { lintRegistry, loadRegistry, workspace } from '../src/graph/load.mjs';
import { SPEC, SPEC_SOURCE } from '../src/graph/spec.mjs';
import { PACKAGE_NAME } from '../src/name.mjs';
import { KNOWN_TAGS } from '../src/resolve/fingerprint.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REGISTRY = await readFile(resolve(ROOT, 'graph', 'skills.graph.json'), 'utf8');
const real = JSON.parse(REGISTRY);

/** Deep clone so each test can mutate freely. */
function clone() {
  return JSON.parse(REGISTRY);
}

function codes(registry) {
  return lintRegistry(registry).sync;
}

test('registry: the real registry has no structural errors', () => {
  // Guards against a rule being added that the current data violates.
  assert.deepEqual(codes(clone()), []);
});

test('registry: lint is clean against the filesystem too', async () => {
  // The strongest check in the suite: every declared source path exists and its
  // measured bytes match. Catches renames, deletions and silent drift.
  const { ok, errors } = await loadRegistry();
  assert.equal(ok, true, errors.join('\n'));
});

test('registry: every skill is reachable and addressable', () => {
  const names = real.skills.map((s) => s.name);
  assert.equal(new Set(names).size, names.length, 'duplicate skill name');
  for (const skill of real.skills) {
    assert.ok(skill.keywords.length > 0, `${skill.name} has no keywords`);
    assert.ok(skill.capabilities.length > 0, `${skill.name} has no capability`);
    assert.ok(skill.stack.length > 0, `${skill.name} has no stack`);
  }
});

test('registry: every capability has at least one covering skill', () => {
  const covered = new Set(real.skills.flatMap((s) => s.capabilities));
  const orphans = real.capabilities.map((c) => c.id).filter((id) => !covered.has(id));
  assert.deepEqual(orphans, [], `orphan capabilities: ${orphans.join(', ')}`);
});

test('registry: stack tags are all emitted by fingerprint', () => {
  // A tag the detector cannot produce matches nothing, silently, forever.
  const used = new Set(real.skills.flatMap((s) => s.stack));
  const unknown = [...used].filter((tag) => !KNOWN_TAGS.has(tag));
  assert.deepEqual(unknown, [], `tags fingerprint() cannot emit: ${unknown.join(', ')}`);
});

test('registry: deferred is derived, never chosen', () => {
  // A hand-edited `deferred: false` on a 384 KB skill would put the whole
  // Cloudflare reference into a context window. This is the check that prevents it.
  const threshold = real.deferredThreshold;
  for (const skill of real.skills) {
    const shouldDefer = skill.bytes > threshold;
    if (shouldDefer) assert.equal(skill.deferred, true, `${skill.name} should be deferred`);
    else assert.notEqual(skill.deferred, true, `${skill.name} should not be deferred`);
  }
});

test('lint: detects a duplicate skill name', () => {
  const g = clone();
  g.skills.push({ ...g.skills[0] });
  assert.ok(codes(g).some((e) => e.includes('duplicate skill name')));
});

test('lint: detects a stack tag fingerprint cannot emit', () => {
  const g = clone();
  g.skills[0].stack.push('d1'); // real tag in the ecosystem, but not emitted
  assert.ok(codes(g).some((e) => e.includes('is not emitted by fingerprint')));
});

test('lint: detects a path glob that matches nothing (S02)', () => {
  // The check that would have caught the 13 dead globs. Every other lint rule asks
  // whether a value is well-formed; this one asks whether it does anything, which is
  // the only question the resolver has about a glob.
  const g = clone();
  g.skills[0].paths = [...(g.skills[0].paths ?? []), 'src/a?.ts'];
  assert.ok(
    codes(g).some((e) => e.includes('does not match')),
    'a glob that matches nothing it claims must be an error',
  );
});

test('lint: a reachable glob is not reported, including one with ** in it', () => {
  // The other half, because a check that fires on everything is indistinguishable
  // from one that fires on the right thing.
  const g = clone();
  g.skills[0].paths = ['src/**/*.ts', '**/*.kt', 'migrations/**', '**'];
  assert.deepEqual(codes(g), []);
});

test('lint: detects a keyword no task can produce (S03)', () => {
  // The field already had a check and it asked the wrong question: `needs keywords` is
  // satisfied by a list of words the tokenizer throws away. This asks whether one is
  // sayable.
  const g = clone();
  g.skills[0].keywords = [...(g.skills[0].keywords ?? []), 'x'];
  assert.ok(
    codes(g).some((e) => e.includes('cannot be reached')),
    'a keyword the tokenizer keeps no word of must be an error',
  );
});

test('lint: a multi-word keyword is reachable and must not be reported (S03)', () => {
  // The other half. Phrases are matched as phrases now, so the longest keyword in the
  // registry is a legal one, and a check that rejected it would push the fix backwards.
  const g = clone();
  g.skills[0].keywords = ['durable object', 'd1 migrations apply', 'ci', 'r2'];
  assert.deepEqual(codes(g), []);
});

test('lint: detects an orphan capability', () => {
  const g = clone();
  g.capabilities.push({ id: 'ghost', summary: 'nothing covers this' });
  assert.ok(codes(g).some((e) => e.includes('orphan')));
});

test('lint: detects a dangling requires', () => {
  const g = clone();
  g.skills[0].requires = ['does-not-exist'];
  assert.ok(codes(g).some((e) => e.includes('requires unknown skill')));
});

test('lint: detects a cycle in requires', () => {
  const g = clone();
  // Two nodes that do not already require each other, so the only error the
  // cycle check can legitimately report is the cycle itself.
  const a = g.skills.find((s) => s.name === 'wrangler');
  const b = g.skills.find((s) => s.name === 'cloudflare');
  a.requires = [b.name];
  b.requires = [a.name];
  assert.ok(codes(g).some((e) => e.includes('requires cycle')));
});

test('lint: a diamond in requires is sharing, not a cycle (Q35)', () => {
  // The breadth-first walk shared one `seen` set across branches and reported
  // a -> {b, c} -> d as `cycle a -> b -> c -> d -> d`. Depth-first with a
  // recursion stack must stay silent here.
  const g = clone();
  const [a, b, c, d] = ['a-diamond', 'b-diamond', 'c-diamond', 'd-diamond'];
  const leaf = (name) => ({
    name,
    summary: 'a probe node',
    capabilities: [g.capabilities[0].id],
    stack: ['node'],
    paths: ['src/probe.ts'],
    keywords: ['probe'],
    bytes: 10,
  });
  g.skills.push(leaf(a), leaf(b), leaf(c), leaf(d));
  const byName = new Map(g.skills.map((s) => [s.name, s]));
  byName.get(a).requires = [b, c];
  byName.get(b).requires = [d];
  byName.get(c).requires = [d];
  assert.deepEqual(
    codes(g).filter((e) => e.includes('requires cycle')),
    [],
    'a diamond must not be reported as a cycle',
  );
});

test('lint: missing capabilities is one shape error, never a crash (Q35)', () => {
  // The shape check recorded the error and then iterated the missing array
  // anyway: `not iterable`. The lint stops after a shape failure now.
  const g = clone();
  delete g.capabilities;
  assert.deepEqual(codes(g), ['capabilities: missing or empty']);
});

test('lint: missing skills is one shape error, never secondary noise (Q35)', () => {
  const g = clone();
  g.skills = [];
  assert.deepEqual(codes(g), ['skills: missing or empty']);
});

test('lint: detects alias-of-alias instead of a chain', () => {
  const g = clone();
  // No shipped skill is an alias any more, so the chain is built from probe
  // nodes: a -> b -> (a real skill).
  const leaf = (name) => ({
    name,
    summary: 'a probe node',
    capabilities: [g.capabilities[0].id],
    stack: ['node'],
    paths: ['src/probe.ts'],
    keywords: ['probe'],
    bytes: 10,
  });
  const a = leaf('a-alias');
  const b = leaf('b-alias');
  a.aliasOf = b.name;
  b.aliasOf = g.skills[0].name;
  g.skills.push(a, b);
  assert.ok(codes(g).some((e) => e.includes('alias-of-alias')));
});

test('lint: detects a variant outside the parent stack', () => {
  const g = clone();
  const skill = {
    name: 'v-probe',
    summary: 'a probe node',
    capabilities: [g.capabilities[0].id],
    stack: ['node'],
    paths: ['src/probe.ts'],
    keywords: ['probe'],
    bytes: 100,
    variants: [{ id: 'wide', stack: ['node', 'python'], bytes: 50 }],
  };
  g.skills.push(skill);
  assert.ok(codes(g).some((e) => e.includes('not in the parent node')));
});

test('lint: detects sibling members sharing an identical stack', () => {
  const g = clone();
  const leaf = (name) => ({
    name,
    summary: 'a probe node',
    capabilities: [g.capabilities[0].id],
    stack: ['node'],
    paths: ['src/probe.ts'],
    keywords: ['probe'],
    bytes: 10,
    variantOf: 'sib-probe',
  });
  g.skills.push(leaf('sib-a'), leaf('sib-b'));
  g.siblingGroups.push({ name: 'sib-probe', members: ['sib-a', 'sib-b'] });
  assert.ok(codes(g).some((e) => e.includes('must be discriminated by stack')));
});

test('lint: detects an invalid source role once, not twice', () => {
  const g = clone();
  g.skills[0].sources[0].role = 'primary';
  const found = codes(g).filter((e) => e.includes('invalid role'));
  assert.equal(found.length, 1);
  assert.ok(!codes(g).some((e) => e.includes('canonical source')));
});

test('lint: an alias is not required to carry a canonical source', async () => {
  // milestone-commit is fully retired and delegates to slice-commit. Requiring a
  // canonical source would force a fake entry onto a node that exists to point
  // elsewhere; that was a real lint finding and the rule was wrong, not the data.
  const { ok, errors } = await loadRegistry();
  assert.equal(ok, true, errors.join('\n'));
});

test('lint: reports a missing file rather than throwing', async () => {
  const { ok, errors } = await loadRegistry('/definitely/not/a/registry.json');
  assert.equal(ok, false);
  assert.match(errors[0], /unreadable|invalid JSON/);
});

test('registry: a repository-local registry outranks the checkout catalogue (PR24)', async () => {
  // ADR-061 makes the registry workspace data, and a single repository with no
  // workspace still owns one. `.simt/skills.graph.json` is inside the repository the
  // reader named, which is more specific than the checkout the binary lives in.
  const dir = await mkdtemp(join(tmpdir(), 'simt-reg-local-'));
  try {
    await mkdir(join(dir, '.simt'), { recursive: true });
    const local = join(dir, '.simt', 'skills.graph.json');
    await writeFile(local, REGISTRY);
    const found = await loadRegistry(null, { root: dir });
    assert.equal(found.path, local, 'the repository-local registry was not the one read');
    assert.equal(found.ok, true, found.errors.join('\n'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('registry: the repository tier applies without --root, from any directory in it (ADR-202)', async () => {
  // The tier resolved `process.cwd()`, so it existed only for callers that named a
  // root: run `simt graph lint` from `src/` and the repository's own registry was
  // skipped in favour of the checkout's catalogue. The implicit root is the same one
  // `commandRoot` gives every command.
  const dir = await mkdtemp(join(tmpdir(), 'simt-reg-implicit-'));
  const deep = join(dir, 'a', 'b');
  try {
    await mkdir(join(dir, '.simt'), { recursive: true });
    await mkdir(deep, { recursive: true });
    // `/var` is a symlink to `/private/var` on macOS, and the answer is a real path.
    const local = join(await realpath(dir), '.simt', 'skills.graph.json');
    const g = clone();
    g.skills[0].summary = 'repo-local marker';
    await writeFile(local, JSON.stringify(g));

    const previous = process.cwd();
    try {
      process.chdir(deep);
      const found = await loadRegistry(null, {});
      assert.equal(found.path, local, 'the loader skipped the repository named by the cwd');

      const cli = await runCli(['graph', 'lint', '--json'], {}, deep);
      assert.equal(cli.code, 0, cli.stdout);
      assert.equal(JSON.parse(cli.stdout).registry, local, 'graph lint answered with another registry');

      const skills = await runCli(['skills', 'index', '--json'], {}, deep);
      assert.equal(skills.code, 0, skills.stderr);
      assert.ok(
        JSON.parse(skills.stdout).skills.some((s) => s.summary === 'repo-local marker'),
        'the skills commands read a registry other than the repository’s own',
      );
    } finally {
      process.chdir(previous);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI: the source CLI reads the repository-local registry, and says which one (PR24)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'simt-reg-local-cli-'));
  try {
    await mkdir(join(dir, '.simt'), { recursive: true });
    const local = join(dir, '.simt', 'skills.graph.json');
    await writeFile(local, REGISTRY);
    const { code, stdout } = await runCli(['graph', 'lint', '--root', dir, '--json']);
    assert.equal(code, 0, stdout);
    assert.equal(JSON.parse(stdout).registry, local);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('registry: a declared digest is checked, because a byte count cannot separate same-size bodies (PR24)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'simt-reg-digest-'));
  try {
    const g = clone();
    const source = g.skills.find((s) => s.name === 'simt-commands').sources[0];
    source.sha256 = '0'.repeat(64);
    const reg = join(dir, 'registry.json');
    await writeFile(reg, JSON.stringify(g));
    const { ok, errors } = await loadRegistry(reg);
    assert.equal(ok, false, 'a wrong digest passed the load');
    assert.ok(
      errors.some((e) => e.includes('simt-commands') && /declared sha256/.test(e)),
      `expected a digest error, got: ${errors.join('\n')}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('registry: byte-only sources keep working and say they are byte-only (PR24)', async () => {
  // The migration path: an older registry is still readable, and the one warning
  // names the identity it actually has so the reader can add a digest.
  const dir = await mkdtemp(join(tmpdir(), 'simt-reg-bytes-'));
  try {
    const g = clone();
    for (const skill of g.skills) for (const source of skill.sources ?? []) delete source.sha256;
    const reg = join(dir, 'registry.json');
    await writeFile(reg, JSON.stringify(g));
    const { ok, warnings } = await loadRegistry(reg);
    assert.equal(ok, true, 'a byte-only registry stopped loading');
    assert.ok(
      warnings.some((warning) => /carry no sha256/.test(warning)),
      `expected the byte-only warning, got: ${warnings.join('\n')}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('registry: --registry flag and SIMT_REGISTRY name the file (Q37)', async () => {
  // Outside the estate no registry resolves by default, so the reader must be
  // able to name one. The order is the flag, then the environment, then the
  // default tiers.
  const dir = await mkdtemp(join(tmpdir(), 'simt-reg-'));
  try {
    const reg = join(dir, 'registry.json');
    await writeFile(reg, REGISTRY);
    const flagged = await loadRegistry(null, { registry: reg });
    assert.equal(flagged.ok, true, flagged.errors.join('\n'));
    assert.equal(flagged.path, reg);

    const prev = process.env.SIMT_REGISTRY;
    process.env.SIMT_REGISTRY = reg;
    try {
      const fromEnv = await loadRegistry(null, {});
      assert.equal(fromEnv.ok, true, fromEnv.errors.join('\n'));
      assert.equal(fromEnv.path, reg);

      const other = join(dir, 'other.json');
      await writeFile(other, REGISTRY);
      const flagWins = await loadRegistry(null, { registry: other });
      assert.equal(flagWins.path, other, 'the flag beats the environment');
    } finally {
      if (prev === undefined) delete process.env.SIMT_REGISTRY;
      else process.env.SIMT_REGISTRY = prev;
    }

    const missing = await loadRegistry(null, { registry: join(dir, 'absent.json') });
    assert.equal(missing.ok, false);
    assert.match(missing.errors[0], /absent\.json/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI: the default lint runs no spec pass and stays honest about it (Q35)', async () => {
  // The spec pass used to run without `--spec`: 37 warnings for a pass the
  // payload claimed never ran (`spec: null`).
  const { code, stdout } = await runCli(['graph', 'lint', '--json']);
  assert.equal(code, 0, stdout);
  const payload = JSON.parse(stdout);
  assert.equal(payload.spec, null);
  assert.deepEqual(
    payload.warnings.filter((w) => /conformance pass|SKILL\.md/.test(w)),
    [],
    'no spec-pass warnings without --spec',
  );
});

test('CLI: errors found after the load still fail the JSON contract (Q35)', async () => {
  // `--json` reported `ok: true`, exit 0 with errors present; text said FAIL.
  const dir = await mkdtemp(join(tmpdir(), 'simt-graph-'));
  try {
    const broken = clone();
    broken.skills.push({ ...broken.skills[0] });
    const reg = join(dir, 'registry.json');
    await writeFile(reg, JSON.stringify(broken));
    const { code, stdout } = await runCli(['graph', 'lint', '--json', reg]);
    assert.notEqual(code, 0, 'errors must fail the exit code');
    const payload = JSON.parse(stdout);
    assert.equal(payload.ok, false);
    assert.ok(payload.errors.some((e) => e.includes('duplicate skill name')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI: --spec checks the bodies this machine holds and names the rest in one warning (Q35)', async () => {
  // The pass used to be skipped whole unless every body verified, because the alternative
  // was 37 warnings, one per skill it could not read. It reads what is here and says once
  // what it did not, so the count is the same whatever the workspace is.
  const { stdout } = await runCli(['graph', 'lint', '--json', '--spec', SPEC]);
  const payload = JSON.parse(stdout);
  const packaged = real.skills
    .filter((s) => s.vendored)
    .flatMap((s) => s.sources)
    .filter((source) => source.repo === PACKAGE_NAME).length;
  assert.deepEqual(payload.spec, { name: SPEC, source: SPEC_SOURCE, checked: packaged });
  assert.equal(payload.warnings.filter((w) => w.includes('not checked against the specification')).length, 1);
  assert.ok(!payload.warnings.some((w) => w.includes('spec pass skipped')));
});

const BIN = resolve(ROOT, 'bin', 'simt.mjs');
const exec = promisify(execFile);

async function runCli(args, env = {}, cwd = undefined) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [BIN, ...args], {
      maxBuffer: 16 << 20,
      cwd,
      env: { ...process.env, NO_COLOR: '1', SIMT_DEV_WORKSPACE: 'off', ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

test('workspace: different flags resolve different workspaces (Q14)', async () => {
  // The memo used to be first-call-wins for the process lifetime, so a call with
  // `{workspace: ws}` poisoned every later caller. The key is the inputs now.
  const first = await mkdtemp(join(tmpdir(), 'simt-ws-a-'));
  const second = await mkdtemp(join(tmpdir(), 'simt-ws-b-'));
  try {
    const a = await workspace({ workspace: first });
    const b = await workspace({ workspace: second });
    assert.equal(a.root, first);
    assert.equal(b.root, second);
    const again = await workspace({ workspace: first });
    assert.equal(again.root, first, 'same inputs share the one resolution');
  } finally {
    await rm(first, { recursive: true, force: true });
    await rm(second, { recursive: true, force: true });
  }
});