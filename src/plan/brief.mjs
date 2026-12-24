// Section-aware slice brief builder (`SLICE CONTRACT`, predecessor receipts, acceptance, bounded assembly).

import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';

import { assembleBrief } from '../brief/assemble.mjs';
import { canonicalId } from '../decisions/record-id.mjs';
import { embedOptIn } from '../index/embed-request.mjs';
import { CLI } from '../name.mjs';
import { loadPlanState } from './state.mjs';

const PATH_TOKEN_RE = /(?:^|[\s`"'(])([a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+(?:\.[a-zA-Z0-9]+)?)/g;
const BACKTICK_RE = /`([^`\n]{2,140})`/g;
const ADR_RE = /\b(?:([a-z0-9-]+):)?(ADR-\d{3,4})\b/gi;
const SHA_RE = /\b([0-9a-f]{7,40})\b/i;

function trimToBytes(text, maxBytes) {
  if (maxBytes <= 0 || Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const lines = text.split('\n');
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const add = (kept.length === 0 ? 0 : 1) + Buffer.byteLength(line, 'utf8');
    if (used + add > maxBytes) break;
    kept.push(line);
    used += add;
  }
  if (kept.length > 0) return kept.join('\n');
  let out = '';
  for (const ch of text) {
    if (Buffer.byteLength(out + ch, 'utf8') > maxBytes) break;
    out += ch;
  }
  return out;
}

export function parseSliceSection(sectionText) {
  const text = String(sectionText ?? '');
  const paths = [];
  const pathSeen = new Set();
  for (const match of text.matchAll(PATH_TOKEN_RE)) {
    const candidate = match[1].replace(/[.,:;!?)]+$/, '');
    if (candidate.startsWith('http') || candidate.includes('://')) continue;
    if (!/[a-zA-Z]/.test(candidate)) continue;
    if (!pathSeen.has(candidate)) {
      pathSeen.add(candidate);
      paths.push(candidate);
    }
  }

  const adrs = [];
  const adrSeen = new Set();
  for (const match of text.matchAll(ADR_RE)) {
    const source = match[1] ? `${match[1].toLowerCase()}:` : '';
    const num = canonicalId(match[2]);
    const key = `${source}${num}`;
    if (!adrSeen.has(key)) {
      adrSeen.add(key);
      adrs.push(key);
    }
  }

  const symbols = [];
  const symbolSeen = new Set();
  const commands = [];
  const cmdSeen = new Set();
  for (const match of text.matchAll(BACKTICK_RE)) {
    const token = match[1].trim();
    if (/^(?:node|npm|npx|uv|pytest|git|simt)\b/.test(token)) {
      if (!cmdSeen.has(token)) {
        cmdSeen.add(token);
        commands.push(token);
      }
      continue;
    }
    if (/^[a-zA-Z_][a-zA-Z0-9_]*(?:\(\))?$/.test(token) && !symbolSeen.has(token)) {
      symbolSeen.add(token);
      symbols.push(token);
    }
  }

  const acceptance = [];
  // The same vocabulary lint's hasAcceptance reads: the scaffolds write **Accept.**,
  // and a reader that cannot read what the writer writes loses the criteria (ADR-303).
  const accMatch = /(?:^|\n)(?:\*\*Accept(?:ance)?\.?\*\*|Accept(?:ance)?\s*[:.])\s*([\s\S]*?)(?=\n#{1,6}\s|\n\*\*[A-Z]|\n*$)/i.exec(text);
  if (accMatch) {
    for (const rawLine of accMatch[1].split('\n')) {
      const cleaned = rawLine.replace(/^\s*[-*+]\s+/, '').replace(/\s+/g, ' ').trim();
      if (cleaned) acceptance.push(cleaned);
    }
  }

  return { paths, symbols, adrs, commands, acceptance };
}

export function extractPredecessors(slice, allSlices, format) {
  if (!slice || !Array.isArray(allSlices)) return [];
  const byKey = new Map(allSlices.map((s) => [s.key, s]));
  const full = byKey.get(slice.key) ?? slice;
  const deps = Array.isArray(full.resolvedDeps) ? full.resolvedDeps : [];
  return deps.map((dep) => {
    const target = byKey.get(dep.key) ?? dep;
    const evidence = String(target.evidence ?? '').trim();
    const shaMatch = SHA_RE.exec(evidence);
    const done = format?.satisfies?.has(target.state) ?? false;
    const displayState = format?.canonical?.(target.state) ?? target.stateRaw ?? target.state;
    return {
      id: target.id,
      title: target.title,
      state: displayState,
      done,
      sha: shaMatch ? shaMatch[1] : null,
      evidence: evidence || null,
    };
  });
}

export function renderSliceContract({
  id,
  key = null,
  doc = null,
  title = null,
  lane = null,
  tier = null,
  reviewer = null,
  worktreeRel,
  branch,
  predecessors = [],
  extracted = { paths: [], symbols: [], adrs: [], commands: [], acceptance: [] },
}) {
  const lines = [
    `## SLICE CONTRACT (${key ?? id})`,
    `- **slice:** ${id}${title ? ` — ${title}` : ''}`,
    `- **meta:** lane=${lane ?? '—'} · tier=${tier ?? '—'} · reviewer=${reviewer ?? '—'}${doc ? ` · doc=${doc}` : ''}`,
    `- **worktree:** ${worktreeRel} (branch \`${branch}\`)`,
  ];
  if (predecessors.length > 0) {
    const items = predecessors.map((p) => `${p.id} [${p.state}${p.sha ? ` @ ${p.sha.slice(0, 7)}` : ''}]: ${p.title}`);
    lines.push(`- **predecessors:** ${items.join('; ')}`);
  }
  if (extracted.paths.length > 0) {
    lines.push(`- **paths:** ${extracted.paths.slice(0, 10).join(', ')}`);
  }
  if (extracted.adrs.length > 0) {
    lines.push(`- **decisions:** ${extracted.adrs.slice(0, 8).join(', ')}`);
  }
  if (extracted.acceptance.length > 0) {
    lines.push(`- **acceptance:** ${extracted.acceptance.join(' ')}`);
  }
  if (extracted.commands.length > 0) {
    lines.push(`- **verify:** ${extracted.commands.slice(0, 4).map((c) => `\`${c}\``).join(' ; ')}`);
  }
  lines.push(`- **commands:** \`${CLI} slice verify ${id}\` · \`${CLI} slice handoff ${id} --yes\` · \`${CLI} slice finish ${id} --yes\``);
  return lines.join('\n');
}

export async function assembleSliceBrief({
  main,
  id,
  title,
  doc = null,
  slice = null,
  worktree,
  branch,
  budget = 4096,
  build = true,
}) {
  const loaded = await loadPlanState(main).catch(() => null);
  const fullSlice = loaded && !loaded.error && slice?.key ? loaded.slices.find((s) => s.key === slice.key) ?? slice : slice;
  const sectionText = fullSlice?.section ?? slice?.section ?? '';
  const extracted = parseSliceSection(sectionText);
  const predecessors =
    loaded && !loaded.error && fullSlice ? extractPredecessors(fullSlice, loaded.slices, loaded.format) : [];

  const worktreeRel = relative(main, worktree).split(sep).join('/');
  const contract = renderSliceContract({
    id,
    key: fullSlice?.key ?? slice?.key ?? null,
    doc: doc ?? fullSlice?.docName ?? null,
    title,
    lane: fullSlice?.lane ?? slice?.lane ?? null,
    tier: fullSlice?.tier ?? slice?.tier ?? null,
    reviewer: fullSlice?.reviewer ?? slice?.reviewer ?? null,
    worktreeRel,
    branch,
    predecessors,
    extracted,
  });

  const existingPaths = extracted.paths.filter((p) => existsSync(join(main, p)));
  const taskParts = [`${id}: ${String(title ?? '').trim()}`];
  if (extracted.paths.length > 0) taskParts.push(`paths: ${extracted.paths.join(', ')}`);
  if (extracted.symbols.length > 0) taskParts.push(`symbols: ${extracted.symbols.join(', ')}`);
  if (extracted.adrs.length > 0) taskParts.push(`adrs: ${extracted.adrs.join(', ')}`);
  const enrichedTask = taskParts.join('\n');

  const effectiveBudget = Number.isSafeInteger(budget) && budget >= 0 ? budget : 4096;
  const contractBytes = Buffer.byteLength(contract, 'utf8');
  if (effectiveBudget > 0 && contractBytes >= effectiveBudget) {
    const trimmed = trimToBytes(contract, effectiveBudget);
    return {
      text: trimmed,
      bytes: Buffer.byteLength(trimmed, 'utf8'),
      budget: effectiveBudget,
      cold: false,
      fallback: false,
      extracted,
      predecessors,
    };
  }

  const bodyBudget = effectiveBudget === 0 ? 0 : Math.max(0, effectiveBudget - contractBytes - 2);
  let body = '';
  let cold = false;
  let fallback = false;
  let error = null;
  let embeddingNote;

  if (effectiveBudget === 0 || bodyBudget >= 128) {
    const packet = await assembleBrief({
      root: main,
      task: enrichedTask,
      paths: existingPaths.length > 0 ? existingPaths.join(',') : null,
      budget: bodyBudget,
      build,
    });
    embeddingNote = packet.embeddingNote;
    if (packet.error) {
      error = packet.error;
      fallback = true;
      body = `note: brief retrieval unavailable (${packet.error}); assembled from slice contract.`;
    } else if (packet.cold) {
      cold = true;
      fallback = true;
      body = `note: index at ${main} is cold; run \`${CLI} index\` for symbol and test retrieval.`;
    } else {
      body = packet.packed?.text ?? '';
    }
  }

  let combined = body ? `${contract}\n\n${body}` : contract;
  if (effectiveBudget > 0 && Buffer.byteLength(combined, 'utf8') > effectiveBudget) {
    combined = trimToBytes(combined, effectiveBudget);
  }
  return {
    text: combined,
    bytes: Buffer.byteLength(combined, 'utf8'),
    budget: effectiveBudget,
    cold,
    fallback,
    error,
    ...(embeddingNote ? { embeddingNote } : {}),
    extracted,
    predecessors,
  };
}

// A cached brief is keyed by the embedding opt-in as well as by the slice: the marker beside it
// says it was assembled opted in, so a packet ranked the other way is never served (ADR-341).
const embedMarker = (briefPath) => `${briefPath}.embed`;

export async function briefMatchesOptIn(main, briefPath) {
  return existsSync(embedMarker(briefPath)) === await embedOptIn(main);
}

export async function writeCachedBrief(main, briefPath, text) {
  await mkdir(dirname(briefPath), { recursive: true });
  await writeFile(briefPath, text, 'utf8');
  if (await embedOptIn(main)) await writeFile(embedMarker(briefPath), '', 'utf8');
  else await rm(embedMarker(briefPath), { force: true });
}
