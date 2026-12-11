import { spawn } from 'node:child_process';

import { BM25F_FIELDS, V3_BM25F_FIELDS } from '../src/index/bm25f.mjs';
import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { searchFtsBm25FBundle } from '../src/index/store.mjs';
import { git } from '../src/sys/git.mjs';
import { summarizeLatency } from '../packages/bench/src/retrieval-metrics.mjs';

// A history channel only does work when commit messages share words with the files they
// touched and differ from the words a prompt would use. Each cluster therefore has code
// identifiers (A) and the plain-language words a person would write about them (B).
const CODE_WORDS = ['invoice', 'ledger', 'tariff', 'shipment', 'catalog', 'session', 'webhook', 'schedule', 'inventory',
  'payroll', 'refund', 'checkout', 'audit', 'metric', 'cursor', 'tenant', 'locale', 'render', 'upload', 'quota',
  'router', 'worker', 'cache', 'notice', 'mailer', 'secret', 'policy', 'export', 'import', 'merge', 'signal', 'batch'];
const PLAIN_WORDS = ['billing', 'accounting', 'pricing', 'delivery', 'products', 'login', 'callback', 'timing', 'stock',
  'salary', 'reimbursement', 'purchase', 'review', 'telemetry', 'pagination', 'customer', 'language', 'display', 'transfer', 'limit',
  'dispatching', 'background', 'memoize', 'alert', 'email', 'credential', 'permission', 'download', 'ingest', 'combine', 'event', 'grouping'];
const VERBS = ['fix', 'handle', 'tighten', 'repair', 'extend', 'correct'];

function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pascal = (word) => word[0].toUpperCase() + word.slice(1);

export function planHistory({ files, commits, seed = 20260101 }) {
  const next = seeded(seed);
  const pick = (n) => Math.floor(next() * n);
  const clusterCount = Math.max(4, Math.min(CODE_WORDS.length * 2, Math.floor(files / 40)));
  const clusters = Array.from({ length: clusterCount }, (_, index) => {
    const code = [CODE_WORDS[index % CODE_WORDS.length], CODE_WORDS[(index * 5 + 7) % CODE_WORDS.length]];
    const plain = [PLAIN_WORDS[index % PLAIN_WORDS.length], PLAIN_WORDS[(index * 5 + 7) % PLAIN_WORDS.length]];
    const members = Array.from({ length: 6 }, (_, k) => `src/modules/m${String(70 + ((index * 6 + k) * 13) % (files - 70)).padStart(5, '0')}.mjs`);
    return { code, plain, members: [...new Set(members)] };
  });
  const revisions = new Map();
  const plan = [];
  for (let n = 0; n < commits; n += 1) {
    const cluster = clusters[pick(clusters.length)];
    // Fisher-Yates on the seeded generator: a random sort comparator would tie the plan to
    // one engine's sort algorithm.
    const shuffled = cluster.members.slice();
    for (let i = shuffled.length - 1; i > 0; i -= 1) {
      const j = pick(i + 1);
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    const touched = shuffled.slice(0, 2 + pick(3));
    const verb = VERBS[pick(VERBS.length)];
    const message = `${verb}(${cluster.code[0]}): ${cluster.plain[0]} ${cluster.plain[1]} ${pascal(cluster.code[1])} flow`;
    const changes = touched.map((path) => {
      const revision = (revisions.get(path) ?? 0) + 1;
      revisions.set(path, revision);
      return { path, content: `export function ${cluster.code[0]}${pascal(cluster.code[1])}Step${revision}(input) {\n  return input + ${revision};\n}\n` };
    });
    plan.push({ message, changes, cluster });
  }
  return { clusters, plan };
}

export function historyPrompts({ plan }, count = 12) {
  const seen = new Set();
  const prompts = [];
  for (let n = plan.length - 1; n >= 0 && prompts.length < count; n -= 1) {
    const { cluster } = plan[n];
    const key = cluster.plain.join(' ');
    if (seen.has(key)) continue;
    seen.add(key);
    prompts.push(`Something is wrong with ${cluster.plain[0]} and ${cluster.plain[1]}, please fix the behaviour and add tests`);
  }
  return prompts;
}

// One fast-import stream is the only way to replay thousands of commits in seconds; a
// `git commit` per entry costs a process spawn and a maintenance run each.
export async function replayHistory(root, history) {
  const branch = (await git(root, ['symbolic-ref', 'HEAD'])).trim();
  const parent = (await git(root, ['rev-parse', 'HEAD'])).trim();
  const start = 1_700_000_000;
  const parts = [];
  history.plan.forEach(({ message, changes }, n) => {
    const stamp = `${start + n * 3600} +0000`;
    const ident = 'Retrieval Qualification <qualification@example.invalid>';
    parts.push(`commit ${branch}\nmark :${n + 1}\ncommitter ${ident} ${stamp}\ndata ${Buffer.byteLength(message)}\n${message}\n`);
    if (n === 0) parts.push(`from ${parent}\n`);
    for (const { path, content } of changes) parts.push(`M 100644 inline ${path}\ndata ${Buffer.byteLength(content)}\n${content}\n`);
  });
  const child = spawn('git', ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fast-import', '--quiet'], { cwd: root, stdio: ['pipe', 'ignore', 'pipe'] });
  const failure = new Promise((resolve, reject) => {
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`git fast-import failed: ${stderr}`))));
  });
  child.stdin.end(parts.join(''));
  await failure;
  await git(root, ['reset', '-q', '--hard', 'HEAD']);
}

