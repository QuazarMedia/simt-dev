import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { loadLiveGraph } from '../src/index/live.mjs';
import { rankMapV2 } from '../src/index/map-v2.mjs';
import { ensureGit, git, simt as simtCli, tempDir } from './fixture.mjs';

const SNAPSHOT_URL = new URL('./fixtures/retrieval-v3/freeze.json', import.meta.url);
const V3_OPTIONS = Object.freeze({
  explain: true,
  commitIr: true,
  conceptMap: true,
  qppFusion: true,
  sdm: true,
  hitsWalk: true,
});

function buildFixtureFiles() {
  const longLines = [
    ...Array.from({ length: 205 }, (_, i) => `// window scheduler padding line ${i}`),
    'export function rotateSessionWindow(session, nowMs) {',
    '  const ttl = Number(session?.ttlMs ?? 30_000);',
    '  return { ...session, expiresAt: nowMs + ttl };',
    '}',
    'export function pruneExpiredWindows(entries, nowMs) {',
    '  return entries.filter((entry) => entry.expiresAt > nowMs);',
    '}',
  ].join('\n') + '\n';

  const files = {
    'package.json': JSON.stringify({
      name: 'v3-freeze-consumer',
      type: 'module',
      scripts: { test: 'node --test' },
    }, null, 2) + '\n',
    '.gitignore': '.simt/\n',
    'README.md': '# Freeze Consumer\n\nDeterministic service for session, billing, cache, and queue workers.\n',
    'src/auth/session.mjs': [
      '// Prevent premature logout while browsing across tabs.',
      'import { issueToken, verifyToken } from "./token.mjs";',
      'export function refreshActiveSession(session, secret) {',
      '  if (!verifyToken(session.token, secret)) {',
      '    throw new Error("SIMT-E401: session token expired before refresh");',
      '  }',
      '  return { ...session, token: issueToken(session.userId, secret) };',
      '}',
      'export function revokeSession(store, sessionId) {',
      '  return store.delete(sessionId);',
      '}',
    ].join('\n') + '\n',
    'src/auth/token.mjs': [
      '// Sign and verify short-lived bearer credentials.',
      'export function issueToken(userId, secret) {',
      '  return `${userId}:${secret.length}`;',
      '}',
      'export function verifyToken(token, secret) {',
      '  return typeof token === "string" && token.endsWith(`:${secret.length}`);',
      '}',
    ].join('\n') + '\n',
    'src/auth/index.mjs': 'export { refreshActiveSession, revokeSession } from "./session.mjs";\nexport { issueToken, verifyToken } from "./token.mjs";\n',
    'src/billing/invoice.mjs': [
      '// Reconcile statement lines and compute tax rounding.',
      'import { appendLedgerEntry } from "./ledger.mjs";',
      'export function computeInvoiceTotal(items, taxRate = 0.1) {',
      '  if (!Array.isArray(items) || items.length === 0) {',
      '    throw new Error("SIMT-E402: invoice line items empty during settlement");',
      '  }',
      '  const subtotal = items.reduce((sum, item) => sum + item.cents, 0);',
      '  const tax = Math.round(subtotal * taxRate);',
      '  return appendLedgerEntry({ subtotal, tax, total: subtotal + tax });',
      '}',
    ].join('\n') + '\n',
    'src/billing/ledger.mjs': [
      '// Immutable double-entry ledger storage.',
      'export function appendLedgerEntry(entry) {',
      '  if (entry.total < 0) throw new Error("SIMT-E403: negative ledger balance rejected");',
      '  return { ...entry, recorded: true };',
      '}',
    ].join('\n') + '\n',
    'src/billing/index.mjs': 'export { computeInvoiceTotal } from "./invoice.mjs";\nexport { appendLedgerEntry } from "./ledger.mjs";\n',
    'src/cache/store.mjs': [
      '// Bounded in-memory cache with eviction hook.',
      'import { pickEvictionCandidate } from "./evict.mjs";',
      'export function putCacheEntry(map, key, value, limit = 64) {',
      '  if (map.size >= limit) {',
      '    const victim = pickEvictionCandidate(map);',
      '    if (victim !== null) map.delete(victim);',
      '  }',
      '  map.set(key, value);',
      '  return map.size;',
      '}',
    ].join('\n') + '\n',
    'src/cache/evict.mjs': [
      '// Select oldest entry when capacity is reached.',
      'export function pickEvictionCandidate(map) {',
      '  if (!map || map.size === 0) throw new Error("SIMT-E404: cache eviction candidate missing");',
      '  return map.keys().next().value ?? null;',
      '}',
    ].join('\n') + '\n',
    'src/queue/worker.mjs': [
      '// Background job execution with bounded retry scheduling.',
      'import { nextBackoffMs } from "./retry.mjs";',
      'export function dispatchJob(job, attempt = 0) {',
      '  if (!job?.id) throw new Error("SIMT-E405: job descriptor missing identifier");',
      '  return { id: job.id, delayMs: nextBackoffMs(attempt) };',
      '}',
    ].join('\n') + '\n',
    'src/queue/retry.mjs': [
      '// Exponential jitter backoff for upstream 503 responses.',
      'export function nextBackoffMs(attempt) {',
      '  return Math.min(30_000, 100 * (2 ** attempt));',
      '}',
    ].join('\n') + '\n',
    'src/api/routes.mjs': [
      'import { refreshActiveSession } from "../auth/index.mjs";',
      'import { computeInvoiceTotal } from "../billing/index.mjs";',
      'import { dispatchJob } from "../queue/worker.mjs";',
      'export function handleRequest(req) {',
      '  return { session: refreshActiveSession(req.session, "sec"), invoice: computeInvoiceTotal(req.items), job: dispatchJob(req.job) };',
      '}',
    ].join('\n') + '\n',
    'src/large.mjs': longLines,
    'src/impl/unit01.mjs': 'export function execUnit01(payload) { return payload ?? null; }\n',
    'src/impl/unit02.mjs': 'export function execUnit02(items) { return Array.isArray(items) ? items.length : 0; }\n',
    'src/config/auth.json': '{\n  "sessionTtlMs": 30000,\n  "rotateOnRefresh": true\n}\n',
    'src/config/billing.json': '{\n  "taxRate": 0.1,\n  "currency": "USD"\n}\n',
    'test/auth.test.mjs': [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { refreshActiveSession } from "../src/auth/session.mjs";',
      'test("refreshActiveSession", () => {',
      '  const res = refreshActiveSession({ userId: "u1", token: "u1:3" }, "sec");',
      '  assert.equal(res.userId, "u1");',
      '});',
    ].join('\n') + '\n',
    'test/billing.test.mjs': [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { computeInvoiceTotal } from "../src/billing/invoice.mjs";',
      'test("computeInvoiceTotal", () => {',
      '  assert.equal(computeInvoiceTotal([{ cents: 100 }]).total, 110);',
      '});',
    ].join('\n') + '\n',
    'test/cache.test.mjs': [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { putCacheEntry } from "../src/cache/store.mjs";',
      'test("putCacheEntry", () => {',
      '  assert.equal(putCacheEntry(new Map(), "k", 1), 1);',
      '});',
    ].join('\n') + '\n',
    'test/queue.test.mjs': [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { dispatchJob } from "../src/queue/worker.mjs";',
      'test("dispatchJob", () => {',
      '  assert.equal(dispatchJob({ id: "j1" }).delayMs, 100);',
      '});',
    ].join('\n') + '\n',
    'docs/guides/auth.md': '# Authentication Guide\n\nRotate session cookies before expiry across active tabs.\n',
    'docs/guides/billing.md': '# Billing Guide\n\nReconcile rounding pennies at quarterly settlement.\n',
    'docs/guides/cache.md': '# Cache Guide\n\nEvict stale entries when capacity reaches the limit.\n',
    'docs/decisions/ADR-001-session.md': '---\nsimt-affects: ["src/auth/session.mjs", "src/auth/token.mjs"]\n---\n# ADR-001 — Session rotation\n\nStatus: accepted\n\nPrevent premature logout across browser tabs.\n',
    'docs/decisions/ADR-002-billing.md': '---\nsimt-affects: ["src/billing/invoice.mjs", "src/billing/ledger.mjs"]\n---\n# ADR-002 — Penny rounding\n\nStatus: accepted\n\nEnsure statement reconciliation balances to the cent.\n',
    'rules/auth-policy.md': '---\nsimt-id: auth-policy\nsimt-scope: ["src/auth/**"]\n---\n# Auth Policy\n\nRotate bearer credentials on refresh.\n',
    'docs/lessons/0001-session.md': '---\nsimt-trigger: { paths: ["src/auth/session.mjs"] }\n---\n# Reproduce expired token refresh before editing\n',
    '.simt/skills.graph.json': JSON.stringify({
      version: 1,
      capabilities: [{ id: 'ops', summary: 'Operate core services' }],
      skills: [
        {
          name: 'session-ops',
          summary: 'Session cookie rotation and token validation',
          capabilities: ['ops'],
          paths: ['src/auth/session.mjs'],
          stack: ['node'],
          bytes: 512,
          sources: [{ repo: 'v3-freeze-consumer', path: 'SKILL.md', role: 'canonical', bytes: 512 }],
        },
        {
          name: 'billing-ops',
          summary: 'Invoice settlement and ledger reconciliation',
          capabilities: ['ops'],
          paths: ['src/billing/invoice.mjs'],
          stack: ['node'],
          bytes: 512,
          sources: [{ repo: 'v3-freeze-consumer', path: 'SKILL.md', role: 'canonical', bytes: 512 }],
        },
      ],
    }, null, 2) + '\n',
  };

  const commits = [
    {
      message: 'fix(auth): keep stale session cookie alive during forced tab reload',
      edits: {
        'src/auth/session.mjs': (text) => text + '// revision 1: tab reload guard\n',
        'src/config/auth.json': () => '{\n  "sessionTtlMs": 30000,\n  "rotateOnRefresh": true,\n  "rev": 1\n}\n',
      },
    },
    {
      message: 'fix(auth): tighten bearer token suffix check on refresh',
      edits: {
        'src/auth/session.mjs': (text) => text + '// revision 2: refresh check\n',
        'src/config/auth.json': () => '{\n  "sessionTtlMs": 45000,\n  "rotateOnRefresh": true,\n  "rev": 2\n}\n',
      },
    },
    {
      message: 'fix(billing): avoid quarterly settlement penny drift in invoice total',
      edits: {
        'src/billing/invoice.mjs': (text) => text + '// revision 1: penny rounding\n',
        'src/config/billing.json': () => '{\n  "taxRate": 0.1,\n  "currency": "USD",\n  "rev": 1\n}\n',
      },
    },
    {
      message: 'feat(billing): enforce non-negative double-entry ledger postings',
      edits: {
        'src/billing/ledger.mjs': (text) => text + '// revision 1: non-negative check\n',
        'src/config/billing.json': () => '{\n  "taxRate": 0.1,\n  "currency": "USD",\n  "rev": 2\n}\n',
      },
    },
    {
      message: 'fix(cache): evict stale avatar thumbnail key after upload',
      edits: {
        'src/cache/evict.mjs': (text) => text + '// revision 1: thumbnail key eviction\n',
        'src/cache/store.mjs': (text) => text + '// revision 1: capacity evict\n',
      },
    },
    {
      message: 'fix(queue): damp thundering herd upstream 503 retries',
      edits: {
        'src/queue/retry.mjs': (text) => text + '// revision 1: 503 backoff\n',
        'src/queue/worker.mjs': (text) => text + '// revision 1: dispatch delay\n',
      },
    },
    {
      message: 'chore(impl): prevent blank primary fallback when replica stalls',
      edits: {
        'src/impl/unit01.mjs': (text) => text + '// handles primary replica stall\n',
      },
    },
    {
      message: 'chore(impl): preserve quoted csv cells across escaped semicolons',
      edits: {
        'src/impl/unit02.mjs': (text) => text + '// handles csv cell delimiters\n',
      },
    },
  ];

  return { files, commits };
}

