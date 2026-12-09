// PS11: section-aware slice briefs (`SLICE CONTRACT`, predecessor evidence,
// acceptance extraction, byte budget bound, and `simt slice brief`).

import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { sliceCommand } from '../src/commands/slice.mjs';
import { reindex } from '../src/index/store.mjs';
import { MANIFEST_FILE } from '../src/name.mjs';
import { parseSliceSection } from '../src/plan/brief.mjs';
import { capture, git, tempDir } from './fixture.mjs';

async function setupBriefRepo() {
  const root = await tempDir('slice-brief-');
  await writeFile(
    join(root, MANIFEST_FILE),
    JSON.stringify({
      id: 'r',
      stack: [],
      surfaces: ['cursor'],
      gates: { preCommit: [], prePush: [] },
      plans: { slice: { briefBudget: 4096 } },
    }),
  );
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'test'), { recursive: true });
  await mkdir(join(root, 'docs', 'decisions'), { recursive: true });
  await mkdir(join(root, '.simt', 'docs', 'plans'), { recursive: true });
  await writeFile(join(root, 'src', 'engine.mjs'), 'export function runEngine() { return 42; }\n');
  await writeFile(join(root, 'test', 'engine.test.mjs'), 'import { runEngine } from "../src/engine.mjs";\n');
  await writeFile(
    join(root, 'docs', 'decisions', 'ADR-230-structured-commits.md'),
    '# ADR-230\nStatus: accepted\nUse structured commits.\n',
  );
  await writeFile(
    join(root, '.simt', 'docs', 'plans', '0001-briefs.md'),
    [
      '# 0001 Briefs Plan',
      '',
      '| ID | Title | Tier | Wave | Lane | Reviewer | Depends | State | Evidence |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| B1 | Bootstrap engine | S | W0 | core | none | — | Complete | 1234567890abcdef · test: node --test test/engine.test.mjs |',
      '| B2 | Follow-up work | M | W1 | core | alice | B1 | Queued | — |',
      '',
      '## B1: Bootstrap engine',
      'Initial bootstrap.',
      '',
      '## B2: Follow-up work',
      'Update `src/engine.mjs` (`runEngine`) per ADR-230 while keeping behavior deterministic.',
      '',
      '**Acceptance.** `node --test test/engine.test.mjs` passes with zero drift.',
    ].join('\n'),
  );
  await git(['init', '-q', root]);
  await git(['-C', root, 'config', 'user.email', 'tests@simt.invalid']);
  await git(['-C', root, 'config', 'user.name', 'simt brief tests']);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'initial']);
  await reindex(root);
  return root;
}

test('PS11: parseSliceSection extracts paths, symbols, ADRs, commands, and acceptance criteria', () => {
  const parsed = parseSliceSection([
    'Touch `src/engine.mjs` (`runEngine`) and `test/engine.test.mjs` per simt:ADR-230.',
    '',
    '**Acceptance.** `node --test test/engine.test.mjs` passes cleanly.',
  ].join('\n'));
  assert.deepEqual(parsed.paths, ['src/engine.mjs', 'test/engine.test.mjs']);
  assert.deepEqual(parsed.symbols, ['runEngine']);
  assert.deepEqual(parsed.adrs, ['simt:ADR-230']);
  assert.deepEqual(parsed.commands, ['node --test test/engine.test.mjs']);
  assert.deepEqual(parsed.acceptance, ['`node --test test/engine.test.mjs` passes cleanly.']);
});

test('PS11: parseSliceSection reads the Accept spelling the scaffolds write (ADR-303)', () => {
  const scaffold = [
    '**Accept.** The tracker parses milestone rows and `plan lint` passes.',
    '',
    '**Files.** Name the paths this slice owns, each in backticks.',
    '',
    '**Verify.** Name the focused commands that prove it, in backticks.',
  ].join('\n');
  const parsed = parseSliceSection(scaffold);
  assert.deepEqual(parsed.acceptance, ['The tracker parses milestone rows and `plan lint` passes.']);
  assert.deepEqual(parsed.commands, []);
  assert.deepEqual(parsed.paths, []);

  const bare = parseSliceSection('Accept: the gate fails past the ceiling.');
  assert.deepEqual(bare.acceptance, ['the gate fails past the ceiling.']);

  const neither = parseSliceSection('A section with no acceptance label at all.');
  assert.deepEqual(neither.acceptance, []);
});

