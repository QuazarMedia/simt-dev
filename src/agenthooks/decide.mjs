// What a policy decides, given facts and one session's overrides.
//
// Pure, so the whole decision is testable without a harness: hand it the facts a
// renderer would extract and an environment, and it answers. The filesystem is
// consulted in `factsFor` for exactly the facts a payload cannot carry — whether a
// file holds bytes this tool generates, who has leased it (ADR-101), and what the
// author's git aliases expand to (ADR-104) — and nothing else decides from disk.
//
// Two properties are deliberate and both are about an author standing still:
//
// Every matching policy is reported, not the first. `git push --force` is a push and a
// rewrite; a build that stopped at the first match would let `SIMT_ALLOW=push` lift the
// approval rule and carry a force-push through, because the rewrite rule was never
// consulted. Lifting a policy lifts that policy.
//
// No fact is not a violation. A payload whose shape we did not read — a harness that
// renamed a tool, an agent writing through some tool we have never seen — yields no
// command and no path, and the decision is to say nothing. Turning "we do not
// understand this" into "blocked" makes the hook a false-positive machine, and a hook
// that blocks real work is uninstalled the same afternoon.

import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';

import { lineRangeOf, parse, regionSpans } from '../projection/markers.mjs';
import { activeLeases, canonicalLeasePath, leaseCovers, readLeases, toV2 } from '../lease.mjs';
import { coreIgnoreCase } from '../repo-root.mjs';
import { customPolicyIds, evaluateCustomRules, readAgentHooksConfig } from './custom.mjs';
import { ALLOW_ENV, EVENTS, POLICY_IDS, SESSION_ENV, policiesFor } from './policy.mjs';
import { applyAliases, commandFacts, GIT_BUILTINS, invocationFromFact } from './shell.mjs';

/**
 * The policies this session has lifted, and the names in `SIMT_ALLOW` that are not
 * policies at all.
 */
export function overrides(env = {}, extraIds = []) {
  const raw = env[ALLOW_ENV];
  const named = typeof raw === 'string' ? raw.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const known = new Set([...POLICY_IDS, ...extraIds]);
  return {
    ids: new Set(named.filter((n) => known.has(n))),
    unknown: named.filter((n) => !known.has(n)),
  };
}

/**
 * Whether one row applies to the facts. A row with no matcher reads the facts itself.
 *
 * `env` is only consulted by `lease`, which is the one row asking who is doing this
 * rather than what is being done — and the one row with a fact the payload never
 * carries: an unreadable claim file denies a write, but a shell command with no file
 * fact is not an edit (ADR-101 ruling 4).
 *
 * A command row is judged on the normalised facts when they exist: the shell tokenised,
 * wrappers unwrapped, each git invocation reduced to subcommand and options (ADR-104).
 * When the command could not be tokenised, or the facts were never normalised at all —
 * a test that hands `decide` a bare command string — the row's regex runs instead, so
 * a parse failure and a pre-normalised fact are both judged the way they were before
 * the normaliser existed.
 */
function applies(row, facts, env) {
  if (row.inspects === 'command') {
    if (typeof facts.command !== 'string') return false;
    if (facts.shell !== null && facts.shell !== undefined && facts.shell.parsed === true) {
      const normalised = Array.isArray(facts.shell.facts) ? facts.shell.facts : [];
      const hasShellWrites = Array.isArray(facts.shell.writes) && facts.shell.writes.length > 0;
      const hasConfigEnv =
        Array.isArray(facts.shell.assigns) &&
        facts.shell.assigns.some(([k]) => k === 'GIT_CONFIG_PARAMETERS' || /^GIT_CONFIG_KEY_\d+$/.test(k));
      // A failed alias lookup leaves an unexpanded subcommand looking like a builtin; the
      // facts are partial, so the text is the only complete evidence (ADR-196).
      if ((normalised.length > 0 || hasShellWrites || hasConfigEnv) && facts.shell.aliasLookupFailed !== true) {
        return row.match(facts, env);
      }
      // A command can tokenise and still produce no fact: `busybox git push` parses as a
      // wrapper plus arguments, so the push row has nothing to match. The token stream,
      // not the raw text, says whether a wrapper could be hiding one: a quoted
      // `"git rebase"` is a single argument to grep, and `echo --no-verify` is text, not
      // a git option (ADR-017). A caller that hands over a shell fact with no names keeps
      // the regex fallback, because it carried no token stream to read.
      const names = facts.shell.names;
      if (Array.isArray(names) && !names.includes('git') && !names.includes('rm')) return false;
      return row.regex !== null && row.regex.test(facts.command);
    }
    return row.regex !== null && row.regex.test(facts.command);
  }
  if (row.inspects === 'write') {
    // A file carrying a region denies only an edit that touches it: an Edit outside
    // the markers, a Write that keeps the region bytes, or a patch whose hunks miss
    // the span is the author's own text. No edit detail means the
    // location is unknown, which still denies.
    return (facts.writes ?? []).some(
      (w) => w.generated !== null && w.generated !== undefined && w.touches !== false,
    );
  }
  if (row.inspects === 'lease') {
    const writes = facts.writes ?? [];
    if (writes.length === 0) return false;
    if (facts.leaseError) return true;
    const session = typeof env[SESSION_ENV] === 'string' ? env[SESSION_ENV] : '';
    return writes.some((w) =>
      Array.isArray(w.leases) ? w.leases.some((l) => l.session !== session) : Boolean(w.lease && w.lease.session !== session),
    );
  }
  return false;
}