// 40-query panel spanning every retrieval stratum.
const PANEL = [
  // Lexical / commit-subject (8)
  { id: 'lex-01', stratum: 'lexical', query: 'fix(auth): keep stale session cookie alive during forced tab reload' },
  { id: 'lex-02', stratum: 'lexical', query: 'fix(billing): avoid quarterly settlement penny drift in invoice total' },
  { id: 'lex-03', stratum: 'lexical', query: 'fix(cache): evict stale avatar thumbnail key after upload' },
  { id: 'lex-04', stratum: 'lexical', query: 'fix(queue): damp thundering herd upstream 503 retries' },
  { id: 'lex-05', stratum: 'lexical', query: 'tighten bearer token suffix check on refresh' },
  { id: 'lex-06', stratum: 'lexical', query: 'enforce non-negative double-entry ledger postings' },
  { id: 'lex-07', stratum: 'lexical', query: 'update request routing across auth billing and queue' },
  { id: 'lex-08', stratum: 'lexical', query: 'prune expired scheduler windows after timeout' },

  // Vocabulary-gap (6)
  { id: 'vgap-01', stratum: 'vocabulary-gap', query: 'people get logged out too early while browsing' },
  { id: 'vgap-02', stratum: 'vocabulary-gap', query: 'receipt total differs from bank statement by one cent' },
  { id: 'vgap-03', stratum: 'vocabulary-gap', query: 'old profile entries stay in memory past capacity limit' },
  { id: 'vgap-04', stratum: 'vocabulary-gap', query: 'worker hammers upstream service during transient outage' },
  { id: 'vgap-05', stratum: 'vocabulary-gap', query: 'short-lived credentials fail signature verification' },
  { id: 'vgap-06', stratum: 'vocabulary-gap', query: 'sliding time slots retain stale expired entries' },

  // Zero-overlap-symptom (5)
  { id: 'zov-01', stratum: 'zero-overlap-symptom', query: 'prevent blank primary fallback when replica stalls' },
  { id: 'zov-02', stratum: 'zero-overlap-symptom', query: 'preserve quoted csv cells across escaped semicolons' },
  { id: 'zov-03', stratum: 'zero-overlap-symptom', query: 'stale avatar thumbnail key after upload' },
  { id: 'zov-04', stratum: 'zero-overlap-symptom', query: 'thundering herd upstream 503' },
  { id: 'zov-05', stratum: 'zero-overlap-symptom', query: 'forced tab reload keeps stale cookie' },

  // Error-literal (5)
  { id: 'err-01', stratum: 'error-literal', query: 'SIMT-E401: session token expired before refresh at runtime' },
  { id: 'err-02', stratum: 'error-literal', query: 'SIMT-E402: invoice line items empty during settlement' },
  { id: 'err-03', stratum: 'error-literal', query: 'SIMT-E403: negative ledger balance rejected' },
  { id: 'err-04', stratum: 'error-literal', query: 'SIMT-E404: cache eviction candidate missing' },
  { id: 'err-05', stratum: 'error-literal', query: 'SIMT-E405: job descriptor missing identifier' },

  // Entity / exact anchor / SDM / scope-spans (5)
  { id: 'ent-01', stratum: 'entity', query: 'refreshActiveSession' },
  { id: 'ent-02', stratum: 'entity', query: 'computeInvoiceTotal' },
  { id: 'ent-03', stratum: 'entity', query: 'src/billing/invoice.mjs#computeInvoiceTotal' },
  { id: 'ent-04', stratum: 'entity', query: 'Fix rotateSessionWindow in src/large.mjs' },
  { id: 'ent-05', stratum: 'entity', query: '"appendLedgerEntry"' },

  // Docs and governance (4)
  { id: 'doc-01', stratum: 'docs-governance', query: 'document authentication guide for rotating session cookies' },
  { id: 'doc-02', stratum: 'docs-governance', query: 'document quarterly settlement penny rounding in billing guide' },
  { id: 'doc-03', stratum: 'docs-governance', query: 'explain ADR-001 session rotation policy' },
  { id: 'doc-04', stratum: 'docs-governance', query: 'document cache eviction guide' },

  // Composite (7)
  { id: 'comp-01', stratum: 'composite', query: 'Fix refreshActiveSession in src/auth/session.mjs, and add unit tests for auth sessions.' },
  { id: 'comp-02', stratum: 'composite', query: 'Update computeInvoiceTotal in src/billing/invoice.mjs, update billing config settings, and document penny rounding in the billing guide.' },
  { id: 'comp-03', stratum: 'composite', query: 'Fix rotateSessionWindow in src/large.mjs, and add tests for dispatchJob in src/queue/worker.mjs.' },
  { id: 'comp-04', stratum: 'composite', query: 'Harden cache eviction in src/cache/evict.mjs, update auth config settings, add cache tests, and document cache eviction in docs. Do not modify src/auth/session.mjs.' },
  { id: 'comp-05', stratum: 'composite', query: 'Fix bearer token verification, reconcile ledger postings, and tune retry backoff.' },
  { id: 'comp-06', stratum: 'composite', query: 'Fix SIMT-E401 session token expired error, and add regression tests for billing settlement.' },
  { id: 'comp-07', stratum: 'composite', query: 'Prevent blank primary fallback when replica stalls, and preserve quoted csv cells across escaped semicolons.' },
];

