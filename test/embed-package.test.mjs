// The @simt-dev/embed package as a publishable channel (plan 0018, R01):
// the manifest invariants that make it publishable, the exact file set npm
// packs, the publish.yml wiring that publishes it, and the acceptance the
// slice states — a scratch consumer installs the packed tarball and resolves
// the bundled model by name.
//
// The expected file set is exact on purpose. `files` names directories, so a
// file dropped under src/ ships with nothing deciding it should, and the first
// tarball must carry the INT8 model and the runtime and nothing else: no
// trainer (R02 adds it deliberately, and the same slice updates this list),
// no fine-tuned bundle (a release decision promotes that), no dev-only files.
// A pack that grows without a decision is the drift this test catches.
//
// The scratch install is `npm install --offline`, the pattern studio-release
// uses: the tarball is local and onnxruntime-node comes from the npm cache any
// environment that can run this suite has already filled — in CI the publish
// workflow's `npm ci` step fills it. Nothing here reads outside the checkout
// except the package manager's own cache, and no network call is made.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const exec = promisify(execFile);
const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const EMBED = join(ROOT, 'packages', 'embed');
const MODEL = 'simt-embed-v1-int8';
// The first tarball's exact set: the manifest, the runtime sources, and the one
// bundled model. Sorted, so the assertions compare sets.
const PACKED = [
  'package.json',
  'src/bert-controls.json',
  'src/identity.mjs',
  'src/index.mjs',
  'src/inference.mjs',
  'src/tokenizer.mjs',
  `models/${MODEL}/config.json`,
  `models/${MODEL}/onnx/model_int8.onnx`,
  `models/${MODEL}/tokenizer.json`,
  `models/${MODEL}/tokenizer_config.json`,
].sort();

// Ambient npm config must not leak into the scratch install — studio-release's
// NO_ESTATE strips it for the same reason.
const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !/^npm_config_/i.test(name)),
);

async function run(command, args, options = {}) {
  try {
    const { stdout, stderr } = await exec(command, args, { maxBuffer: 32 << 20, ...options });
    return { code: 0, out: `${stdout}${stderr}` };
  } catch (error) {
    return {
      code: typeof error.code === 'number' ? error.code : 1,
      out: `${error.stdout ?? ''}${error.stderr ?? error}`,
    };
  }
}

/** Every file under `dir`, as paths relative to it. */
async function treeFiles(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) {
      for (const nested of await treeFiles(abs)) out.push(join(entry.name, nested));
    } else {
      out.push(entry.name);
    }
  }
  return out;
}

test('embed-package: the manifest is publishable', async () => {
  const pkg = JSON.parse(await readFile(join(EMBED, 'package.json'), 'utf8'));
  assert.notEqual(pkg.private, true, 'a private package cannot be packed; npm pack refuses it');
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'the version is a real semver');
  assert.notEqual(pkg.version, '0.0.0', 'the version is not a pre-publish placeholder');
  assert.deepEqual(
    [...pkg.files].sort(),
    [`models/${MODEL}`, 'src'],
    'files names the shipped set exactly — a directory alone would ship whatever lands under it',
  );
  assert.equal(pkg.main, 'src/index.mjs');
  assert.ok(pkg.dependencies?.['onnxruntime-node'], 'the inference runtime is a dependency of the package');
  assert.equal(pkg.publishConfig?.access, 'public', 'a scoped package must be told to publish public');
  assert.equal(pkg.repository?.directory, 'packages/embed', 'the monorepo subpath is named for provenance and npm');
  for (const entry of pkg.files) {
    assert.ok(
      await stat(join(EMBED, entry)).catch(() => null),
      `files names ${entry}, which does not exist on disk`,
    );
  }
});

test('embed-package: npm pack --dry-run lists exactly the shipped set', async () => {
  const packed = await run('npm', ['pack', '--dry-run'], { cwd: EMBED, env: CLEAN_ENV });
  assert.equal(packed.code, 0, packed.out);
  const listing = packed.out
    .split('\n')
    .map((line) => line.replace(/^npm notice\s+/, ''))
    .map((line) => line.match(/^(\d+(?:\.\d+)?\s?[KMGTkmgt]?i?B)\s+(\S.*)$/))
    .filter(Boolean)
    .map(([, , path]) => path.trim())
    .sort();
  assert.deepEqual(listing, PACKED, 'the packed set drifted from the shipped set');
});