/**
 * The environment the override is read from: the hook's own, with a `SIMT_ALLOW`
 * the command itself carries taking its place.
 *
 * A denial names the override, and the spelling a shell gives it is a leading
 * assignment — `SIMT_ALLOW=push git push`. The hook decides before the command runs,
 * so it cannot read the environment the command will have; it reads the spelling
 * instead, which is the same value and is visible in the command a reviewer sees.
 * The assignment shadows the process value the way a shell prefix shadows the
 * inherited environment, and a later assignment in the command list wins the way a
 * later one does. Only `SIMT_ALLOW` is read from the command: the session a lease
 * compares is the session the hook runs in, and a spelling inside a command is not
 * a session.
 */
function overrideEnv(facts, env) {
  const shell = facts.shell;
  if (shell === null || shell === undefined || shell.parsed !== true) return env;
  // One override has one scope. Reading only the last assignment flattened the command
  // list, so `SIMT_ALLOW=push git push && git push` lifted both invocations: the second
  // never carried the override and the reviewer saw a single grant. The scope is now the
  // invocations' own assignments, and an override is applied only when every invocation
  // carries the same one. Anything else is indeterminate, which leaves the denial in
  // place rather than widening authority to a command that was never covered.
  const invocations = Array.isArray(shell.facts) && shell.facts.length > 0
    ? shell.facts
    : [{ assigns: Array.isArray(shell.assigns) ? shell.assigns : [] }];
  const values = invocations.map((fact) => {
    const assigns = Array.isArray(fact.assigns) ? fact.assigns : [];
    for (let i = assigns.length - 1; i >= 0; i -= 1) {
      if (assigns[i][0] === ALLOW_ENV) return assigns[i][1];
    }
    return null;
  });
  const present = values.filter((value) => value !== null);
  if (present.length === 0) return env;
  if (present.length !== values.length) return env;
  if (new Set(present).size !== 1) return env;
  return { ...env, [ALLOW_ENV]: present[0] };
}

/**
 * The decision for one event.
 *
 * `blocked` and `lifted` are ids, not rows, because the caller prints them and an id is
 * what a reader types into `SIMT_ALLOW`. The messages carry their own override hint, so
 * a denial is actionable without the reader knowing the variable exists.
 */
export function decide({ event = EVENTS[0], facts = {}, env = {}, config = null } = {}) {
  const cfg = config ?? facts.agentHooks ?? null;
  const policiesMode = cfg?.policies ?? {};
  const extraIds = customPolicyIds(cfg);
  const { ids: lifted, unknown } = overrides(overrideEnv(facts, env), extraIds);
  const matched = policiesFor(event).filter((p) => applies(p, facts, env));
  const customMatched = evaluateCustomRules({ event, facts, config: cfg });

  const blocked = [];
  const warned = [];
  const liftedIds = [];
  const messages = [];
  const warnings = [];
  const adrs = [];

  for (const p of matched) {
    const mode = policiesMode[p.id] ?? 'deny';
    if (mode === 'off') continue;
    if (lifted.has(p.id)) {
      liftedIds.push(p.id);
      continue;
    }
    const detail = typeof p.detail === 'function' ? p.detail(facts, env) : null;
    const body = detail ? `${p.message} ${detail}` : p.message;
    if (mode === 'warn') {
      warned.push(p.id);
      warnings.push(`${body} (override: ${ALLOW_ENV}=${p.id})`);
      continue;
    }
    blocked.push(p.id);
    messages.push(`${body} (override: ${ALLOW_ENV}=${p.id})`);
    adrs.push(p.adr);
  }

  for (const c of customMatched) {
    if (lifted.has(c.id)) {
      liftedIds.push(c.id);
      continue;
    }
    const body = c.adr ? `${c.message} (${c.adr})` : c.message;
    if (c.action === 'warn') {
      warned.push(c.id);
      warnings.push(`${body} (override: ${ALLOW_ENV}=${c.id})`);
      continue;
    }
    blocked.push(c.id);
    messages.push(`${body} (override: ${ALLOW_ENV}=${c.id})`);
    if (c.adr) adrs.push(c.adr);
  }

  return {
    event,
    decision: blocked.length > 0 ? 'deny' : 'allow',
    blocked,
    warned,
    warnings,
    lifted: liftedIds,
    unknown,
    messages,
    adrs,
  };
}

