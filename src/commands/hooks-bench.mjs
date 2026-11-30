// Gate timing profiler (`simt hooks timing` / `hooks bench`) (GH17).
//
// `gateTimingReport()` is strictly read-only: it aggregates `.simt/local/ledger.jsonl`
// and `.simt/local/events.jsonl` to report p50/p95/max latencies, skip hit rates,
// parallel vs sequential estimates, and actionable optimization suggestions.
// Passing `--run` on the CLI adds a live benchmark of declared `preCommit` gates.

import { resolve } from 'node:path';

import { repoContext } from '../context.mjs';
import { runGates } from '../hooks/dispatcher.mjs';
import { getGate } from '../hooks/gates.mjs';
import { defaultConcurrency } from '../hooks/profiles.mjs';
import { readLedgerTail } from '../ledger/index.mjs';
import { CLI } from '../name.mjs';
import { EXIT, emit, emitJson, fail, isJson } from '../output/index.mjs';
import { readEvents } from '../state/events.mjs';
import { watchStatusFacts } from '../watch/status.mjs';

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]);
}

function estimateParallel(preCommit, byGate, concurrency, commands) {
  let sequentialMs = 0;
  let phase01Ms = 0;
  const phase2Durations = [];
  for (const name of preCommit) {
    const stat = byGate.get(name);
    const ms = stat ? stat.p50Ms : 0;
    sequentialMs += ms;
    const gate = getGate(name, commands);
    if (!gate || gate.builtin || gate.kind === 'staged') {
      phase01Ms += ms;
    } else {
      phase2Durations.push(ms);
    }
  }
  phase2Durations.sort((a, b) => b - a);
  const workers = Math.max(1, concurrency);
  const bins = new Array(Math.min(workers, Math.max(1, phase2Durations.length))).fill(0);
  for (const d of phase2Durations) {
    let minIdx = 0;
    for (let i = 1; i < bins.length; i += 1) {
      if (bins[i] < bins[minIdx]) minIdx = i;
    }
    bins[minIdx] += d;
  }
  const parallelMs = phase01Ms + (bins.length > 0 ? Math.max(...bins) : 0);
  const speedup = parallelMs > 0 && sequentialMs > 0 ? Number((sequentialMs / parallelMs).toFixed(2)) : 1;
  return { sequentialMs, parallelMs, concurrency: workers, estimatedSpeedup: speedup };
}

function buildSuggestions({ manifest, gates, watch, totalRuns }) {
  const suggestions = [];
  const filters = manifest?.gates?.filters ?? {};
  const commands = manifest?.gates?.commands ?? {};

  for (const row of gates) {
    const gate = getGate(row.gate, commands);
    const hasFilter = Boolean(filters[row.gate] || gate?.paths || gate?.extensions);
    if (!hasFilter && row.runs >= 3 && ['lint', 'typecheck', 'format', 'test'].includes(row.gate)) {
      suggestions.push({
        id: `filter-${row.gate}`,
        gate: row.gate,
        message: `${row.gate} ran ${row.runs} time(s) with no path/extension filter; add gates.filters.${row.gate} to skip unrelated edits`,
      });
    }
  }

  if (manifest?.gates?.preCommitCache === false) {
    suggestions.push({
      id: 'enable-precommit-cache',
      message: 'gates.preCommitCache is false; remove or set true to reuse passing staged-tree runs (ADR-281)',
    });
  }

  const preCommit = Array.isArray(manifest?.gates?.preCommit) ? manifest.gates.preCommit : [];
  if (manifest?.gates?.concurrency === 1 && preCommit.length >= 3) {
    suggestions.push({
      id: 'increase-concurrency',
      message: 'gates.concurrency is 1; omit or raise it to run non-mutating Phase 2 gates in parallel',
    });
  }

  if (!watch.running && totalRuns >= 3) {
    suggestions.push({
      id: 'start-watch',
      message: `background watcher is stopped; run \`${CLI} watch --daemon\` to pre-warm ledger skips and enable the local agent-hook socket`,
    });
  }

  if (manifest?.agentHooks?.socket === false) {
    suggestions.push({
      id: 'enable-socket',
      message: 'agentHooks.socket is false; set true to allow sub-5ms socket evaluation when watch is active',
    });
  }
  return suggestions;
}

/**
 * Pure read-only gate timing analysis shared by CLI, MCP (`gate_timing`), and Studio.
 */