export async function rankOnce(root, prompt, retrieval, extra = {}) {
  const [loaded, bundle] = await Promise.all([
    loadLiveGraph(root, { fielded: true, nativeLexical: true, binding: true, cochange: true }),
    searchFtsBm25FBundle(root, prompt, { fields: retrieval === 'v3' ? V3_BM25F_FIELDS : BM25F_FIELDS }).catch(() => null),
  ]);
  const result = await rankMapV2(root, loaded, prompt, {
    preloadedBundle: loaded.nativeLexical && bundle && !bundle.error ? bundle : null,
    commitIr: true, conceptMap: true, qppFusion: true, sdm: true, hitsWalk: true, retrieval, ...extra,
  });
  return { result, graph: loaded };
}

// Without these three the ranker reads no calibration, ranker or grammar row, which is what
// an index with no learning_state would serve.
const UNLEARNED = { calibration: null, ranker: null, grammarRows: [] };
const HISTORY_CHANNELS = ['commit_ir', 'commit_walk', 'translation', 'code_lsa'];

// A channel that never fired and a channel that was never wired look identical in a latency
// table, so each row carries how many ranked files the channel contributed evidence to.
export async function historyAudit(root, count, history, { samples = 3, prompts = historyPrompts(history) } = {}) {
  const rows = [];
  const dense = (await rankOnce(root, prompts[0], 'v4')).graph.embeddings?.length > 0;
  for (const retrieval of ['v3', 'v4', 'v5']) {
    for (const learned of [true, false]) {
      process.stderr.write(`qualify ${count} files history-${retrieval}-${learned ? 'learned' : 'unlearned'}\n`);
      const timings = [];
      const channels = Object.fromEntries(HISTORY_CHANNELS.map((id) => [id, 0]));
      let promptsWithHistory = 0;
      for (const prompt of prompts) {
        let engaged = false;
        for (let sample = -1; sample < samples; sample += 1) {
          const start = performance.now();
          const { result } = await rankOnce(root, prompt, retrieval, { explain: true, ...(learned ? {} : UNLEARNED), ...(dense ? { embed: true } : {}) });
          if (sample < 0) continue;
          timings.push(performance.now() - start);
          if (sample > 0) continue;
          for (const { channels: perFile } of result.evidence) {
            for (const id of HISTORY_CHANNELS) if (perFile[id]) { channels[id] += 1; engaged = true; }
          }
        }
        if (engaged) promptsWithHistory += 1;
      }
      rows.push({
        count,
        command: `history-${retrieval}-${learned ? 'learned' : 'unlearned'}`,
        engine: 'candidate',
        prompts: prompts.length,
        promptsWithHistoryWork: promptsWithHistory,
        historyChannelFiles: channels,
        baseline: null,
        candidate: summarizeLatency(timings),
      });
    }
  }
  rows.push({
    count, command: 'history-dense', engine: 'candidate', baseline: null,
    candidate: dense ? { note: 'embed:true was passed to every history row above' } : null,
    ...(dense ? {} : { skipped: 'the scale fixture is indexed without --embed, so no vector generation exists to score' }),
  });
  return rows;
}
