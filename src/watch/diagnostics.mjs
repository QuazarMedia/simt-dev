// Compact, redacted atomic diagnostics store for `simt watch` and post-edit / prompt hooks (GH15, ADR-283).

import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import { redactText } from '../secrets.mjs';
import { localRel } from '../state.mjs';

export const DIAGNOSTICS_FILE = localRel('diagnostics.json');
const MAX_FILES = 64;
const MAX_PER_FILE = 10;
const MAX_MSG_CHARS = 240;
const diagnosticsCache = new Map();

function sanitizeMessage(msg) {
  const clean = redactText(String(msg ?? '').replace(/\s+/g, ' ').trim());
  return clean.length > MAX_MSG_CHARS ? `${clean.slice(0, MAX_MSG_CHARS - 3)}...` : clean;
}

/** Read `.simt/local/diagnostics.json`, returning null if absent or unparseable. */
export async function readDiagnostics(root) {
  const path = join(root, DIAGNOSTICS_FILE);
  const cacheKey = resolve(root);
  try {
    const st = await stat(path);
    const sig = `${st.mtimeMs}:${st.size}:${st.ino}`;
    const cached = diagnosticsCache.get(cacheKey);
    if (cached && cached.sig === sig) return cached.doc;
    const raw = await readFile(path, 'utf8');
    const parsed = JSON.parse(raw);
    const doc = parsed && typeof parsed === 'object' ? parsed : null;
    diagnosticsCache.set(cacheKey, { sig, doc });
    return doc;
  } catch {
    diagnosticsCache.delete(cacheKey);
    return null;
  }
}

/** Atomically persist `.simt/local/diagnostics.json` with redacted, bounded entries. */
export async function writeDiagnostics(root, doc) {
  diagnosticsCache.delete(resolve(root));
  const path = join(root, DIAGNOSTICS_FILE);
  const filesOut = {};
  const entries = Object.entries(doc?.files ?? {}).slice(0, MAX_FILES);
  for (const [file, list] of entries) {
    if (!Array.isArray(list) || list.length === 0) continue;
    filesOut[file] = list.slice(0, MAX_PER_FILE).map((item) => {
      if (typeof item === 'string') return sanitizeMessage(item);
      return {
        gate: typeof item.gate === 'string' ? item.gate : 'watch',
        ...(Number.isInteger(item.line) ? { line: item.line } : {}),
        message: sanitizeMessage(item.message ?? ''),
      };
    });
  }
  const gatesOut = {};
  for (const [gate, info] of Object.entries(doc?.gates ?? {})) {
    if (!info || typeof info !== 'object') continue;
    gatesOut[gate] = {
      outcome: info.outcome ?? 'passed',
      ms: Number.isFinite(info.ms) ? Math.round(info.ms) : 0,
      ...(typeof info.summary === 'string' ? { summary: sanitizeMessage(info.summary) } : {}),
    };
  }
  const payload = {
    v: 1,
    updatedAt: Number.isFinite(doc?.updatedAt) ? doc.updatedAt : Date.now(),
    tree: doc?.tree ?? null,
    indexTree: doc?.indexTree ?? null,
    failingGates: Array.isArray(doc?.failingGates) ? [...new Set(doc.failingGates)] : [],
    gates: gatesOut,
    files: filesOut,
  };
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(payload)}\n`, 'utf8');
  await rename(tmp, path);
  return payload;
}

/**
 * Extract compact per-file diagnostics (`path:line` or changed-file matches) from gate output,
 * redacting any secret-looking spans before persisting.
 */
export function extractFileDiagnostics(gateName, outputText, knownFiles = []) {
  const text = String(outputText ?? '');
  const out = {};
  if (!text) return out;

  const linePattern = /(?:^|[\s(])([^\s():]+?\.[a-zA-Z0-9]{1,8}):(\d+)(?::(\d+))?[:\s-]+(.+)$/gm;
  let match;
  while ((match = linePattern.exec(text)) !== null) {
    const file = match[1].replace(/^\.\//, '').replaceAll('\\', '/');
    const line = Number.parseInt(match[2], 10);
    const message = sanitizeMessage(match[4]);
    if (!message) continue;
    if (!out[file]) out[file] = [];
    if (out[file].length < MAX_PER_FILE) {
      out[file].push({ gate: gateName, line, message });
    }
  }

  if (Object.keys(out).length === 0 && knownFiles.length > 0) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const first = lines.find((l) => /error|fail|✖|not ok/i.test(l)) ?? lines[0] ?? `${gateName} failed`;
    for (const file of knownFiles.slice(0, 8)) {
      out[file] = [{ gate: gateName, message: sanitizeMessage(first) }];
    }
  }
  return out;
}
