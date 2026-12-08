// Bounded post-tool-use delivery: promoted lesson recall + opt-in post-edit micro-diagnostics (GH13, ADR-282).
//
// Preserves `deliverLessonRecall()` for failed tool commands and adds strictly time- and
// byte-bounded (< 25 ms, <= 512 bytes) post-edit diagnostics for Write/Edit tool calls when
// `agentHooks.postEdit` is declared in the manifest:
//   (a) scanContent() secret hit on newly written text
//   (b) limits.fileLines threshold crossing (800 / 800 / 1000 at the defaults)
//   (c) generated-region boundary drift / malformed markers
//   (d) O(1) read of cached watcher diagnostics (.simt/local/diagnostics.json)

import { realpathSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, relative } from 'node:path';

import { deliverLessonRecall } from '../memory/lessons.mjs';
import { parse } from '../projection/markers.mjs';
import { readManifest } from '../projection/manifest.mjs';
import { repoRoot } from '../repo-root.mjs';
import { scanContent } from '../secrets.mjs';
import { localRel } from '../state.mjs';
import { absoluteWrites } from './facts.mjs';
import { factsFrom, postDeliveryJson } from './render.mjs';

const DEADLINE_MS = 25;
const MAX_DIAGNOSTIC_BYTES = 512;
const MAX_READ_BYTES = 256 * 1024;
const DIAGNOSTICS_FILE = localRel('diagnostics.json');

function truncateUtf8(text, maxBytes) {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffix = '...';
  let out = '';
  for (const ch of text) {
    if (Buffer.byteLength(out + ch + suffix, 'utf8') > maxBytes) break;
    out += ch;
  }
  return out + suffix;
}

function extractEditedText(payload) {
  const input = payload?.tool_input ?? payload?.input ?? payload?.toolCall?.args ?? null;
  if (!input || typeof input !== 'object') return null;
  if (typeof input.content === 'string') return input.content;
  if (typeof input.new_string === 'string') return input.new_string;
  if (typeof input.newText === 'string') return input.newText;
  if (typeof input.patch === 'string') return input.patch;
  if (Array.isArray(input.edits)) {
    const parts = input.edits
      .map((e) => e?.newText ?? e?.new_string ?? e?.replacement ?? '')
      .filter((s) => typeof s === 'string' && s.length > 0);
    if (parts.length > 0) return parts.join('\n');
  }
  return null;
}

async function readBoundedText(absPath) {
  try {
    const info = await stat(absPath);
    if (!info.isFile() || info.size > MAX_READ_BYTES) return null;
    return await readFile(absPath, 'utf8');
  } catch {
    return null;
  }
}