async function stageFreezeRepo() {
  const root = await realpath(await tempDir('retrieval-v3-freeze-'));
  const { files, commits } = buildFixtureFiles();
  const current = { ...files };
  for (const [rel, text] of Object.entries(current)) {
    const abs = join(root, rel);
    await mkdir(dirname(abs), { recursive: true });
    await writeFile(abs, text, 'utf8');
  }
  const baseTime = Date.UTC(2026, 0, 1, 0, 0, 0) / 1000;
  const commitEnv = (step) => {
    const stamp = `${baseTime + step * 60} +0000`;
    return { GIT_AUTHOR_DATE: stamp, GIT_COMMITTER_DATE: stamp };
  };
  await git(['init', '-q'], { cwd: root });
  await git(['add', '-A'], { cwd: root });
  await git(['commit', '-qm', 'chore: initial freeze fixture'], { cwd: root, env: commitEnv(0) });

  for (let i = 0; i < commits.length; i += 1) {
    const { message, edits } = commits[i];
    for (const [rel, transform] of Object.entries(edits)) {
      const next = transform(current[rel]);
      current[rel] = next;
      await writeFile(join(root, rel), next, 'utf8');
    }
    await git(['add', '-A'], { cwd: root });
    await git(['commit', '-qm', message], { cwd: root, env: commitEnv(i + 1) });
  }

  const indexed = await simtCli(['index', '--json'], { cwd: root, env: { SIMT_DEV_WORKSPACE: 'off' } });
  assert.equal(indexed.code, 0, indexed.stderr || indexed.stdout);
  return root;
}

