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

  for (const version of ['latest', '0.6.0']) {
    await put(join(fx, 'npm/@simt-dev/web-ui', version), JSON.stringify({ name: '@simt-dev/web-ui', version: '0.6.0' }));
  }
  for (const artifact of ['app-icons', 'app-ui']) {
    await put(join(fx, 'maven/app/simt', artifact, 'maven-metadata.xml'), mavenMetadata(artifact));
  }
  await stageIcons(fx);

  const env = {
    ...process.env,
    SIMT_NPM_REGISTRY: url('npm'),
    SIMT_MAVEN_REPOSITORY: url('maven'),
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

const ICON_NAMES = [
  ['bell', ['Notifications']],
  ['arrow-left', ['ArrowBack']],
  ['trash', ['Delete']],
];

/** The icon list and the archive of SVG files, as the design site serves them. */
async function stageIcons(fx) {
  const icons = ICON_NAMES.map(([name, aliases]) => ({ name, label: name, aliases }));
  await put(join(fx, 'design/icons/icons.json'), JSON.stringify({ version: '0.1.0', icons }));
  const root = 'simt-icons-0.1.0';
  for (const [name] of ICON_NAMES) {
    for (const file of [`${name}.svg`, `${name}-selected.svg`]) await put(join(fx, 'zip', root, 'svg', file), `<svg>${file}</svg>\n`);
  }
  await put(join(fx, 'zip', root, 'LICENSE'), 'Apache License\n');
  const zipped = spawnSync('zip', ['-q', '-r', join(fx, 'design/icons/simt-icons.zip'), root], { cwd: join(fx, 'zip'), encoding: 'utf8' });
  assert.equal(zipped.status, 0, zipped.stderr);
}

/** `latest` is listed before an older version, so only a reader of `release` finds it. */
const mavenMetadata = (artifact) =>
  `<metadata>\n  <artifactId>${artifact}</artifactId>\n  <versioning>\n    <release>0.10.0</release>\n    <versions>\n      <version>0.10.0</version>\n      <version>0.9.0</version>\n    </versions>\n  </versioning>\n</metadata>\n`;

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

test('every script is cited by a skill, and the library add-on by the skill of each of its uses', async () => {
  const all = await skills();
  for (const name of await readdir(SCRIPTS)) {
    if (name === 'lib.sh') continue;
    assert.ok(all.some(({ text }) => text.includes(`/scripts/${name}`)), `no skill cites ${name}`);
  }
  for (const use of ['icons', 'design']) {
    const { text } = all.find(({ dir }) => dir === use);
    assert.match(text, new RegExp(`/scripts/library-addon\\.sh"? ${use}\\b`), `${use}/SKILL.md does not run library-addon.sh ${use}`);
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

/** Stand-ins for the package managers, first on PATH, that log what they were asked. */
async function stubManagers(env) {
  const bin = await tempDir('simt-plugin-bin-');
  const log = join(bin, 'calls');
  for (const manager of ['npm', 'pnpm', 'yarn', 'bun']) {
    await put(join(bin, manager), `#!/bin/sh\nprintf '%s: ${manager} %s\\n' "$(pwd -P)" "$*" >>"${log}"\n`);
    await chmod(join(bin, manager), 0o755);
  }
  const calls = async () => (existsSync(log) ? (await readFile(log, 'utf8')).trim().split('\n') : []);
  return { env: { ...env, PATH: `${bin}:${env.PATH}` }, calls };
}

async function filled(files) {
  const repo = await targetRepo();
  for (const [path, text] of Object.entries(files)) await put(join(repo, path), text);
  return repo;
}

const COMPOSE_BUILD = 'dependencies { implementation(libs.compose.ui) }\n';
const WEB_FILES = { 'package.json': '{"name":"site"}\n', 'index.html': '<!doctype html>\n' };

test('the library add-on detects the stack, refuses two without --stack, and names the SVG files for none', async () => {
  const { env } = await stageRemotes();
  const web = await filled({ 'package.json': '{"dependencies":{"vite":"^7.0.0"}}\n' });
  assert.match(run('library-addon.sh', ['icons'], { cwd: web, env }).out, /stack {5}web {2}\(a web framework in package\.json\)/);

  const compose = await filled({ 'app/build.gradle.kts': COMPOSE_BUILD, '.gitignore': 'out/\n' });
  assert.match(run('library-addon.sh', ['design'], { cwd: compose, env }).out, /stack {5}compose {2}\(app\/build\.gradle\.kts\)/);

  const both = await filled({ ...WEB_FILES, 'gradle/libs.versions.toml': '[libraries]\ncompose-ui = "x"\n' });
  const refused = run('library-addon.sh', ['icons'], { cwd: both, env });
  assert.equal(refused.code, 1);
  assert.match(refused.out, /web {7}package\.json and index\.html\ncompose {3}gradle\/libs\.versions\.toml/);
  assert.match(refused.err, /REMEDY rerun with --stack web or --stack compose/);
  assert.match(run('library-addon.sh', ['icons', '--stack', 'compose'], { cwd: both, env }).out, /library {3}app\.simt:app-icons 0\.10\.0/);

  const none = await filled({ 'package.json': '{"name":"cli"}\n', 'out/build.gradle': 'compose\n', '.gitignore': 'out/\n' });
  const icons = run('library-addon.sh', ['icons'], { cwd: none, env });
  assert.equal(icons.code, 0, icons.err);
  assert.match(icons.out, /none {6}no SIMT library for this stack/);
  assert.match(icons.out, /icons-addon\.sh --icons/);
  assert.doesNotMatch(run('library-addon.sh', ['design'], { cwd: none, env }).out, /icons-addon/);
});

test('the library add-on previews the exact command of each package manager, and runs it only with --yes', async () => {
  const { env } = await stageRemotes();
  const stubbed = await stubManagers(env);
  const commands = {
    'package-lock.json': 'npm install --save-prod --save-exact @simt-dev/web-ui@0.6.0',
    'pnpm-lock.yaml': 'pnpm add --save-prod --save-exact @simt-dev/web-ui@0.6.0',
    'yarn.lock': 'yarn add --exact @simt-dev/web-ui@0.6.0',
    'bun.lock': 'bun add --exact @simt-dev/web-ui@0.6.0',
  };
  for (const [lockfile, command] of Object.entries(commands)) {
    const repo = await filled({ ...WEB_FILES, [lockfile]: '' });
    const before = await stubbed.calls();
    const preview = run('library-addon.sh', ['design'], { cwd: repo, env: stubbed.env });
    assert.equal(preview.code, 0, preview.err);
    assert.ok(preview.out.includes(`PLAN      ${command}\n`), preview.out);
    assert.match(preview.out, /apply with: sh .*library-addon\.sh design --yes/);
    assert.deepEqual(await stubbed.calls(), before, 'a preview runs nothing');

    const apply = run('library-addon.sh', ['design', '--yes'], { cwd: repo, env: stubbed.env });
    assert.equal(apply.code, 0, apply.err);
    assert.equal((await stubbed.calls()).at(-1), `${await realpath(repo)}: ${command}`);
  }
});

test('the library add-on works in a workspace whose lockfile is at the top level', async () => {
  const { env } = await stageRemotes();
  const stubbed = await stubManagers(env);
  const repo = await filled({
    'pnpm-lock.yaml': '',
    'pnpm-workspace.yaml': 'packages: ["sites/*"]\n',
    'package.json': '{"name":"root"}\n',
    'sites/one/package.json': '{"name":"one"}\n',
    'sites/one/public/robots.txt': '',
  });
  const apply = run('library-addon.sh', ['icons', '--yes', '--package', 'sites/one'], { cwd: repo, env: stubbed.env });
  assert.equal(apply.code, 0, apply.err);
  assert.match(apply.out, /manager {3}pnpm {2}\(pnpm-lock\.yaml\)/);
  assert.deepEqual(await stubbed.calls(), [`${await realpath(join(repo, 'sites/one'))}: pnpm add --save-prod --save-exact @simt-dev/web-ui@0.6.0`]);
});

test('the library add-on reports CURRENT only for an exact, installed, runtime dependency', async () => {
  const { env } = await stageRemotes();
  const stubbed = await stubManagers(env);
  const installed = { 'node_modules/@simt-dev/web-ui/package.json': '{"version":"0.6.0"}\n', 'index.html': '' };
  const manifest = (section, spec) => JSON.stringify({ [section]: { '@simt-dev/web-ui': spec } }, null, 2);
  const preview = async (text) =>
    run('library-addon.sh', ['design'], { cwd: await filled({ ...installed, 'package.json': text }), env: stubbed.env }).out;

  assert.match(await preview(manifest('dependencies', '0.6.0')), /CURRENT {3}@simt-dev\/web-ui 0\.6\.0/);
  for (const text of [manifest('dependencies', '^0.6.0'), manifest('devDependencies', '0.6.0')]) {
    assert.match(await preview(text), /PLAN {6}npm install/);
  }
});

test('the library add-on prints the newest Maven release and what is declared, and never edits Gradle', async () => {
  const { env } = await stageRemotes();
  const catalog = 'simtUi = "0.9.0"\ncompose = "1.0"\nsimt-ui = { module = "app.simt:app-ui", version.ref = "simtUi" }\n';
  const repo = await filled({ 'gradle/libs.versions.toml': catalog });

  const design = run('library-addon.sh', ['design', '--yes'], { cwd: repo, env });
  assert.equal(design.code, 0, design.err);
  assert.match(design.out, /library {3}app\.simt:app-ui 0\.10\.0/);
  assert.match(design.out, /declared {2}app\.simt:app-ui 0\.9\.0 {2}\(gradle\/libs\.versions\.toml:3\)/);
  assert.match(design.out, /UPDATE {4}app\.simt:app-ui to 0\.10\.0/);
  assert.match(design.out, /--yes changes nothing for Compose/);

  const icons = run('library-addon.sh', ['icons'], { cwd: repo, env });
  assert.match(icons.out, /NOTHING {3}to add where app-ui is used/);
  assert.match(icons.out, /app\.simt:app-icons:0\.10\.0/);
  assert.equal(await readFile(join(repo, 'gradle/libs.versions.toml'), 'utf8'), catalog);
  assert.equal((await git(['status', '--porcelain', '--', '.simt'], { cwd: repo })).stdout.trim(), '');

  const current = await filled({ 'build.gradle': `${COMPOSE_BUILD}implementation 'app.simt:app-icons:0.10.0'\n` });
  assert.match(run('library-addon.sh', ['icons'], { cwd: current, env }).out, /CURRENT {3}app\.simt:app-icons 0\.10\.0/);
  const fresh = await filled({ 'build.gradle': COMPOSE_BUILD });
  assert.match(run('library-addon.sh', ['design'], { cwd: fresh, env }).out, /ADD {7}app\.simt:app-ui:0\.10\.0/);
});

test('the icons add-on installs the named icons, keeps earlier ones, and never replaces an edited file', async () => {
  const { env } = await stageRemotes();
  const repo = await targetRepo();
  const dest = join(repo, 'assets/icons/simt');

  const preview = run('icons-addon.sh', ['--icons', 'bell'], { cwd: repo, env });
  assert.equal(preview.code, 0, preview.err);
  assert.match(preview.out, /icons {5}SIMT Icons 0\.1\.0/);
  assert.ok(!existsSync(join(repo, 'assets')) && !existsSync(join(repo, '.simt')), 'a preview writes nothing');

  const first = run('icons-addon.sh', ['--yes', '--icons', 'bell', '--selected'], { cwd: repo, env });
  assert.equal(first.code, 0, first.err);
  assert.deepEqual((await readdir(dest)).sort(), ['LICENSE', 'bell-selected.svg', 'bell.svg']);

  const second = run('icons-addon.sh', ['--yes', '--icons', 'trash'], { cwd: repo, env });
  assert.equal(second.code, 0, second.err);
  const lines = await lockLines(repo);
  assert.deepEqual(lines.map((l) => l.split(' ')[3]).sort(), ['LICENSE', 'bell-selected.svg', 'bell.svg', 'trash.svg'].map((f) => `assets/icons/simt/${f}`));
  assert.ok(lines.every((l) => l.startsWith('icons 0.1.0 ')));
  assert.equal(run('addons-verify.sh', [], { cwd: repo, env }).code, 0);

  await writeFile(join(dest, 'bell.svg'), '<svg>mine</svg>\n');
  const refused = run('icons-addon.sh', ['--yes', '--icons', 'bell'], { cwd: repo, env });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /bell\.svg was edited after it was installed/);
  assert.equal(await readFile(join(dest, 'bell.svg'), 'utf8'), '<svg>mine</svg>\n');
});

test('the icons add-on refuses an unknown name, with close ones, before it writes', async () => {
  const { env } = await stageRemotes();
  const repo = await targetRepo();
  const r = run('icons-addon.sh', ['--yes', '--icons', 'bell arrow delet *'], { cwd: repo, env });
  assert.equal(r.code, 1);
  assert.match(r.out, /unknown {3}arrow {2}\(close: arrow-left \)/);
  assert.match(r.out, /unknown {3}delet {2}\(close: trash \)/);
  assert.match(r.out, /unknown {3}\* {2}\(close: none\)/);
  assert.ok(!existsSync(join(repo, 'assets')) && !existsSync(join(repo, '.simt')));
});