/** Whether this file's bytes are generated: a region this tool writes, or a submodule. */
function holdsRegion(text) {
  // Both marker styles, because the region is written in whichever one the file's own
  // syntax allows — `<!-- simt:begin -->` in markdown, `# simt:begin` in an
  // .editorconfig. A malformed region is still a region: a begin marker with no end is
  // the file somebody has already been editing by hand.
  return parse(text).status !== 'absent' || parse(text, 'hash').status !== 'absent';
}

const submoduleCache = new Map();

/** The submodule paths `.gitmodules` declares, as repository-relative directories (mtime-cached). */
async function submodules(root) {
  const path = join(root, '.gitmodules');
  let mtimeMs = null;
  try {
    mtimeMs = (await stat(path)).mtimeMs;
  } catch {
    submoduleCache.set(root, { mtimeMs: null, dirs: [] });
    return [];
  }
  const cached = submoduleCache.get(root);
  if (cached && cached.mtimeMs === mtimeMs) return cached.dirs;
  const text = await readFile(path, 'utf8').catch(() => null);
  const dirs = text === null
    ? []
    : text
        .split('\n')
        .map((line) => /^\s*path\s*=\s*(.+?)\s*$/.exec(line))
        .filter(Boolean)
        .map((m) => m[1].replace(/\/+$/, ''));
  submoduleCache.set(root, { mtimeMs, dirs });
  return dirs;
}

/**
 * Why this path is not the author's to write, or null when it is.
 *
 * The reason is returned rather than a boolean because the two answers are different
 * facts and the author of a fix needs to know which one applies: a region is repaired by
 * editing its source, a submodule by committing in the other repository.
 */
export async function generatedBytes(root, file) {
  const fact = await generatedFact(root, file, null);
  return fact.generated;
}

/** Split an `old_string` into its occurrences, each as a line range. */
function occurrences(text, needle) {
  if (typeof needle !== 'string' || needle === '') return [];
  const ranges = [];
  let from = 0;
  for (;;) {
    const index = text.indexOf(needle, from);
    if (index === -1) return ranges;
    ranges.push(lineRangeOf(text, index, needle.length));
    from = index + Math.max(1, needle.length);
    if (ranges.length > 64) return ranges;
  }
}

function rangesOverlap(a, b) {
  return a.start <= b.end && a.end >= b.start;
}

/** Line ranges an apply_patch body rewrites, per `@@ -a,b +c,d @@` headers. */
function patchRanges(patch) {
  const ranges = [];
  let numbered = false;
  let unnumbered = false;
  for (const line of String(patch ?? '').split('\n')) {
    const m = /^@@\s*(?:-(\d+)(?:,(\d+))?\s*\+(\d+)(?:,(\d+))?)?\s*@@/.exec(line.trim());
    if (m === null) continue;
    if (m[1] === undefined) {
      unnumbered = true;
      continue;
    }
    numbered = true;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    ranges.push({ start, end: start + Math.max(count, 1) - 1 });
  }
  return { ranges, numbered, unnumbered };
}

/**
 * Whether an edit touches the generated region in `current`.
 *
 * `edit` is what a renderer extracted beside the path: `old_string`/`edits` for an
 * in-place replacement, `content` for a whole-file Write, `patch` for an
 * apply_patch body. Unknown shapes deny: without a location the check cannot prove
 * the edit is outside. A malformed region also denies, because its span is unknown.
 */
