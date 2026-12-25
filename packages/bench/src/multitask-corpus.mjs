import { readFile } from 'node:fs/promises';
import { basename, extname } from 'node:path';

import { classifyTask } from '../../../src/brief/kind.mjs';
import { languageExts } from '../../../src/ecosystem/records.mjs';
import { truncateUtf8 } from '../../../src/index/commit-ir.mjs';
import { extract } from '../../../src/index/extract.mjs';
import { git, gitPaths, gitText } from '../../../src/sys/git.mjs';
import { isTestPath } from '../../../src/testing/paths.mjs';
import { tokenizeIdentifiers } from '../../../src/text/identifiers.mjs';
import { STOPWORDS, tokenize } from '../../../src/text/tokens.mjs';
import { cmp } from '../../../src/util/sort.mjs';
import { listCandidates, listUntangledCommits } from './mine.mjs';

export const SUBTASK_COUNTS = Object.freeze([2, 3, 4, 6, 8]);
export const RETRIEVAL_STRATA = Object.freeze(['lexical', 'vocabulary-gap', 'composite', 'impact-governance']);
export const V3_ADVERSARIAL_STRATA = Object.freeze(['zero-overlap-symptom', 'error-literal', 'scale-50k']);
export const ALL_V3_STRATA = Object.freeze([...RETRIEVAL_STRATA, ...V3_ADVERSARIAL_STRATA]);
export const V4_MINED_STRATA = Object.freeze([
  'lexical-legacy-30',
  'lexical-120',
  'lexical-heldout',
  'identifier-masked',
  'verbose-body',
  'real-composite',
]);
/** Rewordings of commit messages (dev:ADR-318). Only a plain-words panel holds it, so it is not a mined v4 stratum. */
export const PLAIN_WORDS_STRATUM = 'plain-words';
export const V4_TASK_MANIFEST_URL = new URL('../data/v4-tasks.json', import.meta.url);
const EXT_TO_LANG = new Map();
for (const [lang, exts] of Object.entries(languageExts())) {
  for (const ext of exts) EXT_TO_LANG.set(ext, lang);
}

const VOCABULARY = [
  ['renewal', 'rotateCredentials', 'People get logged out too early while browsing'],
  ['quota', 'allocateAllowance', 'Customers can submit too many requests at once'],
  ['dedupe', 'assignIdempotencyKey', 'Double-clicking a button creates two orders'],
  ['backoff', 'scheduleRetry', 'The application hammers the server during an outage'],
  ['cursor', 'encodeContinuation', 'The next page repeats the last few results'],
  ['retention', 'pruneHistory', 'Old activity stays visible after the cleanup deadline'],
  ['normalization', 'foldDisplayName', 'The same person appears twice with different accents'],
  ['invalidation', 'evictEntry', 'A changed profile picture keeps showing the old version'],
  ['reconciliation', 'mergeStatements', 'Payments listed by the bank never appear in the ledger'],
  ['coalescing', 'joinPendingRead', 'Opening several tabs causes identical requests'],
  ['heartbeat', 'sendKeepalive', 'Idle connections close while an operator is away'],
  ['backpressure', 'pauseProducer', 'Memory grows without bound when downloads are slow'],
  ['rounding', 'quantizeAmount', 'The total differs from the receipt by a penny'],
  ['handoff', 'transferOwnership', 'A disconnected worker leaves new jobs stuck forever'],
  ['bucketing', 'assignWindow', 'Midnight activity gets counted under the previous date'],
  ['encoding', 'escapeDelimiter', 'A comma in a customer name shifts spreadsheet columns'],
  ['fingerprinting', 'computeDigest', 'Edited downloads are marked identical to the originals'],
  ['partitioning', 'pickShard', 'One machine receives nearly all customers'],
  ['deferred', 'enqueueOutbox', 'Receipts are missing after the purchase finishes'],
  ['compaction', 'mergeSegments', 'The archive gets bigger although records are removed'],
  ['hydration', 'restoreSnapshot', 'An unsaved draft disappears after a reload'],
  ['redaction', 'maskValue', 'Private phone numbers appear in exported reports'],
  ['fairness', 'advanceTurn', 'Small jobs wait indefinitely behind heavy ones'],
  ['unpacking', 'expandBundle', 'Uploaded archives show empty directories'],
  ['fallback', 'selectReplica', 'The screen goes blank when the primary region fails'],
  ['negotiation', 'chooseLocale', 'Visitors see text in a language they cannot read'],
  ['debouncing', 'deferSearch', 'Typing each character sends a new search request'],
  ['collation', 'compareLabels', 'Titles beginning with accented letters sort at the end'],
  ['conversion', 'resolveOffset', 'Meeting reminders are an hour early after the clocks change'],
  ['recovery', 'replayJournal', 'Recent edits vanish after a crash and restart'],
];

const COMPOSITE = [
  ['bugfix', 'Fix the symptom where'],
  ['feature', 'Add diagnostics for the case where'],
  ['refactor', 'Refactor the handling of the case where'],
  ['tests', 'Add regression tests for the case where'],
  ['config', 'Migrate the configuration for the case where'],
  ['docs', 'Document what to do when'],
  ['feature', 'Add a warning for the case where'],
  ['tests', 'Test the recovery path where'],
];

const MIN_CASES = Math.max(...SUBTASK_COUNTS);
const publicFields = new Set(['id', 'stratum', 'prompt', 'requests', 'base', 'sha', 'split']);
const retrievalFacets = new Set(['FILES', 'TESTS', 'DECISIONS', 'SKILLS', 'LESSONS', 'CAUTIONS']);

export function publicRetrievalTask(task) {
  const descriptor = Object.fromEntries([...publicFields].filter((key) => Object.hasOwn(task, key)).map((key) => [key, task[key]]));
  if (Array.isArray(descriptor.requests)) {
    descriptor.requests = descriptor.requests.map(({ command, target }) => ({ command, target }));
  }
  return descriptor;
}

