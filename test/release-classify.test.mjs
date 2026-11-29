// The release fast lane, plan 0008 F01: a content-only release is the one whose
// diff since the last tag touches nothing the binary DOES.
//
// The rule under test is the classifier itself - closed set, deterministic,
// defaulting to full. The pure function gets the path-set tests below; the
// script's previous-tag lookup gets the git-repo tests at the end, because that
// is where a full release was misread as content-only: `git describe HEAD` at a
// tagged commit returns the tag AT HEAD, an empty self-diff. The script is thin
// on purpose: env override, previous-tag lookup, `git diff --name-only`, and the
// call into classifyReleaseKind. The first-release case (no previous tag) is a
// script concern: the kind is full before any path is looked at, and the pure
// function's empty-input answer - content-only, nothing changed - is tested
// here because the workflow trusts it for a tag range that is empty.

import './isolate.mjs';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

import { classifyReleaseKind, CONTENT_PATHS } from '../src/distribute/release.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const classifyScript = resolve(here, '../scripts/classify-release.mjs');

function gitIn(repo, ...args) {
  execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
}

// A throwaway git repo with an identity, so `git commit` and `git describe`
// run without touching the developer's global config.
function freshRepo() {
  const repo = join(tmpdir(), `classify-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(repo, { recursive: true });
  gitIn(repo, 'init', '-b', 'main');
  gitIn(repo, 'config', 'user.email', 'classify@test');
  gitIn(repo, 'config', 'user.name', 'Classify Test');
  return repo;
}

function classifyIn(repo) {
  return execFileSync('node', [classifyScript], { cwd: repo, encoding: 'utf8' }).trim();
}

test('a diff touching only a harness definition is content-only', () => {
  assert.equal(classifyReleaseKind(['harnesses/cursor.json']), 'content-only');
});

test('every declared content directory and bookkeeping file classifies content-only', () => {
  const paths = [
    ...CONTENT_PATHS.dirs.map((d) => `${d}inner/file.txt`),
    ...CONTENT_PATHS.files,
    'docs/plans/0008-release-fast-lane-and-install-staleness.md',
    'packages/bench/src/commands.mjs',
  ];
  assert.equal(classifyReleaseKind(paths), 'content-only');
});

test('one src/ file makes the release full', () => {
  assert.equal(classifyReleaseKind(['harnesses/cursor.json', 'src/agenthooks/render.mjs']), 'full');
});

test('each engine directory makes the release full on its own', () => {
  for (const p of ['src/hooks/shim.mjs', 'bin/simt.mjs', 'scripts/release-formula.mjs', '.github/workflows/publish.yml']) {
    assert.equal(classifyReleaseKind([p]), 'full', p);
  }
});

test('a package.json change alone is content-only - it is the release commit itself', () => {
  assert.equal(classifyReleaseKind(['package.json', 'CHANGELOG.md']), 'content-only');
});

test('an empty diff classifies content-only: nothing changed, so nothing the binary does changed', () => {
  assert.equal(classifyReleaseKind([]), 'content-only');
});

test('a path that merely starts like a content dir is not one: skills2/ is not skills/', () => {
  assert.equal(classifyReleaseKind(['skills2/tool.json']), 'full');
});

// The previous-tag lookup, end to end, in a real git repo. The regression: a
// release commit carries its own tag, and `git describe HEAD` returns that tag,
// so the range was an empty self-diff and a full release read as content-only.

test('a tagged HEAD classifies the work since the PREVIOUS tag, not an empty self-diff', () => {
  const repo = freshRepo();
  try {
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src/a.mjs'), 'export {};\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-m', 'first');
    gitIn(repo, 'tag', 'v1.0.0');
    // A second release: change a src file and tag HEAD at it.
    writeFileSync(join(repo, 'src/a.mjs'), 'export const x = 1;\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-m', 'second');
    gitIn(repo, 'tag', 'v2.0.0');
    // HEAD is at v2.0.0; the work since v1.0.0 touches src/, so the kind is full.
    assert.equal(classifyIn(repo), 'full');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('an untagged HEAD still classifies against the previous tag', () => {
  const repo = freshRepo();
  try {
    mkdirSync(join(repo, 'src'), { recursive: true });
    writeFileSync(join(repo, 'src/a.mjs'), 'export {};\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-m', 'first');
    gitIn(repo, 'tag', 'v1.0.0');
    // A second commit, NOT tagged: HEAD is ahead of v1.0.0 and the work touches src/.
    writeFileSync(join(repo, 'src/a.mjs'), 'export const x = 1;\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-m', 'second');
    assert.equal(classifyIn(repo), 'full');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('a tagged HEAD whose work since the previous tag is content-only stays content-only', () => {
  const repo = freshRepo();
  try {
    mkdirSync(join(repo, 'docs'), { recursive: true });
    writeFileSync(join(repo, 'docs/a.md'), '# one\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-m', 'first');
    gitIn(repo, 'tag', 'v1.0.0');
    // A second release touching only docs: content-only even with HEAD tagged.
    writeFileSync(join(repo, 'docs/a.md'), '# one\n# two\n');
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-m', 'second');
    gitIn(repo, 'tag', 'v2.0.0');
    assert.equal(classifyIn(repo), 'content-only');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
