// A zero-dependency scan of the staged diff and in-memory edits for secrets.
//
// Two finding sources, deliberately both. A pattern library catches the shapes
// vendors publish — an AWS key id, a private key header, a token prefix — and
// Shannon entropy catches the high-entropy blobs that carry no prefix at all:
// a 32-character random base64 string is a secret whether or not a vendor named
// it. Neither needs a network call or an install step, which is the point. A
// gate that needs an install step is a gate a fresh clone does not have
// (ADR-012, zero runtime dependencies).
//
// Three boundaries, each load-bearing:
//
//   - Added lines only. The scan reads `git diff --cached`, so a secret already
//     sitting in history is not this gate's finding: the commit about to be made
//     is. Flagging context lines would block commits for work the author did not
//     stage, which is the failure `format`'s staged-only rule exists to prevent.
//   - Findings never print the matched bytes. The hook output lands in a
//     terminal, a CI log and often a transcript an agent reads back: echoing the
//     secret into a report about the secret is the leak with extra steps. A
//     finding carries a four-character prefix (the part a vendor publishes as a
//     type — `AKIA`, `sk-`, `ghp_`) and nothing else.
//   - Placeholders are not secrets. `password = "changeme-example"` in a README
//     is documentation, and a gate that blocks it teaches the exact `--no-verify`
//     habit the dispatcher's fail-closed rule exists to prevent.

import { spawn } from 'node:child_process';
import { extname } from 'node:path';

/** The length at which a token is worth measuring, and the entropy it must reach. */
const ENTROPY_MIN_LENGTH = 32;
export const ENTROPY_MIN_BITS = 4.5;

/** Default per-line scan cap (chars) so minified single-line bundles stay bounded. */
export const DEFAULT_MAX_LINE_CHARS = 16 * 1024;
const SCAN_CHUNK_CHARS = 4096;
const SCAN_CHUNK_OVERLAP = 128;

/**
 * A value is a placeholder when the WHOLE value is placeholder-shaped, not when
 * it contains a placeholder word: a real secret may contain "example" and still
 * be a secret, and the substring test blocked exactly that commit.
 */
const PLACEHOLDER_WORD = /^(?:example|sample|placeholder|changeme|change[-_]?me|dummy|fake|redacted|notasecret|undefined|null|none|true|false|x+)$/i;
const PLACEHOLDER_SLOT = /^(?:<[^<>]*>|\{\{?[a-z0-9_.-]+\}\}?|your[-_][a-z0-9_-]*|my[-_][a-z0-9_-]*)$/i;

function isPlaceholder(value) {
  const v = String(value).trim();
  if (v === '') return true;
  if (PLACEHOLDER_SLOT.test(v)) return true;
  const words = v.split(/[^a-zA-Z]+/).filter(Boolean);
  if (words.length === 0) return true;
  return words.every((w) => PLACEHOLDER_WORD.test(w));
}

const PATTERNS = [
  { id: 'aws-access-key-id', re: /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g },
  { id: 'private-key-block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g },
  { id: 'github-token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/g },
  { id: 'gitlab-token', re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'npm-token', re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { id: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { id: 'stripe-live-key', re: /\b(?:sk|rk)_live_[0-9a-zA-Z]{24,}\b/g },
  { id: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'openai-style-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  {
    id: 'assigned-secret',
    re: /\b[A-Za-z0-9_.-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|client[_-]?secret)\b\s*[:=]\s*(?:"([^"]{8,})"|'([^']{8,})'|([A-Za-z0-9+/=_-]{8,}))/gi,
    groups: [1, 2, 3],
  },
  {
    id: 'url-userinfo',
    re: /\b[a-z][a-z0-9+.-]*:\/\/[^:/\s@]+:([A-Za-z0-9._~+-]{8,})@/g,
    groups: [1],
  },
];

const ENTROPY_CANDIDATE = /[A-Za-z0-9+/=_-]{32,}/g;
const SRI_HASH = /^sha(1|256|384|512)-[A-Za-z0-9+/]+={0,2}$/;

export function entropy(text) {
  const freq = new Map();
  for (const ch of text) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of freq.values()) {
    const p = n / text.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function redact(value) {
  return `${value.slice(0, 4)}…`;
}

function findSpans(text) {
  const found = [];
  const claimed = [];

  for (const pattern of PATTERNS) {
    pattern.re.lastIndex = 0;
    for (const match of text.matchAll(pattern.re)) {
      const groups = pattern.groups ?? [0];
      let value = null;
      for (const g of groups) {
        if (match[g] !== undefined) {
          value = match[g];
          break;
        }
      }
      if (value === null) continue;
      if (isPlaceholder(value)) continue;
      const at = match.index + match[0].indexOf(value);
      if (claimed.some(([a, b]) => at < b && a < at + value.length)) continue;
      claimed.push([at, at + value.length]);
      found.push({ start: at, end: at + value.length, kind: pattern.id, preview: redact(value) });
    }
  }

  ENTROPY_CANDIDATE.lastIndex = 0;
  for (const match of text.matchAll(ENTROPY_CANDIDATE)) {
    const value = match[0];
    if (value.length < ENTROPY_MIN_LENGTH) continue;
    if (SRI_HASH.test(value)) continue;
    if (isPlaceholder(value)) continue;
    if (claimed.some(([a, b]) => match.index < b && a < match.index + value.length)) continue;
    const bits = entropy(value);
    if (bits < ENTROPY_MIN_BITS) continue;
    found.push({
      start: match.index,
      end: match.index + value.length,
      kind: 'high-entropy',
      preview: redact(value),
      entropy: Number(bits.toFixed(1)),
    });
  }

  return found;
}

export function scanText(text) {
  return findSpans(text).map(({ kind, preview, entropy }) =>
    entropy === undefined ? { kind, preview } : { kind, preview, entropy },
  );
}

export function redactText(text) {
  const spans = findSpans(String(text ?? '')).sort((a, b) => b.start - a.start);
  let out = String(text ?? '');
  for (const span of spans) {
    out = `${out.slice(0, span.start)}[redacted:${span.kind}]${out.slice(span.end)}`;
  }
  return out;
}

export const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lockb',
  'pnpm-lock.yaml',
  'Cargo.lock',
  'go.sum',
  'composer.lock',
  'Gemfile.lock',
  'Pipfile.lock',
  'poetry.lock',
  'uv.lock',
  'pubspec.lock',
  'mix.lock',
]);

/** Known binary asset extensions excluded before diffing and content scanning. */
export const BINARY_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'bmp', 'tif', 'tiff', 'heic', 'heif',
  'woff', 'woff2', 'ttf', 'otf', 'eot',
  'zip', 'tar', 'gz', 'bz2', 'xz', '7z', 'rar', 'jar', 'war',
  'pdf', 'mp3', 'mp4', 'mov', 'avi', 'mkv', 'webm', 'wasm',
  'so', 'dylib', 'dll', 'exe', 'bin', 'pyc', 'class',
]);

