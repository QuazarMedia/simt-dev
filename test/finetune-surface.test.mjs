// The projected fine-tune surface (plan 0018 FT07).
//
// The feature is only repository-agnostic if a foreign repository's agent can find and
// act on it. The commands are carried by three generated pages — the command reference,
// the shipped command skill, and the surface table — and every one of them is written by
// `node scripts/docs-commands.mjs`, never by hand. These tests read the rendered pages the way a
// reader in another repository would: every command named there must exist under the
// shipped name, every flag the spec declares must be on the page, and the pages must be
// current (the generator, run again, must have nothing to write).

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

import { ALIASES, SPEC } from '../src/commands/spec.mjs';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const FINETUNE = SPEC.filter((row) => row.path.startsWith('finetune '));
const PAGES = [
  'docs/commands/finetune.md',
  'skills/simt-commands/SKILL.md',
  '.agents/skills/simt-commands/SKILL.md',
  'docs/reference/surface.md',
];

const read = (rel) => readFile(join(ROOT, rel), 'utf8');

test('every fine-tune command is carried by every generated page', async () => {
  const texts = await Promise.all(PAGES.map(async (rel) => [rel, await read(rel)]));
  for (const row of FINETUNE) {
    for (const [rel, text] of texts) {
      assert.ok(
        text.includes(`simt ${row.path}`),
        `${rel} does not name \`simt ${row.path}\`; a command a reader cannot find is not shipped`,
      );
    }
  }
});

test('the command reference carries every flag the spec declares', async () => {
  const page = await read('docs/commands/finetune.md');
  for (const row of FINETUNE) {
    const line = page.split('\n').find((candidate) => candidate.startsWith(`| \`simt ${row.path}`));
    assert.ok(line, `docs/commands/finetune.md has no row for ${row.path}`);
    for (const flag of row.flags ?? []) {
      assert.ok(line.includes(`\`--${flag}\``), `${row.path} declares --${flag}, the page does not carry it`);
    }
  }
});

test('every command the fine-tune pages name exists under the shipped name', async () => {
  const known = new Set(SPEC.map((row) => row.path));
  // `help` is the bare built-in spelling the dispatcher answers before the spec table;
  // it is shipped, and the point of this check is a name nothing answers to.
  known.add('help');
  const aliases = new Set([...ALIASES.keys()]);
  for (const rel of PAGES) {
    const text = await read(rel);
    // A command reference is a list of instructions; an instruction naming a command this
    // build does not carry is the `simt sync` failure the repository exists to prevent.
    for (const match of text.matchAll(/`simt ([a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)?)/gu)) {
      const named = match[1];
      assert.ok(
        known.has(named) || aliases.has(named) || known.has(`${named}`),
        `${rel} names \`simt ${named}\`, which is not a command in this build`,
      );
    }
  }
});

test('the fine-tune pages name no path that only resolves in this checkout', async () => {
  for (const rel of PAGES) {
    const text = await read(rel);
    // Backticked paths are the ones a reader copies. A `docs/decisions/` link or an
    // absolute path resolves here and nowhere else; a `.simt/local/...` path and the
    // manifest name resolve in the reading repository.
    for (const match of text.matchAll(/`([^`\s]*\/[^`\s]*)`/gu)) {
      const path = match[1];
      assert.doesNotMatch(path, /^\//u, `${rel} names the absolute path ${path}`);
      assert.doesNotMatch(path, /docs\/decisions\//u, `${rel} links this repository's decision records`);
      assert.doesNotMatch(path, /\bsimt-(app|garmin)\b/u, `${rel} names a sibling repository`);
    }
  }
});

test('the generated pages are current: the generator has nothing to write', async () => {
  // `--check` writes nothing and exits 1 on any plan, so an exit of 0 is the proof that
  // the pages on disk are the pages the spec renders. The run is against this checkout
  // because that is where the pages and the skill registry live; a fixture renders them
  // from here anyway, so it would prove nothing about the bytes under test.
  const script = join(ROOT, 'scripts', 'docs-commands.mjs');
  const { stdout } = await promisify(execFile)(process.execPath, [script, '--root', ROOT, '--check', '--json']).catch((error) => {
    assert.fail(`a page written by hand drifts from the spec the next run would render:\n${error.stdout}`);
  });
  assert.equal(JSON.parse(stdout).action, 'unchanged');
});
