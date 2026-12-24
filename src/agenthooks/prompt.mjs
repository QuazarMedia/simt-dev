// The prompt-submit surface: the packet delivered where the agent will read it.
//
// This module must stay off the tool-call path, and the code's shape is what keeps it
// there: `src/agenthooks/entry.mjs` reaches it through a dynamic `import()` that only a
// prompt event takes. The pre-tool hook is a latency promise — it answers before every
// shell command an agent runs — so it imports the policy table, the decision and the
// renderer and nothing that walks the repository, and `test/agenthooks.test.mjs` asserts
// exactly that set. A delivery, by contrast, is the one thing here that must read the
// repository, so it lives behind a door the pre-tool path never opens.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assembleBrief } from '../brief/assemble.mjs';
import { buildPacket, DEFAULT_BRIEF_BYTES, PROMPT_CAP_BYTES } from '../brief/packet.mjs';
import { retrievalMode } from '../index/retrieval-mode.mjs';
import { readManifest } from '../projection/manifest.mjs';
import { note } from '../output/index.mjs';
import { repoRoot } from '../repo-root.mjs';
import { CLI } from '../name.mjs';
import { localRel } from '../state.mjs';
import { readCheckState } from '../status.mjs';
import { deliveryJson, factsFrom, promptText } from './render.mjs';

const PROMPT_SESSIONS_FILE = localRel('prompt-sessions.json');
const INDEX_LOCK_FILE = localRel('index-refresh.lock');
const DIAGNOSTICS_FILE = localRel('diagnostics.json');
const BIN_PATH = fileURLToPath(new URL('../../bin/simt.mjs', import.meta.url));
const MAX_SESSIONS = 32;
const MAX_SESSION_IDS = 256;
const INDEX_REFRESH_COOLDOWN_MS = 60_000;
// The harness kills the hook after 10 seconds, and the rest of the packet needs most of them.
const EMBED_TIMEOUT_MS = 3000;

const TRIVIAL_PHRASES = new Set([
  'yes', 'yeah', 'yep', 'yup', 'ok', 'okay', 'sure', 'k',
  'thanks', 'thank you', 'thx', 'ty',
  'lgtm', 'looks good', 'sounds good', 'good', 'great', 'nice',
  'go ahead', 'proceed', 'continue', 'do it', 'commit', 'push', 'ship it',
  'done', 'no', 'nope', 'cancel', 'stop', 'please', 'hi', 'hello', 'hey',
]);

/**
 * Identify short conversational confirmations carrying no paths or identifiers.
 */
export function isTrivialPrompt(text) {
  const norm = String(text ?? '').trim().replace(/\s+/g, ' ');
  if (norm.length === 0) return true;
  if (norm.length > 20) return false;
  if (/[\\/.:_`$=\-]/.test(norm)) return false;
  if (/[a-z][A-Z]/.test(norm)) return false;
  const stripped = norm.toLowerCase().replace(/[.!?]+$/, '').trim();
  if (TRIVIAL_PHRASES.has(stripped)) return true;
  const words = stripped.split(' ').filter(Boolean);
  return words.length <= 2 && norm.length <= 12 && !/\d/.test(norm) && !/[A-Z]{2,}/.test(norm);
}

/**
 * Whether this repository asked for a delivered packet, and its delivery controls.
 */
export async function promptOptIn(root) {
  const { manifest, exists, error } = await readManifest(root);
  if (!exists || error) {
    return { optedIn: false, postEdit: false, bytes: DEFAULT_BRIEF_BYTES, why: `${exists ? error : 'no manifest'}` };
  }
  const postEdit = Boolean(manifest?.agentHooks?.postEdit && typeof manifest.agentHooks.postEdit === 'object');
  if (manifest?.brief === undefined || manifest?.brief === null) {
    return { optedIn: false, postEdit, bytes: DEFAULT_BRIEF_BYTES, why: 'no `brief` key in the manifest' };
  }
  const declared = manifest.brief?.bytes;
  const asked = Number.isFinite(declared) && declared > 0 ? declared : PROMPT_CAP_BYTES;
  const ahPrompt = manifest.agentHooks?.prompt ?? {};
  return {
    optedIn: true,
    postEdit,
    bytes: Math.min(Math.max(1, Math.floor(asked)), PROMPT_CAP_BYTES),
    retrieval: retrievalMode(manifest.brief.retrieval) ?? 'v3',
    seen: manifest.brief.session === true || manifest.brief.seen === true,
    skipTrivial: ahPrompt.skipTrivial !== false,
    sessionDedup: ahPrompt.sessionDedup !== false,
    includeGateStatus: ahPrompt.includeGateStatus !== false,
    backgroundIndex: ahPrompt.backgroundIndex === true,
  };
}

async function readJsonOrNull(path) {
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

async function writeAtomicJson(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(value)}\n`, 'utf8');
  await rename(tmp, path);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function maybeSpawnBackgroundIndex(root) {
  const lockPath = join(root, INDEX_LOCK_FILE);
  const existing = await readJsonOrNull(lockPath);
  if (existing && Number.isFinite(existing.startedAt)) {
    const fresh = Date.now() - existing.startedAt < INDEX_REFRESH_COOLDOWN_MS;
    if (fresh && (existing.pid === null || isPidAlive(existing.pid))) {
      return false;
    }
  }
  await writeAtomicJson(lockPath, { pid: null, startedAt: Date.now() });
  const child = spawn(process.execPath, [BIN_PATH, 'index', '--root', root], {
    cwd: root,
    detached: true,
    stdio: 'ignore',
  });
  await writeAtomicJson(lockPath, { pid: child.pid ?? null, startedAt: Date.now() }).catch(() => {});
  child.unref();
  return true;
}

async function gateStatusHeader(root) {
  const [{ record: checkCache, stale }, watcher] = await Promise.all([
    readCheckState(root),
    readJsonOrNull(join(root, DIAGNOSTICS_FILE)),
  ]);
  const parts = [];
  if (Array.isArray(watcher?.failingGates) && watcher.failingGates.length > 0) {
    parts.push(`${watcher.failingGates.slice(0, 4).join(', ')} failing`);
  }
  if (checkCache && Number.isInteger(checkCache.blocking) && checkCache.blocking > 0) {
    parts.push(`${checkCache.blocking} blocking check finding(s)${stale ? ' as of an earlier commit' : ''}`);
  }
  if (parts.length === 0) return null;
  return `GATE STATUS: ${parts.join('; ')} — run \`${CLI} check\``;
}

function taskDigest(task) {
  return `TASK:${createHash('sha256').update(String(task)).digest('hex').slice(0, 12)}`;
}

async function readSessionState(root) {
  const path = join(root, PROMPT_SESSIONS_FILE);
  const raw = await readJsonOrNull(path);
  if (raw && raw.v === 1 && raw.sessions && typeof raw.sessions === 'object') {
    return { path, state: raw };
  }
  return { path, state: { v: 1, sessions: {} } };
}

async function saveSessionIds(path, state, sessionId, newIds) {
  const prev = Array.isArray(state.sessions[sessionId]?.seenIds) ? state.sessions[sessionId].seenIds : [];
  const merged = [...new Set([...prev, ...newIds])].slice(-MAX_SESSION_IDS);
  state.sessions[sessionId] = { updatedAt: Date.now(), seenIds: merged };
  const entries = Object.entries(state.sessions)
    .sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0))
    .slice(0, MAX_SESSIONS);
  state.sessions = Object.fromEntries(entries);
  await writeAtomicJson(path, state);
}

