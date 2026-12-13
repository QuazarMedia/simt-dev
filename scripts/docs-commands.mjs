#!/usr/bin/env node
// Render simt-dev's own command reference, as a script rather than a command.
//
// The pages - `docs/commands/`, `docs/reference/{findings,mcp,modules,surface}.md` and the
// shipped `skills/simt-commands/SKILL.md` - describe simt-dev itself, so the only
// repository that can use the writer is this one. It used to be `simt docs commands`, which
// put a simt-dev-only writer on every adopter's surface: run anywhere else, it filled that
// repository with pages about this tool. The renderers live beside this file, outside
// `files`, so neither the writer nor what it renders ships; `test/docs.test.mjs` and
// `test/agent-references.test.mjs` stay the gate that fails on a stale page.
//
// Usage: node scripts/docs-commands.mjs [--check] [--diff] [--json] [--yes] [--dry-run] [--root <path>]

import { readdir } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { readBefore, renderDiffs } from '../src/diff.mjs';
import { digestOfFiles, entryDigest } from '../src/graph/sources.mjs';
import { EXIT } from '../src/output/index.mjs';
import { applyPlan, change, pending } from '../src/write/plan.mjs';
import { DOCS_DIR, renderCommandPages, renderReferencePages } from './docs/commands.mjs';
import { SKILL_PATH } from './docs/skill.mjs';

const SCRIPT = 'node scripts/docs-commands.mjs';
const USAGE = `${SCRIPT} [--check] [--diff] [--json] [--yes] [--dry-run] [--root <path>]`;
const CHECKOUT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const REGISTRY_PATH = 'graph/skills.graph.json';
const MANIFEST_PATH = 'simt.json';
const ADOPTED_SKILL_PATH = '.agents/skills/simt-commands/SKILL.md';
const OWNER = 'docs-commands';