const PRAGMA = 'simt:allow-secret';

function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i += 1) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i += 1;
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

function isBinaryAssetPath(file) {
  const ext = extname(file).replace(/^\./, '').toLowerCase();
  return ext !== '' && BINARY_EXTENSIONS.has(ext);
}

function compileIgnores(ignoreList) {
  return (Array.isArray(ignoreList) ? ignoreList : [])
    .filter((g) => typeof g === 'string' && g !== '')
    .map(globToRegExp);
}

function shouldSkipPath(file, ignoreRegexes) {
  if (!file) return false;
  const normalized = file.replace(/\\/g, '/');
  const name = normalized.slice(normalized.lastIndexOf('/') + 1);
  if (LOCKFILES.has(name) || isBinaryAssetPath(normalized)) return true;
  return ignoreRegexes.some((re) => re.test(normalized));
}

function scanBoundedLine(text, maxLineChars) {
  if (text.includes('\0')) return [];
  if (text.length <= maxLineChars) return scanText(text);
  const capped = text.slice(0, maxLineChars);
  if (capped.length <= SCAN_CHUNK_CHARS) return scanText(capped);
  const seen = new Set();
  const merged = [];
  const step = Math.max(1, SCAN_CHUNK_CHARS - SCAN_CHUNK_OVERLAP);
  for (let offset = 0; offset < capped.length; offset += step) {
    const slice = capped.slice(offset, offset + SCAN_CHUNK_CHARS);
    for (const hit of scanText(slice)) {
      const key = `${hit.kind}:${hit.preview}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(hit);
    }
    if (offset + SCAN_CHUNK_CHARS >= capped.length) break;
  }
  return merged;
}

function buildDiffPathspecs(ignoreList) {
  const specs = ['.'];
  for (const lf of LOCKFILES) specs.push(`:(exclude,glob)**/${lf}`);
  for (const ext of BINARY_EXTENSIONS) specs.push(`:(exclude,glob)**/*.${ext}`);
  for (const raw of Array.isArray(ignoreList) ? ignoreList : []) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed === '') continue;
    specs.push(`:(exclude,glob)${trimmed}`);
  }
  return specs;
}

function maxLineCap(options) {
  const raw = options?.maxLineChars;
  return Number.isInteger(raw) && raw > 0 ? raw : DEFAULT_MAX_LINE_CHARS;
}

/**
 * Scan in-memory file text using the exact same rules as `scanStaged()`.
 * Designed for <2ms in-process checks from agent hooks.
 *
 * @param {string} filePath repository-relative or file path
 * @param {string} text file content
 * @param {{ignore?: string[], maxLineChars?: number}} [options]
 * @returns {{findings: {file: string, line: number, kind: string, preview: string, entropy?: number}[], lines: number, skipped: boolean}}
 */
export function scanContent(filePath, text, options = {}) {
  const ignore = compileIgnores(options.ignore);
  const file = String(filePath ?? '').replace(/\\/g, '/');
  if (shouldSkipPath(file, ignore)) {
    return { findings: [], lines: 0, skipped: true };
  }
  const body = String(text ?? '');
  if (body.includes('\0')) {
    return { findings: [], lines: 0, skipped: true };
  }
  const cap = maxLineCap(options);
  const findings = [];
  let lines = 0;
  let lineNo = 0;
  let previousAdded = null;
  for (const raw of body.split(/\r?\n/)) {
    lineNo += 1;
    lines += 1;
    if (raw.includes(PRAGMA)) {
      previousAdded = null;
      continue;
    }
    const own = scanBoundedLine(raw, cap);
    for (const hit of own) findings.push({ file, line: lineNo, ...hit });
    if (previousAdded !== null && own.length === 0 && previousAdded.clean && raw.length <= cap && previousAdded.text.length <= cap) {
      for (const hit of scanText(previousAdded.text + raw)) {
        findings.push({ file, line: previousAdded.line, ...hit });
      }
    }
    previousAdded = { text: raw, line: lineNo, clean: own.length === 0 };
  }
  return { findings, lines, skipped: false };
}

/**
 * Stream the staged diff line by line with pathspec-level exclusions and bounded per-line scanning.
 */
export async function scanStaged(root, options = {}) {
  const ignore = compileIgnores(options.ignore);
  const cap = maxLineCap(options);
  const args = [
    'diff',
    ...(typeof options.range === 'string' && options.range !== '' ? [options.range] : ['--cached']),
    '--no-ext-diff',
    '--no-textconv',
    '--text',
    '--unified=0',
    '--no-color',
    '--src-prefix=a/',
    '--dst-prefix=b/',
    '--',
    ...buildDiffPathspecs(options.ignore),
  ];

  const findings = [];
  let lines = 0;
  let file = null;
  let lineNo = 0;
  let inHunk = false;
  let fileSkipped = false;
  let previousAdded = null;

  const processLine = (raw) => {
    if (raw.startsWith('diff --git ')) {
      inHunk = false;
      previousAdded = null;
      return;
    }
    if (raw.startsWith('@@ ')) {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
      if (hunk) {
        lineNo = Number(hunk[1]);
        inHunk = true;
        previousAdded = null;
      }
      return;
    }
    if (!inHunk) {
      if (raw.startsWith('+++ ')) {
        const path = raw.slice(4).trim();
        file = path === '/dev/null' ? null : path.replace(/^b\//, '');
        fileSkipped = file !== null && shouldSkipPath(file, ignore);
        previousAdded = null;
      }
      return;
    }
    if (!raw.startsWith('+')) {
      previousAdded = null;
      return;
    }
    lines += 1;
    if (file !== null && !fileSkipped && !raw.includes(PRAGMA)) {
      const text = raw.slice(1);
      const own = scanBoundedLine(text, cap);
      for (const hit of own) findings.push({ file, line: lineNo, ...hit });
      if (previousAdded !== null && own.length === 0 && previousAdded.clean && text.length <= cap && previousAdded.text.length <= cap) {
        for (const hit of scanText(previousAdded.text + text)) {
          findings.push({ file, line: previousAdded.line, ...hit });
        }
      }
      previousAdded = { text, line: lineNo, clean: own.length === 0 };
    } else {
      previousAdded = null;
    }
    lineNo += 1;
  };

  return new Promise((resolvePromise) => {
    const child = spawn('git', args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    const stderrChunks = [];
    let stderrBytes = 0;
    let carry = '';
    let discardUntilNewline = false;
    // Retain slightly more than `cap` before discarding the remainder of an oversized
    // single line so a multi-megabyte minified bundle never accumulates in memory.
    const retainCap = cap + 16;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      let pos = 0;
      while (pos < chunk.length) {
        const nl = chunk.indexOf('\n', pos);
        if (nl === -1) {
          if (!discardUntilNewline) {
            const take = Math.min(chunk.length - pos, retainCap - carry.length);
            if (take > 0) carry += chunk.slice(pos, pos + take);
            if (carry.length >= retainCap) discardUntilNewline = true;
          }
          break;
        }
        if (discardUntilNewline) {
          processLine(carry);
          carry = '';
          discardUntilNewline = false;
        } else {
          const line = carry + chunk.slice(pos, nl);
          carry = '';
          processLine(line);
        }
        pos = nl + 1;
      }
    });

    child.stderr.on('data', (chunk) => {
      if (stderrBytes >= 8192) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrChunks.push(buf);
      stderrBytes += buf.length;
    });

    child.on('error', (error) => {
      const reason = String(error?.message ?? error).split('\n')[0];
      resolvePromise({ findings: [], lines: 0, error: reason });
    });

    child.on('close', (code) => {
      if (carry !== '') {
        processLine(carry);
        carry = '';
      }
      if (code !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        const reason = (stderr || `git diff exited ${code}`).split('\n')[0];
        resolvePromise({ findings: [], lines: 0, error: reason });
        return;
      }
      resolvePromise({ findings, lines, error: null });
    });
  });
}

export function renderFindings(findings) {
  return findings
    .map(
      (f) =>
        `  ${f.file}:${f.line}  ${f.kind}  ${f.preview}` +
        (f.entropy !== undefined ? `  (entropy ${f.entropy} bits)` : ''),
    )
    .join('\n');
}