test('embed-package: the release workflow publishes it from its own manifest', async () => {
  const publish = await readFile(new URL('../.github/workflows/publish.yml', import.meta.url), 'utf8');
  assert.ok(publish.includes('EMBED_SKIP'), 'publish.yml has no independent embed idempotency check');
  assert.match(
    publish,
    /require\('\.\/packages\/embed\/package\.json'\)\.version/,
    'the workflow must read the embed version from its own manifest, not from the core tag',
  );
  assert.match(
    publish,
    /npm view "\$\{embed_name\}@\$\{embed_version\}"/,
    'publish.yml does not check the embed registry version',
  );
  assert.match(publish, /if: env\.EMBED_SKIP == 'false'/, 'the embed publish is not gated on its own check');
  const fromEmbed = publish.indexOf('working-directory: packages/embed');
  assert.ok(fromEmbed !== -1, 'publish.yml does not publish from packages/embed');
  assert.ok(
    publish.indexOf('npm publish --access public', fromEmbed) > fromEmbed,
    'publish.yml does not publish @simt-dev/embed with public access',
  );
  const testsStep = publish.slice(
    publish.indexOf('- name: tests'),
    publish.indexOf('- name: skill registry lint'),
  );
  assert.match(
    testsStep,
    /EMBED_SKIP == 'false'/,
    'the embed package must be tested when only it still needs publishing',
  );
  // The suite imports the embed adapter's inference runtime, so the tests step
  // cannot run on a bare checkout: without this install the publish workflow's
  // own gate fails on the tagged tree.
  assert.match(publish, /run: npm ci/, 'publish.yml never installs the dependency tree the tests import');
});

test('embed-package: a scratch consumer installs the tarball and resolves the model by name', { timeout: 120000 }, async () => {
  const stage = await mkdtemp(join(tmpdir(), 'simt-embed-package-'));
  const pack = join(stage, 'pack');
  await mkdir(pack);
  const packed = await run('npm', ['pack', '--pack-destination', pack], { cwd: EMBED, env: CLEAN_ENV });
  assert.equal(packed.code, 0, packed.out);
  const tarball = (await readdir(pack)).find((name) => name.endsWith('.tgz'));
  assert.ok(tarball, `npm pack wrote no tarball: ${packed.out}`);

  const consumer = join(stage, 'consumer');
  await mkdir(consumer);
  await writeFile(
    join(consumer, 'package.json'),
    JSON.stringify({ name: 'embed-consumer', private: true, type: 'module' }),
  );
  const installed = await run(
    'npm',
    ['install', '--no-audit', '--no-fund', '--offline', join(pack, tarball)],
    { cwd: consumer, env: CLEAN_ENV },
  );
  assert.equal(installed.code, 0, installed.out);

  const installedDir = join(consumer, 'node_modules', '@simt-dev', 'embed');
  assert.deepEqual(
    (await treeFiles(installedDir)).sort(),
    PACKED,
    'the installed tree is not the packed set',
  );

  await writeFile(
    join(consumer, 'resolve.mjs'),
    `import { MODELS, MODEL_NAME, describeModel } from '@simt-dev/embed';
const identity = await describeModel(MODELS[${JSON.stringify(MODEL)}].dir);
console.log(JSON.stringify({
  modelName: MODEL_NAME,
  unknownRefused: MODELS['simt-embed-unknown'] === undefined,
  dimensions: identity.dimensions,
  sequenceLength: identity.sequenceLength,
  pooling: identity.pooling,
}));
`,
  );
  const resolved = await run(process.execPath, [join(consumer, 'resolve.mjs')], {
    cwd: consumer,
    env: CLEAN_ENV,
  });
  assert.equal(resolved.code, 0, resolved.out);
  const answer = JSON.parse(resolved.out.trim().split('\n').at(-1));
  assert.equal(answer.modelName, MODEL);
  assert.equal(
    answer.unknownRefused,
    true,
    'a name the registry does not carry must be refused, never answered with another model',
  );
  assert.equal(answer.dimensions, 384, 'the bundled model is the MiniLM-L6-v2 hidden size');
  assert.ok(
    Number.isInteger(answer.sequenceLength) && answer.sequenceLength > 0,
    'the sequence length comes from the model config',
  );
  assert.equal(answer.pooling, 'attention-mask-mean+l2');
});
