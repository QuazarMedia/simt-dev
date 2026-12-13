// The `--line` status cache.
//
// `status --line` is for shell prompts, tmux and agent status lines: it must
// answer in well under 50 ms, which rules out everything `check` does (rule
// loading, projection, gate probing). So `check` — the one command that
// already measures all of it — writes `.simt/local/check.json` when it runs
// plain, and `--line` reads only that file plus one `git rev-parse HEAD` to
// notice new commits. No fingerprint, no rule reads, no capability probe.
//
// Six honesties, each a failure this module refuses to be:
//
//   - The cache is local state, never content (the same standing as the
//     journal, the ledger and the index). Writers that change files `check`
//     reads (`init`, `sync`, `upgrade`, `hooks install`, `undo`) delete it
//     when they apply, so the line goes back to "no cache" instead of
//     reporting the tree as it was. Hand edits between checks are the
//     documented blind spot: the line is the gate state *as of the last
//     check*, and marks itself stale only when HEAD moved.
//   - Every reader asks `readCheckState`, never the file. A record taken before
//     the first commit has no head to compare, and a test that skipped it when
//     either side was null kept that record current for ever: the line stayed
//     `PASS` after a commit replaced the tree it described. The comparison
//     lives in one function because `pr-body` and the agent prompt each
//     reimplemented the read without it.
//   - Only a plain run writes it. A run that scopes the gate or changes what it
//     reads (`--changed`, `--surfaces`, `--frozen`, `--baselines`, `--dry-run`)
//     answers a different question, and recording its answer made the line report
//     `FAIL` for a repository whose default gate passes.
//   - Writing is best-effort. The record is a convenience for prompts; a
//     read-only `.simt/local` must not turn a green gate into an exit 1.
//   - A blocking finding that fits no slot still fails the line. The version
//     pin, an invalid rule, a bad gate cwd — none of these is rules, hooks
//     or gates-count, and a line that showed all slots green while the gate
//     fails would be the lie prompts are for. So PASS/FAIL is carried
//     explicitly rather than inferred from the symbols.
//   - The write is atomic (tmp + rename) and fixed-size: only counts and
//     booleans are stored, never findings, so a huge gate still leaves a
//     ~200-byte file and a killed `check` never leaves half a document.

import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { readHooksState, wantsShim } from './compare/hooksstate.mjs';
import { gateList } from './manifest/schema.mjs';
import { CLI } from './name.mjs';
import { LOCAL_DIR } from './state.mjs';
import { gitText } from './sys/git.mjs';

const CACHE_FILE = join(LOCAL_DIR, 'check.json');
const CACHE_VERSION = 1;

/**
 * The commit the cached state was measured at, or null when git cannot say
 * (not a repository, no commits yet, git missing). Null is trust, not failure:
 * without a HEAD there is nothing to compare, and refusing the line would
 * make exported trees — the ones with no `.git` at all — unreportable.
 */
export async function currentHead(root) {
  try {
    return await gitText(root, ['rev-parse', 'HEAD']);
  } catch {
    return null;
  }
}

function cachePath(root) {
  return join(root, CACHE_FILE);
}

/**
 * The flags under which `check` answers a different question from the gate: a narrower
 * scope, or a different set of inputs. `dryRun` is here although `check` ignores it,
 * because a flag that changes nothing is still not the run a prompt means to describe.
 */
const NOT_PLAIN = ['changed', 'surfaces', 'frozen', 'baselines', 'dryRun'];

/** Whether a `check` run is the gate itself, the only run whose answer the record may hold. */
export function isPlainRun(flags) {
  return NOT_PLAIN.every((flag) => flags?.[flag] === undefined || flags[flag] === false);
}

/**
 * Whether `root` is a place this tool keeps state: it holds a manifest, or it is the top
 * of a repository. `check src` and `check --root ./typo` name directories that are
 * neither, and a record written there is a `.simt/` the repository never asked for.
 */
export function keepsState(root, hasManifest) {
  return hasManifest || existsSync(join(root, '.git'));
}

/**
 * Add the when and the where to a check-measured summary. The summary itself
 * is built by `check`, which is the only command that measures all of it;
 * this only stamps it.
 */
export async function buildCacheRecord(root, summary) {
  return {
    version: CACHE_VERSION,
    at: Date.now(),
    head: await currentHead(root),
    rulesOk: summary.rulesOk,
    hooksOk: summary.hooksOk,
    gatesRun: summary.gatesRun,
    gatesTotal: summary.gatesTotal,
    blocking: summary.blocking,
    warnings: summary.warnings,
  };
}