function parseArgs(argv) {
  const flags = { check: false, diff: false, json: false, yes: false, dryRun: false, root: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--check') flags.check = true;
    else if (arg === '--diff') flags.diff = true;
    else if (arg === '--json') flags.json = true;
    else if (arg === '--yes') flags.yes = true;
    else if (arg === '--dry-run') flags.dryRun = true;
    else if (arg === '--root') {
      flags.root = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--root=')) flags.root = arg.slice('--root='.length);
    else throw new Error(`unknown argument \`${arg}\`\n${USAGE}`);
  }
  if (flags.root === '' || (flags.root === undefined && argv.includes('--root'))) throw new Error(`--root needs a path\n${USAGE}`);
  if (flags.check && flags.yes) throw new Error(`--check reports and --yes writes; pass one\n${USAGE}`);
  return flags;
}

const out = (text) => process.stdout.write(`${text}\n`);
const err = (text) => process.stderr.write(`${text}\n`);
const doc = (payload) => out(JSON.stringify(payload, null, 2));

/** The vendored `simt-commands` bytes and digest in the registry, or null when it has no such entry. */
function syncSkillRegistry(rawRegistry, skillText) {
  let registry;
  try {
    registry = JSON.parse(rawRegistry);
  } catch {
    return null;
  }
  const entry = registry?.skills?.find((skill) => skill?.name === 'simt-commands');
  const source = entry?.sources?.find((src) => src?.repo === 'simt-dev' && src?.path === 'skills/simt-commands');
  if (!entry || !source) return null;
  const buf = Buffer.from(skillText, 'utf8');
  entry.bytes = buf.byteLength;
  source.bytes = buf.byteLength;
  source.sha256 = digestOfFiles([['SKILL.md', buf]]);
  return `${JSON.stringify(registry, null, 2)}\n`;
}

/**
 * The manifest with the `localSkills` record of `simt-commands` re-recorded from the skill just
 * rendered, or null when it keeps no such record.
 *
 * `skills install` writes that record, and `graph lint` measures it against the installed copy,
 * which this script rewrites. A record this script did not refresh went stale on the first
 * regeneration, so the digest and size are taken the way `skills install` takes them
 * (`entryDigest`, and the byte length of the one-file body).
 */
function syncLocalPin(rawManifest, skillText) {
  let manifest;
  try {
    manifest = JSON.parse(rawManifest);
  } catch {
    return null;
  }
  const record = Array.isArray(manifest?.localSkills)
    ? manifest.localSkills.find((entry) => entry?.name === 'simt-commands' && typeof entry === 'object')
    : undefined;
  if (record === undefined) return null;
  const buf = Buffer.from(skillText, 'utf8');
  record.bytes = buf.byteLength;
  record.sha = entryDigest(buf);
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/**
 * Every file the reference consists of, rendered, plus the copies that follow the skill.
 *
 * The registry entry, the manifest's record and the self-adopted skill are synced only where
 * they already exist, so a run against an empty directory renders the pages and nothing else.
 */
async function renderAll(root) {
  const pages = new Map([...renderCommandPages(), ...renderReferencePages()]);
  const skillText = pages.get(SKILL_PATH);
  const rawRegistry = await readBefore(join(root, REGISTRY_PATH));
  if (rawRegistry !== null) {
    const synced = syncSkillRegistry(rawRegistry, skillText);
    if (synced !== null) pages.set(REGISTRY_PATH, synced);
  }
  const rawManifest = await readBefore(join(root, MANIFEST_PATH));
  if (rawManifest !== null) {
    const synced = syncLocalPin(rawManifest, skillText);
    if (synced !== null) pages.set(MANIFEST_PATH, synced);
  }
  if ((await readBefore(join(root, ADOPTED_SKILL_PATH))) !== null) pages.set(ADOPTED_SKILL_PATH, skillText);
  return pages;
}

/**
 * The plan: one change per rendered file, and a removal for each page in `docs/commands/`
 * the spec no longer renders. Without the removal a retired group kept its page, and the
 * suite failed on a file nobody was told to delete.
 */
async function planChanges(root, pages) {
  const changes = [];
  for (const [path, after] of pages) {
    const before = await readBefore(join(root, path));
    changes.push(change({ path, before, after, owner: OWNER, reason: 'the reference follows the spec' }));
  }
  const existing = await readdir(join(root, DOCS_DIR)).catch(() => []);
  for (const name of existing.filter((file) => file.endsWith('.md')).sort()) {
    const path = `${DOCS_DIR}/${name}`;
    if (pages.has(path)) continue;
    const before = await readBefore(join(root, path));
    changes.push(change({ path, kind: 'remove', before, after: null, owner: OWNER, reason: 'the spec no longer renders this page' }));
  }
  return changes;
}

async function main(argv) {
  let flags;
  try {
    flags = parseArgs(argv);
  } catch (error) {
    err(error.message);
    return EXIT.USAGE;
  }
  const root = flags.root === undefined ? CHECKOUT : isAbsolute(flags.root) ? flags.root : resolve(flags.root);

  const pages = await renderAll(root);
  const changes = await planChanges(root, pages);
  const stale = pending(changes);
  const listed = stale.map((c) => ({ path: c.path, action: c.action }));
  const diff = flags.diff || flags.check ? renderDiffs(stale) : '';

  if (stale.length === 0) {
    if (flags.json) doc({ ok: true, command: 'docs-commands', root, action: 'unchanged', files: [...pages.keys()], written: false });
    else out(`current  ${DOCS_DIR}`);
    return EXIT.OK;
  }

  // `--check` is the form a gate runs: the reference is stale, so it fails, and the
  // diff says what the write would change.
  if (flags.check) {
    if (flags.json) {
      doc({
        ok: false,
        command: 'docs-commands --check',
        root,
        files: listed,
        written: false,
        error: `${stale.length} generated file(s) are stale`,
        remedy: `run: ${SCRIPT} --yes`,
      });
    } else {
      out([...stale.map((c) => `stale  ${c.path}  (${c.action})`), diff, `apply with: ${SCRIPT} --yes`].filter(Boolean).join('\n'));
    }
    return EXIT.FAIL;
  }

  const mode = { dryRun: flags.dryRun, apply: flags.yes && !flags.dryRun };
  if (mode.apply) await applyPlan(root, changes, { mode, label: OWNER });

  if (flags.json) {
    doc({ ok: true, command: 'docs-commands', root, files: listed, written: mode.apply, ...(flags.diff ? { diff } : {}) });
  } else {
    const verb = mode.apply ? 'write ' : 'plan  ';
    out(stale.map((c) => `${verb} ${c.path}  (${c.action})`).join('\n'));
    if (diff !== '') out(diff);
  }
  if (!mode.apply && !flags.json) {
    err(mode.dryRun ? 'dry-run  nothing written' : `dry-run  nothing written; apply with: ${SCRIPT} --yes`);
  }
  return EXIT.OK;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      err(`ERROR ${error.message}`);
      process.exitCode = EXIT.FAIL;
    });
}
