// `graph lint` says what it measured, and the answer is about the repository, not about
// where it happens to be checked out or which directory the command was typed from.
//
// Three defects shared one cause. `verified` was true whenever ANY repository the registry
// names existed in the workspace, so a copy named `simt-dev` printed "checked" and a copy
// named `checkout` printed "NOT checked" over the same registry, the same bodies and the
// same exit code; the workspace was read from the working directory, so the same repository
// answered differently from `src/`; and an unmeasured source was always green, with no way
// for a gate that wants the measurement to ask for it.

import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { loadRegistry, workspace } from '../src/graph/load.mjs';
import { lintSpec } from '../src/graph/speccheck.mjs';
import { PACKAGE_NAME } from '../src/name.mjs';
import { git, simt, skillWorkspace, tempDir } from './fixture.mjs';

const PACKAGE_REGISTRY = JSON.parse(await readFile(new URL('../graph/skills.graph.json', import.meta.url), 'utf8'));

/** The environment a run needs so that only the fixture decides where the workspace is. */
async function cleanEnv() {
  return { NO_COLOR: '1', SIMT_DEV_WORKSPACE: '', XDG_CONFIG_HOME: await tempDir('simt-xdg-') };
}

const BODY = '---\nname: beta-skill\ndescription: A probe body that stages one measured source for the lint.\n---\n\nBody.\n';

function registryFor(sources) {
  return {
    version: 1,
    deferredThreshold: 20000,
    capabilities: [{ id: 'knowledge', summary: 'a capability' }],
    skills: sources.map(({ name, repo, bytes }) => ({
      name,
      summary: 'a probe skill',
      capabilities: ['knowledge'],
      stack: ['node'],
      paths: ['src/**'],
      keywords: ['probe'],
      bytes,
      sources: [{ repo, path: `skills/${name}`, bytes, role: 'canonical' }],
    })),
  };
}

/** A workspace holding repository `beta` with one body, and `alpha` declaring `workspace: ..`. */
async function stagedWorkspace({ missing = [] } = {}) {
  const ws = await tempDir('simt-verified-ws-');
  await mkdir(join(ws, 'beta', 'skills', 'beta-skill'), { recursive: true });
  await writeFile(join(ws, 'beta', 'skills', 'beta-skill', 'SKILL.md'), BODY);
  const alpha = join(ws, 'alpha');
  await mkdir(join(alpha, 'src'), { recursive: true });
  await mkdir(join(alpha, '.simt'), { recursive: true });
  await writeFile(join(alpha, 'simt.json'), '{"workspace":".."}\n');
  const sources = [{ name: 'beta-skill', repo: 'beta', bytes: Buffer.byteLength(BODY) }];
  for (const name of missing) sources.push({ name: `${name}-skill`, repo: name, bytes: 100 });
  await writeFile(join(alpha, '.simt', 'skills.graph.json'), JSON.stringify(registryFor(sources)));
  await git(['init', '-q'], { cwd: alpha });
  return { ws, alpha };
}

async function lintJson(cwd, args = [], env) {
  const { code, stdout, stderr } = await simt(['graph', 'lint', '--json', ...args], { cwd, env: env ?? (await cleanEnv()) });
  return { code, payload: JSON.parse(stdout || '{}'), stderr };
}

test('the workspace is the repository\'s, not the directory the command was typed in', async () => {
  const { alpha } = await stagedWorkspace();
  const root = await lintJson(alpha);
  const nested = await lintJson(join(alpha, 'src'));
  assert.equal(root.code, 0, JSON.stringify(root.payload));
  assert.equal(root.payload.verified, true, JSON.stringify(root.payload.warnings));
  assert.deepEqual(nested.payload.workspace, root.payload.workspace, 'src/ read another workspace than the root');
  assert.equal(nested.payload.verified, true, JSON.stringify(nested.payload.warnings));
  assert.deepEqual(nested.payload.sources, root.payload.sources);
});

test('workspace(): a repository root named by the caller decides, not the working directory', async () => {
  const { ws, alpha } = await stagedWorkspace();
  const elsewhere = await tempDir('simt-elsewhere-');
  const previous = process.cwd();
  const env = process.env.SIMT_DEV_WORKSPACE;
  delete process.env.SIMT_DEV_WORKSPACE;
  try {
    process.chdir(elsewhere);
    const found = await workspace({}, { repoRoot: alpha });
    assert.equal(found.source, 'repo');
    assert.equal(found.root, ws);
  } finally {
    process.chdir(previous);
    if (env !== undefined) process.env.SIMT_DEV_WORKSPACE = env;
  }
});