async function lexicalCases(root, candidates, count) {
  const mined = new Map();
  for (const candidate of candidates) {
    if (!candidate.prompt || mined.has(candidate.sha)) continue;
    // A retrieval arm searches the parent tree. Files first introduced by the
    // fix could never be found in that tree, even by an ideal ranker.
    const changed = await gitPaths(root, ['diff', '--no-renames', '--diff-filter=MDT', '--name-only', candidate.base, candidate.sha]);
    const files = changed.filter((path) => !isTestPath(path)).sort(cmp);
    if (files.length > 0) {
      mined.set(candidate.sha, {
        task: {
          id: `lexical-${candidate.sha}`, stratum: 'lexical',
          prompt: candidate.prompt, base: candidate.base,
        },
        label: { files },
      });
    }
    if (mined.size === count) break;
  }
  if (mined.size < count) {
    throw new Error(`lexical corpus needs ${count} history candidates; found ${mined.size}`);
  }
  return [...mined.values()];
}

function fixtureCases(files, count) {
  return VOCABULARY.slice(0, count).map(([name, symbol, symptom], index) => {
    const id = String(index + 1).padStart(3, '0');
    const source = `src/${name}.mjs`;
    const barrel = `src/public/${name}.mjs`;
    const caller = `src/runtime/${name}.mjs`;
    const partner = `src/config/${name}.json`;
    const dispatcher = `src/dispatch/${name}.mjs`;
    const unrelatedTest = `test/${name}-health.test.mjs`;
    const rule = `maintain-${name}`;
    const skill = `operate-${name}`;
    const adr = `ADR-${id}`;
    const test = `test/${name}.test.mjs`;
    const docs = `docs/guides/${name}.md`;
    const lesson = `${id}-${name}`;
    const health = `${symbol}Health`;
    files[source] = `// ${symptom}\nexport function ${symbol}(value) { return value; }\nexport const ${health} = true;\n`;
    files[barrel] = `export { ${symbol} } from '../${name}.mjs';\n`;
    files[caller] = `import { ${symbol} } from '../public/${name}.mjs';\nexport const observed = ${symbol}('ready');\n`;
    files[partner] = '{"enabled":true}\n';
    files[dispatcher] = `import { ${health} } from '../${name}.mjs';\nexport const healthy = ${health};\n`;
    files[test] = `import assert from 'node:assert/strict';\nimport { observed } from '../src/runtime/${name}.mjs';\nassert.equal(observed, 'ready');\n`;
    files[unrelatedTest] = `import assert from 'node:assert/strict';\nimport { healthy } from '../src/dispatch/${name}.mjs';\nassert.equal(healthy, true);\n`;
    files[docs] = `# Operator guide\n\n${symptom}.\n`;
    files[`docs/decisions/${adr}-maintenance.md`] = `---\nsimt-affects: ["${source}"]\n---\n# ${adr} — Maintenance\n\nStatus: accepted\n`;
    files[`rules/${rule}.md`] = `---\nsimt-id: ${rule}\nsimt-scope: ["${source}"]\n---\n# Maintenance\n`;
    files[`docs/lessons/${lesson}.md`] = `---\nsimt-trigger: { paths: ["${source}"] }\n---\n\n# Reproduce the symptom before making changes\n`;
    return { id, source, symbol, symptom, barrel, caller, partner, test, docs, adr, rule, skill, lesson, dispatcher, unrelatedTest };
  });
}

function compositeCase(fixtures, start) {
  const id = fixtures[start].id;
  const size = SUBTASK_COUNTS[start % SUBTASK_COUNTS.length];
  const subtasks = [];
  const clauses = [];
  for (let offset = 0; offset < size; offset += 1) {
    const entry = fixtures[(start + offset) % fixtures.length];
    const [kind, action] = COMPOSITE[offset];
    const file = kind === 'docs' ? entry.docs : kind === 'config' ? entry.partner : kind === 'tests' ? entry.test : entry.source;
    const anchor = offset === 0 && start % 3 === 1 ? ` in ${file}`
      : offset === 0 && start % 3 === 2 ? ` in ${basename(file)}` : '';
    clauses.push(`${action} ${entry.symptom[0].toLowerCase()}${entry.symptom.slice(1)}${anchor}`);
    const facets = { FILES: [file] };
    if (file === entry.source || file === entry.test) facets.TESTS = [entry.test];
    if (file === entry.source) {
      facets.DECISIONS = [entry.adr];
      facets.SKILLS = [entry.skill];
      facets.LESSONS = [entry.lesson];
    }
    subtasks.push({ kind, files: [file], facets });
  }
  const exclude = fixtures[(start + size) % fixtures.length].source;
  const excludes = start % 2 === 0 ? [] : [exclude];
  const prompt = [...clauses.map((clause) => `- ${clause}.`), ...excludes.map((file) => `Do not modify ${file}.`)].join('\n');
  return {
    task: { id: `composite-${id}`, stratum: 'composite', prompt },
    label: { subtasks, excludes },
  };
}

function syntheticCases(count) {
  const files = { 'package.json': '{"name":"retrieval-fixture","type":"module","scripts":{"test":"node --test"}}\n' };
  const fixtures = fixtureCases(files, count);
  files['.simt/skills.graph.json'] = JSON.stringify({
    version: 1,
    capabilities: [{ id: 'maintenance', summary: 'Maintain operational behavior' }],
    skills: fixtures.map(({ source, skill }) => ({
      name: skill, summary: 'Maintain operational behavior', capabilities: ['maintenance'],
      paths: [source], stack: ['node'], bytes: 512,
      sources: [{ repo: 'retrieval-fixture', path: source, role: 'canonical', bytes: 512 }],
    })),
  });
  const cases = fixtures.flatMap((entry, index) => {
    const { id, source, symptom, symbol, barrel, caller, partner, test, adr, rule, skill, dispatcher, unrelatedTest } = entry;
    return [
      { task: { id: `vocabulary-${id}`, stratum: 'vocabulary-gap', prompt: symptom }, label: { files: [source] } },
      compositeCase(fixtures, index),
      {
        task: {
          id: `structural-${id}`, stratum: 'impact-governance',
          prompt: `Trace callers of ${symbol} and explain governance of ${source}.`,
          requests: [{ command: 'impact', target: symbol }, { command: 'why', target: source }],
        },
        label: {
          impact: { dependents: [barrel, caller, test], cochange: [partner], hubOnly: [dispatcher, unrelatedTest] },
          governance: [adr, rule, skill],
        },
      },
    ];
  });
  return { cases, files, cochanges: fixtures.map(({ source, partner }) => [source, partner]) };
}

