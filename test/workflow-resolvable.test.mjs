// Whether the checked-in gate workflow can start, judged from the repository alone.
//
// `workflowResolvable` stayed silent when a `simt` was on this machine's PATH, so a node
// repository that pinned nothing was green on a developer's laptop and UNRESOLVABLE in CI,
// which has no such PATH. The verdict is now a function of the repository, so it cannot
// differ between the two. Kept apart from `ci.test.mjs`, which is at the file-length ceiling.

import assert from 'node:assert/strict';
import test from 'node:test';
import { chmod, mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { renderWorkflow, WORKFLOW_FILE, WORKFLOWS_DIR } from '../src/ci/workflow.mjs';
import { LOCAL_BIN } from '../src/distribute/release.mjs';
import { CLI, PACKAGE_NAME } from '../src/name.mjs';
import { checkTargets } from '../src/projection/project.mjs';
import { cmd, keepTemp } from './fixture.mjs';

async function workflowRepo({ pkg, workflow, binary = false }) {
  const root = await mkdtemp(join(tmpdir(), 'simt-ci-'));
  keepTemp(root);
  await mkdir(join(root, WORKFLOWS_DIR), { recursive: true });
  await writeFile(join(root, WORKFLOW_FILE), workflow);
  if (pkg !== null) await writeFile(join(root, 'package.json'), JSON.stringify(pkg));
  if (binary) {
    await mkdir(join(root, LOCAL_BIN, '..'), { recursive: true });
    await writeFile(join(root, LOCAL_BIN), '#!/bin/sh\n');
  }
  return root;
}

/** The unresolvable finding for `root`, read twice: with a `simt` on PATH and without one. */
async function unresolvableBothWays(root) {
  const fakeBin = await mkdtemp(join(tmpdir(), 'simt-path-'));
  keepTemp(fakeBin);
  await writeFile(join(fakeBin, CLI), '#!/bin/sh\nexit 0\n');
  await chmod(join(fakeBin, CLI), 0o755);
  const original = process.env.PATH;
  const read = async () =>
    (await checkTargets(root)).find((finding) => finding.status === 'unresolvable') ?? null;
  try {
    process.env.PATH = '/usr/bin:/bin';
    const without = await read();
    process.env.PATH = `${fakeBin}:/usr/bin:/bin`;
    const withSimt = await read();
    return { without, withSimt };
  } finally {
    process.env.PATH = original;
  }
}

test('CL10: a node repository that pins nothing is unresolvable whether or not simt is on PATH', async () => {
  const root = await workflowRepo({ pkg: { name: 'fx', private: true }, workflow: renderWorkflow({ own: false, npm: true }) });
  const { without, withSimt } = await unresolvableBothWays(root);
  assert.ok(without, 'the finding exists with nothing on PATH');
  assert.deepEqual(withSimt, without, 'and it is the same finding with a simt on PATH');
  assert.doesNotMatch(without.detail, /PATH/, 'the verdict names what the repository lacks, not this machine');
  assert.match(without.remedy, new RegExp(`${PACKAGE_NAME}`));
  assert.match(without.remedy, /add -D|i -D|install/);
});

test('CL10: a pinned dependency or a committed binary resolves it, on any PATH', async () => {
  const pinned = await workflowRepo({
    pkg: { name: 'fx', devDependencies: { [PACKAGE_NAME]: '1.0.0' } },
    workflow: renderWorkflow({ own: false, npm: true }),
  });
  assert.deepEqual(await unresolvableBothWays(pinned), { without: null, withSimt: null });

  const committed = await workflowRepo({
    pkg: { name: 'fx' },
    workflow: renderWorkflow({ own: false, npm: true }),
    binary: true,
  });
  assert.deepEqual(await unresolvableBothWays(committed), { without: null, withSimt: null });
});

test('CL10: a repository with no package.json resolves by the install step its own workflow declares', async () => {
  // The binary channel pins nothing in the repository: CI downloads the release binary into
  // LOCAL_BIN, and the workflow this tool writes says so. Dropping the PATH test without
  // reading that step turned every such repository red the moment it left a machine that had
  // simt installed globally - one `init` away from a gate that could not pass.
  const root = await workflowRepo({ pkg: null, workflow: renderWorkflow({ own: false, npm: false }) });
  assert.deepEqual(await unresolvableBothWays(root), { without: null, withSimt: null });
});

test('CL10: no package.json and a workflow that installs nothing is unresolvable, with a command and a path', async () => {
  const root = await workflowRepo({ pkg: null, workflow: 'name: ours\non: push\n' });
  const { without, withSimt } = await unresolvableBothWays(root);
  assert.ok(without);
  assert.deepEqual(withSimt, without);
  assert.match(without.remedy, /curl -fsSL/, 'the remedy is a command');
  assert.ok(without.remedy.includes(LOCAL_BIN), 'and it names the path the binary lands at');
  assert.match(without.remedy, cmd('then: {cli} check'));
  assert.doesNotMatch(without.remedy, /simt init/, 'init does not install it, so it is not the next step');
});