/**
 * The context one prompt-submit call should deliver, or the reason it delivers nothing.
 */
export async function deliverPrompt(row, payload, { root: flagRoot } = {}) {
  const task = promptText(row, payload);
  if (task === null) return { skipped: 'the payload carries no prompt this harness documents' };

  const extracted = factsFrom(row, payload, { root: flagRoot });
  const root = repoRoot(extracted.root);
  const optIn = await promptOptIn(root);
  if (!optIn.optedIn) return { skipped: optIn.why };

  if (optIn.skipTrivial && isTrivialPrompt(task)) {
    return { skipped: 'trivial prompt skipped' };
  }

  const header = optIn.includeGateStatus ? await gateStatusHeader(root) : null;
  const headerOverhead = header ? Buffer.byteLength(`${header}\n`, 'utf8') : 0;
  const packBudget = Math.max(1, optIn.bytes - headerOverhead);

  const result = await assembleBrief({
    root,
    task,
    budget: packBudget,
    retrieval: optIn.retrieval,
    build: false,
    federate: false,
    seen: optIn.seen || null,
    embedTimeoutMs: EMBED_TIMEOUT_MS,
  });
  if (result.embeddingNote) note(`note     ${result.embeddingNote}`);
  if (result.error) return { skipped: 'the packet could not be assembled' };
  if (result.cold) {
    if (optIn.backgroundIndex) {
      await maybeSpawnBackgroundIndex(root).catch(() => false);
      return { skipped: 'the index is empty; background refresh started' };
    }
    return { skipped: 'the index is empty, and a delivered packet never builds one' };
  }

  let packed = result.packed;
  let items = result.items;
  let sessionStore = null;
  let seenSet = null;
  const sessionId = extracted.session;

  if (optIn.sessionDedup && sessionId) {
    sessionStore = await readSessionState(root);
    seenSet = new Set(sessionStore.state.sessions[sessionId]?.seenIds ?? []);
    if (seenSet.size > 0) {
      const preCut = new Set(packed.cut);
      const keptBefore = items.filter((item) => !preCut.has(item.id));
      const nonTaskKept = keptBefore.filter((item) => item.section !== 'TASK');
      const unseenNonTask = nonTaskKept.filter((item) => !seenSet.has(item.key ?? item.id));
      const tKey = taskDigest(task);
      if (unseenNonTask.length === 0 && (nonTaskKept.length > 0 || seenSet.has(tKey))) {
        return { skipped: 'session context already delivered' };
      }
      items = items.filter((item) => item.section === 'TASK' || !seenSet.has(item.key ?? item.id));
      packed = buildPacket(items, { budget: packBudget });
    }
  }

  if (packed.after > packBudget) return { skipped: 'the mandatory packet exceeds the prompt byte ceiling' };
  const text = header ? `${header}\n${packed.text}` : packed.text;
  if (Buffer.byteLength(text, 'utf8') > optIn.bytes) {
    return { skipped: 'the mandatory packet exceeds the prompt byte ceiling' };
  }

  const json = deliveryJson(row, text);
  if (json === null) return { skipped: `${row.id} has no prompt event that can inject` };

  if (sessionStore && sessionId) {
    const cut = new Set(packed.cut);
    const keptIds = items
      .filter((item) => !cut.has(item.id) && item.section !== 'TASK')
      .map((item) => item.key ?? item.id);
    keptIds.push(taskDigest(task));
    await saveSessionIds(sessionStore.path, sessionStore.state, sessionId, keptIds).catch(() => {});
  }

  return { json, root, bytes: Buffer.byteLength(text, 'utf8') };
}