export async function gateTimingReport(root, { tailEntries = 1000, tailBytes = 512 * 1024 } = {}) {
  const resolvedRoot = resolve(root);
  const [{ manifest }, ledger, evRes, watch] = await Promise.all([
    repoContext(resolvedRoot).manifest(),
    readLedgerTail(resolvedRoot, { entries: tailEntries, bytes: tailBytes }).catch(() => ({ entries: [] })),
    readEvents(resolvedRoot, { limit: 500 }).catch(() => ({ events: [] })),
    watchStatusFacts(resolvedRoot),
  ]);

  const grouped = new Map();
  let watchPrewarms = 0;
  for (const entry of ledger.entries ?? []) {
    const name = typeof entry?.gate === 'string' && entry.gate ? entry.gate : null;
    if (!name) continue;
    const ms = Number.isFinite(entry.ms) ? entry.ms : (Number.isFinite(entry.wallMs) ? entry.wallMs : null);
    if (!grouped.has(name)) {
      grouped.set(name, { samples: [], passes: 0, failures: 0, watchPrewarms: 0 });
    }
    const bucket = grouped.get(name);
    if (ms !== null) bucket.samples.push(ms);
    if (entry.exit === 0) bucket.passes += 1;
    else bucket.failures += 1;
    if (entry.phase === 'watch') {
      bucket.watchPrewarms += 1;
      watchPrewarms += 1;
    }
  }

  let skippedEvents = 0;
  for (const ev of evRes.events ?? []) {
    if (ev?.kind === 'gate.skipped') skippedEvents += 1;
  }

  const gates = [];
  const byGate = new Map();
  for (const [gate, bucket] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sorted = [...bucket.samples].sort((a, b) => a - b);
    const totalMs = Math.round(sorted.reduce((sum, n) => sum + n, 0));
    const runs = bucket.passes + bucket.failures;
    const row = {
      gate,
      runs,
      passes: bucket.passes,
      failures: bucket.failures,
      watchPrewarms: bucket.watchPrewarms,
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      maxMs: sorted.length > 0 ? Math.round(sorted[sorted.length - 1]) : 0,
      avgMs: sorted.length > 0 ? Math.round(totalMs / sorted.length) : 0,
      totalMs,
    };
    gates.push(row);
    byGate.set(gate, row);
  }

  const totalRuns = gates.reduce((sum, g) => sum + g.runs, 0);
  const preCommit = Array.isArray(manifest?.gates?.preCommit) ? manifest.gates.preCommit : [];
  const concurrency = Number.isInteger(manifest?.gates?.concurrency) && manifest.gates.concurrency > 0
    ? manifest.gates.concurrency
    : defaultConcurrency();
  const parallelEstimate = estimateParallel(preCommit, byGate, concurrency, manifest?.gates?.commands);
  const skipDenominator = totalRuns + skippedEvents;
  const skipHitRate = skipDenominator > 0 ? Number(((skippedEvents + watchPrewarms) / skipDenominator).toFixed(2)) : 0;

  return {
    ok: true,
    root: resolvedRoot,
    totalRuns,
    gates,
    skipStats: {
      preCommitCacheEnabled: manifest?.gates?.preCommitCache !== false,
      watchPrewarms,
      skippedEvents,
      skipHitRate: Math.min(1, skipHitRate),
    },
    parallelEstimate,
    watch: {
      running: watch.running,
      socket: watch.socket,
    },
    suggestions: buildSuggestions({ manifest, gates, watch, totalRuns }),
  };
}

export async function hooksTimingCommand(root, flags, ctx = repoContext(root)) {
  const { manifest, error } = await ctx.manifest();
  if (error) return fail(error, EXIT.CONFIG);

  const report = await gateTimingReport(root);
  let benchmark = null;
  if (flags.run === true) {
    const started = Date.now();
    const res = await runGates('pre-commit', { root, manifest: manifest ?? {}, failFast: false });
    benchmark = {
      event: 'pre-commit',
      wallMs: Date.now() - started,
      failed: res.failed,
      gates: res.gates.map((g) => ({ name: g.name, status: g.status, ms: g.ms ?? null })),
    };
  }

  const payload = { ...report, command: 'hooks timing', ...(benchmark ? { benchmark } : {}) };
  if (isJson(flags)) {
    emitJson(payload);
    return EXIT.OK;
  }

  const lines = [`timing   ${root} (${payload.totalRuns} recorded run(s))`];
  for (const g of payload.gates) {
    lines.push(`  ${g.gate.padEnd(16)} runs=${g.runs} p50=${g.p50Ms}ms p95=${g.p95Ms}ms max=${g.maxMs}ms`);
  }
  lines.push(
    `parallel seq=${payload.parallelEstimate.sequentialMs}ms est=${payload.parallelEstimate.parallelMs}ms speedup=${payload.parallelEstimate.estimatedSpeedup}x (workers=${payload.parallelEstimate.concurrency})`,
    `cache    preCommitCache=${payload.skipStats.preCommitCacheEnabled ? 'on' : 'off'} prewarms=${payload.skipStats.watchPrewarms} skipped=${payload.skipStats.skippedEvents}`,
  );
  if (benchmark) {
    lines.push(`bench    pre-commit wall=${benchmark.wallMs}ms failed=${benchmark.failed}`);
  }
  if (payload.suggestions.length > 0) {
    lines.push('', 'suggestions:');
    for (const s of payload.suggestions) lines.push(`  ${s.message}`);
  }
  emit(lines.join('\n'));
  return EXIT.OK;
}
