import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { assembleBrief } from '../src/brief/assemble.mjs';
import { reindex } from '../src/index/store.mjs';
import { ensureGit, tempDir } from './fixture.mjs';

test('LF13 role-projection handles Migrate/Switch/Test/Verify/Check prompts on v4 & v5 and ignores conventional-commit/code-first prefixes', async () => {
  const root = await tempDir('lf13-role-proj-');
  const files = {
    'package.json': '{"name":"lf13-role","type":"module","scripts":{"test":"node --test"}}\n',
    '.gitignore': '.simt/\n',
    'src/config/auth.json': '{"provider":"oidc"}\n',
    'src/auth.mjs': 'export function authSession() { return true; }\n',
    'src/recovery.mjs': 'export function recoverSession() { return true; }\n',
    'test/recovery.test.mjs': 'import { recoverSession } from "../src/recovery.mjs";\nexport function testRecover() { return recoverSession(); }\n',
  };
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, body);
  }
  await ensureGit(root);
  await reindex(root, { fielded: true });

  for (const retrieval of ['v4', 'v5']) {
    const brief = await assembleBrief({
      root,
      task: [
        '- Migrate the configuration for auth.',
        '- Test the recovery path.',
        '- fix(auth): test session timeout',
      ].join('\n'),
      retrieval,
      budget: 2048,
      build: false,
      federate: false,
      recordSeen: false,
    });
    assert.equal(brief.composite.subtasks[0].files[0]?.path, 'src/config/auth.json', `${retrieval} Migrate config`);
    assert.equal(brief.composite.subtasks[1].files[0]?.path, 'test/recovery.test.mjs', `${retrieval} Test recovery`);
    assert.equal(brief.composite.subtasks[2].files[0]?.path, 'src/auth.mjs', `${retrieval} conventional commit stays code`);
  }

  // Standalone +anchor-pack on v3 (without role-projection) must not alter role projection vs v3 baseline
  const mixedTask = 'refactor recovery path and update tests';
  const baselineV3 = await assembleBrief({
    root,
    task: mixedTask,
    retrieval: 'v3',
    budget: 2048,
    build: false,
    federate: false,
    recordSeen: false,
  });
  const standaloneAnchorPack = await assembleBrief({
    root,
    task: mixedTask,
    retrieval: 'v3',
    levers: ['anchor-pack'],
    budget: 2048,
    build: false,
    federate: false,
    recordSeen: false,
  });
  assert.deepEqual(
    standaloneAnchorPack.composite.subtasks.map((s) => s.files.map((f) => f.path)),
    baselineV3.composite.subtasks.map((s) => s.files.map((f) => f.path)),
    'standalone +anchor-pack must not alter role projection without role-projection lever',
  );
  // With role-projection enabled (v4 or v5), mixed code+test query protects src/recovery.mjs at rank 0
  const v4Mixed = await assembleBrief({
    root,
    task: mixedTask,
    retrieval: 'v4',
    budget: 2048,
    build: false,
    federate: false,
    recordSeen: false,
  });
  assert.equal(v4Mixed.composite.subtasks[0].files[0]?.path, 'src/recovery.mjs');
});
