// `simt map --recall` scores the ranking `simt map` prints, not a second one.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { ensureGit, simt, tempDir } from './fixture.mjs';
import { formatRecall, measureRecall } from '../src/index/recall.mjs';
import { reindex } from '../src/index/store.mjs';

const TASK = 'resolveToken session provenance boundary';

test('recall scores exactly the files map returns, names the mode and reports an arm that did not run', async () => {
  const root = await tempDir('map-recall-served-');
  await writeFile(join(root, 'helper.mjs'), 'export function resolveToken() { return 1; }\n');
  await writeFile(join(root, 'app.mjs'), "import { resolveToken } from './helper.mjs';\nexport function verify() { return resolveToken(); }\n");
  await writeFile(join(root, 'support.mjs'), '// session provenance boundary renewal\n');
  await writeFile(join(root, 'session.mjs'), 'export const session = 1;\n');
  await writeFile(join(root, 'noise.mjs'), '// tangential kaleidoscope\n');
  await writeFile(join(root, '.gitignore'), '.simt/\nvault/\n');
  await ensureGit(root);
  await reindex(root);

  const vault = join(root, 'vault');
  await mkdir(join(root, '.simt', 'bench', 'tasks'), { recursive: true });
  await mkdir(join(vault, 't'), { recursive: true });
  await writeFile(join(root, '.simt', 'bench', 'tasks', 't.json'), JSON.stringify({ id: 't', prompt: TASK }));

  for (const retrieval of [undefined, 'v1']) {
    const mapped = await simt(
      ['map', '--task', TASK, '--budget', '0', '--json', ...(retrieval ? ['--retrieval', retrieval] : [])],
      { cwd: root },
    );
    assert.equal(mapped.code, 0, mapped.stdout + mapped.stderr);
    const files = JSON.parse(mapped.stdout).files.map(({ path }) => path);
    assert.ok(files.length > 1);
    // With one gold file the reciprocal rank is its position, so this reads the scored
    // ranking back one place at a time.
    for (const [position, path] of files.entries()) {
      await writeFile(join(vault, 't', 'gold.patch'), `diff --git a/${path} b/${path}\n`);
      const measured = await measureRecall(root, { vaultRoot: vault, retrieval });
      assert.equal(measured.mrr, 1 / (position + 1), `${retrieval ?? 'default'}: ${path}`);
      assert.equal(measured.retrieval, retrieval ?? 'v3');
    }
  }

  const unembedded = await measureRecall(root, { vaultRoot: vault, embed: true });
  assert.equal(unembedded.embedDelta, null);
  assert.equal(unembedded.gainClearsBar, false);
  assert.match(unembedded.embedUnavailableReason, /no stored vectors/);
  assert.match(formatRecall(unembedded), /embeddings unmeasured \(no stored vectors/);
  assert.match(formatRecall(unembedded), /ranking {2}retrieval v3/);

  await rm(root, { recursive: true, force: true });
});
