// The lint wiring does what its name says (review 0007 CL18): every flag the help
// documents is accepted, every remedy it prints resolves, and no script named lint writes a
// file.
//
// The remedies were the failures. `run: simt graph lint <path-to-registry>` named an
// argument `help graph lint` never showed; the workspace remedy offered an environment
// variable that does nothing unless the manifest already declares a workspace; the digest
// warning named no command that produces a digest; and `graph lint <skill directory>`
// answered "EISDIR ... invalid JSON" for a path the help had just invited.

import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { renderWorkflow } from '../src/ci/workflow.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';
import { configPaths } from '../src/workspace.mjs';
import { git, simt, tempDir } from './fixture.mjs';

const PACKAGE_REGISTRY = new URL('../graph/skills.graph.json', import.meta.url).pathname;
const PACKAGE = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

async function cleanEnv() {
  return { NO_COLOR: '1', SIMT_DEV_WORKSPACE: '', XDG_CONFIG_HOME: await tempDir('simt-xdg-') };
}

const BODY = '---\nname: beta-skill\ndescription: A probe body that stages one measured source for the lint.\n---\n\nBody.\n';

function registry({ sha256 } = {}) {
  const bytes = Buffer.byteLength(BODY);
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
        bytes,
        sources: [{ repo: 'beta', path: 'skills/beta-skill', bytes, role: 'canonical', ...(sha256 ? { sha256 } : {}) }],
      },
    ],
  };
}

/** A workspace holding repository `beta`, and a repository `alpha` that declares no workspace. */
async function staged() {
  const ws = await tempDir('simt-wiring-ws-');
  await mkdir(join(ws, 'beta', 'skills', 'beta-skill'), { recursive: true });
  await writeFile(join(ws, 'beta', 'skills', 'beta-skill', 'SKILL.md'), BODY);
  const alpha = join(ws, 'alpha');
  await mkdir(join(alpha, '.simt'), { recursive: true });
  await writeFile(join(alpha, '.simt', 'skills.graph.json'), JSON.stringify(registry()));
  await git(['init', '-q'], { cwd: alpha });
  return { ws, alpha };
}

const lint = async (cwd, args, env) => {
  const run = await simt(['graph', 'lint', '--json', ...args], { cwd, env: env ?? (await cleanEnv()) });
  return { ...run, payload: JSON.parse(run.stdout || '{}') };
};

test('help names the registry argument, and graph lint accepts it two ways', async () => {
  const env = await cleanEnv();
  const help = await simt(['help', 'graph', 'lint'], { env });
  assert.match(help.stdout, /graph lint \[<registry>\]/);

  const positional = await lint(process.cwd(), [PACKAGE_REGISTRY], env);
  const flagged = await lint(process.cwd(), ['--registry', PACKAGE_REGISTRY], env);
  assert.equal(positional.code, 0, positional.stdout + positional.stderr);
  assert.equal(flagged.code, 0, flagged.stdout + flagged.stderr);
  assert.equal(flagged.payload.registry, PACKAGE_REGISTRY);
  assert.deepEqual(flagged.payload.errors, positional.payload.errors);
});

test('the --registry help names only the commands that accept it', async () => {
  const { stdout } = await simt(['help', '--all'], { env: await cleanEnv() });
  const start = stdout.indexOf('--registry <path>');
  assert.ok(start >= 0, 'the flag is not documented');
  const paragraph = stdout.slice(start).split(/\n(?=--)/)[0];
  assert.match(paragraph, /graph lint/);
  assert.match(paragraph, /skills commands take no flag/, 'the skills commands refuse --registry, and the help says so');
  const refused = await simt(['skills', 'index', '--registry', PACKAGE_REGISTRY], { env: await cleanEnv() });
  assert.equal(refused.code, 2, 'the help and the refusal must agree');
});

