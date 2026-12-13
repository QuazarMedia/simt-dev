// `simt doctor [--fix] [--yes] [--diff] [--json]`
//
// Classifies a repository from marker files, then reports what is wrong with how it is set
// up. A finding comes from what `check` reads - the manifest, the installation findings in
// `kernel/installation-findings.mjs`, the generated region, the knowledge inputs and the lock
// - or from what only this command looks at: the hooks git routes, the journal's ignore entry,
// the shared copy, the workspace file, decision authority, and the slice and lease state. A
// finding is an `error` exactly when `check` fails on the same condition, and the exit code is
// the configuration code when any error is left unrepaired (ADR-330).
//
// Every finding carries its remedy and whether that remedy is flagged safe, and `--fix`
// applies only the safe ones while listing the rest with the reason each needs a human:
//
//   - safe means local, idempotent and journaled (the journal is the undo).
//     `sync`'s manifest repair, a hooks install over routing this tool already
//     owns, and the journal's own .gitignore entry all qualify.
//   - safe is necessary but not sufficient: the fix must also be a REPAIR, not
//     an ADOPTION. `init` on a manifest-less repo is local, idempotent and
//     journaled, and still flagged unsafe — adopting a repo chooses its rules,
//     regions and CI, and the preview of that choice is what the operator must
//     read before approving it. So is taking over hooks git did not route here:
//     the bytes are journaled but the decision belongs to a human.
//
// Unsafe findings are never applied, under any flag combination. `--fix` without
// `--yes` previews: it names what it would apply and lists the rest.

import { join } from 'node:path';
import { repoContext } from '../context.mjs';
import { EXIT, emit, emitJson, fail, isJson, writeMode } from '../output/index.mjs';
import { CLI, MANIFEST_FILE } from '../name.mjs';
import { resolveWorkspace } from '../workspace.mjs';
import { sharedWarning } from './shared.mjs';
import { diffField, emitDiffs, readBefore } from '../diff.mjs';
import { manifestPath, unknownKeys, writeManifest } from '../projection/manifest.mjs';
import { CHECK_NON_BLOCKING, frozenFindings, planManifestRepair } from './sync.mjs';
import { checkTargets } from '../projection/project.mjs';
import { readLock } from '../projection/lock.mjs';
import { applyHooksInstall, plannedDiffs, planHooksInstall } from './hooks.mjs';
import { fileFor } from '../hooks/shim.mjs';
import { commitJournal, ignoreJournal, journalHygiene, journalIgnoreNext } from '../journal.mjs';
import { withFindingCauses } from '../kernel/finding-causes.mjs';
import { installationFindings } from '../kernel/installation-findings.mjs';
import { knowledgeInputFindings } from '../knowledge/inputs.mjs';
import { commandRoot } from '../repo-root.mjs';
import { git } from '../sys/git.mjs';
import { activeLeases, readLeases, withLeaseLock, writeLeases } from '../lease.mjs';
import { loadFormat } from '../plan/template.mjs';
import { collectSliceStatus, leaseFileRemedy } from './slice-ops.mjs';
import { briefPlace, mainCheckout, recordPath, removeIfPresent } from './slice-shared.mjs';
import { decisionDiagnosis } from './doctor-decisions.mjs';

// `init` is no remedy for a path that is not a readable directory: it adopts a repository
// that exists, and this root does not.
const UNREADABLE_ROOT_REMEDY = `run: ${CLI} doctor (from inside the repository, or with --root set to a directory that exists)`;

// `drift`, `absent` and `unmanaged` say their command inside the detail and carry no remedy
// of their own, and `check` prints them that way. Read as they stand they would be listed as
// findings no command repairs, which is the opposite of what the detail says.
const COMMAND_CLAUSE = /;\s*(run: .+)$/;

/**
 * A finding `check` produced, in doctor's shape. It is an error exactly when `check` fails on
 * it, so the exit code and the gate agree about one repository (ADR-330). None of them is
 * applied by `--fix`: what repairs it is the repository's own file or a command a human runs.
 */
function asDoctorFinding({ file, line, status, detail, remedy, gate, cause }) {
  const clause = !remedy && detail ? COMMAND_CLAUSE.exec(detail) : null;
  const at = Number.isInteger(line) ? `${file}:${line}` : file;
  return {
    id: status,
    severity: CHECK_NON_BLOCKING.has(status) ? 'warning' : 'error',
    detail: !detail ? at : detail.includes(file) ? detail : `${at}: ${detail}`,
    remedy: clause ? clause[1] : (remedy ?? null),
    why: status === 'unrunnable' ? 'the repository owns the gate and runner' : 'a person repairs this; --fix never rewrites it',
    safe: false,
    ...(gate ? { gate } : {}),
    ...(cause ? { cause } : {}),
  };
}

