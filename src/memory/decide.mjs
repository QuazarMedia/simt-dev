// Decision assistant: scaffold ADRs with structured frontmatter
// (`simt-affects` from the diff and `simt-supersedes: [{adr, ruling}]`), parse
// frontmatter first for `rules why` and `why`, and fail lint on partial
// supersessions stated only in prose.

import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import { recordCreatedFile } from '../journal.mjs';
import { isRuntimePath } from '../state.mjs';
import { canonicalId } from '../decisions/record-id.mjs';
import { decisionFileId, loadDecisionProfile } from '../decisions/profile.mjs';
import { resolveDecisionSources } from '../decisions/source.mjs';
import {
  decisionFilename,
  loadDecisionTemplate,
  renderDecisionTemplate,
} from '../decisions/template.mjs';
import { parseFrontmatter } from '../text/frontmatter.mjs';
import { gitText } from '../sys/git.mjs';
import { parseDecisionFrontmatter } from './decision-frontmatter.mjs';
import { normaliseKind, normaliseSupersedesEntry } from './decision-frontmatter.mjs';
export { parseDecisionFrontmatter };

export const DECISION_KEYS = ['simt-affects', 'simt-supersedes'];


export const PARTIAL_CLAUSE =
  /\b(?:one ruling|rulings?\s+(\d+(?:\s*(?:,|and)\s*\d+)*))\s+(superseded|narrowed|withdrawn)\s+by\s+(ADR-\d{3,}|the same record)\b/gi;

const ACTIVE_PARTIAL_AFTER_RE =
  /\b(supersedes?|narrowed|narrows|withdrawn|withdraws|amends?|refines?)\s+(?:\[?(ADR-\d{3,})\]?(?:\([^)]*\))?)\s+rulings?\s+(\d+(?:\s*(?:,|and)\s*\d+)*)\b/gi;

const ACTIVE_PARTIAL_BEFORE_RE =
  /\b(supersedes?|narrowed|narrows|withdrawn|withdraws|amends?|refines?)\s+rulings?\s+(\d+(?:\s*(?:,|and)\s*\d+)*)\s+of\s+(?:\[?(ADR-\d{3,})\]?(?:\([^)]*\))?)\b/gi;


