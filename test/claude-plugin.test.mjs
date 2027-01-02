// The `simt` Claude Code plugin under plugins/simt, and the marketplace that lists it.
//
// The plugin is read by an agent in a repository that has none of this checkout, so
// two things are checked here that a manifest validator cannot see: that every simt
// command its skills cite exists under the name this package ships, with the flags
// the skills pass; and that its scripts do what the skills promise. The scripts run
// against file:// fixtures for the npm registry, both GitHub repositories and the
// design site, so nothing here reaches the network.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { chmod, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

import { ALIASES, SPEC } from '../src/commands/spec.mjs';
import { git, tempDir } from './fixture.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PLUGIN = join(ROOT, 'plugins', 'simt');
const SCRIPTS = join(PLUGIN, 'scripts');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const json = async (path) => JSON.parse(await readFile(path, 'utf8'));

/** Run one plugin script with `sh`, as a skill does. */
function run(script, args, { cwd, env }) {
  const r = spawnSync('sh', [join(SCRIPTS, script), ...args], { cwd, env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

async function skills() {
  const names = await readdir(join(PLUGIN, 'skills'));
  return Promise.all(
    names.map(async (dir) => ({ dir, text: await readFile(join(PLUGIN, 'skills', dir, 'SKILL.md'), 'utf8') })),
  );
}

async function repoWithTags(dir, tags) {
  await mkdir(dir, { recursive: true });
  await git(['init', '-q'], { cwd: dir });
  await git(['commit', '-q', '--allow-empty', '-m', 'fixture'], { cwd: dir });
  for (const tag of tags) await git(['tag', tag], { cwd: dir });
}

async function put(path, bytes) {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, bytes);
}

/**
 * Stage every remote the scripts read, and return the environment that points them at
 * it. Versions are chosen so "latest" has to be computed: 0.10.0 is newer than 0.4.0
 * only numerically, and simt-dev 0.16.0 publishes no binary, as a content-only release
 * does not. The font releases 0.10.2 and 0.11.0 have Simt Display and Simt Text, and
 * only the newest, 0.11.0, publishes WOFF2.
 */
async function stageRemotes() {
  const fx = await tempDir('simt-plugin-remotes-');
  const url = (sub) => pathToFileURL(join(fx, sub)).href;

  await put(join(fx, 'npm/simt-dev/latest'), JSON.stringify({ name: 'simt-dev', version: '0.16.0', engines: { node: '>=24.0.0' } }));
  await put(join(fx, 'npm/simt-dev/0.16.0'), JSON.stringify({ name: 'simt-dev', version: '0.16.0' }));
  await repoWithTags(join(fx, 'simt-dev'), ['v0.15.0', 'v0.16.0', 'v0.17.0-rc.1']);
  const binary = '#!/bin/sh\necho "simt-dev 0.15.0 (fixture)"\n';
  await put(join(fx, 'dev-releases/v0.15.0/simt-dev-0.15.0-linux-x64'), binary);
  await put(join(fx, 'dev-releases/v0.15.0/simt-dev-0.15.0-linux-x64.sha256'), `${sha256(binary)}  simt-dev-0.15.0-linux-x64\n`);

  await put(join(fx, 'design/manifest.json'), JSON.stringify({ name: 'SIMT Design Cosmos', version: '2.4.0', majorVersion: 2 }, null, 2));
  await put(join(fx, 'design/v/2.4.0/simt-design-skill.md'), '---\nname: simt-design\ndescription: fixture brief\nversion: 2.4.0\n---\n\n# SIMT Design\n');
  await put(join(fx, 'design/v/2.4.0/tokens.css'), '/* Generated SIMT Design Cosmos 2.4.0. */\n:root { --space-4: 4px; }\n');

  await repoWithTags(join(fx, 'simt-ui'), ['simt-font-v0.4.0', 'simt-font-v0.10.0', 'simt-font-v0.10.2', 'simt-font-v0.11.0', 'web-ui-v0.12.0']);
  // SemiBold is published only from 0.10.0 on, as in the real family.
  const earlier = ['Regular', 'SemiBold', 'Bold'];
  const pair = { SimtDisplay: earlier, SimtText: ['Regular', 'Medium', 'SemiBold', 'Bold'], SimtFont: earlier };
  const woff = ['woff', 'ttf'];
  const releases = {
    '0.4.0': { families: { SimtFont: ['Regular', 'Bold'] }, formats: woff },
    '0.10.0': { families: { SimtFont: earlier }, formats: woff },
    '0.10.2': { families: pair, formats: woff },
    '0.11.0': { families: pair, formats: ['woff2', ...woff] },
  };
  for (const [version, { families, formats }] of Object.entries(releases)) {
    const listed = [];
    const names = Object.entries(families).flatMap(([family, weights]) => weights.flatMap((weight) => formats.map((format) => `${family}-${weight}.${format}`)));
    for (const name of names) {
      const bytes = `${name} ${version} bytes`;
      await put(join(fx, `ui-releases/simt-font-v${version}`, name), bytes);
      listed.push(`${sha256(bytes)}  fonts/${name.endsWith('.ttf') ? 'ttf' : 'webfonts'}/${name}`);
    }
    await put(join(fx, `ui-raw/simt-font-v${version}/simt-font/checksums.sha256`), `${listed.join('\n')}\n`);
    await put(join(fx, `ui-raw/simt-font-v${version}/simt-font/OFL.txt`), 'Copyright 2026 fixture\nThis Font Software is licensed under the SIL Open Font License, Version 1.1.\n');
  }

  const env = {
    ...process.env,
    SIMT_NPM_REGISTRY: url('npm'),
    SIMT_DEV_GIT: join(fx, 'simt-dev'),
    SIMT_DEV_RELEASES: url('dev-releases'),
    SIMT_DESIGN_SITE: url('design'),
    SIMT_UI_GIT: join(fx, 'simt-ui'),
    SIMT_UI_RELEASES: url('ui-releases'),
    SIMT_UI_RAW: url('ui-raw'),
    SIMT_PLATFORM: 'linux-x64',
  };
  delete env.SIMT_DEV_BIN;
  return { fx, env };
}

async function targetRepo() {
  const dir = await tempDir('simt-plugin-target-');
  await git(['init', '-q'], { cwd: dir });
  await writeFile(join(dir, 'README.md'), 'target\n');
  await git(['add', '.'], { cwd: dir });
  await git(['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

const lockLines = async (repo) =>
  (await readFile(join(repo, '.simt/addons.lock'), 'utf8')).split('\n').filter((l) => l && !l.startsWith('#'));

test('the marketplace lists the plugin by the name and path its manifest carries', async () => {
  const market = await json(join(ROOT, '.claude-plugin/marketplace.json'));
  const entry = market.plugins.find((p) => p.name === 'simt');
  assert.ok(entry, 'marketplace.json lists the simt plugin');
  const manifest = await json(join(ROOT, entry.source, '.claude-plugin/plugin.json'));
  assert.equal(manifest.name, entry.name);
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
});

test('every skill is named for its directory and cites only files the plugin carries', async () => {
  for (const { dir, text } of await skills()) {
    assert.match(text, new RegExp(`^---\\nname: ${dir}\\ndescription: \\S`), `${dir}/SKILL.md frontmatter`);
    for (const [, rel] of text.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([\w./-]+)/g)) {
      assert.ok(existsSync(join(PLUGIN, rel)), `${dir}/SKILL.md cites ${rel}, which the plugin does not carry`);
    }
  }
});

test('every simt command a skill runs exists, with the flags it passes', async () => {
  const rows = new Map(SPEC.map((row) => [row.path, row]));
  let cited = 0;
  for (const { dir, text } of await skills()) {
    for (const [, words] of text.matchAll(/simt-run\.sh"? ([^`\n]+)/g)) {
      const parts = words.split(/\s+/);
      const two = rows.get(parts.slice(0, 2).join(' ')) ?? rows.get(ALIASES.get(parts.slice(0, 2).join(' ')));
      const row = two ?? rows.get(parts[0]) ?? rows.get(ALIASES.get(parts[0]));
      assert.ok(row, `${dir}/SKILL.md runs "simt ${words}", which is not a command`);
      for (const flag of parts.filter((p) => p.startsWith('--'))) {
        assert.ok(row.flags.includes(flag.slice(2)), `${dir}/SKILL.md passes ${flag} to "simt ${row.path}", which does not take it`);
      }
      cited += 1;
    }
  }
  assert.ok(cited >= 4, 'the skills run init, hooks install, sync and check');
});

test('the scripts parse as POSIX sh, and every one a skill runs is executable', async () => {
  for (const name of await readdir(SCRIPTS)) {
    const r = spawnSync('sh', ['-n', join(SCRIPTS, name)], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    if (name !== 'lib.sh') assert.ok(statSync(join(SCRIPTS, name)).mode & 0o100, `${name} is executable`);
  }
});

test('simt-install picks the binary channel without a package.json, skipping a release with no binary', async () => {
  const { env } = await stageRemotes();
  const repo = await targetRepo();

  const preview = run('simt-install.sh', [], { cwd: repo, env });
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /channel {3}binary {2}\(no package\.json\)/);
  assert.match(preview.out, /note {6}0\.16\.0 publishes no linux-x64 binary; 0\.15\.0 is the newest that does/);
  assert.match(preview.out, /PLAN {6}download simt-dev-0\.15\.0-linux-x64/);
  assert.ok(!existsSync(join(repo, '.simt')), 'a preview writes nothing');

  const apply = run('simt-install.sh', ['--yes'], { cwd: repo, env });
  assert.equal(apply.code, 0, apply.err);
  assert.match(apply.out, /INSTALLED simt-dev 0\.15\.0 {2}\(binary\)/);
  assert.ok(statSync(join(repo, '.simt/bin/simt')).mode & 0o100);
  assert.match(await readFile(join(repo, '.gitignore'), 'utf8'), /^\.simt\/bin\/$/m);

  const again = run('simt-install.sh', [], { cwd: repo, env });
  assert.match(again.out, /CURRENT {3}simt-dev 0\.15\.0 is already installed/);
});

test('simt-install refuses a binary that does not match its published sha256', async () => {
  const { fx, env } = await stageRemotes();
  await writeFile(join(fx, 'dev-releases/v0.15.0/simt-dev-0.15.0-linux-x64'), '#!/bin/sh\necho substituted\n');
  const repo = await targetRepo();
  const r = run('simt-install.sh', ['--yes'], { cwd: repo, env });
  assert.equal(r.code, 1);
  assert.match(r.err, /does not match its published sha256/);
  assert.ok(!existsSync(join(repo, '.simt/bin/simt')));
});

test('simt-install names the package manager a lockfile declares, and refuses an unpublished platform', async () => {
  const { env } = await stageRemotes();
  const repo = await targetRepo();
  await writeFile(join(repo, 'package.json'), '{"name":"target"}\n');
  await writeFile(join(repo, 'pnpm-lock.yaml'), '');
  const node = run('simt-install.sh', [], { cwd: repo, env });
  assert.match(node.out, /channel {3}pnpm {2}\(pnpm-lock\.yaml\)/);
  assert.match(node.out, /latest {4}0\.16\.0/);

  const other = run('simt-install.sh', ['--channel', 'binary'], { cwd: repo, env: { ...env, SIMT_PLATFORM: 'linux-arm64' } });
  assert.equal(other.code, 1);
  assert.match(other.err, /no simt-dev release binary for linux-arm64/);
  assert.match(other.err, /REMEDY .*npm i -g simt-dev@0\.16\.0/);
});

test('simt-run runs the repository copy from the top level, and names the install when there is none', async () => {
  const repo = await targetRepo();
  await mkdir(join(repo, 'sub'));
  const fake = join(repo, 'fake-simt');
  await writeFile(fake, '#!/bin/sh\npwd\necho "$@"\n');
  await chmod(fake, 0o755);
  const base = { ...process.env, PATH: '/usr/bin:/bin' };
  delete base.SIMT_DEV_BIN;

  const found = run('simt-run.sh', ['init', '--harness', 'claude'], { cwd: join(repo, 'sub'), env: { ...base, SIMT_DEV_BIN: fake } });
  assert.equal(found.code, 0, found.err);
  const [cwd, args] = found.out.trim().split('\n');
  assert.equal(await realpath(cwd), await realpath(repo));
  assert.equal(args, 'init --harness claude');

  const missing = run('simt-run.sh', ['check'], { cwd: repo, env: base });
  assert.equal(missing.code, 127);
  assert.match(missing.err, /REMEDY sh .*simt-install\.sh --yes/);
});

test('the design add-on pins the published version, and never replaces a file someone edited', async () => {
  const { env } = await stageRemotes();
  const repo = await targetRepo();
  const skill = join(repo, '.claude/skills/simt-design/SKILL.md');

  const preview = run('design-addon.sh', ['--tokens', 'src/styles'], { cwd: repo, env });
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /design {4}SIMT Design 2\.4\.0/);
  assert.ok(!existsSync(skill), 'a preview writes nothing');

  const apply = run('design-addon.sh', ['--yes', '--tokens', 'src/styles'], { cwd: repo, env });
  assert.equal(apply.code, 0, apply.err);
  const lines = await lockLines(repo);
  assert.equal(lines.length, 2);
  for (const line of lines) {
    const [addon, version, digest, path, source] = line.split(' ');
    assert.deepEqual([addon, version], ['design', '2.4.0']);
    assert.equal(digest, sha256(await readFile(join(repo, path))));
    assert.match(source, /\/v\/2\.4\.0\//);
  }
  assert.ok(existsSync(join(repo, 'src/styles/simt-design-tokens.css')));

  await writeFile(skill, `${await readFile(skill, 'utf8')}\nlocal edit\n`);
  const refused = run('design-addon.sh', ['--yes'], { cwd: repo, env });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /was edited after it was installed/);
  assert.match(await readFile(skill, 'utf8'), /local edit/);

  const forced = run('design-addon.sh', ['--yes', '--force'], { cwd: repo, env });
  assert.equal(forced.code, 0, forced.err);
  assert.doesNotMatch(await readFile(skill, 'utf8'), /local edit/);
});

test('the design add-on refuses a page that is not the skill it asked for', async () => {
  const { fx, env } = await stageRemotes();
  await writeFile(join(fx, 'design/v/2.4.0/simt-design-skill.md'), '<!doctype html><title>Not found</title>\n');
  const repo = await targetRepo();
  const r = run('design-addon.sh', ['--yes'], { cwd: repo, env });
  assert.equal(r.code, 1);
  assert.match(r.err, /is not the SIMT Design 2\.4\.0 skill/);
  assert.ok(!existsSync(join(repo, '.claude')));
});

const PAIR = [
  ...['Regular', 'SemiBold', 'Bold'].map((w) => `SimtDisplay-${w}`),
  ...['Regular', 'Medium', 'SemiBold', 'Bold'].map((w) => `SimtText-${w}`),
];

/** The `family weight file` of every face a stylesheet declares in `format`. */
const faces = async (css, format) =>
  [...(await readFile(css, 'utf8')).matchAll(/font-family: "([^"]+)";\n {2}src: url\("\.\/([\w-]+)\.(\w+)"\) format\("(\w+)"\);\n {2}font-weight: (\d+);/g)]
    .filter(([, , , extension, declared]) => extension === format && declared === format)
    .map(([, family, file, , , weight]) => `${family} ${weight} ${file}`);

const PAIR_FACES = [
  'Simt Display 400 SimtDisplay-Regular',
  'Simt Display 600 SimtDisplay-SemiBold',
  'Simt Display 700 SimtDisplay-Bold',
  'Simt Text 400 SimtText-Regular',
  'Simt Text 500 SimtText-Medium',
  'Simt Text 600 SimtText-SemiBold',
  'Simt Text 700 SimtText-Bold',
];

test('the font add-on installs the pair of the newest font tag, verifies each font, and keeps the design lines', async () => {
  const { env } = await stageRemotes();
  const repo = await targetRepo();
  await mkdir(join(repo, 'public'));
  assert.equal(run('design-addon.sh', ['--yes'], { cwd: repo, env }).code, 0);

  const apply = run('font-addon.sh', ['--yes'], { cwd: repo, env });
  assert.equal(apply.code, 0, apply.err);
  assert.match(apply.out, /font {6}Simt Display and Simt Text 0\.11\.0/);
  assert.match(apply.out, /^installed none$/m);
  assert.doesNotMatch(apply.out, /KEEP/);
  const dest = join(repo, 'public/fonts/simt');
  assert.deepEqual((await readdir(dest)).sort(), ['OFL.txt', ...PAIR.map((name) => `${name}.woff2`), 'simt-fonts.css'].sort());
  assert.ok(!existsSync(join(repo, 'public/fonts/simt-font')), 'nothing of Simt Font');
  assert.deepEqual(await faces(join(dest, 'simt-fonts.css'), 'woff2'), PAIR_FACES);

  const lines = await lockLines(repo);
  assert.equal(lines.filter((l) => l.startsWith('design ')).length, 1, 'the design line survives');
  assert.equal(lines.filter((l) => l.startsWith('font 0.11.0 ')).length, PAIR.length + 2);

  const verified = run('addons-verify.sh', [], { cwd: repo, env });
  assert.equal(verified.code, 0, verified.out + verified.err);
  await writeFile(join(dest, 'OFL.txt'), 'changed\n');
  const changed = run('addons-verify.sh', [], { cwd: repo, env });
  assert.equal(changed.code, 1);
  assert.match(changed.out, /CHANGED {3}public\/fonts\/simt\/OFL\.txt/);
});

test('the font add-on installs WOFF from a release without WOFF2', async () => {
  const { env } = await stageRemotes();
  const repo = await targetRepo();
  const apply = run('font-addon.sh', ['--yes', '--version', '0.10.2', '--dest', 'web/fonts'], { cwd: repo, env });
  assert.equal(apply.code, 0, apply.err);
  assert.deepEqual((await readdir(join(repo, 'web/fonts'))).sort(), ['OFL.txt', ...PAIR.map((name) => `${name}.woff`), 'simt-fonts.css'].sort());
  assert.deepEqual(await faces(join(repo, 'web/fonts/simt-fonts.css'), 'woff'), PAIR_FACES);
});

test('the font add-on keeps the WOFF files, named and recorded, when it updates to WOFF2', async () => {
  const { env } = await stageRemotes();
  const repo = await targetRepo();
  const dest = ['--dest', 'web/fonts'];
  assert.equal(run('font-addon.sh', ['--yes', '--version', '0.10.2', ...dest], { cwd: repo, env }).code, 0);
  const old = PAIR.map((name) => `web/fonts/${name}.woff`);
  const oldLines = (await lockLines(repo)).filter((line) => line.includes('.woff '));

  const preview = run('font-addon.sh', dest, { cwd: repo, env });
  assert.equal(preview.code, 0, preview.err);
  const apply = run('font-addon.sh', ['--yes', ...dest], { cwd: repo, env });
  assert.equal(apply.code, 0, apply.err);
  for (const out of [preview.out, apply.out.slice(apply.out.indexOf('INSTALLED'))]) {
    for (const path of old) assert.ok(out.includes(`KEEP      ${path}  (.woff, superseded by .woff2)`), path);
    assert.equal(out.match(/^KEEP/gm).length, old.length);
    assert.match(out, /superseded \.woff files can be removed/);
  }
  for (const path of old) assert.ok(existsSync(join(repo, path)), path);
  const lines = await lockLines(repo);
  for (const line of oldLines) assert.ok(lines.includes(line), line);
  assert.equal(lines.length, old.length + PAIR.length + 2);
  assert.equal(run('addons-verify.sh', [], { cwd: repo, env }).code, 0);

  for (const path of old) await rm(join(repo, path));
  const again = run('font-addon.sh', ['--yes', ...dest], { cwd: repo, env });
  assert.equal(again.code, 0, again.err);
  assert.doesNotMatch(again.out, /KEEP/);
  assert.equal((await lockLines(repo)).length, PAIR.length + 2);
});

test('the font add-on adds the TTFs of the pair with --ttf', async () => {
  const { env } = await stageRemotes();
  const repo = await targetRepo();
  const apply = run('font-addon.sh', ['--yes', '--ttf', '--dest', 'web/fonts'], { cwd: repo, env });
  assert.equal(apply.code, 0, apply.err);
  for (const name of PAIR) assert.ok(existsSync(join(repo, 'web/fonts', `${name}.ttf`)), name);
  assert.equal(run('addons-verify.sh', [], { cwd: repo, env }).code, 0);
});

test('the font add-on installs a release from before the pair as Simt Font, with the weights it has', async () => {
  const { env } = await stageRemotes();
  const repo = await targetRepo();
  await mkdir(join(repo, 'public'));
  const apply = run('font-addon.sh', ['--yes', '--ttf', '--version', '0.4.0'], { cwd: repo, env });
  assert.equal(apply.code, 0, apply.err);
  assert.doesNotMatch(apply.out, /SemiBold/);
  const dest = join(repo, 'public/fonts/simt-font');
  assert.deepEqual(await faces(join(dest, 'simt-font.css'), 'woff'), ['Simt Font 400 SimtFont-Regular', 'Simt Font 700 SimtFont-Bold']);
  assert.ok(existsSync(join(dest, 'SimtFont-Bold.ttf')));

  const update = run('font-addon.sh', ['--yes', '--ttf', '--version', '0.10.0'], { cwd: repo, env });
  assert.equal(update.code, 0, update.err);
  assert.match(update.out, /^installed Simt Font 0\.4\.0 in public\/fonts\/simt-font$/m);
  for (const name of ['SimtFont-SemiBold.woff', 'SimtFont-SemiBold.ttf']) assert.ok(existsSync(join(dest, name)), name);
});

test('the font add-on keeps an installed Simt Font, named and recorded, when it updates to the pair', async () => {
  const { env } = await stageRemotes();
  const repo = await targetRepo();
  await mkdir(join(repo, 'public'));
  assert.equal(run('font-addon.sh', ['--yes', '--version', '0.10.0'], { cwd: repo, env }).code, 0);
  const old = ['SimtFont-Regular.woff', 'SimtFont-SemiBold.woff', 'SimtFont-Bold.woff', 'OFL.txt', 'simt-font.css'].map(
    (name) => `public/fonts/simt-font/${name}`,
  );
  const oldLines = await lockLines(repo);

  const preview = run('font-addon.sh', [], { cwd: repo, env });
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /^installed Simt Font 0\.10\.0 in public\/fonts\/simt-font$/m);
  for (const path of old) assert.ok(preview.out.includes(`KEEP      ${path} `), path);
  assert.match(preview.out, /once nothing uses font-family: "Simt Font"/);

  const apply = run('font-addon.sh', ['--yes'], { cwd: repo, env });
  assert.equal(apply.code, 0, apply.err);
  const result = apply.out.slice(apply.out.indexOf('INSTALLED'));
  for (const path of old) {
    assert.ok(result.includes(`KEEP      ${path} `), path);
    assert.ok(existsSync(join(repo, path)), path);
  }
  const lines = await lockLines(repo);
  for (const line of oldLines) assert.ok(lines.includes(line), line);
  assert.equal(lines.length, oldLines.length + PAIR.length + 2);
  assert.equal(run('addons-verify.sh', [], { cwd: repo, env }).code, 0);

  await rm(join(repo, 'public/fonts/simt-font'), { recursive: true });
  const again = run('font-addon.sh', ['--yes'], { cwd: repo, env });
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /^installed Simt Display and Simt Text 0\.11\.0 in public\/fonts\/simt$/m);
  assert.doesNotMatch(again.out, /KEEP/);
  assert.equal((await lockLines(repo)).length, PAIR.length + 2);
  assert.equal(run('addons-verify.sh', [], { cwd: repo, env }).code, 0);
});

test('the font add-on puts the pair beside Simt Font with one license line', async () => {
  const { env } = await stageRemotes();
  const repo = await targetRepo();
  assert.equal(run('font-addon.sh', ['--yes', '--version', '0.10.0', '--dest', 'web/fonts'], { cwd: repo, env }).code, 0);
  const apply = run('font-addon.sh', ['--yes', '--dest', 'web/fonts'], { cwd: repo, env });
  assert.equal(apply.code, 0, apply.err);
  assert.doesNotMatch(apply.out, /KEEP.*OFL/);
  assert.equal((await lockLines(repo)).filter((l) => l.includes(' web/fonts/OFL.txt ')).length, 1);
  assert.equal(run('addons-verify.sh', [], { cwd: repo, env }).code, 0);
});

test('the font add-on writes nothing when a font does not match the release digest', async () => {
  const { fx, env } = await stageRemotes();
  await writeFile(join(fx, 'ui-releases/simt-font-v0.11.0/SimtText-Bold.woff2'), 'substituted');
  const repo = await targetRepo();
  const r = run('font-addon.sh', ['--yes', '--dest', 'web/fonts'], { cwd: repo, env });
  assert.equal(r.code, 1);
  assert.match(r.err, /SimtText-Bold\.woff2 does not match the sha256 published for simt-font-v0\.11\.0/);
  assert.ok(!existsSync(join(repo, 'web')));
  assert.ok(!existsSync(join(repo, '.simt/addons.lock')));
});