// An error that `--fix` has repaired no longer fails the run: the exit code answers for the
// repository as it is when doctor returns.
const exitCode = (findings, failure) =>
  failure || findings.some((f) => f.severity === 'error' && f.fixed !== true) ? EXIT.CONFIG : EXIT.OK;

/**
 * One config-health finding: what is wrong, how to fix it, and whether
 * `doctor --fix` may apply that fix on its own.
 *
 * `apply`, when present, performs the repair into the caller's journal. Only
 * findings with `safe: true` carry one; an unsafe finding is a report and a
 * manual remedy, never a function waiting for a flag.
 */
// `withDiffs` previews the safe fixes as `--diff` pairs. Read at
// finding creation, before any fix is applied, so the before side is true in
// preview and in apply alike. Only safe findings carry pairs: an unsafe finding
// is never applied, so there is no write to preview.
async function collectFindings(root, { result, ws, shared, withDiffs = false, ctx }) {
  const findings = [];
  if (result.error) {
    // Nothing else can be asked: classification failed, so every check built on
    // it would be a guess. The run fails upstream; this entry is for the JSON.
    findings.push({
      id: 'fingerprint',
      severity: 'error',
      detail: result.error,
      remedy: UNREADABLE_ROOT_REMEDY,
      why: null,
      safe: false,
    });
    // The caller destructures `{ findings, decisions }`: returning the bare array left
    // `findings` undefined there and the command crashed on the one input this entry
    // was written for.
    return { findings, decisions: null };
  }

  // One read answers both "is there a manifest" and "what is wrong with it": the loader
  // keeps absent, unreadable, malformed and invalid distinct, and doctor reports each.
  const manifestState = await ctx.manifestState();
  const { manifest, exists } = manifestState;
  const manifestError =
    manifestState.exists && manifestState.manifest === null ? (manifestState.problems[0] ?? 'unparseable') : null;
  if (manifestError !== null) {
    // An unreadable manifest is a hand-edit, not a repair: re-rendering it
    // would destroy whatever the other tool was saying.
    findings.push({
      id: 'manifest-unreadable',
      severity: 'warning',
      detail: `${MANIFEST_FILE}: ${manifestError}`,
      remedy: `fix ${MANIFEST_FILE} by hand, or restore it from version control`,
      why: 'only a human knows which bytes were intended',
      safe: false,
    });
  } else if (!exists) {
    // A repair restores intended state; an adoption chooses it. See the module
    // header: `init` qualifies mechanically and is still listed, not applied.
    findings.push({
      id: 'manifest-absent',
      severity: 'warning',
      detail: `no ${MANIFEST_FILE}; this repository was never adopted`,
      remedy: `run: ${CLI} init --root ${root} --yes`,
      why: 'adoption chooses the rules; a fix only restores them',
      safe: false,
    });
  } else {
    // A file that parses but declares something this build cannot read is a config
    // error, not a repair: no command can guess the value the repository meant. Named
    // here so `doctor` and `check` cannot disagree about whether the repository is
    // valid, and `doctor` exits nonzero on it like the gate does.
    for (const problem of manifestState.problems) {
      findings.push({
        id: 'manifest-invalid',
        severity: 'error',
        detail: `${MANIFEST_FILE}: ${problem}`,
        remedy: `fix ${MANIFEST_FILE} by hand`,
        why: 'only a human knows which value was intended',
        safe: false,
      });
    }
    for (const key of unknownKeys(manifestState.manifest)) {
      findings.push({
        id: 'manifest-unknown-key',
        severity: 'warning',
        detail: `${MANIFEST_FILE}: unknown key \`${key}\` is not read by this version`,
        remedy: `rename it to \`x-${key}\` to keep it as an extension key, or remove it`,
        why: null,
        safe: false,
      });
    }
    // What `check` fails on about this installation, named here so the two commands cannot
    // disagree about one repository (ADR-330). Manifest drift is left out when a repair is
    // planned: `manifest-stale` is that same defect with the fix attached.
    const installed = await installationFindings(root, { manifest, ctx });
    const repair = await planManifestRepair(root, result.stack, await ctx.digest());
    findings.push(...installed.findings.filter((f) => repair === null || f !== installed.drift).map(asDoctorFinding));
    if (repair !== null) {
      const staleBefore = withDiffs ? await readBefore(await manifestPath(root)) : null;
      findings.push({
        id: 'manifest-stale',
        severity: 'error',
        detail: `generated field(s) ${repair.stale.join(', ')} do not match what this tool writes`,
        remedy: `run: ${CLI} sync --root ${root} --yes`,
        why: null,
        safe: true,
        diffs: withDiffs ? [{ path: MANIFEST_FILE, before: staleBefore, after: repair.text }] : [],
        apply: async (rt, journal) => {
          await writeManifest(rt, repair.manifest, journal);
        },
      });
    }
    findings.push(...(await checkTargets(root, { ctx })).filter((f) => f.status !== 'current').map(asDoctorFinding));

    const planned = await planHooksInstall(root, { manifest, exists }, ctx);
    if (planned.takeover) {
      const foreign = planned.state.foreign
        .map((f) => `${f.event} runs ${f.path} (${f.bytes} bytes)`)
        .join('; ');
      findings.push({
        id: 'hooks-takeover',
        severity: 'warning',
        detail:
          foreign !== ''
            ? `git runs hooks this tool did not write: ${foreign}`
            : `git routes hooks at ${planned.current}, not at the hooks directory`,
        remedy: `inspect the existing hooks, then run: ${CLI} hooks install --root ${root} --yes`,
        why: 'replacing live hooks needs a human who read them first',
        safe: false,
      });
    } else {
      const bits = [...planned.state.problems];
      for (const h of planned.obsolete) {
        bits.push(`${fileFor(h.event)} enforces nothing and is still routed; reinstall removes it`);
      }
      const evidenceMismatch =
        planned.evidenceDeclared && planned.evidenceSource !== planned.evidenceExisting;
      if (evidenceMismatch) bits.push('commit-msg claim check differs from this simt-dev; reinstall refreshes it');
      if (bits.length > 0) {
        const hooksPairs = withDiffs ? await plannedDiffs(root, planned) : [];
        findings.push({
          id: 'hooks-incomplete',
          severity: 'warning',
          detail: bits.join('; '),
          remedy: `run: ${CLI} hooks install --root ${root} --yes`,
          why: null,
          safe: true,
          diffs: hooksPairs,
          apply: async (rt, journal) => {
            await applyHooksInstall(rt, planned, journal);
          },
        });
      }
    }

    const hygiene = await journalHygiene(root);
    if (!hygiene.ignored) {
      const ignoreBefore = withDiffs ? await readBefore(join(root, '.gitignore')) : null;
      const ignoreAfter = withDiffs ? journalIgnoreNext(ignoreBefore ?? '') : null;
      findings.push({
        id: 'journal-unignored',
        severity: 'warning',
        detail: `${hygiene.sets.length} journal set(s) on disk, but .gitignore does not ignore them; the next commit would share local undo state`,
        remedy: 'ignore the journal directory (what --fix applies)',
        why: null,
        safe: true,
        diffs: ignoreAfter === null ? [] : [{ path: '.gitignore', before: ignoreBefore, after: ignoreAfter }],
        apply: async (rt, journal) => {
          await ignoreJournal(rt, journal);
        },
      });
    }
  }

  findings.push(...(await knowledgeInputFindings(root)).map(asDoctorFinding));
  // A lock that cannot be used is damage whether or not anyone asked to compare it (ADR-325).
  const lockRead = await readLock(root);
  if (lockRead.error) findings.push(...(await frozenFindings(root, { ctx }, lockRead)).map(asDoctorFinding));

  if (shared.declared && shared.state !== 'current') {
    // The copy lives outside the repository (a reader's home directory), which
    // deliberately leaves unjournaled: `undo` must never reach past the
    // repo root, so a fix with no undo path is listed, never applied.
    findings.push({
      id: 'shared-copy',
      severity: 'warning',
      detail: shared.detail,
      remedy: shared.state === 'absent' || shared.state === 'stale' ? `run: ${CLI} shared install --yes` : null,
      why: 'the copy lives outside this repository, past what undo can restore',
      safe: false,
    });
  }

  if (ws.error) {
    findings.push({
      id: 'workspace-config',
      severity: 'error',
      detail: `workspace config ${ws.detail}: ${ws.error}`,
      remedy: 'fix the JSON, or remove the file',
      why: 'only a human knows which workspace was intended',
      safe: false,
    });
  }

  const manifestUnreadable = Boolean(result.error ?? result.manifest?.error) || findings.some((f) => f.id === 'manifest-unreadable');
  const decisionDiag = await decisionDiagnosis(root, withDiffs, manifestUnreadable, result.signals);
  findings.push(...decisionDiag.findings);

  const sliceDiag = await sliceDiagnosis(root, exists && manifestError === null && manifestState.problems.length === 0);
  findings.push(...sliceDiag);
  return { findings, decisions: decisionDiag.summary };
}