function normalizePacket(packet, root) {
  const replaceRoot = (value) => {
    if (typeof value === 'string') return value.replaceAll(root, '<ROOT>');
    if (Array.isArray(value)) return value.map(replaceRoot);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceRoot(v)]));
    }
    return value;
  };
  return replaceRoot(packet);
}

function diffMovedPaths(expectedEntries, actualEntries) {
  const lines = [];
  const expById = new Map(expectedEntries.map((entry) => [entry.id, entry]));
  for (const actual of actualEntries) {
    const exp = expById.get(actual.id);
    if (!exp) {
      lines.push(`+ extra query ${actual.id}`);
      continue;
    }
    const expRank = exp.map.ranked.map(({ path }) => path);
    const actRank = actual.map.ranked.map(({ path }) => path);
    if (JSON.stringify(expRank) !== JSON.stringify(actRank)) {
      const moved = [];
      const maxLen = Math.max(expRank.length, actRank.length);
      for (let i = 0; i < maxLen; i += 1) {
        if (expRank[i] !== actRank[i]) {
          moved.push(`rank ${i + 1}: ${expRank[i] ?? '—'} -> ${actRank[i] ?? '—'}`);
        }
      }
      lines.push(`[${actual.id}] ranking moved: ${moved.join(', ')}`);
    } else if (JSON.stringify(exp.map) !== JSON.stringify(actual.map)) {
      lines.push(`[${actual.id}] map score/qpp/feedback changed`);
    }
    if (JSON.stringify(exp.explain) !== JSON.stringify(actual.explain)) {
      lines.push(`[${actual.id}] explain channel table changed`);
    }
    if (JSON.stringify(exp.brief) !== JSON.stringify(actual.brief)) {
      const expFiles = exp.brief.sections?.FILES ?? [];
      const actFiles = actual.brief.sections?.FILES ?? [];
      lines.push(`[${actual.id}] brief packet changed (FILES: ${JSON.stringify(expFiles)} -> ${JSON.stringify(actFiles)})`);
    }
  }
  return lines;
}