async function readWatcherDiagnostics(root) {
  try {
    const info = await stat(join(root, DIAGNOSTICS_FILE));
    if (!info.isFile() || info.size > MAX_READ_BYTES) return null;
    const parsed = JSON.parse(await readFile(join(root, DIAGNOSTICS_FILE), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function countLines(text) {
  if (text === '') return 0;
  const trimmed = text.endsWith('\n') ? text.slice(0, -1) : text;
  return trimmed === '' ? 0 : trimmed.split('\n').length;
}

function fileLinesFinding(relPath, text, limits) {
  const excluded = Array.isArray(limits?.exclude) && limits.exclude.includes(relPath);
  if (excluded) return null;
  const warn = Number.isInteger(limits?.warn) ? limits.warn : 800;
  const review = Number.isInteger(limits?.review) ? limits.review : 800;
  const max = Number.isInteger(limits?.max) ? limits.max : 1000;
  const lines = countLines(text);
  if (lines > max) return `file-lines: ${relPath} has ${lines} lines (> ${max} ceiling)`;
  if (lines >= review) return `file-lines: ${relPath} has ${lines} lines (>= ${review} review trigger)`;
  if (lines >= warn) return `file-lines: ${relPath} has ${lines} lines (>= ${warn} warn threshold)`;
  return null;
}

function generatedRegionFinding(relPath, text, editedText) {
  if (!text.includes('simt:')) return null;
  for (const style of ['html', 'hash']) {
    const parsed = parse(text, style);
    if (parsed.status === 'malformed') {
      return `generated-region: ${relPath} markers malformed (${parsed.why}); run \`simt sync --yes\``;
    }
    if (parsed.status === 'ok') {
      if (!parsed.sha) {
        return `generated-region: ${relPath} missing simt:sha stamp; run \`simt sync --yes\``;
      }
      if (editedText && editedText.trim() !== '' && parsed.body.includes(editedText)) {
        return `generated-region: ${relPath} edited inside generated markers; run \`simt sync --yes\``;
      }
    }
  }
  return null;
}

function resolveRepoRelative(root, targetPath) {
  let rel = relative(root, targetPath).replaceAll('\\', '/');
  if (rel !== '' && !rel.startsWith('..')) return rel;
  try {
    rel = relative(root, realpathSync(targetPath)).replaceAll('\\', '/');
    if (rel !== '' && !rel.startsWith('..')) return rel;
  } catch {
    try {
      const realParent = realpathSync(dirname(targetPath));
      rel = relative(root, join(realParent, basename(targetPath))).replaceAll('\\', '/');
      if (rel !== '' && !rel.startsWith('..')) return rel;
    } catch {}
  }
  return null;
}

/**
 * Run post-tool-use handling: lesson recall on failed commands, or bounded micro-diagnostics
 * after file edits when `agentHooks.postEdit` is opted in.
 */
export async function deliverPostToolUse(row, payload, options = {}) {
  const recalled = await deliverLessonRecall(row, payload, options);
  if (!recalled.skipped) return recalled;

  const { root: payloadRoot, writes } = factsFrom(row, payload, { root: options.root });
  if (!Array.isArray(writes) || writes.length === 0) return recalled;

  const root = repoRoot(payloadRoot);
  const { manifest, exists, error } = await readManifest(root);
  if (!exists || error || !manifest?.agentHooks?.postEdit || typeof manifest.agentHooks.postEdit !== 'object') {
    return recalled;
  }
  const cfg = manifest.agentHooks.postEdit;
  const checksEnabled =
    cfg.secrets !== false ||
    cfg.fileLines !== false ||
    cfg.generatedRegions !== false ||
    cfg.watcherDiagnostics !== false;
  if (!checksEnabled) return recalled;

  const startMs = Date.now();
  const absWrites = absoluteWrites(payloadRoot, writes);
  const seenPaths = new Set();
  const editedText = extractEditedText(payload);
  const watcher = cfg.watcherDiagnostics !== false ? await readWatcherDiagnostics(root) : null;
  const findings = [];

  for (const w of absWrites) {
    if (Date.now() - startMs >= DEADLINE_MS) break;
    if (!w?.path || seenPaths.has(w.path)) continue;
    seenPaths.add(w.path);
    const relPath = resolveRepoRelative(root, w.path);
    if (!relPath) continue;

    const diskText =
      cfg.fileLines !== false || cfg.generatedRegions !== false || editedText === null
        ? await readBoundedText(w.path)
        : null;

    if (cfg.secrets !== false) {
      const secretSource = editedText ?? diskText;
      if (typeof secretSource === 'string' && secretSource !== '') {
        const scanned = scanContent(relPath, secretSource, { ignore: manifest?.secrets?.ignore });
        if (scanned.findings.length > 0) {
          const first = scanned.findings[0];
          findings.push(`secret: ${first.kind} detected in ${relPath}:${first.line}`);
        }
      }
    }
    // The fileLines and generated-region checks run on text already in memory (bounded by
    // MAX_READ_BYTES) and cost microseconds; gating them on the wall clock saves no time -
    // the secret scan has already been paid for - and only starves the findings after a slow
    // scan. The deadline gates starting work on *further* files (above), not these.
    if (cfg.fileLines !== false && diskText !== null) {
      const lineHit = fileLinesFinding(relPath, diskText, manifest?.limits?.fileLines);
      if (lineHit) findings.push(lineHit);
    }

    if (cfg.generatedRegions !== false && diskText !== null) {
      const genHit = generatedRegionFinding(relPath, diskText, editedText);
      if (genHit) findings.push(genHit);
    }

    if (watcher?.files && Array.isArray(watcher.files[relPath])) {
      for (const entry of watcher.files[relPath].slice(0, 2)) {
        const msg = typeof entry === 'string' ? entry : entry?.message;
        if (typeof msg === 'string' && msg.trim() !== '') findings.push(`watcher: ${relPath}: ${msg}`);
      }
    }
  }

  if (findings.length === 0) return { skipped: 'no post-edit diagnostics' };

  const text = truncateUtf8(`POST-EDIT\n${findings.map((f) => `- ${f}`).join('\n')}`, MAX_DIAGNOSTIC_BYTES);
  const json = postDeliveryJson(row, text);
  if (json === null) return { skipped: `${row?.id ?? 'harness'} has no post-tool event that can inject` };
  return {
    json,
    root,
    findings,
    bytes: Buffer.byteLength(text, 'utf8'),
  };
}