async function sliceDiagnosis(root, checkPlanConfig) {
  const findings = [];
  if (checkPlanConfig) {
    const planFormat = await loadFormat(root);
    if (planFormat.error) {
      findings.push({
        id: 'plan-config-invalid',
        severity: 'error',
        detail: planFormat.error,
        remedy: planFormat.remedy ?? `fix \`plans\` in ${MANIFEST_FILE} by hand`,
        why: 'only a human knows the intended tracker template or directory layout',
        safe: false,
      });
    }
  }

  // A failure here used to read as "no slices", which is also what a repository that never
  // used slices says, so a status that could not be read looked like a clean one.
  let sliceStatus;
  try {
    sliceStatus = await collectSliceStatus(root);
  } catch (error) {
    sliceStatus = { error: error instanceof Error ? error.message : String(error) };
  }
  if (sliceStatus.error) {
    findings.push({
      id: 'slice-status-unreadable',
      severity: 'warning',
      detail: `the slice status could not be collected: ${sliceStatus.error}`,
      remedy: `run: ${CLI} slice status`,
      why: 'no slice, worktree or lease anomaly can be reported until the status reads; the command prints the failure itself',
      safe: false,
    });
    return findings;
  }
  if (sliceStatus.leaseError) {
    findings.push({
      id: 'slice-lease-unreadable',
      severity: 'warning',
      detail: sliceStatus.leaseError.detail,
      remedy: leaseFileRemedy(sliceStatus.leaseError.file),
      why: 'the claims in the file are other sessions\u2019 state; doctor does not discard them',
      safe: false,
    });
  }

  let expiredLeases = 0;
  for (const item of sliceStatus.slices) {
    for (const anomaly of item.anomalies) {
      if (anomaly.kind === 'expired-lease') {
        expiredLeases += 1;
      } else if (anomaly.kind === 'orphaned-worktree' && item.worktree) {
        const wt = item.worktree;
        const clean = wt.dirtyCount === 0 && wt.untrackedCount === 0 && wt.ahead === 0;
        findings.push({
          id: 'slice-orphaned-worktree',
          severity: 'warning',
          detail: `${wt.path} is orphaned (${wt.ahead} unmerged, ${wt.dirtyCount} dirty, ${wt.untrackedCount} untracked)`,
          remedy: clean
            ? `run: ${CLI} slice gc --yes (or ${CLI} doctor --fix --yes)`
            : `inspect ${wt.path} and commit, finish, or remove it manually`,
          why: clean ? null : 'worktree has uncommitted, untracked, or unmerged work that must be inspected before removal',
          safe: clean,
          ...(clean
            ? {
                apply: async (rt) => {
                  const main = await mainCheckout(rt);
                  const absWt = join(main, wt.path);
                  await git(main, ['worktree', 'remove', absWt]);
                  if (wt.branch && wt.branch !== 'HEAD') {
                    await git(main, ['branch', '-d', wt.branch]).catch(() => {});
                  }
                  await removeIfPresent(briefPlace(main, item.slug).briefPath);
                  await removeIfPresent(recordPath(main, item.slug));
                },
              }
            : {}),
        });
      } else if (anomaly.kind === 'state-mismatch' || anomaly.kind === 'missing-worktree') {
        findings.push({
          id: 'slice-state-drift',
          severity: 'warning',
          detail: anomaly.detail,
          remedy: `run: ${CLI} slice status (then reopen with ${CLI} slice start ${item.id} --reopen --yes or abandon with ${CLI} slice abandon ${item.id} --yes)`,
          why: 'tracker state and local worktree state disagree and need a human decision',
          safe: false,
        });
      }
    }
  }
  if (expiredLeases > 0) {
    findings.push({
      id: 'slice-lease-expired',
      severity: 'warning',
      detail: `${expiredLeases} expired slice lease(s) remain in leases.json`,
      remedy: `run: ${CLI} slice gc --yes (or ${CLI} doctor --fix --yes)`,
      why: null,
      safe: true,
      apply: async (rt) => {
        const main = await mainCheckout(rt);
        await withLeaseLock(main, async () => {
          const read = await readLeases(main);
          if (read.error) throw new Error(read.error);
          await writeLeases(main, activeLeases(read));
        });
      },
    });
  }
  return findings;
}