export async function buildRetrievalCorpus(root, { perStratum = VOCABULARY.length, includeV3 = false } = {}) {
  if (!Number.isInteger(perStratum) || perStratum < MIN_CASES || perStratum > VOCABULARY.length) {
    throw new Error(`perStratum must be an integer from ${MIN_CASES} to ${VOCABULARY.length}`);
  }
  const mined = await listCandidates(root);
  if (!mined.ok) throw new Error(`could not mine retrieval history: ${mined.error}`);
  const { cases, files, cochanges } = syntheticCases(perStratum);
  const lexical = await lexicalCases(root, mined.candidates, perStratum);
  let allCases = [...lexical, ...cases];
  let commits = [];
  if (includeV3) {
    const v3 = buildV3Fixtures(perStratum);
    Object.assign(files, v3.files);
    cochanges.push(...v3.cochanges);
    commits = v3.commits;
    allCases = [...allCases, ...v3.cases];
  }
  const entries = allCases.sort((a, b) => cmp(a.task.id, b.task.id));
  const tasks = entries.map(({ task }) => task);
  const gold = Object.fromEntries(entries.map(({ task, label }) => [task.id, label]));
  const strata = includeV3 ? ALL_V3_STRATA : RETRIEVAL_STRATA;
  const corpus = { tasks, gold, fixture: { files, cochanges, ...(commits.length ? { commits } : {}) } };
  validateRetrievalCorpus(corpus, { perStratum, strata });
  return corpus;
}

const V3_SYMPTOMS = [
  ['stale', 'session', 'cookie', 'persists', 'after', 'forced', 'logout', 'across', 'browser', 'tabs'],
  ['tls', 'handshake', 'renegotiation', 'stalls', 'behind', 'corporate', 'proxy', 'tunnels'],
  ['webhook', 'hmac', 'verification', 'rejects', 'valid', 'clock', 'skew', 'payloads'],
  ['midnight', 'billing', 'cutoff', 'shifts', 'across', 'regional', 'fiscal', 'calendars'],
  ['unicode', 'diacritics', 'break', 'case', 'folding', 'in', 'prefix', 'search'],
  ['idle', 'keepalive', 'socket', 'drops', 'silently', 'through', 'load', 'balancer'],
  ['rfc4180', 'quoted', 'csv', 'cells', 'split', 'on', 'escaped', 'semicolons'],
  ['orphan', 'lease', 'worker', 'leaves', 'background', 'cron', 'jobs', 'wedged'],
  ['avatar', 'cdn', 'etag', 'serves', 'obsolete', 'thumbnail', 'after', 'upload'],
  ['keyset', 'cursor', 'skips', 'boundary', 'records', 'during', 'concurrent', 'writes'],
  ['tarball', 'symlink', 'extraction', 'creates', 'dangling', 'nested', 'paths'],
  ['failover', 'healthcheck', 'flaps', 'between', 'standby', 'zone', 'replicas'],
  ['autocomplete', 'throttle', 'fires', 'redundant', 'network', 'probes', 'on', 'blur'],
  ['autosave', 'localstorage', 'snapshot', 'corrupts', 'after', 'schema', 'upgrade'],
  ['vat', 'rounding', 'ledger', 'drifts', 'by', 'one', 'cent', 'quarterly'],
  ['ssn', 'masking', 'filter', 'exposes', 'nested', 'structured', 'audit', 'logs'],
  ['starved', 'tenant', 'queue', 'blocks', 'interactive', 'short', 'rpcs'],
  ['dst', 'spring', 'transition', 'fires', 'scheduled', 'alarms', 'early'],
  ['wal', 'fsync', 'recovery', 'discards', 'uncommitted', 'ring', 'frames'],
  ['compaction', 'tombstone', 'gc', 'inflates', 'sst', 'segment', 'footprint'],
  ['singleflight', 'coalescer', 'deadlocks', 'on', 'recursive', 'cache', 'misses'],
  ['transactional', 'outbox', 'relay', 'skips', 'poison', 'pill', 'events'],
  ['accept', 'language', 'negotiator', 'ignores', 'weighted', 'qvalue', 'preferences'],
  ['sha256', 'digest', 'stream', 'diverges', 'on', 'chunked', 'trailer', 'bytes'],
  ['consistent', 'hash', 'ring', 'skews', 'hot', 'partition', 'placement'],
  ['exponential', 'jitter', 'backoff', 'thunders', 'on', 'upstream', '503'],
  ['ttl', 'vacuum', 'pruner', 'retains', 'expired', 'audit', 'tombstones'],
  ['ach', 'settlement', 'reconciler', 'omits', 'reversed', 'wire', 'entries'],
  ['token', 'bucket', 'limiter', 'allows', 'burst', 'overflow', 'past', 'quota'],
  ['jwt', 'jwks', 'rotation', 'rejects', 'grace', 'period', 'signatures'],
];

