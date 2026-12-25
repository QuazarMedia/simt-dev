#!/usr/bin/env node
// Refresh simt-dev's own `.github` workflow, as a script rather than a command.
//
// The renderer stays shipped in `src/ci/`, because `init` writes the same bytes once
// into a repository that adopts simt-dev and then leaves the file alone (ADR-023,
// ADR-024). What is not shipped is the authoring loop for that template:
// edit `src/ci/workflow.mjs`, run this, commit both files. It only ever runs in this
// checkout, so shipping a command for it put a simt-dev-only writer on the surface of
// every adopter's tool — review 0003 Q84, ADR-133.
//
// Usage: node scripts/ci.mjs [--check] [--diff] [--json] [--yes] [--dry-run] [--root <path>]

import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { readBefore, renderDiffs, unifiedDiff } from '../src/diff.mjs';
import { EXIT } from '../src/output/index.mjs';
import { applyPlan, change } from '../src/write/plan.mjs';
import { planWorkflow, renderWorkflow } from '../src/ci/workflow.mjs';

const SCRIPT = 'node scripts/ci.mjs';
const USAGE = `${SCRIPT} [--check] [--diff] [--json] [--yes] [--dry-run] [--root <path>]`;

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
  if (flags.root === '') throw new Error(`--root needs a path\n${USAGE}`);
  return flags;
}

const out = (text) => process.stdout.write(`${text}\n`);
const err = (text) => process.stderr.write(`${text}\n`);
const doc = (payload) => out(JSON.stringify(payload, null, 2));

/** A plan without the file bodies: both sides travelled on the plan, and a JSON
 *  payload is not the place for two copies of a workflow file. */
function publicPlan({ source, text, desired, ...plan }) {
  return plan;
}

async function main(argv) {
  let flags;
  try {
    flags = parseArgs(argv);
  } catch (error) {
    err(error.message);
    return EXIT.USAGE;
  }

  const root = flags.root ? (isAbsolute(flags.root) ? flags.root : resolve(flags.root)) : process.cwd();

  const plan = await planWorkflow(root);

  if (!plan.own) {
    if (flags.json) {
      doc({
        ok: false,
        command: 'ci',
        root,
        file: plan.file,
        action: plan.action,
        own: false,
        error: `simt-dev refreshes its own workflow; ${plan.file} belongs to this repository`,
        remedy: 'run: simt init --yes   (a repository that adopted simt-dev got its copy from init, which writes it once)',
        written: false,
      });
    } else {
      out(
        [
          `file      ${plan.file}`,
          `state     ${plan.exists ? 'present' : 'absent'}`,
          'owner     this repository, not simt-dev',
          '',
          "simt-dev refreshes its own workflow and no one else's. A repository that",
          'adopted simt-dev got its copy from `simt init`, which writes it once.',
        ].join('\n'),
      );
      err('remedy:   simt init --yes   (an adopting repository got its copy from init, which writes it once)');
    }
    return EXIT.UNSUPPORTED;
  }

  if (plan.action === 'unchanged') {
    if (flags.json) {
      doc({ ok: true, command: 'ci', root, action: 'unchanged', files: [{ file: plan.file, bytes: plan.bytes }], written: false });
    } else {
      out(`current  ${plan.file}  ${plan.bytes} bytes`);
    }
    return EXIT.OK;
  }

  const lines = [
    `repo      ${root}`,
    `file      ${plan.file}`,
    `action    ${plan.action}`,
    `why       ${plan.reason ?? (plan.action === 'create' ? "this repository is simt-dev's own" : '')}`,
  ];

  // `--check` is the form the own workflow runs, and the only reason it exists is the
  // exit code: it printed the plan and returned 0, so the step that exists to catch
  // drift let through exactly the drift it was written for.
  if (flags.check) {
    if (flags.json) {
      doc({
        ok: false,
        command: 'ci --check',
        root,
        files: [publicPlan(plan)],
        written: false,
        error: `${plan.file} is stale`,
        remedy: `run: ${SCRIPT} --yes`,
      });
    } else {
      const diff = unifiedDiff(plan.file, plan.source?.text ?? null, plan.source?.desired ?? null);
      out([...lines, ...(diff === '' ? [] : [diff]), `apply with: ${SCRIPT} --yes`].join('\n'));
    }
    return EXIT.FAIL;
  }

  const mode = { dryRun: flags.dryRun === true, apply: flags.yes === true && flags.dryRun !== true };
  // Read the before side before anything is written, so preview and apply describe the
  // same change.
  const before = await readBefore(plan.path);
  const after = renderWorkflow({ own: true });
  const diff = flags.diff === true ? renderDiffs([{ path: plan.file, before, after }]) : null;

  const payload = {
    ok: true,
    command: 'ci',
    root,
    files: [publicPlan(plan)],
    written: mode.apply,
    ...(flags.diff === true ? { diff } : {}),
  };
  if (flags.json) doc(payload);
  else {
    out(lines.join('\n'));
    if (diff !== null) out(diff);
  }

  if (!mode.apply) {
    if (!flags.json) err(mode.dryRun ? 'dry-run  nothing written' : `dry-run  nothing written; apply with: ${SCRIPT} --yes`);
    return EXIT.OK;
  }

  const write = change({ path: plan.path, before, after, owner: 'ci', reason: 'the template and this copy now agree' });
  await applyPlan(root, [write], { mode, label: 'ci' });
  err(`wrote    ${plan.file} (${write.action}; ${write.reason})`);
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

export { main, parseArgs };