async function applySafeFixes(root, findings) {
  const journal = [];
  const fixed = [];
  const failed = [];
  for (const finding of findings) {
    if (!finding.safe) continue;
    try {
      await finding.apply(root, journal);
      finding.fixed = true;
      fixed.push(finding.id);
    } catch (error) {
      failed.push({ id: finding.id, error: error.message ?? String(error) });
    }
  }
  if (fixed.length > 0 && journal.length > 0) await commitJournal(root, 'doctor --fix', journal);
  return { applied: true, fixed, failed };
}

function findingLines(findings, { fixMode, applying }) {
  return findings.flatMap((finding) => {
    const head = `finding  ${finding.id}  ${finding.detail}`;
    if (finding.fixed === true) return [head, `         fixed  ${finding.remedy ?? 'applied'}`];
    if (finding.remedy === null) return [head, '         manual: no command repairs this; read the detail above'];
    if (!finding.safe) {
      return [head, `         remedy: ${finding.remedy}`, `         manual: not applied by --fix (${finding.why})`];
    }
    if (!fixMode) return [head, `         remedy: ${finding.remedy}`, '         safe: apply with --fix --yes'];
    if (!applying) return [head, `         remedy: ${finding.remedy}`, '         would fix; re-run with --yes to apply'];
    return [head, `         remedy: ${finding.remedy}`];
  });
}