function touchesRegion(current, edit = {}) {
  const { malformed, spans } = regionSpans(current);
  if (spans.length === 0) return false;
  if (malformed) return true;
  const needles = [];
  if (typeof edit?.old_string === 'string') needles.push(edit.old_string);
  for (const e of edit?.edits ?? []) {
    if (e && typeof e.old_string === 'string') needles.push(e.old_string);
  }
  if (needles.length > 0) {
    // An `old_string` the file does not contain is an edit that changes nothing:
    // no overlap, so no denial. Every occurrence is checked because the tool
    // replaces all of them or the first, depending on the harness, and either way
    // one overlap is enough to touch the region.
    return needles.some((needle) => {
      const found = occurrences(current, needle);
      if (found.length === 0) return false;
      return found.some((range) => spans.some((span) => rangesOverlap(range, span)));
    });
  }
  if (typeof edit?.content === 'string') {
    // A Write replaces the whole file: it touches the region only when the region
    // bytes change. Each style present before must still be present with the same
    // body afterwards.
    for (const style of ['html', 'hash']) {
      const before = parse(current, style);
      if (before.status !== 'ok') continue;
      const after = parse(edit.content, style);
      if (after.status !== 'ok' || after.body !== before.body) return true;
    }
    return false;
  }
  if (typeof edit?.patch === 'string') {
    const { ranges, numbered } = patchRanges(edit.patch);
    if (!numbered) return true;
    return ranges.some((range) => spans.some((span) => rangesOverlap(range, span)));
  }
  return true;
}

/**
 * Why this path is not the author's to write, with whether the edit touches it.
 *
 * `edit` is the renderer's detail beside the path (possibly empty). Submodule
 * writes always touch: another repository owns every byte under its directory.
 */
async function generatedFact(root, file, edit = null, knownSubmodules = null) {
  const abs = resolve(root, file);
  const text = await readFile(abs, 'utf8').catch(() => null);
  if (text !== null && holdsRegion(text)) {
    return { path: file, generated: 'region', touches: touchesRegion(text, edit ?? {}) };
  }
  const rel = relative(resolve(root), abs);
  if (!rel.startsWith('..')) {
    const inside = knownSubmodules ?? await submodules(root);
    if (inside.some((dir) => rel === dir || rel.startsWith(`${dir}/`))) {
      return { path: file, generated: 'submodule', touches: true };
    }
  }
  return { path: file, generated: null, touches: false };
}

const aliasCache = new Map();

function mtimeOrNull(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function aliasCacheKey(root) {
  const repoCfg = join(root, '.git', 'config');
  const globalCfg = process.env.GIT_CONFIG_GLOBAL || join(homedir(), '.gitconfig');
  const xdgCfg = join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'git', 'config');
  return `${mtimeOrNull(repoCfg) ?? 'x'}:${mtimeOrNull(globalCfg) ?? 'x'}:${mtimeOrNull(xdgCfg) ?? 'x'}:${process.env.PATH ?? ''}`;
}

/**
 * The author's git aliases, name to value, as `git config` spells them.
 *
 * Cached per root against config mtimes and PATH so repeated hook evaluations in
 * persistent runtimes avoid spawning `git config` on every call.
 */
function gitAliases(root) {
  const key = aliasCacheKey(root);
  const cached = aliasCache.get(root);
  if (cached && cached.key === key) return cached.result;

  const result = spawnSync('git', ['-C', root, 'config', '--get-regexp', '^alias\\.'], {
    encoding: 'utf8',
    timeout: 1000,
  });
  const aliases = new Map();
  for (const line of String(result.stdout ?? '').split('\n')) {
    const m = /^alias\.(\S+)\s+(.*)$/.exec(line);
    if (m !== null) aliases.set(m[1], m[2]);
  }
  // A status of 1 means "no aliases configured"; a timeout or a missing git is a lookup
  // that could not finish. Both leave a map, and only the second means the map is partial.
  const failed = result.error !== undefined || result.status === null;
  const entry = { aliases, failed };
  if (!failed) aliasCache.set(root, { key, result: entry });
  return entry;
}

/**
 * The normalised command facts the table asks about: the shell tokenised, wrappers
 * unwrapped, each git or rm invocation reduced to what it runs.
 *
 * A subcommand git does not ship may be the author's alias, and what it expands to is
 * read from their git configuration - the one step in this path that leaves the
 * module. A command that cannot be tokenised is marked, not dropped: the policies fall
 * back to their regex rather than seeing nothing (ADR-104).
 */
async function normalizeCommand(root, command) {
  const parsed = commandFacts(command); // non-null: `command` is a string here
  if (parsed === null || !parsed.parsed) return { parsed: false };
  if (parsed.facts.some((f) => f.kind === 'git' && !GIT_BUILTINS.has(f.sub))) {
    const lookup = gitAliases(root);
    parsed.facts = applyAliases(parsed.facts, lookup.aliases);
    if (Array.isArray(parsed.invocations)) {
      const nonGit = parsed.invocations.filter((inv) => inv.bin !== 'git');
      const gitInvs = parsed.facts.filter((f) => f.kind === 'git').map((f) => invocationFromFact(f));
      parsed.invocations = [...nonGit, ...gitInvs];
    }
    if (lookup.failed && parsed.facts.some((f) => f.kind === 'git' && !GIT_BUILTINS.has(f.sub))) {
      parsed.aliasLookupFailed = true;
    }
  }
  return parsed;
}