const ERROR_LITERALS = [
  ['E101', 'unexpected frame checksum mismatch during replay'],
  ['E102', 'missing audit signature during token rotation'],
  ['E103', 'rate allowance exhausted before window rollover'],
  ['E104', 'idempotency conflict on closed ledger entry'],
  ['E105', 'backoff deadline exceeded on upstream socket'],
  ['E106', 'continuation cursor corrupted past tail boundary'],
  ['E107', 'retention cutoff predates active snapshot lock'],
  ['E108', 'unicode folding diverged on decomposed mark'],
  ['E109', 'cache eviction missed aliased tenant key'],
  ['E110', 'statement reconciliation unbalanced by rounding penny'],
  ['E111', 'pending read fanout stalled on closed channel'],
  ['E112', 'keepalive probe timed out under idle proxy'],
  ['E113', 'producer pause threshold ignored by stream sink'],
  ['E114', 'quantized invoice total failed parity check'],
  ['E115', 'ownership lease orphaned during worker drain'],
  ['E116', 'window bucket boundary crossed UTC midnight'],
  ['E117', 'delimiter escape broken on quoted cell value'],
  ['E118', 'digest verification skipped zero byte trailer'],
  ['E119', 'shard placement skewed above capacity ceiling'],
  ['E120', 'outbox enqueue aborted before receipt commit'],
  ['E121', 'segment compaction retained tombstoned records'],
  ['E122', 'snapshot hydration rejected stale schema tag'],
  ['E123', 'redaction filter bypassed nested contact phone'],
  ['E124', 'fairness scheduler starved priority queue lane'],
  ['E125', 'bundle unpack rejected trailing directory slash'],
  ['E126', 'replica fallback selected unreachable standby'],
  ['E127', 'locale negotiation dropped primary region tag'],
  ['E128', 'search debounce flushed before timer expiry'],
  ['E129', 'collation compare failed on accented prefix'],
  ['E130', 'timezone conversion skipped spring transition'],
];

function buildV3Fixtures(count) {
  const files = {};
  const cochanges = [];
  const commits = [];
  const cases = [];

  for (let i = 0; i < count; i += 1) {
    const tag = String(i + 1).padStart(2, '0');
    const words = V3_SYMPTOMS[i % V3_SYMPTOMS.length];
    const prose = words.join(' ');

    // 1. zero-overlap-symptom: file/symbol tokens ('impl', 'unit', 'exec') share 0 tokens with prompt words!
    const zFile = `src/impl/unit${tag}.mjs`;
    const zSym = `execUnit${tag}`;
    const zDecoy = `src/impl/decoy${tag}.mjs`;
    files[zFile] = `// ${prose}\nexport function ${zSym}(payload) { return payload ?? null; }\n`;
    files[zDecoy] = `export function helperDecoy${tag}(v) { return v; }\n`;
    files[`docs/decisions/ADR-3${tag}-unit.md`] = `---\nsimt-affects: ["${zFile}"]\n---\n# ADR-3${tag} — ${zSym}\n\nStatus: accepted\n\n${prose} handled in ${zSym}.\n`;
    commits.push([zFile, `fix(core): ${prose} in ${zSym}\n\nEnsures ${zSym} resolves ${prose}.`]);
    commits.push([zFile, `chore(core): harden ${zSym} for ${words.slice(0, 4).join(' ')}`]);
    cases.push({
      task: { id: `zero-overlap-${tag}`, stratum: 'zero-overlap-symptom', prompt: prose },
      label: { files: [zFile] },
    });

    // 2. error-literal: pasted finding code + multi-word error literal inside string_literals
    const [errCode, errMsg] = ERROR_LITERALS[i % ERROR_LITERALS.length];
    const fullLiteral = `SIMT-${errCode}: ${errMsg}`;
    const eFile = `src/handlers/chk${tag}.mjs`;
    const eDecoy = `src/handlers/noise${tag}.mjs`;
    const msgWords = errMsg.split(' ');
    files[eFile] = `export function runCheck${tag}(state) {\n  if (!state) throw new Error('${fullLiteral}');\n  return true;\n}\n`;
    files[eDecoy] = `export function runNoise${tag}() {\n  // ${msgWords[0]} ${'filler '.repeat(12)}${msgWords[msgWords.length - 1]}\n  return false;\n}\n`;
    cases.push({
      task: { id: `error-literal-${tag}`, stratum: 'error-literal', prompt: `${fullLiteral} at runtime` },
      label: { files: [eFile] },
    });

    // 3. scale-50k: 30 evaluation tasks targeting anchor files in a 50k repo
    const sFile = `src/scale/anchor${tag}.mjs`;
    const sSym = `anchorHandler${tag}`;
    files[sFile] = `export function ${sSym}(ctx) { return ctx ? 1 : 0; }\n`;
    cases.push({
      task: { id: `scale50k-${tag}`, stratum: 'scale-50k', prompt: `Fix ${sSym} failure in anchor ${tag}` },
      label: { files: [sFile] },
    });
  }

  return { files, cochanges, commits, cases };
}

export function buildV3RetrievalCorpus({ perStratum = V3_SYMPTOMS.length } = {}) {
  if (!Number.isInteger(perStratum) || perStratum < MIN_CASES || perStratum > V3_SYMPTOMS.length) {
    throw new Error(`perStratum must be an integer from ${MIN_CASES} to ${V3_SYMPTOMS.length}`);
  }
  const { files, cochanges, commits, cases } = buildV3Fixtures(perStratum);
  files['package.json'] = '{"name":"v3-retrieval-fixture","type":"module","scripts":{"test":"node --test"}}\n';
  const entries = cases.sort((a, b) => cmp(a.task.id, b.task.id));
  const tasks = entries.map(({ task }) => task);
  const gold = Object.fromEntries(entries.map(({ task, label }) => [task.id, label]));
  const corpus = { tasks, gold, fixture: { files, cochanges, commits } };
  validateRetrievalCorpus(corpus, { perStratum, strata: V3_ADVERSARIAL_STRATA });
  return corpus;
}