test('the verdict does not depend on what the checkout directory is called', async () => {
  const declared = PACKAGE_REGISTRY.skills.flatMap((s) => s.sources ?? []).length;
  const packaged = PACKAGE_REGISTRY.skills
    .filter((s) => s.vendored)
    .flatMap((s) => s.sources ?? [])
    .filter((source) => source.repo === PACKAGE_NAME).length;
  const runs = [];
  for (const [parent, name] of [['clean', PACKAGE_NAME], ['clean2', 'checkout']]) {
    const dir = join(await tempDir('simt-named-'), parent, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'simt.json'), '{"workspace":".."}\n');
    await git(['init', '-q'], { cwd: dir });
    runs.push(await lintJson(dir, ['--spec', 'agentskills']));
  }
  const [named, other] = runs.map((run) => run.payload);
  assert.equal(named.verified, other.verified, 'the same registry was verified in one copy and not in the other');
  assert.equal(named.verified, false, 'eight bodies live in repositories this workspace does not hold');
  assert.equal(named.sources.measured.length, packaged);
  assert.equal(named.sources.measured.length + named.sources.unmeasured.length, declared);
  assert.deepEqual(named.sources, other.sources);
  assert.equal(named.spec.checked, other.spec.checked, '--spec checked a different number of skills');
  assert.equal(named.spec.checked, packaged);
});

test('verified means every declared source was measured, not that some repository exists', async () => {
  const { root } = await skillWorkspace();
  await rm(join(root, 'repo-06'), { recursive: true, force: true });
  const loaded = await loadRegistry(null, { workspace: root });
  assert.equal(loaded.verified, false, 'a workspace missing one named repository verified everything');
  const repos = new Set(loaded.sources.unmeasured.map((entry) => entry.repo));
  assert.deepEqual([...repos], ['repo-06']);
  assert.ok(loaded.sources.unmeasured.every((entry) => /repo-06/.test(entry.reason)), JSON.stringify(loaded.sources));
});

test('an unmeasured source is named by its skill and its declared repository, once', async () => {
  const { code, payload } = await lintJson(process.cwd(), ['--workspace', 'off']);
  assert.equal(code, 0, JSON.stringify(payload.errors));
  const cloudflare = payload.sources.unmeasured.find((entry) => entry.skill === 'cloudflare');
  assert.deepEqual(Object.keys(cloudflare).sort(), ['path', 'reason', 'repo', 'skill']);
  assert.equal(cloudflare.repo, 'repo-07');
  const warned = payload.warnings.filter((w) => /not measured/.test(w));
  assert.equal(warned.length, 1, `one warning for the file, got: ${warned.join(' | ')}`);
  assert.match(warned[0], /cloudflare/);
  assert.equal(
    payload.warnings.filter((w) => /^repo-\d+ is not in the workspace/.test(w)).length,
    0,
    'a bare repository label with no source, which no reader can act on',
  );
});

test('without --strict an unmeasured source keeps the exit code and the first line says so', async () => {
  const { code, stdout } = await simt(['graph', 'lint', '--workspace', 'off'], { env: await cleanEnv() });
  assert.equal(code, 0, stdout);
  const first = stdout.split('\n')[0];
  assert.match(first, /structural checks only/);
  assert.match(first, /\d+ of \d+ declared sources measured/);
});

test('--strict makes an unmeasured source a failure, and names each one', async () => {
  const { code, payload } = await lintJson(process.cwd(), ['--workspace', 'off', '--strict']);
  assert.equal(code, 4, JSON.stringify(payload.errors));
  assert.equal(payload.ok, false);
  assert.equal(payload.strict, true);
  const failures = payload.errors.filter((e) => /was not measured/.test(e));
  assert.equal(failures.length, payload.sources.unmeasured.length);
  assert.ok(failures.some((e) => e.startsWith('cloudflare: repo-07/.agents/skills/cloudflare was not measured')), failures.join('\n'));
});

test('--strict passes when every declared source was measured', async () => {
  const { alpha } = await stagedWorkspace();
  const { code, payload } = await lintJson(alpha, ['--strict']);
  assert.equal(code, 0, JSON.stringify(payload));
  assert.equal(payload.verified, true);
  assert.equal(payload.sources.unmeasured.length, 0);
});

test('a text run with every source measured says so on its first line', async () => {
  const { alpha } = await stagedWorkspace();
  const { code, stdout } = await simt(['graph', 'lint'], { cwd: alpha, env: await cleanEnv() });
  assert.equal(code, 0, stdout);
  assert.match(stdout.split('\n')[0], /every declared source measured/);
});

test('--strict without a registry to read is still the registry error, not a strict one', async () => {
  const { code, stderr } = await simt(['graph', 'lint', '--strict', '/definitely/not/a/registry.json'], { env: await cleanEnv() });
  assert.equal(code, 4, stderr);
});

test('lintSpec: a body that ships with the package is checked wherever the workspace is', async () => {
  const none = await lintSpec(PACKAGE_REGISTRY, null);
  const absent = await lintSpec(PACKAGE_REGISTRY, join(await tempDir('simt-empty-ws-'), 'nowhere'));
  assert.equal(none.checked, 2, JSON.stringify(none));
  assert.equal(absent.checked, 2);
  assert.deepEqual(none.errors, []);
  const unchecked = none.warnings.filter((w) => /not checked/.test(w));
  assert.equal(unchecked.length, 1, 'the skills whose sources are not on this machine are one finding, not one each');
  assert.match(unchecked[0], /cloudflare/);
});