/** A write entry is a path string or a `{path, ...edit}` row from a renderer. */
function splitWrite(entry) {
  if (typeof entry === 'string') return { path: entry, edit: {} };
  if (entry && typeof entry === 'object' && typeof entry.path === 'string') {
    const { path, ...edit } = entry;
    return { path, edit };
  }
  return null;
}

function worktreeMainRoot(root) {
  try {
    const dotGit = join(root, '.git');
    if (!statSync(dotGit).isFile()) return null;
    const text = readFileSync(dotGit, 'utf8');
    const match = /^gitdir:\s*(.+)$/m.exec(text);
    if (!match) return null;
    const gitdir = resolve(root, match[1].trim());
    if (!gitdir.includes('/worktrees/') && !gitdir.includes('\\worktrees\\')) return null;
    return dirname(dirname(dirname(gitdir)));
  } catch {
    return null;
  }
}

/** Turn a renderer's extraction into the facts the table asks about. */
export async function factsFor(root, { command = null, writes = [], cwd = null } = {}) {
  // Shell facts, read only when the payload carried a command: the same "pay for what
  // you use" rule as the lease facts below, which a payload with no command cannot touch.
  const shell = typeof command === 'string' ? await normalizeCommand(root, command) : null;
  const baseCwd = cwd ?? root;
  const combined = [...writes.filter(Boolean)];
  if (shell?.parsed === true && Array.isArray(shell.writes) && shell.writes.length > 0) {
    const seen = new Set(combined.map((entry) => resolve(baseCwd, typeof entry === 'string' ? entry : entry.path)));
    for (const target of shell.writes) {
      const abs = resolve(baseCwd, target);
      if (seen.has(abs)) continue;
      seen.add(abs);
      combined.push({ path: abs });
    }
  }
  const knownSubmodules = combined.length > 0 ? await submodules(root) : null;
  const resolved = await Promise.all(
    combined.map(async (entry) => {
      const split = splitWrite(entry);
      if (split === null) return { path: String(entry), generated: null, touches: false };
      const fact = await generatedFact(root, split.path, split.edit, knownSubmodules);
      return { ...fact, edit: split.edit };
    }),
  );
  // Lease facts, read only when the payload named a file to write: the claim file is
  // irrelevant to a shell command, and a payload with no file pays nothing for a
  // feature it cannot touch. Expired claims are dropped here because the hook runs
  // now, so a TTL needs no sweeper; ownership is left whole because `decide` is the
  // one that knows which session is asking (ADR-101 ruling 3).
  const agentHooks = readAgentHooksConfig(root);
  if (resolved.length === 0) return { command, writes: resolved, leaseError: null, shell, agentHooks };
  const ignoreCase = coreIgnoreCase(root);
  for (const w of resolved) {
    w.relPath =
      canonicalLeasePath(root, w.path, { ignoreCase }) ??
      relative(resolve(root), resolve(root, w.path)).replaceAll('\\', '/');
  }
  const read = await readLeases(root);
  if (read.error !== null) return { command, writes: resolved, leaseError: read.error, shell, agentHooks };
  const mainRoot = worktreeMainRoot(root);
  const mainRead = mainRoot !== null && mainRoot !== root ? await readLeases(mainRoot) : null;
  if (mainRead && mainRead.error !== null) return { command, writes: resolved, leaseError: mainRead.error, shell, agentHooks };

  const canonicalize = (baseRoot, leases) =>
    activeLeases(leases).map((l) => {
      const v2 = toV2(l);
      const canonicalId = canonicalLeasePath(baseRoot, l.path, { ignoreCase }) ?? l.path;
      return {
        ...l,
        path: canonicalId,
        resource: { ...v2.resource, id: canonicalId },
      };
    });
  const localLeases = canonicalize(root, read);
  const parentLeases = mainRead ? canonicalize(mainRoot, mainRead) : [];

  for (const w of resolved) {
    const rel = w.relPath;
    const matches = rel === null ? [] : localLeases.filter((l) => leaseCovers(l, rel));
    if (parentLeases.length > 0) {
      const parentRel = canonicalLeasePath(mainRoot, resolve(root, w.path), { ignoreCase });
      if (parentRel !== null) {
        matches.push(...parentLeases.filter((l) => leaseCovers(l, parentRel)));
      }
    }
    w.leases = matches;
    w.lease = w.leases[0] ?? null;
  }
  return { command, writes: resolved, leaseError: null, shell, agentHooks };
}
