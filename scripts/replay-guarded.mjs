#!/usr/bin/env node
// Replay a guarded challenger over finished qualification runs (plan 0027). `mine` writes a pinned
// panel for `qualify-retrieval.mjs --corpus-manifest`; `verdict` reads the receipts of the runs and
// prints the report as JSON. Neither ranks anything.
//
// A run's source is its repository, which gives the commit order and the correct files, or, when
// the repository is not to hand, a JSON file of `{ sha, files }` rows, oldest first.

import { readFile, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import { receiptCommits, replayGuarded } from '../packages/bench/src/guarded-replay.mjs';
import { listUntangledCommits } from '../packages/bench/src/mine.mjs';
import { formatV4Manifest, mineV4Corpus } from '../packages/bench/src/multitask-corpus.mjs';
import { gitText } from '../src/sys/git.mjs';
import { readReceipt } from './qualify-receipt.mjs';

const USAGE = `usage: node scripts/replay-guarded.mjs mine --repo <path> --ref <commit> --commits <n> --out <file>
       node scripts/replay-guarded.mjs verdict --run <name>=<repo-or-order-file>=<receipt.json.gz>... --challenger <arm>... --shipped <arm>...`;

const { values, positionals: [command] } = parseArgs({
  allowPositionals: true,
  options: {
    repo: { type: 'string' },
    ref: { type: 'string' },
    commits: { type: 'string' },
    out: { type: 'string' },
    run: { type: 'string', multiple: true, default: [] },
    challenger: { type: 'string', multiple: true, default: [] },
    shipped: { type: 'string', multiple: true, default: [] },
  },
});

async function history(source, receipt) {
  if ((await stat(source)).isFile()) return JSON.parse(await readFile(source, 'utf8'));
  const shas = [...new Set(Object.values(receipt.tasks).flatMap(({ sha }) => sha ?? []))];
  // The receipt names no ref, and its commits may have left the first-parent line of HEAD since.
  const tip = await gitText(source, ['rev-list', '--topo-order', '--first-parent', '--max-count=1', ...shas]);
  const mined = await listUntangledCommits(source, { ref: tip, limit: Infinity, firstParent: true });
  if (!mined.ok) throw new Error(`could not read the history of ${source}: ${mined.error}`);
  return mined.commits.reverse();
}

async function loadRun(spec) {
  const [name, ...rest] = spec.split('=');
  const path = rest.pop();
  if (!name || !path || !rest.length) throw new Error(`--run is <name>=<repo-or-order-file>=<receipt>, not ${spec}`);
  const receipt = await readReceipt(resolve(path));
  return { name, commits: receiptCommits(receipt, await history(resolve(rest.join('=')), receipt)) };
}

const complete = {
  mine: values.repo && values.ref && Number(values.commits) > 0 && values.out,
  verdict: values.run.length && values.challenger.length && values.shipped.length,
};
if (!complete[command]) {
  process.stderr.write(`${USAGE}\n`);
  process.exit(2);
}

if (command === 'mine') {
  const manifest = await mineV4Corpus(resolve(values.repo), {
    ref: values.ref, heldoutCount: Number(values.commits), maskedCount: Infinity, verboseCount: Infinity,
  });
  await writeFile(values.out, formatV4Manifest(manifest));
  process.stderr.write(`wrote ${manifest.tasks.length} tasks to ${values.out}\n`);
} else {
  const runs = [];
  for (const spec of values.run) runs.push(await loadRun(spec));
  if (new Set(runs.map(({ name }) => name)).size !== runs.length) throw new Error('two runs share a name');
  const report = replayGuarded(runs, { challengers: values.challenger, shipped: values.shipped });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