export function scaleFiles50k(count = 50_000) {
  const files = {
    'package.json': '{"name":"scale-50k-fixture","type":"module","scripts":{"test":"node --test"}}\n',
    '.gitignore': '.simt/\n',
    'test/dispatch.test.mjs': 'import { dispatch } from "../src/dispatch.mjs";\nif (dispatch() < 1) throw new Error("dispatch");\n',
    'src/dispatch.mjs': 'import { rate } from "./rate.mjs";\nexport function dispatch() { return rate(); }\n',
    'src/rate.mjs': 'export function rate() { return 1; }\nexport function quota() { return 2; }\n',
    'src/profile.mjs': 'import { quota } from "./rate.mjs";\nexport function profile() { return quota(); }\n',
    'docs/decisions/ADR-001-rate.md': '# ADR-001 — Rate\n\nStatus: accepted\n\nAffects: `src/rate.mjs`\n',
  };
  for (let i = 1; i <= 30; i += 1) {
    const tag = String(i).padStart(2, '0');
    files[`src/scale/anchor${tag}.mjs`] = `export function anchorHandler${tag}(ctx) { return ctx ? ${i} : 0; }\n`;
    files[`test/scale/anchor${tag}.test.mjs`] = `import { anchorHandler${tag} } from '../../src/scale/anchor${tag}.mjs';\nanchorHandler${tag}(true);\n`;
  }
  for (let i = Object.keys(files).length; i < count; i += 1) {
    files[`src/modules/m${String(i).padStart(5, '0')}.mjs`] = `export const moduleValue${i} = ${i};\n`;
  }
  return files;
}

function nonemptyStrings(values) {
  return Array.isArray(values) && values.length > 0
    && values.every((value) => typeof value === 'string' && value.trim() !== '')
    && new Set(values).size === values.length;
}

function validSubtask(subtask) {
  const { kind, files, facets } = subtask ?? {};
  return COMPOSITE.some(([known]) => known === kind) && nonemptyStrings(files)
    && facets && typeof facets === 'object' && Object.entries(facets).length > 0
    && Object.entries(facets).every(([facet, values]) => retrievalFacets.has(facet) && nonemptyStrings(values));
}

function validLabel(stratum, label) {
  switch (stratum) {
    case 'lexical':
    case 'vocabulary-gap':
    case 'zero-overlap-symptom':
    case 'error-literal':
    case 'scale-50k':
      return nonemptyStrings(label.files);
    case 'composite':
      return Array.isArray(label.subtasks) && SUBTASK_COUNTS.includes(label.subtasks.length)
        && label.subtasks.every(validSubtask)
        && (label.excludes?.length === 0 || nonemptyStrings(label.excludes));
    case 'impact-governance':
      return nonemptyStrings(label.impact?.dependents) && nonemptyStrings(label.impact?.cochange)
        && (label.impact?.hubOnly?.length === 0 || nonemptyStrings(label.impact?.hubOnly))
        && nonemptyStrings(label.governance);
  }
}

export function validateRetrievalCorpus({ tasks, gold }, { perStratum = 30, strata = RETRIEVAL_STRATA } = {}) {
  if (!Array.isArray(tasks) || !gold || typeof gold !== 'object' || Array.isArray(gold)) {
    throw new Error('retrieval corpus requires public tasks and a gold record');
  }
  const seen = new Set();
  const counts = new Map(strata.map((stratum) => [stratum, 0]));
  const balance = new Map(SUBTASK_COUNTS.map((count) => [count, 0]));
  for (const task of tasks) {
    const { id, stratum, prompt, requests, base } = task ?? {};
    if (typeof id !== 'string' || !/^[a-z0-9-]+$/.test(id) || seen.has(id)) {
      throw new Error(`invalid or duplicate retrieval task ID: ${id}`);
    }
    if (!counts.has(stratum) || typeof prompt !== 'string' || !prompt.trim()
      || Object.keys(task).some((key) => !publicFields.has(key))) {
      throw new Error(`invalid public retrieval task: ${id}`);
    }
    if (stratum === 'lexical' ? !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base ?? '') : base !== undefined) {
      throw new Error(`invalid retrieval base: ${id}`);
    }
    if (stratum === 'impact-governance') {
      if (requests?.length !== 2 || !['impact', 'why'].every((command, index) =>
        requests[index]?.command === command && typeof requests[index]?.target === 'string'
        && requests[index].target.trim() && Object.keys(requests[index]).length === 2)) {
        throw new Error(`invalid structural retrieval requests: ${id}`);
      }
    } else if (requests !== undefined) {
      throw new Error(`unexpected retrieval requests: ${id}`);
    }
    if (!Object.hasOwn(gold, id) || !gold[id] || !validLabel(stratum, gold[id])) {
      throw new Error(`missing or invalid retrieval gold: ${id}`);
    }
    if (stratum === 'zero-overlap-symptom') {
      const promptTokens = new Set(tokenize(prompt));
      const goldTokens = new Set(tokenize(gold[id].files.join(' ')));
      for (const tok of promptTokens) {
        if (goldTokens.has(tok)) throw new Error(`zero-overlap task ${id} shares token ${tok} with gold`);
      }
    }
    seen.add(id);
    counts.set(stratum, counts.get(stratum) + 1);
    if (stratum === 'composite') {
      const size = gold[id].subtasks.length;
      balance.set(size, balance.get(size) + 1);
    }
  }
  if (Object.keys(gold).length !== seen.size) throw new Error('retrieval gold contains orphan task IDs');
  if ([...counts.values()].some((count) => count < perStratum)) throw new Error('retrieval strata are undersized');
  if (counts.has('composite')) {
    const sizes = [...balance.values()];
    if (Math.min(...sizes) < 1 || Math.max(...sizes) - Math.min(...sizes) > 1) {
      throw new Error('composite subtask counts are unbalanced');
    }
  }
}