/** Atomically replace the cache. A killed `check` leaves the previous record, not half of one. */
export async function writeCheckCache(root, record) {
  const path = cachePath(root);
  await mkdir(join(root, LOCAL_DIR), { recursive: true });
  const body = `${JSON.stringify(record)}\n`;
  const tmp = `${path}.tmp-${process.pid}`;
  await writeFile(tmp, body, 'utf8');
  await rename(tmp, path);
}

/**
 * Record a plain run's summary, and say so when that cannot be done. The answer is the
 * note to print, or null: a gate whose verdict was already reached must not change it
 * because a directory under `.simt/` is read-only.
 */
export async function recordCheck(root, summary) {
  try {
    await writeCheckCache(root, await buildCacheRecord(root, summary));
    return null;
  } catch (error) {
    return `check result not recorded (${error.code ?? error.message}); the verdict above stands. `
      + `Make ${LOCAL_DIR} writable so \`${CLI} status --line\` can report it`;
  }
}

/** The last record `check` wrote, or null when it never ran (or a writer invalidated it). */
export async function readCheckCache(root) {
  // The pre-move cache is deliberately not read. It is disposable state, so a cache
  // left at `.simt/check.json` has no information worth recovering, and reading it would
  // keep a stale record alive after the move that retired it. `check` rebuilds the new
  // one; the old file is also still in TREE_EXCLUDES so it cannot enter a tree id.
  let raw;
  try {
    raw = await readFile(cachePath(root), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  try {
    const record = JSON.parse(raw);
    if (record.version !== CACHE_VERSION) return null;
    return record;
  } catch {
    // A damaged cache is no cache: the next `check` rewrites it, and a prompt
    // that refused to render over a corrupt byte would stay broken until then.
    return null;
  }
}

/**
 * The record and whether it still describes the commit the repository is at.
 *
 * Stale is "HEAD is known and is not the head the record was taken at", and a record
 * taken before any commit has no head to match. Where git cannot answer there is
 * nothing to compare and the record stands, so an exported tree still reports. A caller
 * that has already asked git passes `head` rather than spawning it a second time.
 *
 * @param {string} root
 * @param {{head?: string|null}} [known]
 * @returns {Promise<{record: object|null, stale: boolean}>}
 */
export async function readCheckState(root, { head } = {}) {
  const record = await readCheckCache(root);
  if (record === null) return { record: null, stale: false };
  const now = head === undefined ? await currentHead(root) : head;
  return { record, stale: now !== null && record.head !== now };
}

/**
 * Forget the cached state. Called by writers that change files `check` reads,
 * after they apply — never on preview or dry-run, where nothing changed and
 * the record is still true.
 */
export async function invalidateCheckCache(root) {
  try {
    await unlink(cachePath(root));
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
}

/**
 * The hooks slot of the line: every declared gate routed through a current
 * shim. A repository that declares no gate has nothing to enforce, so the
 * slot is vacuously true rather than forever red (the same answer `init`
 * prints in prose). Gates run/total is counted by `check` from the runnable
 * verdicts, not here: routing and runnability are different slots.
 */
export async function hooksSummary(root, manifest, exists, ctx = null) {
  const declared = [...gateList(manifest, 'preCommit'), ...gateList(manifest, 'prePush')];
  const evidence = manifest?.gates?.evidence === 'warn' || manifest?.gates?.evidence === 'block';
  if (declared.length === 0 && !evidence) return { ok: true };
  const state = await readHooksState(root, { declaresGate: (event) => wantsShim(manifest, exists, event), ctx });
  return { ok: state.complete };
}

/**
 * One line, always: `simt PASS ✓rules ✓hooks 3/3gates`, longest honest case
 * `simt FAIL ✗rules ✗hooks 0/12gates ⚠9 stale`. Counts stay small because they
 * count gates and warnings, never findings; the ≤ 60-char budget is asserted
 * on a synthetic worst case, not on the hope that gates stay few.
 *
 * A record that no longer describes the commit cannot say `PASS`: it reports
 * what the tree was, and a pass for a tree that has since changed is exactly the
 * line a prompt must not print. A failure stays `FAIL` and says `stale`, because
 * a known failure is not cleared by a commit nobody has checked.
 */
export function renderStatusLine(record, stale, { watchRunning = false } = {}) {
  const outcome = record.blocking !== 0 ? 'FAIL' : stale ? 'STALE' : 'PASS';
  const rules = record.rulesOk ? '✓rules' : '✗rules';
  const hooks = record.hooksOk ? '✓hooks' : '✗hooks';
  let line = `simt ${outcome} ${rules} ${hooks} ${record.gatesRun}/${record.gatesTotal}gates`;
  if (record.warnings > 0) line += ` ⚠${record.warnings}`;
  if (stale && outcome === 'FAIL') line += ' stale';
  if (watchRunning && line.length + 6 <= 60) line += ' watch';
  return line;
}