async function capturePanel(root) {
  const graph = await loadLiveGraph(root, {
    fielded: true,
    nativeLexical: true,
    binding: true,
    cochange: true,
    commitIr: true,
    conceptMap: true,
    hits: true,
  });
  const env = { SIMT_DEV_WORKSPACE: 'off', LC_ALL: 'C' };
  const entries = [];
  for (const item of PANEL) {
    const mapResult = await rankMapV2(root, graph, item.query, V3_OPTIONS);
    const briefCli = await simtCli(['brief', item.query, '--retrieval', 'v3', '--json'], { cwd: root, env });
    assert.equal(briefCli.code, 0, `${item.id}: ${briefCli.stderr || briefCli.stdout}`);
    const brief = normalizePacket(JSON.parse(briefCli.stdout), root);
    entries.push({
      id: item.id,
      stratum: item.stratum,
      query: item.query,
      map: {
        matched: mapResult.matched,
        feedback: mapResult.feedback,
        qpp: mapResult.qpp ?? null,
        ranked: mapResult.ranked,
      },
      explain: mapResult.evidence,
      brief,
    });
  }
  return { schemaVersion: 1, retrieval: 'v3', queryCount: PANEL.length, entries };
}

function formatSnapshot(snapshot) {
  const head = `{\n  "schemaVersion": ${JSON.stringify(snapshot.schemaVersion)},\n  "retrieval": ${JSON.stringify(snapshot.retrieval)},\n  "queryCount": ${JSON.stringify(snapshot.queryCount)},\n  "entries": [\n`;
  const rows = snapshot.entries.map((entry) => `    ${JSON.stringify(entry)}`).join(',\n');
  return `${head}${rows}\n  ]\n}\n`;
}

test('retrieval v3 freeze: 40-query panel rankings, explain tables and brief packets are byte-frozen', async () => {
  assert.equal(PANEL.length, 40, 'freeze panel must cover 40 queries');
  const root = await stageFreezeRepo();
  const actual = await capturePanel(root);
  if (process.env.UPDATE_V3_FREEZE === '1') {
    await mkdir(dirname(SNAPSHOT_URL.pathname), { recursive: true });
    await writeFile(SNAPSHOT_URL, formatSnapshot(actual), 'utf8');
  }
  const expected = JSON.parse(await readFile(SNAPSHOT_URL, 'utf8'));
  const actualJson = JSON.stringify(actual, null, 2);
  const expectedJson = JSON.stringify(expected, null, 2);
  if (actualJson !== expectedJson) {
    const moved = diffMovedPaths(expected.entries, actual.entries);
    assert.fail(`v3 freeze mismatch (${moved.length} diffs):\n${moved.join('\n')}`);
  }
});