export function naiveRetrieval(prompt, paths, { limit = 10 } = {}) {
  const words = new Set(tokenize(prompt).filter((word) => !STOPWORDS.has(word)));
  return paths.map((path) => {
    const name = basename(path, extname(path));
    const score = new Set(tokenize(name).filter((word) => words.has(word))).size;
    return { path, score };
  }).filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || cmp(a.path, b.path))
    .slice(0, limit).map(({ path }) => path);
}

/** Declared symbol names of the gold files whose language the extractor reads. */
export function goldSymbolNames(goldFiles, fileTexts = {}) {
  return goldFiles.flatMap((path) => {
    const lang = EXT_TO_LANG.get(extname(path));
    const text = fileTexts[path];
    return lang && typeof text === 'string' ? extract(path, text, lang).symbols.map(({ name }) => name) : [];
  });
}

/** Collect lowercase path and symbol tokens for gold files at a baseline tree. */
export function collectGoldIdentifierTokens(goldFiles, fileTexts = {}) {
  const tokens = new Set();
  for (const name of [...goldFiles, ...goldSymbolNames(goldFiles, fileTexts)]) {
    for (const tok of tokenize(name)) tokens.add(tok);
    for (const { token } of tokenizeIdentifiers(name)) tokens.add(token);
  }
  return tokens;
}

/**
 * Remove every word from a commit subject that overlaps a gold file's path tokens
 * or symbol names (R02 `identifier-masked`).
 */
export function maskGoldIdentifiers(subject, goldFiles, fileTexts = {}) {
  const goldTokens = collectGoldIdentifierTokens(goldFiles, fileTexts);
  const removed = [];
  const kept = [];
  for (const word of String(subject ?? '').trim().split(/\s+/)) {
    if (!word) continue;
    const low = word.toLowerCase();
    const hits = goldTokens.has(low)
      || tokenize(word).some((tok) => goldTokens.has(tok))
      || tokenizeIdentifiers(word).some(({ token }) => goldTokens.has(token));
    if (hits) removed.push(word);
    else kept.push(word);
  }
  const prompt = kept
    .join(' ')
    .replace(/^([a-z]+)\(\s*\)\s*:/i, '$1:')
    .replace(/\s+/g, ' ')
    .trim();
  return { prompt, goldTokens, removed, tokenCount: tokenize(prompt).length };
}

function subsystemOf(path) {
  const parts = String(path ?? '').split('/').filter(Boolean);
  if (parts.length <= 1) return parts[0] ?? 'root';
  return `${parts[0]}/${parts[1]}`;
}

/**
 * The kind of one mined commit subject.
 *
 * The branch words keep the labels this corpus has always carried: `tests` and `config`
 * are bench strata, not brief kinds, so the mapper answers them before it asks the
 * classifier. `chore` used to be folded into `config`; it has its own label now, because
 * a mined history that cannot name a chore cannot advise on one.
 *
 * Everything else goes through `classifyTask`, the one table the brief and the advice
 * engine read. A subject that says "investigate", "check the logs", "run the release
 * script" or "write the plan" gets the same answer here that a live prompt gets, so the
 * gold label of a mined task and the neighborhood advice joins cannot drift apart.
 */
export function kindFromSubject(subject) {
  const head = String(subject ?? '').trim().toLowerCase();
  if (/^tests?\b/.test(head)) return 'tests';
  if (/^docs?\b/.test(head)) return 'docs';
  if (/^refactor\b/.test(head)) return 'refactor';
  if (/^(fix|bug)\b/.test(head)) return 'bugfix';
  if (/^(build|ci|config)\b/.test(head)) return 'config';
  if (/^chore\b/.test(head)) return 'chore';
  return classifyTask(head).kind;
}

export async function buildRealCompositeTasks(root, commits, { count = 40 } = {}) {
  const tasks = [];
  const gold = {};
  const eligible = commits.filter((c) => c.files.length >= 1 && c.files.length <= 4 && c.subject.trim().length >= 12);
  let cursor = 0;
  for (let i = 0; i < count && cursor + 1 < eligible.length; i += 1) {
    const targetSize = 2 + (i % 3); // 2, 3, or 4 disjoint subtasks
    const picked = [];
    const usedSubsystems = new Set();
    const usedFiles = new Set();
    let scan = cursor;
    while (picked.length < targetSize && scan < eligible.length) {
      const cand = eligible[scan];
      scan += 1;
      const subs = new Set(cand.files.map(subsystemOf));
      if ([...subs].some((s) => usedSubsystems.has(s))) continue;
      if (cand.files.some((f) => usedFiles.has(f))) continue;
      picked.push(cand);
      for (const s of subs) usedSubsystems.add(s);
      for (const f of cand.files) usedFiles.add(f);
    }
    cursor += 1;
    if (picked.length < 2) continue;
    // Commits arrive newest first and the prompt quotes their subjects, so only the oldest one's
    // parent keeps every quoted answer out of the indexed history.
    const base = picked.at(-1).base;
    const allPresent = await Promise.all(
      [...usedFiles].map((file) =>
        git(root, ['cat-file', '-e', `${base}:${file}`], { allowFailure: true }).then((out) => out !== null).catch(() => false),
      ),
    );
    if (allPresent.some((ok) => !ok)) continue;
    const id = `real-composite-${String(tasks.length + 1).padStart(3, '0')}`;
    const clauses = picked.map((c) => `- ${c.subject.replace(/\.+$/, '')}.`);
    tasks.push({ id, stratum: 'real-composite', prompt: clauses.join('\n'), base, sha: picked[0].sha, split: 'heldout' });
    gold[id] = {
      subtasks: picked.map((c) => ({ kind: kindFromSubject(c.subject), files: [...c.files], facets: { FILES: [...c.files] } })),
      excludes: [],
    };
  }
  return { tasks, gold };
}

export async function readGoldTextsAtBase(root, base, files) {
  const texts = {};
  await Promise.all(files.map(async (file) => {
    if (!EXT_TO_LANG.has(extname(file))) return;
    const text = await gitText(root, ['show', `${base}:${file}`], { allowFailure: true });
    if (typeof text === 'string') texts[file] = text;
  }));
  return texts;
}

