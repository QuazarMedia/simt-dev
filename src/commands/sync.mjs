// simt sync --yes — write the generated regions.
// simt check — the gate.
//
// They share plan/project.mjs so they can never disagree about what the regions
// should contain. sync decides whether to act; check decides severity and exit
// code. sync never pushes and never commits (ADR-001).
//
// Two properties come from writing several targets rather than one:
//
//   - ALL-OR-NOTHING. A malformed region in any target refuses the whole run, and
//     the refusal happens before the first write. Appending a second region to a
//     document with a broken one would duplicate every rule while reporting
//     success; writing the good targets and skipping the bad one would leave the
//     repo half-adopted with no record of which half.
//   - EVERY WRITE IS REPORTED. Silently syncing AGENTS.md and not mentioning the
//     three `.mdc` rules would let a reader believe a repo is fully current when
//     only the file they happened to open is.

import { mkdir, readFile, stat, symlink, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { EXIT, emit, emitJson, fail, isJson, note, writeMode } from '../output/index.mjs';
import { repoContext } from '../context.mjs';
import { plan, checkTargets, checkTarget, select, pointerTargets, pointerState } from '../projection/project.mjs';
import { manifestDrift, readManifest, unrunnableGates, buildManifest, writeManifest, withGenerated, manifestText, manifestPath, gateList, unknownKeys } from '../projection/manifest.mjs';
import { diffField, emitDiffs, readBefore } from '../diff.mjs';
import { readWorktreeState } from '../index/live.mjs';
import { readCapability } from '../hooks/capability.mjs';
import { resolveGateCwd } from '../hooks/cwd.mjs';
import { ecosystemFindings } from '../ecosystem/records.mjs';
import { surfacesLine } from '../projection/surfaces.mjs';
import { CLI, LOCK_FILE, MANIFEST_FILE, MANIFEST_LEGACY } from '../name.mjs';
import { assertVersionPin, packageVersion } from '../package-version.mjs';
import { resolvePacks } from '../packs.mjs';
import { commitJournal } from '../journal.mjs';
import { applyPlan, change } from '../write/plan.mjs';
import { hooksSummary, invalidateCheckCache, isPlainRun, keepsState, recordCheck } from '../status.mjs';
import { computeLock, readLock } from '../projection/lock.mjs';
import { withFindingCauses } from '../kernel/finding-causes.mjs';
import { runDeclaredChecks } from '../kernel/checks.mjs';
import { lintDecisionCorpus } from '../memory/decide.mjs';
import { loadDecisionAuthority } from '../decisions/authority.mjs';
import { planRepositoryIndexRefresh, repositoryIndexState } from '../decisions/index-doc.mjs';
import { knowledgeInputFindings } from '../knowledge/inputs.mjs';
import { planLint } from '../plan/lint.mjs';
import { loadFormat } from '../plan/template.mjs';
import { commandRoot } from '../repo-root.mjs';

/** Findings `sync` reports and does not fail on.
 *
 *  `pointer-unread` is a misaimed pointer whose reader this repository serves. `sync`
 *  must not refuse on it: the remedy is `simt sync --yes`, so a `sync` that blocked
 *  would be a gate whose remedy is the command being run — ADR-025 ruling 6's hazard, and
 *  worse than a noisy gate. `check` disagrees, and the reason is the whole of ADR-051.
 *
 *  `orphaned` is here for a stronger version of the same reason. A generated rule file
 *  whose surface now folds the rule into `AGENTS.md` cannot be repaired by any
 *  command: `sync` will not write it again, and ADR-021 ruling 6 forbids deleting
 *  it. Blocking on it would put every commit in every migrated repo behind a file
 *  only a human may remove, which is a gate nothing can satisfy and therefore worse
 *  than a gate that is merely noisy. It is reported, with the delete command in the
 *  remedy, and it does not fail.
 *
 *  A *missing* pointer is not reported at all: every editor that matters already reads
 *  `AGENTS.md`, and the pointer saves one symlink. A gate that goes red for it is a gate
 *  people learn to ignore. A *foreign* one — a real file or a real directory where the
 *  pointer belongs — is reported loudly with what is in the way, because that one is a
 *  decision somebody has to make. */
const GRAPH_ADVISORIES = ['dead-export', 'graph-coverage-warn', 'hub-fanin-warn', 'hub-fanout-warn'];
const DECISION_ADVISORY = 'decision-authority-warning';

export const SYNC_NON_BLOCKING = new Set([
  ...GRAPH_ADVISORIES,
  DECISION_ADVISORY,
  // An unknown manifest key is named, not failed, in both commands.
  // The manifest is the repository's file; a key this build does not read says the
  // repository is newer or older than the tool, and neither is something `sync` can
  // repair. It belongs in this set as well as `CHECK_NON_BLOCKING`, because the gate
  // may never tolerate a finding the writer blocks on.
  'manifest-unknown-key',
  'pointer-unread',
  'orphaned',
  'pack-unpinned',
  'budget',
  'budget-cut',
  'file-lines-warn',
  'check-unbuilt',
  // the tsconfig strictness findings. The base file is repo-owned —
  // init no longer writes it, so neither can `sync` — and both findings' remedies are
  // a decision about the repo's own compiler policy, not a missing file. Blocking on
  // them would fail every fresh TypeScript adoption over a file the tool does not write.
  'inert',
  'inconsistent',
  // The two `.github` files: written once by `init` at adoption, and a repo that
  // declines them is making a decision, not carrying a defect. `sync` offers,
  // `check` reports with the remedy, and neither fails the gate over the refusal.
  'optional',
]);

/**
 * Findings `check` reports and does not fail on.
 *
 *  A subset of `SYNC_NON_BLOCKING`, and the difference between the two sets is the whole
 *  of ADR-051. The same finding answers different questions in the two commands: `sync`
 *  writes the pointer, so refusing there names the command being run as the cure, while
 *  `check` is the gate CI runs and the one whose exit code a repository acts on — and a
 *  repository whose `CLAUDE.md` points at `README.md` has a reader reading nothing.
 *  Thirteen rule citations unread, `check` green, `compare` clean.
 *
 *  One set covering both commands is how the defect survived: the rule was written to
 *  keep `sync` quiet, and it quietly quieted `check` too — the writer's correct
 *  non-blocking finding silencing the gate's exit code. The first version of this fix
 *  reproduced that exactly, and a test asserting `check` exited 1 passed on a
 *  repository that was red for a missing `AGENTS.md`.
 *
 *  `orphaned` stays non-blocking in both. Nothing can satisfy it, in either command.
 */
// `pack-unpinned` is here and `pack-digest-mismatch` is not, which is the whole
// judgement. An unpinned pack still renders its rules correctly; what is missing
// is the record of which bytes were declared, and failing a gate over a field the
// tool does not require would fail every repository that vendored a pack and
// pinned it later. A pack whose bytes do not match its pin renders a region
// nobody can account for, so that one blocks.
//
// `budget` is here for the opposite reason, and it is a ruling rather than a patch
// (ADR-072). An over-budget finding says the projection is bigger than this repository
// said it would be, and the remedy is a decision about which rules to narrow — not a
// missing file. Nothing is cut: the projection is still in full mode, so a gate that
// failed here would be failing a repository for exceeding a ceiling it set itself,
// with no way to fix it except lowering the number it wrote down.
// `budget-cut` is here for the same reason and is the second half of the same ruling
// (ADR-083). It says the projection was cut to fit a ceiling this repository set, so the
// remedy is a decision about the number — and a cut the repository asked for by declaring
// a budget is the tool working, not a repository in need of a file.
// `inert` and `inconsistent` are here for: the base file is repo-owned,
// so the gate reports the state of the repo's own compiler policy without failing it.
// A fresh TypeScript adoption has neither file in a state the tool can repair, and a
// gate that reddens on a policy decision is one the repo satisfies by choosing, not by
// running a command.
// `optional` is here for: the two `.github` files (`simt-dev-check.yml`,
// `dependabot.yml`) are written once by `init` at adoption and are the repository's
// to decline. A repo without them gets the finding with its remedy, and the decision
// does not fail the gate.
export const CHECK_NON_BLOCKING = new Set([
  ...GRAPH_ADVISORIES,
  DECISION_ADVISORY,
  // An unknown manifest key is named, not failed: the repository owns the file, and a
  // key this build does not read is a fact about the version, not a broken gate.
  'manifest-unknown-key',
  'orphaned',
  'pack-unpinned',
  'budget',
  'budget-cut',
  'file-lines-warn',
  'check-unbuilt',
  'inert',
  'inconsistent',
  'optional',
]);

export async function syncCommand(positional, flags) {
  const root = commandRoot(flags, positional);
  const checkOnly = flags.check === true;
  const mode = writeMode(flags);

  const result = await plan(root, flags);

  // Before the rule branch, and named for what it is. An unknown surface id is a
  // misspelling in the manifest's `surfaces` list; reporting it as an unprojectable
  // `.mdc` rule sent the reader to a `simt-substitutions` block that has nothing to do
  // with the thing they typed. `check` reported the same problem correctly the whole
  // time, so this was a writer disagreeing with the gate about the same manifest.
  if (result.surfaceProblems.length > 0) {
    if (isJson(flags)) {
      emitJson({
        ok: false,
        command: 'sync',
        root,
        error: result.surfaceProblems[0],
        problems: result.surfaceProblems,
      });
    }
    for (const p of result.surfaceProblems) note(`PROBLEM ${p}`);
    return fail(
      `${result.surfaceProblems.length} surface(s) cannot be resolved (${result.surfaceProblems[0]})`,
      EXIT.FAIL,
      `fix the surface ids in the "surfaces" list of ${MANIFEST_FILE}, or remove the unknown one`,
    );
  }

  // A `.mdc` rule that cannot render is a defect in this build, not in the repo,
  // and projecting the rest would leave a family half-retired.
  if (result.mdcProblems.length > 0) {
    if (isJson(flags)) {
      emitJson({
        ok: false,
        command: 'sync',
        root,
        error: result.mdcProblems[0],
        problems: result.mdcProblems,
      });
    }
    for (const p of result.mdcProblems) note(`PROBLEM ${p}`);
    return fail(
      `${result.mdcProblems.length} canonical .mdc rule(s) cannot be projected (${result.mdcProblems[0]})`,
      EXIT.FAIL,
      `fix the reported substitution keys in ${MANIFEST_FILE}`,
    );
  }

  // A dangling cross-reference does not stop the projection: the region renders, and one
  // unreachable reference is a defect to report, not a reason to withhold the rest.
  for (const p of result.crossRefs ?? []) note(`PROBLEM ${p}`);

  const broken = result.targets.filter((t) => t.action === 'malformed');
  if (broken.length > 0) {
    const first = broken[0];
    if (isJson(flags)) {
      emitJson({
        ok: false,
        command: 'sync',
        root,
        error: first.reason,
        file: first.file,
        line: first.line,
        alsoBroken: broken.slice(1).map((t) => t.file),
      });
    }
    return fail(
      `${broken.length} file(s) have a malformed generated region (${first.file}: ${first.reason})`,
      EXIT.FAIL,
      `fix the markers at ${first.file}:${first.line}, then: ${CLI} sync --yes`,
    );
  }

  for (const n of result.notes) note(`note ${n}`);

  // Pointers are written after the rule files, and only when the target they point
  // at was actually produced. A `CLAUDE.md` pointing at an `AGENTS.md` that does not
  // exist yet is a broken symlink, and a broken symlink reads to Claude Code as a
  // missing CLAUDE.md with an error nobody sees.
  const pointerPlan = [];
  for (const p of pointerTargets(root, result.surfaces)) {
    const st = await pointerState(root, p);
    if (st.state === 'foreign') {
      // The measure is what is in the way, and it differs by kind: a file is destroyed by
      // the byte, a directory by the entry. Printing `undefined bytes` for the second
      // is how a directory went unreported for as long as it did.
      const size =
        st.entries === undefined
          ? `${st.bytes} bytes`
          : `${st.entries} ${st.entries === 1 ? 'entry' : 'entries'}`;
      note(`POINTER ${p.file}: ${st.detail} (${size}); left untouched, not replaced`);
      continue;
    }
    if (st.state === 'current') continue;
    // A *mispointed* pointer is one this tool wrote and this tool may repair: it is a
    // symlink, so it has no content, and the remedy printed by `check` for this exact
    // finding is `simt sync --yes`. Reporting a plan and then calling `symlink()` at
    // an existing path is `EEXIST` — which is what this did, and the remedy it offered
    // was `simt doctor`, which reports nothing about it. A command whose own remedy
    // crashes on the state it names has no remedy at all.
    //
    // Only a symlink is replaced. A regular file or a directory is somebody's work and
    // was `continue`d above, which is why the distinction is `state` and not a test of
    // existence.
    pointerPlan.push({ ...p, replace: st.state === 'mispointed' });
  }

  const targets = result.targets.map((t) => ({
    file: t.file,
    surface: t.surface ?? 'agents',
    action: t.action,
    bytes: t.bytes,
    previousBytes: t.previousBytes,
  }));
  const changed = result.targets.filter((t) => t.action !== 'unchanged');
  const pointersAdded = pointerPlan.map((p) => p.path);

  // The manifest is the second file this tool writes into a repository it does not own,
  // and for two releases it was the only generated file with no path back to correct:
  // `check` refused on a stale generated field and named `init --yes`, while `sync` -
  // the command whose whole job is regenerating what this tool owns - reported
  // "already current; nothing written". Both statements were true of the same
  // repository, and all fourteen adopted repositories were in that state at once.
  //
  // One reason and one place, so `check`'s remedy and this plan cannot drift: the
  // field set is `GENERATED_KEYS`, and the values come from the same `buildManifest`
  // call `manifestDrift` compares against. A repair built from a second copy of
  // either would pass its own test and leave the gate still red.
  //
  // `reformatted` is repaired too, and only when the repository has said the file is
  // not prose: `simt.json` listed in `.prettierignore` is the repo stating that no
  // formatter will take these bytes back.
  //
  // Without that condition there are two wrong answers. Repairing unconditionally
  // means every `format` run rewrites a file the commit just wrote - a permanently
  // dirty working tree. Never repairing means `init --yes` is the only way to put the
  // bytes back, and `init` re-runs adoption: it tags, it switches branch, it asks every
  // question again, to fix one file's formatting (ADR-050). The first repo routed in
  // the estate roll-out hit this on its first commit, so both answers were live.
  const manifestPlan = await planManifestRepair(root, result.stack, result.targets[0].sha);
  if (manifestPlan) {
    targets.push({
      file: manifestPlan.file,
      surface: 'manifest',
      action: 'updated',
      bytes: Buffer.byteLength(manifestPlan.text),
      previousBytes: manifestPlan.previousBytes,
    });
  }
  const manifestChanged = manifestPlan !== null;

  // The decision index is the third file this tool generates into a repository, and the
  // same disagreement the manifest had: `check` named the stale index while `sync` - whose
  // job is regenerating what this tool owns - reported "already current". A records set
  // that could not be read plans nothing: a note, never a failed sync, because an index
  // drawn from it would be missing rows.
  let indexPlan = null;
  try {
    indexPlan = await planRepositoryIndexRefresh(root, { owner: 'sync', reason: 'the index lists the decision records' });
  } catch (error) {
    note(`index    not refreshed (${error.message}); run: ${CLI} rules decisions --yes`);
  }
  if (indexPlan !== null) {
    targets.push({
      file: indexPlan.relPath,
      surface: 'decisions',
      action: 'updated',
      bytes: Buffer.byteLength(indexPlan.after),
      previousBytes: Buffer.byteLength(indexPlan.before ?? ''),
    });
  }
  const pendingCount = changed.length + pointersAdded.length + (manifestChanged ? 1 : 0) + (indexPlan === null ? 0 : 1);
  const idle = pendingCount === 0;

  // The `--diff` pairs, read before anything is written so the before side is
  // true in preview and in apply alike . Pointers carry no bytes, so the
  // plan line naming the link target is already the whole story for them.
  const diffs =
    flags.diff === true
      ? await Promise.all([
        ...changed.map(async (t) => ({
          path: t.file,
          before: await readBefore(t.path),
          after: t.text,
        })),
        ...(manifestPlan === null
          ? []
          : [
              {
                path: manifestPlan.file,
                before: await readBefore(await manifestPath(root)),
                after: manifestPlan.text,
              },
            ]),
        ...(indexPlan === null ? [] : [{ path: indexPlan.relPath, before: indexPlan.before, after: indexPlan.after }]),
      ])
      : [];

  // Writes happen BEFORE output in every mode. An earlier build emitted `--json`
  // first and returned, so `upgrade --yes --json` reported a plan and changed
  // nothing — the exact combination automation reaches for.
  //
  // `sync` used to be the one writer that wrote by default, which made it the odd
  // one out among six: `init`, `upgrade`, `ci`, `hooks install` and `skills install`
  // all preview unless told otherwise. An agent that learned the other five
  // pattern-matched onto `sync` and got a write instead of a plan, so the preview
  // the whole interface is built on was opt-in by command line and opt-out by habit.
  // The rule is one function's, not this file's (ADR-035).
  //
  // The list above was itself wrong: `hooks install` was writing by default too,
  // so it was the sixth writer in name only. Measured, not assumed - see ADR-040.
  // A comment that enumerates which commands follow a rule is a claim about code
  // this file does not own, and it was one commit out of date before anyone ran it.
  if (mode.apply) {
    // Every repo-file write below is journaled, so `undo` can restore this run
    // . Pointer symlinks carry no bytes and are not journaled.
    const journal = [];
    // The manifest first, with the rest: a gate that refuses on a stale stamp should
    // not be able to read a half-finished write, and the manifest is the file every
    // other write in this run is described by.
    if (manifestPlan) {
      await writeManifest(root, manifestPlan.manifest, journal);
      note(`wrote    ${manifestPlan.file} (generated field(s) ${manifestPlan.stale.join(', ')})`);
    }
    // The parent is derived from the target, never from the surface table, so a future
    // surface with a deeper path needs no change here. Three of the four rule surfaces
    // live in directories that do not exist yet in a repository that has only ever been
    // written to by hand, and the first `sync` after a surface was added failed with
    // ENOENT on the second target having already written the first.
    const targetChanges = await Promise.all(
      changed.map(async (t) =>
        change({ path: t.path, before: await readBefore(t.path), after: t.text, owner: 'sync', reason: 'the region is stale' }),
      ),
    );
    await applyPlan(root, indexPlan === null ? targetChanges : [...targetChanges, indexPlan.change], { mode, journal, commit: false });
    for (const t of changed) note(`wrote    ${t.file}`);
    if (indexPlan !== null) note(`wrote    ${indexPlan.relPath}`);
    await commitJournal(root, 'sync', journal);
    // The regions moved, so the last `check` no longer describes this tree.
    // Invalidated rather than refreshed: `sync` does not run gates, checkers
    // or decisions lint, so it cannot know what the gate would now say .
    // Gated on the journal: a no-op apply changed nothing, and the record is
    // still true.
    if (journal.length > 0) await invalidateCheckCache(root);
    for (const p of pointerPlan) {
      await mkdir(dirname(p.path), { recursive: true });
      // Only a symlink this tool wrote is replaced, and only because it has no content:
      // `unlink` on a symlink removes the link, never what it pointed at. A regular file
      // or a directory never reaches here — the loop above `continue`s on both — so this
      // cannot delete anything a person wrote.
      if (p.replace) {
        await unlink(p.path);
        note(`unlinked ${p.file} (was misaimed)`);
      }
      await symlink(p.to, p.path);
      note(`linked   ${p.file} -> ${p.to}`);
    }
  }

  if (isJson(flags)) {
    emitJson(
      {
        // `ok` follows the exit code, which now reports drift for a previewing run
        // too. Leaving it `true` here would break the invariant ADR-035 sets for
        // every command, and the contract table asserts it for this one.
        ok: idle ? true : mode.apply,
        command: checkOnly ? 'sync --check' : 'sync',
        root,
        stack: result.stack,
        profiles: result.profiles,
        surfaces: result.surfaces,
        surfaceSource: result.surfaceSource,
        sha: result.targets[0].sha,
        targets,
        pointers: pointersAdded,
        written: mode.apply ? pendingCount : 0,
        dryRun: !mode.apply,
        ...diffField(diffs, flags),
      },
      {},
    );
  } else {
    const lines = [
      `repo      ${root}`,
      `stack     ${result.stack.length > 0 ? result.stack.join(', ') : '(undetected)'}`,
      `profiles  ${result.profiles.join(', ')}${result.fallback ? ' (fallback)' : ''}`,
      surfacesLine({ ids: result.surfaces, source: result.surfaceSource }, 10),
      `sha       ${result.targets[0].sha}`,
      '',
      // `targets`, not `result.targets`: the plan is the thing being reported, and a
      // line the JSON payload carries but the text one drops is the reader of the
      // terminal output finding out from the exit code what they were already told.
      ...targets.map(
        (t) => `${t.file}  ${t.action}  ${t.previousBytes} -> ${t.bytes} bytes`,
      ),
      ...pointerPlan.map((p) => `${p.file}  added  pointer -> ${p.to}`),
    ];
    if (idle) lines.push('already current; nothing written');
    else if (checkOnly) lines.push('would write; rerun without --check');
    else if (!mode.apply) {
      // The preview names the command that writes it. A preview that reports what
      // would change and then exits without saying how to make it happen leaves the
      // reader to guess between three spellings of the same verb.
      lines.push(
        flags.dryRun === true
          ? 'dry-run; nothing written'
          : `would write ${pendingCount} file(s); apply with: ${CLI} sync --yes`,
      );
    }
    emit(lines.join('\n'));
    // After the report: the report says what, the diff shows it .
    emitDiffs(diffs, flags);
  }

  if (checkOnly) return idle ? EXIT.OK : EXIT.FAIL;
  // A preview that found work is not a success: `simt sync --yes` with no flags is a
  // check that also prints the plan, and a check that exits 0 while reporting drift
  // is the one-question-two-answers shape ADR-035 rules out. This is what lets a
  // caller run `sync` in place of `sync --check` and get the same verdict.
  if (!mode.apply) {
    if (flags.dryRun === true) note('dry-run  no files written');
    return idle ? EXIT.OK : EXIT.FAIL;
  }
  return EXIT.OK;
}

/**
 * The manifest repair `sync` would make, or null when there is nothing to repair.
 *
 * Returns the parsed manifest to hand to `writeManifest` as well as the bytes, so the
 * writer keeps owning the legacy-name move and the preview keeps showing the real
 * count. `sha` is the same digest the regions were rendered from: the stamp and the
 * text it describes have to agree, or the next `check` finds a region carrying a pin
 * the manifest does not claim.
 *
 * @returns {Promise<{file: string, manifest: object, text: string,
 *                    stale: string[], previousBytes: number}|null>}
 */
/**
 * The manifest-only repair `sync` applies before rewriting regions.
 *
 * Exported so `doctor --fix` applies exactly this repair instead of deriving its
 * own: the generated fields have one author, and a fix that patched them any
 * other way would be a second answer to what "current" means. Returns null when
 * there is nothing to repair, under exactly the conditions `sync` writes under.
 */
export async function planManifestRepair(root, stack, sha) {
  const drift = await manifestDrift(root, stack, sha);
  if (drift === null) return null;
  // A `reformatted` manifest is repaired only once the repository has declared that no
  // formatter will take these bytes back. The declaration is read rather than assumed
  // because a repo that runs no formatter should not need a `.prettierignore` to repair
  // a manifest some other tool rewrote, and one that does must be believed only when it
  // has said so.
  if (drift.status === 'reformatted' && !(await formatterIgnoresManifest(root))) return null;

  const { manifest } = await readManifest(root);
  if (manifest === null) return null;
  const expected = buildManifest({ root, stack, sha, version: packageVersion(), existing: manifest });
  const patched = withGenerated(manifest, expected);
  const stale = Object.keys(expected).filter(
    (key) => JSON.stringify(manifest[key]) !== JSON.stringify(patched[key]),
  );
  return {
    file: MANIFEST_FILE,
    manifest: patched,
    text: manifestText(patched),
    stale,
    previousBytes: Buffer.byteLength(manifestText(manifest)),
  };
}

/**
 * Whether this repository's `.prettierignore` excludes the manifest.
 *
 * Lines, `#` comments and blanks only. A glob is not evaluated: the question this
 * answers is "did somebody deliberately write this file's name down", and an exact
 * match is the only reading of that which cannot be wrong. A repository that ignores
 * `*.json` has said something broader, and the honest answer there is that this tool
 * cannot tell - so it declines to repair, which is the state that was already correct.
 */
async function formatterIgnoresManifest(root) {
  // ENOENT only. A catch that answers "no" to every error is a catch that turns a
  // typo in this function into a repository silently keeping its pre-commit gate's
  // formatting — which is how the first version of it failed: `join` was not imported,
  // the ReferenceError was swallowed, and every repository read as having declared
  // nothing. Absence is absence; anything else is a fault worth seeing.
  let text;
  try {
    text = await readFile(join(root, '.prettierignore'), 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return false;
  }
  return text
    .split('\n')
    .map((line) => line.trim())
    .some((line) => line !== '' && !line.startsWith('#') && (line === MANIFEST_FILE || line === MANIFEST_LEGACY));
}

/**
 * `gates.cwd` entries that do not resolve to a directory inside the repository.
 *
 * Reported here, not only where the gate runs: the dispatcher fails closed on the same
 * condition, so a reader finds out on their next commit — after writing a commit, which
 * is the wrong order. The finding names the gate and the path, and says which of the two
 * things is wrong, because "no such directory" and "outside the repository" are repaired
 * by different edits.
 *
 * @returns {Promise<{file: string, status: string, gate: string, detail: string, remedy: string}[]>}
 */
async function gateCwdFindings(root, manifest) {
  const cwds = manifest?.gates?.cwd;
  if (!cwds || typeof cwds !== 'object' || Array.isArray(cwds)) return [];
  const declared = [...gateList(manifest, 'preCommit'), ...gateList(manifest, 'prePush')];
  const findings = [];
  for (const name of Object.keys(cwds).sort()) {
    if (!declared.includes(name)) continue;
    // The same resolver the dispatcher runs, so "check is green, the commit is red" is
    // not a state this repository can reach.
    const placement = await resolveGateCwd(root, cwds[name], name);
    if (placement.ok) continue;
    findings.push({ file: MANIFEST_FILE, status: placement.status, gate: name, detail: placement.detail, remedy: placement.remedy });
  }
  return findings;
}

/**
 * A root that is not a directory fails before anything reads it. Read as a missing one it
 * answered `absent` and a manifest error naming an ENOENT, and the cache write that
 * followed created the directory the reader had mistyped.
 */
async function requireRoot(root) {
  const info = await stat(root).catch(() => null);
  if (info?.isDirectory()) return;
  throw Object.assign(new Error(`${root} is not a directory`), {
    exitCode: EXIT.USAGE,
    remedy: `name the repository directory: ${CLI} check --root <directory>`,
  });
}

/** How many files the working tree differs by, the set a `--changed` run starts its scope from. */
async function changedFileCount(root) {
  const [, changes] = await readWorktreeState(root).catch(() => [null, []]);
  return changes.length;
}

// --- core: the gate both the CLI and the MCP `check` tool answer from  ----
//
// The MCP tool rebuilt a smaller gate from `checkTargets` alone: no manifest,
// no gates, no pin, no lock, no declared checkers — 3 findings where the command
// reports 77. The command below renders these facts for terminals; the tool
// returns them as JSON. The CLI keeps its field names; the tool adopts them.
export async function checkRepo(root, opts = {}) {
  await requireRoot(root);
  const ctx = opts.ctx ?? repoContext(root);
  const findings = await checkTargets(root, { ...opts, ctx });
  const rules = await ctx.rules();

  // A rule file with no id would be projected without a traceable source, so it
  // is a gate failure rather than a warning: `rules why` could not resolve it.
  //
  // Read for `root` and named by `source`, because the rule most likely to be
  // broken is the one nobody in this source tree can see: with no root this loop
  // read central rules only, so a repo-local profile could carry a misspelled key,
  // project nothing at all, and still leave the gate green.
  for (const r of rules) {
    if (r.error) {
      findings.push({ file: r.source, status: 'invalid', detail: r.error });
    }
  }

  // The rules slot of the `--line` cache, captured before anything else pushes:
  // regions and rule sources are the projection, and a new blocking status
  // that arrives here defaults to red rather than needing a second edit.
  const rulesOk = !findings.some((f) => f.status !== 'current' && !CHECK_NON_BLOCKING.has(f.status));

  // A declared gate this repo cannot run fails closed on every commit once hooks are
  // installed. Reported here rather than left to `hooks status`, so the repo is red
  // before anyone installs anything rather than after.
  // The manifest with its problems, read once for both questions. Before this, a
  // `gates.preCommit` written as a string reported `ok: true` with zero hooks, and a
  // numeric one threw "is not iterable" out of a reader that iterated it. Both are config
  // errors a reader can fix, and both arrive here as findings rather than as a crash or a
  // green gate.
  const manifestState = await ctx.manifestState();
  const { manifest, exists } = manifestState;
  for (const problem of manifestState.problems) {
    findings.push({
      file: MANIFEST_FILE,
      status: 'manifest-invalid',
      detail: problem,
      remedy: `fix ${MANIFEST_FILE} by hand; \`${CLI} init --yes\` keeps every key it does not write and will not replace this one silently`,
    });
  }
  for (const key of unknownKeys(manifestState.manifest)) {
    findings.push({
      file: MANIFEST_FILE,
      status: 'manifest-unknown-key',
      detail: `unknown key \`${key}\` is not read by this version`,
      remedy: `rename it to \`x-${key}\` to keep it as an extension key, or remove it`,
    });
  }
  // The gates slot, counted — not just reported — so the line can print run/total.
  // A cwd finding names a declared gate that will not run, so it counts with the
  // unrunnable; an unknown-gate-cwd names no declared gate, so it does not.
  let gatesRun = 0;
  let gatesTotal = 0;
  let hooksOk = true;
  if (manifest) {
    // The gate runs from whatever binary resolved it. For a repository without npm that
    // is the release binary in `.simt/bin` (ADR-098), and the only thing that knows
    // which version it should be is the pin the repo recorded at adoption. A stale binary would run a different gate
    // than CI does, so the mismatch fails the gate rather than warning.
    const mismatch = assertVersionPin(manifest);
    if (mismatch) {
      findings.push({ file: MANIFEST_FILE, status: 'version-mismatch', detail: mismatch, remedy: `run: ${CLI} upgrade --yes` });
    }
    const unrunnable = unrunnableGates(manifest, await readCapability(root));
    findings.push(...unrunnable);
    const cwdFindings = await gateCwdFindings(root, manifest);
    findings.push(...cwdFindings);
    // A record under `.simt/ecosystems/` that did not validate is quarantined at load,
    // and this is where the reader is told so. Silence was the old behaviour: the record
    // was half-applied, or dropped, and every command that read it disagreed with the
    // reader about what the repository had configured.
    findings.push(...ecosystemFindings(root));
    gatesTotal = gateList(manifest, 'preCommit').length + gateList(manifest, 'prePush').length;
    const notRun =
      unrunnable.filter((f) => f.status === 'unrunnable').length + cwdFindings.length;
    gatesRun = Math.max(0, gatesTotal - notRun);
    hooksOk = (await hooksSummary(root, manifest, exists)).ok;
    // A pack the repository declares but cannot produce is reported here rather
    // than when a rule happens to be missing, because that is the failure mode
    // this guards: the region still renders, it renders SHORT, and `check` would
    // pass. A reader whose rules were quietly halved is worse off than one whose
    // gate is red, so this is a blocking finding, not a note.
    findings.push(...(await resolvePacks(root)).findings);
    // A manifest a formatter has rewritten is not wrong, and not editable-away by
    // hand either: the next `init` puts simt-dev's own bytes back and the formatter
    // takes them away again. Reporting it here is what stops that being a surprise
    // discovered at upgrade time.
    const { stack } = await ctx.fingerprint();
    const drift = await manifestDrift(root, stack, await ctx.digest());
    if (drift) findings.push(drift);
  }
  if (opts.frozen) findings.push(...(await frozenFindings(root, opts)));
  // The checkers a selected rule declared (ADR-088). They read the rule source,
  // not the folded region, so a line that left the prompt is still the line that runs.
  const fp = await ctx.fingerprint();
  const { selected } = select(rules.filter((r) => r.error === null), fp.stack ?? [], fp.facts ?? []);
  findings.push(...(await runDeclaredChecks(root, selected, manifest ?? null, { changed: opts.changed === true })));

  // One source-aware corpus for `decide --check` and the gate: configured sources,
  // working-tree records and authority findings cannot drift between the two doors.
  const decisionLint = await lintDecisionCorpus(root);
  findings.push(
    ...decisionLint.findings.map((finding) => ({
      file: finding.file ?? finding.path ?? MANIFEST_FILE,
      status: finding.blocking
        ? finding.code === 'decision-config-invalid' ? 'manifest-invalid' : finding.status
        : DECISION_ADVISORY,
      detail: finding.code === 'decision-config-invalid'
        ? `invalid decision configuration: ${finding.detail}`
        : finding.detail,
      remedy: finding.remedy,
    })),
  );
  const authority = await loadDecisionAuthority(root).catch(() => null);
  const indexState = await repositoryIndexState(root, authority);
  if (indexState.stale) {
    findings.push({
      file: indexState.relPath,
      status: DECISION_ADVISORY,
      detail: `generated repository decision index is stale: ${indexState.relPath}`,
      remedy: `run: ${CLI} rules decisions --yes`,
    });
  }

  // The knowledge doors read their inputs from `.simt/knowledge/`, and a door that
  // crashes on the repository's own input is a red state nobody sees until an agent
  // reads it. Validated here, at the gate, so `check` is the first place a malformed
  // input is heard of. Absent directory raises nothing: a repo that never authored
  // inputs keeps its check exactly as it was.
  findings.push(...(await knowledgeInputFindings(root)));

  // Plan tracker structural checks (malformed rows, duplicate IDs, dependency cycles,
  // invalid `plans` config): skip quietly when no tracker files exist and `plans` is valid.
  const planFormat = await loadFormat(root);
  if (planFormat.error) {
    findings.push({
      file: MANIFEST_FILE,
      status: 'plan-config-invalid',
      detail: planFormat.error,
      remedy: planFormat.remedy ?? `fix \`plans\` in ${MANIFEST_FILE} by hand`,
    });
  } else {
    const lint = await planLint(root);
    if (!lint.error) {
      for (const f of lint.findings) {
        if (f.code === 'malformed-row') {
          findings.push({ file: f.path ?? MANIFEST_FILE, status: 'plan-malformed-row', detail: f.message, remedy: f.remedy });
        } else if (f.code === 'duplicate-slice-id') {
          findings.push({ file: f.path ?? MANIFEST_FILE, status: 'plan-duplicate-id', detail: f.message, remedy: f.remedy });
        } else if (f.code === 'dependency-cycle') {
          findings.push({ file: f.path ?? f.doc ?? MANIFEST_FILE, status: 'plan-dependency-cycle', detail: f.message, remedy: f.remedy });
        }
      }
    }
  }

  // `CHECK_NON_BLOCKING`, not the union. This is the gate whose exit code a repository
  // acts on, so a finding it reports and does not fail on is a decision recorded in a
  // set — not one inherited from the writer that shares this file (ADR-051).
  const bad = findings.filter((f) => f.status !== 'current' && !CHECK_NON_BLOCKING.has(f.status));
  // The `--line` record is local state, not a write: counts and booleans under
  // `.simt/`, never repo content, the same standing as the ledger and the
  // index. It is written only by the CLI path that owns it (`opts.writeCache`):
  // `checkRepo` is also the MCP tool's implementation, and a read tool that created a
  // record on a fresh fixture was writing a file it never said it would. A pure check is
  // the default; the command below opts in. Of those runs only a plain one in a root that
  // keeps state records: the others answer a different question or name a directory
  // nothing adopted, and a failed write is a note because the verdict is already reached.
  if (opts.writeCache === true && isPlainRun(opts) && keepsState(root, exists)) {
    const unrecorded = await recordCheck(root, {
      rulesOk,
      hooksOk,
      gatesRun,
      gatesTotal,
      blocking: bad.length,
      warnings: findings.filter((f) => CHECK_NON_BLOCKING.has(f.status)).length,
    });
    if (unrecorded !== null) note(`note     ${unrecorded}`);
  }
  const scoped = opts.changed === true;
  return {
    ok: bad.length === 0,
    ...(scoped ? { scoped, changedFiles: await changedFileCount(root) } : {}),
    findings: withFindingCauses(findings),
  };
}

export async function checkCommand(positional, flags) {
  const root = commandRoot(flags, positional);
  const { ok, scoped, changedFiles, findings } = await checkRepo(root, { ...flags, writeCache: true });
  const payload = {
    ok,
    command: 'check',
    root,
    ...(scoped ? { scoped, changedFiles } : {}),
    findings,
    // Uniform with every writer's `--json --diff`: the gate carries no file
    // plan, so its diff is always empty — pinned, not excused .
    ...diffField([], flags),
  };

  if (isJson(flags)) {
    emitJson(payload, {});
    return ok ? EXIT.OK : EXIT.FAIL;
  }

  // Every finding that carries a remedy prints it. A finding with a fix the reader
  // has to guess at is a finding that gets skipped.
  const lines = findings.flatMap((f) => {
    // The line a finding points at, where it has one: `file:line` is what a terminal
    // and an editor both open, and a malformed region is useless without it.
    const at = Number.isInteger(f.line) ? `${f.file}:${f.line}` : f.file;
    const head = `${f.status.toUpperCase().padEnd(10)} ${at}${f.detail ? `  ${f.detail}` : ''}`;
    return f.remedy ? [head, `${' '.repeat(11)}remedy: ${f.remedy}`] : [head];
  });
  // A scoped run's `ok` is not the gate's: the same tree can be green here and red whole.
  if (scoped) {
    lines.push(
      `${'SCOPED'.padEnd(10)} --changed: ${changedFiles} changed file(s) and their direct neighbours; findings elsewhere are not reported`,
      `${' '.repeat(11)}remedy: run: ${CLI} check   (the whole gate)`,
    );
  }
  emit(lines.join('\n'));
  return ok ? EXIT.OK : EXIT.FAIL;
}

/**
 * What `--frozen` adds to the gate. Nothing, when the lock matches. One finding
 * otherwise, and the wording says which of the two failures it was (ADR-086).
 */
async function frozenFindings(root, flags) {
  const { lock, error } = await readLock(root);
  if (error) {
    return [{ file: LOCK_FILE, status: 'lock-unreadable', detail: error, remedy: `run: ${CLI} sync --yes` }];
  }
  if (lock === null) {
    return [{
      file: LOCK_FILE,
      status: 'lock-absent',
      detail: 'no lock is recorded',
      remedy: `run: ${CLI} sync --yes`,
    }];
  }
  const next = await computeLock(root, flags);
  if (next.inputs !== lock.inputs) {
    return [{
      file: LOCK_FILE,
      status: 'lock-stale',
      detail: 'the inputs changed and the lock was not rewritten',
      remedy: `run: ${CLI} sync --yes`,
    }];
  }
  if (next.outputs !== lock.outputs) {
    return [{
      file: LOCK_FILE,
      status: 'lock-unexplained',
      detail: 'the projection changed and the inputs did not',
      remedy: `run: ${CLI} sync --yes`,
    }];
  }
  return [];
}

export { plan, checkTargets, checkTarget, select, frozenFindings };