/** Parse CLI or API `--supersedes` values into structured `[{adr, ruling, kind}]` entries. */
export function parseSupersedesSpec(input) {
  if (input === undefined || input === null) return { entries: [], errors: [] };
  const rawList = Array.isArray(input) ? input : [input];
  const entries = [];
  const errors = [];

  for (const item of rawList) {
    if (item && typeof item === 'object') {
      const norm = normaliseSupersedesEntry(item, errors);
      if (norm) entries.push(norm);
      continue;
    }
    for (const part of String(item).split(',')) {
      const token = part.trim();
      if (!token) continue;
      const colonMatch = /^((?:[a-z][a-z0-9-]{0,63}:)?ADR-\d{3,})(?:[:#](\d+))?(?::(superseded|narrowed|withdrawn))?$/i.exec(token);
      if (colonMatch) {
        const qualified = colonMatch[1];
        const split = qualified.indexOf(':');
        entries.push({
          adr: canonicalId(split === -1 ? qualified : qualified.slice(split + 1)),
          ...(split === -1 ? {} : { source: qualified.slice(0, split).toLowerCase() }),
          ruling: colonMatch[2] ? Number(colonMatch[2]) : null,
          kind: colonMatch[3] ? colonMatch[3].toLowerCase() : 'superseded',
        });
        continue;
      }
      const proseMatch = /^((?:[a-z][a-z0-9-]{0,63}:)?ADR-\d{3,})\s+ruling\s+(\d+)(?:\s+\(?(superseded|narrowed|withdrawn)\)?)?$/i.exec(token);
      if (proseMatch) {
        const qualified = proseMatch[1];
        const split = qualified.indexOf(':');
        entries.push({
          adr: canonicalId(split === -1 ? qualified : qualified.slice(split + 1)),
          ...(split === -1 ? {} : { source: qualified.slice(0, split).toLowerCase() }),
          ruling: Number(proseMatch[2]),
          kind: proseMatch[3] ? proseMatch[3].toLowerCase() : 'superseded',
        });
        continue;
      }
      errors.push(`invalid --supersedes spec "${token}" (expected [source:]ADR-NNN[:ruling[:kind]])`);
    }
  }
  return { entries, errors };
}

function pinSupersedes(entries, sourceId, catalog) {
  if (entries.length === 0) return { entries, errors: [] };
  const targets = new Map();
  for (const record of catalog.records) {
    const rows = targets.get(record.key) ?? [];
    rows.push(record);
    targets.set(record.key, rows);
  }
  const pinned = [];
  const errors = [];
  for (const entry of entries) {
    const targetSource = entry.source ?? sourceId;
    const key = `${targetSource}:${entry.adr}`;
    const rows = targets.get(key) ?? [];
    if (rows.length !== 1) {
      errors.push(`${key} resolves to ${rows.length} decision records; a supersession target must be unambiguous`);
      continue;
    }
    if (entry.digest && entry.digest !== rows[0].digest) {
      errors.push(`${key} is pinned as ${entry.digest}, but its current digest is ${rows[0].digest}`);
      continue;
    }
    if (entry.ruling !== null) {
      const numbers = rows[0].summary?.allRulingNumbers ?? rows[0].summary?.rulingNumbers ?? [];
      if (!numbers.includes(entry.ruling)) {
        errors.push(`${key} has no ruling ${entry.ruling}`);
        continue;
      }
    }
    pinned.push({
      ...entry,
      ...(entry.source ? { source: entry.source } : {}),
      digest: rows[0].digest,
    });
  }
  return { entries: pinned, errors };
}

/** Slugify an ADR title into a filename suffix. */
function slugifyTitle(title) {
  const slug = String(title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 72);
  return slug || 'decision';
}

/** Determine the next free ADR number in a decisions directory. */
export async function nextDecisionNumber(decisionsDir, profile = null) {
  const names = await readdir(decisionsDir).catch(() => []);
  let max = 0;
  for (const name of names) {
    const identity = profile
      ? decisionFileId(profile, name)
      : { ok: /^ADR-(\d+)-.*\.md$/i.test(name), localId: /^ADR-(\d+)-.*\.md$/i.exec(name)?.[1] };
    if (!identity.ok) continue;
    const number = Number(String(identity.localId).replace(/^ADR-/i, ''));
    if (number > max) max = number;
  }
  const next = max + 1;
  return { number: next, id: `ADR-${String(next).padStart(3, '0')}` };
}

/** Collect affected repository paths from the working tree / staged diff . */
export async function diffAffectedPaths(root) {
  const paths = new Set();
  const addLines = (stdout) => {
    for (const line of String(stdout ?? '').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !isRuntimePath(trimmed)) paths.add(trimmed);
    }
  };
  for (const args of [
    ['diff', '--name-only', '--cached'],
    ['diff', '--name-only', 'HEAD'],
    ['diff', '--name-only'],
  ]) {
    try {
      const stdout = await gitText(root, args);
      addLines(stdout);
    } catch {
      // Ignore if not a git repo or HEAD absent.
    }
  }
  if (paths.size === 0) {
    try {
      const stdout = await gitText(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD']);
      addLines(stdout);
    } catch {
      // Ignore.
    }
  }
  return [...paths].sort();
}

/**
 * Scaffold a new ADR in a configured repository source with structured frontmatter.
 *
 * The number is claimed with `O_EXCL`: two concurrent scaffolds that both read
 * the same maximum must not land on the same number, and a check-then-write
 * would let the second silently overwrite the first. On collision the number is
 * re-read and the next free one taken, so the retry always terminates.
 */
export async function scaffoldDecision(root, options = {}) {
  const resolved = await resolveDecisionSources(root);
  if (!resolved.ok) return { ok: false, errors: resolved.problems };
  const repositories = resolved.sources.filter((source) => source.kind === 'repository');
  let source;
  if (options.source !== undefined) {
    source = resolved.sources.find((candidate) => candidate.id === String(options.source).toLowerCase());
    if (!source) return { ok: false, errors: [`unknown decision source "${options.source}"`] };
    if (source.kind === 'package') return { ok: false, errors: [`decision source "${source.id}" is the package baseline and cannot be scaffolded`] };
  } else if (options.decisionsDir !== undefined) {
    const dir = posix.normalize(String(options.decisionsDir)).replace(/\/+$/u, '');
    source = repositories.find((candidate) => candidate.dir === dir);
    if (!source) return { ok: false, errors: [`decision directory "${options.decisionsDir}" is not a configured repository source`] };
  } else {
    source = repositories[0];
    if (!source) return { ok: false, errors: ['no repository decision source is configured; the package baseline cannot be scaffolded'] };
  }

  const loadedProfile = await loadDecisionProfile(source);
  if (!loadedProfile.ok) return { ok: false, errors: loadedProfile.problems };
  const loadedTemplate = await loadDecisionTemplate(source, loadedProfile.profile);
  if (!loadedTemplate.ok) return { ok: false, errors: loadedTemplate.problems };
  const profile = loadedProfile.profile;
  const title = String(options.title ?? 'Untitled decision').trim() || 'Untitled decision';
  const slug = slugifyTitle(title);
  const date = options.date ?? new Date().toISOString().slice(0, 10);
  const affects = Array.isArray(options.affects)
    ? options.affects.map((p) => String(p).trim()).filter(Boolean)
    : await diffAffectedPaths(root);

  const parsed = parseSupersedesSpec(options.supersedes);
  if (parsed.errors.length > 0) return { ok: false, errors: parsed.errors };
  let supersedes = parsed.entries;
  if (supersedes.length > 0) {
    const { loadDecisionCatalog } = await import('../decisions/catalog.mjs');
    const catalog = await loadDecisionCatalog(source.root, {
      sources: resolved.sources,
      all: true,
      maxRecordBytes: resolved.maxRecordBytes,
    });
    const pinned = pinSupersedes(supersedes, source.id, catalog);
    if (pinned.errors.length > 0) return { ok: false, errors: pinned.errors };
    supersedes = pinned.entries;
  }

  function render(id, file) {
    return renderDecisionTemplate({
      template: loadedTemplate.template,
      profile,
      file,
      id,
      title,
      date,
      status: options.status ?? 'accepted',
      source: source.id,
      affects,
      supersedes,
    });
  }

  const first = await nextDecisionNumber(source.path, profile);
  const firstFile = decisionFilename(profile, first.id, slug);
  const firstRender = render(first.id, firstFile);
  if (!firstRender.ok) return { ok: false, errors: firstRender.problems };

  if (!options.write) {
    return {
      ok: true,
      id: first.id,
      number: first.number,
      title,
      slug,
      source: source.id,
      profile: profile.id ?? source.profile,
      template: source.template,
      file: firstFile,
      relPath: posix.join(source.dir, firstFile),
      path: join(source.path, firstFile),
      affects,
      supersedes,
      text: firstRender.text,
      written: false,
    };
  }

  await mkdir(source.path, { recursive: true });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const { number, id } = attempt === 0 ? first : await nextDecisionNumber(source.path, profile);
    const file = decisionFilename(profile, id, slug);
    const fullPath = join(source.path, file);
    const rendered = attempt === 0 ? firstRender : render(id, file);
    if (!rendered.ok) return { ok: false, errors: rendered.problems };
    try {
      await writeFile(fullPath, rendered.text, { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      continue;
    }
    // The exclusive create is the journal entry's `before: null`: the file did
    // not exist a moment ago, by construction rather than by re-reading.
    if (options.journal) recordCreatedFile(source.root, options.journal, fullPath, rendered.text);
    return {
      ok: true,
      id,
      number,
      title,
      slug,
      source: source.id,
      profile: profile.id ?? source.profile,
      template: source.template,
      file,
      relPath: posix.join(source.dir, file),
      path: fullPath,
      affects,
      supersedes,
      text: rendered.text,
      written: true,
    };
  }
  return { ok: false, errors: ['could not claim a free ADR number after 100 attempts'] };
}

/** Extract partial supersession claims stated in prose (`Status:` and header paragraphs). */
function prosePartialSupersessions(body) {
  const claims = [];
  const headSection = String(body ?? '').split(/^##\s+/m)[0] ?? '';
  const clean = headSection.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]/g, '').replace(/\s+/g, ' ');

  let lastNamed = null;
  for (const m of clean.matchAll(PARTIAL_CLAUSE)) {
    const [raw, list, kind, ref] = m;
    const adr = /^ADR-/i.test(ref) ? canonicalId(ref) : lastNamed;
    if (/^ADR-/i.test(ref)) lastNamed = adr;
    const rulings = list ? list.split(/\D+/).filter(Boolean).map(Number) : [null];
    // `passive` is the direction, and the only thing a reader of another file can
    // satisfy: this record's ruling is the one replaced, and the declaration lives on
    // the record named. The active forms below are this record's own claim, so only
    // its own frontmatter can carry them.
    for (const ruling of rulings) claims.push({ adr, ruling, kind: normaliseKind(kind), passive: true, raw });
  }
  for (const m of clean.matchAll(ACTIVE_PARTIAL_AFTER_RE)) {
    const [raw, verb, adrRaw, list] = m;
    for (const ruling of list.split(/\D+/).filter(Boolean).map(Number)) {
      claims.push({ adr: canonicalId(adrRaw), ruling, kind: normaliseKind(verb), passive: false, raw });
    }
  }
  for (const m of clean.matchAll(ACTIVE_PARTIAL_BEFORE_RE)) {
    const [raw, verb, list, adrRaw] = m;
    for (const ruling of list.split(/\D+/).filter(Boolean).map(Number)) {
      claims.push({ adr: canonicalId(adrRaw), ruling, kind: normaliseKind(verb), passive: false, raw });
    }
  }
  return claims;
}

/**
 * Lint a single ADR document for structured supersession conformance.
 *
 * `historicalCutoff` exempts the first N records from the frontmatter requirement:
 * they predate it, and demanding it retroactively would fail a history nobody can
 * rewrite without rewriting history. The number lives in the repository's
 * config (`decisions.historicalCutoff`, resolved by the caller), never in code.
 */
export function lintDecision(text, { file = 'ADR-000.md', historicalCutoff = 0, declarationsByAdr = null } = {}) {
  const fileMatch = file !== 'ADR-000.md' ? /^(ADR-\d{3,})/i.exec(file) : null;
  const headMatch = /^#\s+(ADR-\d{3,})\b/m.exec(String(text ?? ''));
  const id = canonicalId(fileMatch?.[1] ?? headMatch?.[1] ?? /^(ADR-\d{3,})/i.exec(file)?.[1] ?? '') || null;
  const num = id ? Number(id.replace(/^ADR-/, '')) : null;

  const fm = parseDecisionFrontmatter(text);
  const { body } = parseFrontmatter(text);
  const findings = fm.errors.map((err) => ({
    file,
    id,
    status: 'invalid-decision-frontmatter',
    detail: err,
    remedy: 'fix simt-supersedes frontmatter to use [{ adr: "ADR-NNN", ruling: N }]',
  }));

  if (!fm.hasFrontmatter && num !== null && num > 0 && num <= historicalCutoff) {
    return { ok: findings.length === 0, findings };
  }

  for (const claim of prosePartialSupersessions(body)) {
    // A partial supersession is stated once, on the record that rules. Passive prose
    // ("ruling 1 superseded by ADR-197") names the record that replaces this one's
    // ruling, so that record's frontmatter is the evidence; reading only this file's
    // demanded the opposite declaration here. Active prose ("supersedes ADR-023 ruling
    // 2") is this record's own claim, and no other record's declaration can stand in
    // for it — accepting one would pass a pair that contradicts the sentence.
    const declaredByNamed = claim.passive
      ? (declarationsByAdr?.get(claim.adr) ?? []).some((e) => e.adr === id && e.ruling === claim.ruling)
      : false;
    const covered =
      fm.supersedes.some(
        (e) => e.ruling === claim.ruling && (claim.adr === null || e.adr === claim.adr || (id !== null && e.adr === id)),
      ) || declaredByNamed;
    if (!covered) {
      const targetAdr = claim.adr ?? id ?? 'ADR-NNN';
      const rulingLabel = claim.ruling !== null ? `ruling ${claim.ruling}` : 'unnumbered ruling';
      findings.push({
        file,
        id,
        status: 'prose-partial-supersession',
        detail: `partial supersession (${targetAdr} ${rulingLabel}) is stated only in prose ("${claim.raw}")`,
        // Where the declaration goes is half the answer, and it differs by direction:
        // a passive sentence is satisfied by the named record, an active one only by
        // this record's own frontmatter.
        remedy: `declare simt-supersedes: [{ adr: "${claim.passive ? (id ?? 'ADR-NNN') : targetAdr}", ruling: ${claim.ruling ?? 1} }] in ${claim.passive ? `${targetAdr}'s` : 'this ADR\'s'} frontmatter`,
      });
    }
  }
  return { ok: findings.length === 0, findings };
}

/**
 * Lint all ADR records in a decisions directory.
 *
 * Duplicate ids are a lint finding, not a silent keep-first: two files claiming
 * one number means `byId` answers for only one of them, and the reader of the
 * other gets a record the index cannot see. The kept record is the first in
 * numeric filename order — the same one the loader keeps — so lint and load
 * never name different winners.
 */
export async function lintDecisions(decisionsDir, { historicalCutoff = 0 } = {}) {
  const names = (await readdir(decisionsDir).catch(() => [])).filter((n) => /^ADR-\d{3,}-.*\.md$/i.test(n)).sort();
  const findings = [];
  const seen = new Map();
  // The directory's declarations, read once and keyed by the record that makes them:
  // a prose reference is satisfied by the named record actually declaring that it
  // replaces this record's ruling.
  const texts = new Map();
  // Keyed by the record that declares, which is the record a passive sentence names:
  // a third record declaring the same pair is not evidence for that sentence.
  const declarationsByAdr = new Map();
  for (const file of names) {
    const text = await readFile(join(decisionsDir, file), 'utf8').catch(() => '');
    texts.set(file, text);
    const id = /^(ADR-\d{3,})/i.exec(file)?.[1];
    if (id === undefined) continue;
    const entries = parseDecisionFrontmatter(text).supersedes.filter((e) => e.adr !== null);
    if (entries.length > 0) declarationsByAdr.set(canonicalId(id), entries);
  }
  for (const file of names) {
    const named = /^(ADR-\d{3,})/i.exec(file)?.[1];
    const id = named === undefined ? null : canonicalId(named);
    if (id !== null) {
      if (seen.has(id)) {
        findings.push({
          file,
          id,
          status: 'duplicate-decision-id',
          detail: `decision id ${id} is claimed by ${seen.get(id)} and ${file}; the index only sees the first`,
          remedy: 'renumber the newer record to a free number, then rerun the check',
        });
        continue;
      }
      seen.set(id, file);
    }
    const text = texts.get(file) ?? '';
    findings.push(...lintDecision(text, { file, historicalCutoff, declarationsByAdr }).findings);
  }
  return { ok: findings.length === 0, findings };
}

export async function lintDecisionCorpus(root, options = {}) {
  const { lintDecisionAuthority } = await import('../decisions/authority.mjs');
  return lintDecisionAuthority(root, options);
}