/** The `lexical-heldout`, `identifier-masked` and `verbose-body` tasks of mined commits. */
export async function mineCommitStrata(root, commits, { maskedCount = Infinity, verboseCount = Infinity } = {}) {
  const tasks = [];
  const gold = {};
  let maskedAdded = 0;
  let verboseAdded = 0;
  for (const commit of commits) {
    const heldId = `heldout-${commit.sha}`;
    tasks.push({ id: heldId, stratum: 'lexical-heldout', prompt: commit.subject, base: commit.base, sha: commit.sha, split: 'heldout' });
    gold[heldId] = { files: [...commit.files] };

    if (maskedAdded < maskedCount) {
      const fileTexts = await readGoldTextsAtBase(root, commit.base, commit.files);
      const masked = maskGoldIdentifiers(commit.subject, commit.files, fileTexts);
      if (masked.tokenCount >= 2) {
        const maskId = `masked-${commit.sha}`;
        tasks.push({ id: maskId, stratum: 'identifier-masked', prompt: masked.prompt, base: commit.base, sha: commit.sha, split: 'heldout' });
        gold[maskId] = { files: [...commit.files] };
        maskedAdded += 1;
      }
    }

    if (verboseAdded < verboseCount && commit.body.trim().length >= 30) {
      const prompt = truncateUtf8(commit.body.trim(), 512).trim();
      if (tokenize(prompt).length >= 6) {
        const verbId = `verbose-${commit.sha}`;
        tasks.push({ id: verbId, stratum: 'verbose-body', prompt, base: commit.base, sha: commit.sha, split: 'heldout' });
        gold[verbId] = { files: [...commit.files] };
        verboseAdded += 1;
      }
    }
  }
  return { tasks, gold };
}

/**
 * Mine R02 held-out, identifier-masked, verbose-body, and real-composite strata
 * from any local git checkout (`--corpus-repo`), plus optional legacy/failure snapshots.
 */
export async function mineV4Corpus(root, {
  ref = 'HEAD',
  heldoutCount = 210,
  trainWindow = 180,
  maskedCount = 150,
  verboseCount = 150,
  compositeCount = 40,
  legacyRef = null,
  failureRef = null,
} = {}) {
  const mined = await listUntangledCommits(root, { ref, limit: heldoutCount + trainWindow, firstParent: true });
  if (!mined.ok) throw new Error(`could not mine v4 history from ${root}: ${mined.error}`);
  const commits = mined.commits;
  if (commits.length < heldoutCount + 10) {
    throw new Error(`v4 corpus needs at least ${heldoutCount + 10} untangled first-parent commits; found ${commits.length}`);
  }
  const heldout = commits.slice(0, heldoutCount);
  const trainingCutSha = commits[heldoutCount]?.sha ?? commits[commits.length - 1].base;
  const tasks = [];
  const gold = {};

  if (legacyRef) {
    const legacyRes = await listCandidates(root, { ref: legacyRef });
    if (!legacyRes.ok) throw new Error(`legacyRef ${legacyRef} mine failed: ${legacyRes.error}`);
    for (const entry of await lexicalCases(root, legacyRes.candidates, 30)) {
      const id = `legacy30-${entry.task.id.slice('lexical-'.length)}`;
      tasks.push({ id, stratum: 'lexical-legacy-30', prompt: entry.task.prompt, base: entry.task.base, sha: entry.task.id.slice('lexical-'.length), split: 'legacy' });
      gold[id] = entry.label;
    }
  }
  if (failureRef) {
    const failRes = await listCandidates(root, { ref: failureRef });
    if (!failRes.ok) throw new Error(`failureRef ${failureRef} mine failed: ${failRes.error}`);
    for (const entry of await lexicalCases(root, failRes.candidates, 120)) {
      const id = `sample120-${entry.task.id.slice('lexical-'.length)}`;
      tasks.push({ id, stratum: 'lexical-120', prompt: entry.task.prompt, base: entry.task.base, sha: entry.task.id.slice('lexical-'.length), split: 'legacy' });
      gold[id] = entry.label;
    }
  }

  const commitStrata = await mineCommitStrata(root, heldout, { maskedCount, verboseCount });
  tasks.push(...commitStrata.tasks);
  Object.assign(gold, commitStrata.gold);

  const composite = await buildRealCompositeTasks(root, heldout, { count: compositeCount });
  tasks.push(...composite.tasks);
  Object.assign(gold, composite.gold);

  return assembleV4Manifest(root, {
    ref, trainingCutSha, tasks, gold, requireLegacy: Boolean(legacyRef && failureRef),
  });
}

export async function assembleV4Manifest(root, { ref, trainingCutSha, tasks, gold, requireLegacy = false }) {
  const baseline = await gitText(root, ['rev-parse', ref]);
  const manifest = {
    schemaVersion: 1,
    baseline,
    trainingCutSha,
    tasks: [...tasks].sort((a, b) => cmp(a.stratum, b.stratum) || cmp(a.id, b.id)),
    gold,
  };
  validateV4Corpus(manifest, { requireLegacy });
  return manifest;
}