test('the workspace remedy names the three ways that work, and each one works', async () => {
  const { ws, alpha } = await staged();
  const env = await cleanEnv();
  // `off` declines the sibling heuristic, which would otherwise find the checkout's own
  // parent and answer "wrong directory" instead of "none configured".
  const bare = await lint(alpha, [], { ...env, SIMT_DEV_WORKSPACE: 'off' });
  assert.equal(bare.payload.verified, false, JSON.stringify(bare.payload.warnings));
  const remedy = bare.payload.warnings.find((w) => w.includes('--workspace <path>'));
  assert.ok(remedy, `no workspace remedy in ${JSON.stringify(bare.payload.warnings)}`);
  assert.doesNotMatch(remedy, /SIMT_DEV_WORKSPACE/, 'the variable is a no-op until the manifest declares a workspace');
  assert.ok(remedy.includes(`"workspace" entry in ${MANIFEST_FILE}`), remedy);
  const config = configPaths({ env: { ...process.env, ...env } })[0];
  assert.ok(remedy.includes(config), `${remedy} does not name ${config}`);

  const flag = await lint(alpha, ['--workspace', ws], env);
  assert.equal(flag.payload.verified, true, JSON.stringify(flag.payload));

  await writeFile(join(alpha, MANIFEST_FILE), '{"workspace":".."}\n');
  const manifest = await lint(alpha, [], env);
  assert.equal(manifest.payload.verified, true, JSON.stringify(manifest.payload));
  await rm(join(alpha, MANIFEST_FILE));

  await mkdir(dirname(config), { recursive: true });
  await writeFile(config, JSON.stringify({ workspace: ws }));
  const user = await lint(alpha, [], env);
  assert.equal(user.payload.verified, true, JSON.stringify(user.payload));
});

test('the digest warning names the command that prints the digest, and the digest it prints works', async () => {
  const { ws, alpha } = await staged();
  const env = await cleanEnv();
  const first = await lint(alpha, ['--workspace', ws], env);
  const warning = first.payload.warnings.find((w) => w.includes('carry no sha256'));
  assert.ok(warning, JSON.stringify(first.payload.warnings));
  assert.match(warning, /simt graph lint --json/);
  assert.match(warning, /sources\.measured/);

  const [measured] = first.payload.sources.measured;
  assert.match(measured.sha256, /^[0-9a-f]{64}$/);
  await writeFile(join(alpha, '.simt', 'skills.graph.json'), JSON.stringify(registry({ sha256: measured.sha256 })));
  const second = await lint(alpha, ['--workspace', ws], env);
  assert.equal(second.code, 0, JSON.stringify(second.payload));
  assert.deepEqual(second.payload.warnings.filter((w) => w.includes('sha256')), []);
});

test('a directory named as the registry is said to be a directory', async () => {
  const dir = await tempDir('simt-wiring-dir-');
  await writeFile(join(dir, 'SKILL.md'), BODY);
  const env = await cleanEnv();
  const text = await simt(['graph', 'lint', dir, '--spec', 'agentskills'], { env });
  assert.equal(text.code, 4, text.stdout + text.stderr);
  assert.match(text.stderr, /is a directory/);
  assert.doesNotMatch(text.stderr, /EISDIR|invalid JSON/);
  const json = await lint(process.cwd(), [dir], env);
  assert.equal(json.code, 4);
  assert.match(json.payload.errors[0], /is a directory/);
});

test('a registry that is not JSON is still said to be invalid JSON', async () => {
  const dir = await tempDir('simt-wiring-json-');
  const file = join(dir, 'registry.json');
  await writeFile(file, '{ nope');
  const run = await simt(['graph', 'lint', file], { env: await cleanEnv() });
  assert.equal(run.code, 4);
  assert.match(run.stderr, /invalid JSON/);
});

test('no script named lint writes a file, and the script that fixes imports says so', () => {
  for (const [name, command] of Object.entries(PACKAGE.scripts)) {
    if (/(^|:)lint(:|$)/.test(name)) assert.doesNotMatch(command, /--fix\b/, `${name} rewrites files`);
  }
  assert.equal(PACKAGE.scripts['lint:imports'], 'eslint src packages bin test scripts');
  assert.equal(PACKAGE.scripts['fix:imports'], 'eslint --fix src packages bin test scripts');
});

test('what the repair message names is a script that exists', async () => {
  const source = await readFile(new URL('../scripts/unused-imports.mjs', import.meta.url), 'utf8');
  for (const [, script] of source.matchAll(/npm run ([\w:-]+)/g)) {
    assert.ok(PACKAGE.scripts[script], `scripts/unused-imports.mjs names npm run ${script}, which is not a script`);
  }
  assert.match(source, /Repair with: npm run fix:imports/);
});

test('the help says what the lint checks, and the generated workflow does not claim eslint runs in it', async () => {
  const { stdout } = await simt(['help', '--all'], { env: await cleanEnv() });
  const entry = stdout.slice(stdout.indexOf('simt graph lint [<registry>]'));
  assert.match(entry.split(/\nsimt /)[0], /skill files and the registry, not source code/);
  assert.doesNotMatch(renderWorkflow({ own: true }), /lint step runs eslint/);
});