test('PS11: slice start builds SLICE CONTRACT with section paths, ADRs, predecessor SHAs, and strict byte budget', async () => {
  const root = await setupBriefRepo();
  const started = await capture(() => sliceCommand('start', ['B2'], { root, yes: true, budget: 1200 }));
  assert.equal(started.code, 0, started.stderr);

  const briefPath = join(root, '.simt', 'local', 'briefs', 'b2.md');
  const briefText = await readFile(briefPath, 'utf8');
  assert.ok(Buffer.byteLength(briefText, 'utf8') <= 1200, `brief exceeded 1200 bytes: ${Buffer.byteLength(briefText, 'utf8')}`);
  assert.match(briefText, /SLICE CONTRACT \(0001-briefs\.md:B2\)/);
  assert.match(briefText, /src\/engine\.mjs/);
  assert.match(briefText, /ADR-230/);
  assert.match(briefText, /B1 \[Complete @ 1234567\]: Bootstrap engine/);
  assert.match(briefText, /acceptance:.*node --test test\/engine\.test\.mjs/);

  // slice brief reads cached brief and refreshes deterministically when --refresh is passed.
  const readRes = await capture(() => sliceCommand('brief', ['B2'], { root, json: true }));
  assert.equal(readRes.code, 0, readRes.stderr);
  const readJson = JSON.parse(readRes.stdout);
  assert.equal(readJson.refreshed, false);
  assert.equal(readJson.text, briefText);

  // Move HEAD so brief becomes stale, verify stale flag, then refresh.
  await writeFile(join(root, 'src', 'extra.mjs'), 'export const x = 1;\n');
  await git(['-C', root, 'add', 'src/extra.mjs']);
  await git(['-C', root, 'commit', '-qm', 'move head']);

  const refresh1 = await capture(() => sliceCommand('brief', ['B2'], { root, refresh: true, budget: 2048, json: true }));
  const refresh2 = await capture(() => sliceCommand('brief', ['B2'], { root, refresh: true, budget: 2048, json: true }));
  assert.equal(refresh1.code, 0, refresh1.stderr);
  assert.equal(refresh2.code, 0, refresh2.stderr);
  const r1 = JSON.parse(refresh1.stdout);
  const r2 = JSON.parse(refresh2.stdout);
  assert.equal(r1.refreshed, true);
  assert.ok(r1.bytes <= 2048);
  assert.equal(r1.text, r2.text, 'refresh should be deterministic');
});

test('PS11: slice start with --no-index on a cold repo gracefully falls back to SLICE CONTRACT', async () => {
  const root = await tempDir('slice-cold-');
  await writeFile(
    join(root, MANIFEST_FILE),
    JSON.stringify({ id: 'r', stack: [], surfaces: ['cursor'], gates: { preCommit: [], prePush: [] } }),
  );
  await mkdir(join(root, '.simt', 'docs', 'plans'), { recursive: true });
  await writeFile(
    join(root, '.simt', 'docs', 'plans', '0001-cold.md'),
    [
      '# 0001 Cold',
      '',
      '| ID | Title | Tier | Wave | Lane | Reviewer | Depends | State | Evidence |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      '| C1 | Cold start slice | S | W0 | core | none | — | Queued | — |',
      '',
      '## C1: Cold start slice',
      'Works without pre-built index.',
    ].join('\n'),
  );
  await git(['init', '-q', root]);
  await git(['-C', root, 'config', 'user.email', 'tests@simt.invalid']);
  await git(['-C', root, 'config', 'user.name', 'simt cold tests']);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'init']);

  const res = await capture(() => sliceCommand('start', ['C1'], { root, yes: true, index: false }));
  assert.equal(res.code, 0, res.stderr);
  const briefText = await readFile(join(root, '.simt', 'local', 'briefs', 'c1.md'), 'utf8');
  assert.match(briefText, /SLICE CONTRACT \(0001-cold\.md:C1\)/);
  assert.match(briefText, /index at .* is cold/);
});