export function validateV4Corpus(corpus, { requireLegacy = false } = {}) {
  const { tasks, gold, trainingCutSha } = corpus ?? {};
  if (!Array.isArray(tasks) || !gold || typeof gold !== 'object' || Array.isArray(gold)) {
    throw new Error('v4 corpus requires tasks array and gold object');
  }
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(trainingCutSha ?? '')) {
    throw new Error('v4 corpus requires trainingCutSha');
  }
  // A plain-words panel is sized by its own power figure (dev:ADR-318), not by the v4 minimums.
  const plainPanel = tasks.some((task) => task.stratum === PLAIN_WORDS_STRATUM);
  const strata = plainPanel ? [...V4_MINED_STRATA, PLAIN_WORDS_STRATUM] : V4_MINED_STRATA;
  const counts = new Map(strata.map((s) => [s, 0]));
  const seen = new Set();
  for (const task of tasks) {
    if (!counts.has(task.stratum) || seen.has(task.id) || typeof task.prompt !== 'string' || !task.prompt.trim()) {
      throw new Error(`invalid v4 task: ${task?.id}`);
    }
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(task.base ?? '')) {
      throw new Error(`invalid v4 base for ${task.id}`);
    }
    const label = gold[task.id];
    if (!label) throw new Error(`missing v4 gold for ${task.id}`);
    if (task.stratum === 'real-composite') {
      if (!Array.isArray(label.subtasks) || label.subtasks.length < 2 || label.subtasks.length > 4) {
        throw new Error(`invalid real-composite subtasks for ${task.id}`);
      }
    } else if (!nonemptyStrings(label.files)) {
      throw new Error(`invalid v4 gold files for ${task.id}`);
    }
    if (task.stratum === 'identifier-masked' && tokenize(task.prompt).length < 2) {
      throw new Error(`identifier-masked task ${task.id} has < 2 tokens`);
    }
    seen.add(task.id);
    counts.set(task.stratum, counts.get(task.stratum) + 1);
  }
  if (plainPanel) return Object.fromEntries(counts);
  if (counts.get('lexical-heldout') < 200) throw new Error(`lexical-heldout undersized: ${counts.get('lexical-heldout')}`);
  if (counts.get('identifier-masked') < 50) throw new Error(`identifier-masked undersized: ${counts.get('identifier-masked')}`);
  if (counts.get('verbose-body') < 50) throw new Error(`verbose-body undersized: ${counts.get('verbose-body')}`);
  if (counts.get('real-composite') < 20) throw new Error(`real-composite undersized: ${counts.get('real-composite')}`);
  if (requireLegacy) {
    if (counts.get('lexical-legacy-30') !== 30) throw new Error(`lexical-legacy-30 expected 30, got ${counts.get('lexical-legacy-30')}`);
    if (counts.get('lexical-120') !== 120) throw new Error(`lexical-120 expected 120, got ${counts.get('lexical-120')}`);
  }
  return Object.fromEntries(counts);
}

export async function loadV4Corpus({ corpusRepo = null, strata = null, manifestUrl = null } = {}) {
  let corpus;
  if (corpusRepo && !manifestUrl) {
    corpus = await mineV4Corpus(corpusRepo, { includeLegacy: false });
  } else {
    const raw = JSON.parse(await readFile(manifestUrl ?? V4_TASK_MANIFEST_URL, 'utf8'));
    if (Array.isArray(raw.tasks) && !raw.gold) {
      const gold = {};
      const tasks = raw.tasks.map(({ gold: rowGold, ...task }) => {
        gold[task.id] = rowGold;
        return task;
      });
      corpus = { ...raw, tasks, gold };
    } else {
      corpus = raw;
    }
  }
  validateV4Corpus(corpus, { requireLegacy: !corpusRepo });
  if (corpusRepo && manifestUrl) {
    if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(corpus.baseline ?? '')) {
      throw new Error('frozen retrieval corpus requires a baseline commit');
    }
    await gitText(corpusRepo, ['cat-file', '-e', `${corpus.baseline}^{commit}`]);
  }
  if (!strata?.length) return corpus;
  const allow = new Set(strata);
  const tasks = corpus.tasks.filter((t) => allow.has(t.stratum));
  const gold = Object.fromEntries(tasks.map((t) => [t.id, corpus.gold[t.id]]));
  return { ...corpus, tasks, gold };
}

/**
 * Compose the internal suite a qualification run evaluates: the frozen panel plus the
 * non-lexical tasks the baseline builds. The builder's `lexical` stratum is dropped because
 * `lexical-120` and `lexical-legacy-30` already replace it, which is what makes the effective
 * denominator 876 (696 frozen + 180 generated) rather than 906. The returned manifest carries
 * the baseline that built the generated rows, because those rows move with whichever checkout
 * is indexed; archiving only the frozen 696 would describe a run that never happened.
 * `validateV4Corpus` cannot check the union: the generated rows carry the builder's stratum
 * names (`composite`, `vocabulary-gap`, ...), which are not V4_MINED_STRATA. The composition
 * therefore proves uniqueness and gold coverage here instead, and the archive stays a record
 * of what ran rather than a manifest `loadV4Corpus` can read back.
 */
export function composeInternalCorpus({ frozen, generated, baseline }) {
  const added = generated.tasks.filter(({ stratum }) => stratum !== 'lexical');
  const tasks = [...frozen.tasks, ...added];
  const ids = new Set();
  for (const { id } of tasks) {
    if (ids.has(id)) throw new Error(`internal panel repeats task ${id}`);
    ids.add(id);
  }
  const gold = {
    ...frozen.gold,
    ...Object.fromEntries(added.map(({ id }) => [id, generated.gold[id]])),
  };
  if (Object.keys(gold).length !== tasks.length) throw new Error('internal panel has an orphan gold row');
  return { corpus: { tasks, gold, fixture: generated.fixture }, manifest: { ...frozen, baseline, tasks, gold } };
}

export function formatV4Manifest(manifest) {
  const lines = [
    '{',
    `  "schemaVersion": ${JSON.stringify(manifest.schemaVersion)},`,
    `  "baseline": ${JSON.stringify(manifest.baseline)},`,
    `  "trainingCutSha": ${JSON.stringify(manifest.trainingCutSha)},`,
    '  "tasks": [',
    ...manifest.tasks.map((task, idx) => `    ${JSON.stringify({ ...task, gold: manifest.gold[task.id] })}${idx + 1 < manifest.tasks.length ? ',' : ''}`),
    '  ]',
    '}',
  ];
  return `${lines.join('\n')}\n`;
}