// --- core: the config health both the CLI and the MCP `doctor` tool answer from 
//
// The MCP tool returned the fingerprint alone: stack, facts and manifest, and none
// of the findings the command reports. The command below renders these facts for
// terminals; the tool returns them as JSON. The CLI keeps its field names; the
// tool adopts them.
//
// See the module header: classification first, because everything else is a guess without it.
export async function diagnose(root, args = {}) {
  // One context for the whole diagnosis, so a caller that already holds one (a UI, a
  // harness, an MCP request) does not pay for a second fingerprint.
  const ctx = args.ctx ?? repoContext(root);
  const result = await ctx.fingerprint();
  // Which source answered the workspace question, and where it looked. A tool
  // that silently fell back to the wrong directory would make every downstream
  // answer confidently wrong, so the answer is reported rather than inferred
  // (ADR-014).
  const ws = await resolveWorkspace(args);
  // The shared file this repository hands rules to (ADR-084). Asked here and nowhere else
  // because it is the one thing about a repository that is true of the reader's machine
  // rather than of the tree: `check` must not read `$HOME`, so `doctor` is the only command
  // that can notice a region that dropped rules into a file nobody has. Reported, never
  // blocking — the region is correct either way, and what is wrong is the reader's machine.
  const shared = await sharedWarning(root, result.manifest ?? null, args);

  const withDiffs = args.fix === true && args.diff === true;
  const { findings, decisions } = await collectFindings(root, { result, ws, shared, withDiffs, ctx });
  // Under `--json` the document is the whole report, so it has to carry both
  // failures the text path reports AND the workspace answer the text prints.
  const failure = result.error
    ? { error: `${root}: ${result.error}`, remedy: UNREADABLE_ROOT_REMEDY }
    : ws.error
      ? {
          error: `workspace config ${ws.detail}: ${ws.error}`,
          remedy: 'fix the JSON, or remove the file',
        }
      : null;
  return { result, ws, shared, decisions, findings: withFindingCauses(findings), failure, code: exitCode(findings, failure) };
}

/** The findings as JSON-safe data: drops the `apply` closures only `--fix` uses. */
export function serialisedFindings(findings) {
  return findings.map(({ id, severity, detail, remedy, why, safe, fixed, gate, rootCause, causedBy }) => ({
    id,
    severity,
    detail,
    remedy,
    // Null for safe findings: there is no human needed to explain.
    why: why ?? null,
    safe,
    fixed: fixed === true,
    ...(gate ? { gate } : {}),
    ...(rootCause ? { rootCause } : {}),
    ...(causedBy ? { causedBy } : {}),
  }));
}

export async function runDoctor(positional, flags) {
  const root = commandRoot(flags, positional);
  const { result, ws, shared, decisions, findings, failure } = await diagnose(root, flags);

  const fixMode = flags.fix === true;
  const mode = writeMode(flags);
  let fix = { requested: fixMode, applied: false, fixed: [], failed: [] };
  if (fixMode && mode.apply) {
    fix = { requested: true, ...(await applySafeFixes(root, findings)) };
  }
  const failedFix = fix.failed.length > 0;
  const diagnosisCode = exitCode(findings, failure);

  // A scripted consumer has only this document to go on, so `ok` is derived from
  // the exit code rather than written as a constant (S10). A failed fix is a
  // failure of this run on top of the diagnosis.
  const code = failedFix ? EXIT.FAIL : diagnosisCode;

  // The findings travel in both modes: a script reads the array, a terminal
  // reads the lines, and neither may learn about a different set of problems.
  const serialised = serialisedFindings(findings);

  if (isJson(flags)) {
    emitJson({
      ok: code === EXIT.OK,
      command: 'doctor',
      root,
      ...result,
      // The workspace answer is a fact about which directory the tool would
      // act on next (ADR-014). It is printed in the text report; leaving it
      // out of the JSON meant a machine-readable caller could not see it at
      // all, which is the one-question-two-answers defect again.
      workspace: {
        root: ws.root ?? null,
        source: ws.source,
        detail: ws.detail,
        error: ws.error ?? null,
      },
      shared,
      decisions,
      findings: serialised,
      fix,
      ...diffField(fixMode && flags.diff === true ? findings.flatMap((f) => f.diffs ?? []) : [], flags),
      ...(failure ?? {}),
    });
    return code;
  }
  if (result.error) {
    return fail(failure.error, EXIT.CONFIG, failure.remedy);
  }
  emit(
    [
      `root     ${root}`,
      `stack    ${result.stack.length > 0 ? result.stack.join(', ') : '(undetected)'}`,
      `evidence ${result.evidence.length > 0 ? result.evidence.join(' ') : '(none)'}`,
      // Facts are what a profile selects on when it wants to survive the
      // framework being replaced, so they are reported with the path that proved
      // each one rather than as a bare list (ADR-013).
      `facts    ${
        result.facts.length > 0
          ? result.facts.map((f) => `${f}(${result.factEvidence[f] ?? '?'})`).join(' ')
          : '(none)'
      }`,
      `manifest ${result.manifest ? (result.manifest.error ?? result.manifest.id ?? 'present') : '(absent)'}`,
      `workspace ${ws.root ?? '(none)'}  (${ws.source}: ${ws.detail})`,
      // Printed only when this repository declares shared rules to a workspace copy: a line in
      // every `doctor` is a line in every reader's terminal, and the reader who has
      // nothing to install is not served by one (ADR-084).
      ...(shared.declared ? [`shared    ${shared.state}  ${shared.detail}`] : []),
      ...(decisions ? [
        `decisions sources=${decisions.sources.map((s) => `${s.id}(${s.profile}:${s.dir})`).join(', ')}  cache=${decisions.cache}${decisions.index ? `  index=${decisions.index.path}(${decisions.index.state})` : ''}`,
      ] : []),
      ...findingLines(findings, { fixMode, applying: mode.apply }),
    ].join('\n'),
  );
  // After the report: the report says what, the diff shows it . Only the
  // fix plan is diffed, so without --fix there is nothing to show.
  if (fixMode && flags.diff === true) emitDiffs(findings.flatMap((f) => f.diffs ?? []), flags);
  if (failedFix) {
    return fail(
      `doctor --fix applied ${fix.fixed.length} remedie(s) and ${fix.failed.length} failed: ${fix.failed.map((f) => `${f.id} (${f.error})`).join('; ')}`,
      EXIT.FAIL,
    );
  }
  // An unconfigured workspace is a fact, not a failure: a single repo with no
  // workspace around it is a normal, supported case. A config file that EXISTS and
  // does not parse is a real mistake, and that does fail - with the parse error,
  // because naming the file without saying what is wrong with it sends the reader
  // to the file and gives them nothing to look for.
  if (ws.error) {
    return fail(`workspace config ${ws.detail}: ${ws.error}`, EXIT.CONFIG, 'fix the JSON, or remove the file');
  }
  // Both diagnostics above return their own failure; every other error finding has no
  // separate stream, so its code is the one the report earned.
  return diagnosisCode;
}
