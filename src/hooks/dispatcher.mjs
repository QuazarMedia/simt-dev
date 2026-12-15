// Run the gates a repo declares for a hook event.
//
// Design commitments:
//   Fail closed, never fail open. A gate that cannot run is a failure, not a skip.
//   Format and lint are staged-only (ADR-004).
//   Report what did not run: every gate names its disposition, reason, and remedy.

import { MANIFEST_FILE } from '../name.mjs';
import { gitPaths, gitText } from '../sys/git.mjs';
import { preparePushTree, readManifestAtRevision } from './head-worktree.mjs';
import {
  ZERO_SHA,
  parsePushedRefs,
  resolveAlreadyPassedSkip,
  resolveFocusedPassedSkip,
  resolveNonCodeSkip,
} from './push-skip.mjs';
import { focusedThreshold, rerunFailures, resolveBaseBranch } from './focused-push.mjs';
import { EVENT_KEYS, prepareDeclaration } from './profiles.mjs';
import { runGatesAt } from './phases.mjs';
import { lifecycleEvent } from './lifecycle-events.mjs';
import { focusedConfigDigest } from '../testing/focused-ledger.mjs';

export { DEFAULT_SKIP_EXTENSIONS, classifyPush, parsePushedRefs } from './push-skip.mjs';
export { stagedFiles } from './restage.mjs';

/**
 * @param {string} event 'pre-commit', 'pre-push', or a lifecycle event
 * @param {object} ctx `ledgerRoot`, `hookEnv` and `placeholders` apply to lifecycle events:
 *   `root` is the directory the hooks run in, `ledgerRoot` is where evidence is recorded.
 * @returns {Promise<{event: string, gates: object[], failed: boolean}>}
 */
export async function runGates(
  event,
  {
    root,
    manifest,
    pushed,
    files = null,
    diffRange = null,
    profile = null,
    failFast = undefined,
    ledgerRoot = root,
    hookEnv = null,
    placeholders = null,
  },
) {
  const key = EVENT_KEYS[event];
  if (key === undefined) {
    return { event, gates: [], failed: true, error: `unknown hook event ${event}` };
  }
  const lifecycle = lifecycleEvent(event);
  if (lifecycle !== null) {
    // Declared order, one at a time: a pre event stops at the first failure, a post event
    // runs every name because the action it follows has already happened.
    const prepared = prepareDeclaration(manifest, key, event, { profile, failFast: lifecycle.phase === 'pre' });
    if (prepared.result) return prepared.result;
    const run = await runGatesAt(event, {
      root,
      ledgerRoot,
      manifest,
      declared: prepared.declared,
      key,
      concurrency: 1,
      failFast: lifecycle.phase === 'pre',
      hookEnv,
      placeholders: placeholders ?? {},
    });
    return { ...run, declared: prepared.declared };
  }
  if (event === 'pre-push') {
    return runPushGates({ root, manifest, pushed, profile, failFast });
  }
  const prepared = prepareDeclaration(manifest, key, event, { profile, failFast });
  if (prepared.result) return prepared.result;
  const run = await runGatesAt(event, {
    root,
    ledgerRoot: root,
    manifest,
    declared: prepared.declared,
    key,
    files,
    diffRange,
    concurrency: prepared.concurrency,
    failFast: prepared.failFast,
  });
  return { ...run, declared: prepared.declared };
}

/** Distinct commits a push delivers, each with every ref that carries it. */
async function pushedRevisions(root, refs) {
  const byRevision = new Map();
  for (const ref of refs) {
    if (ref.localSha === ZERO_SHA) continue;
    let revision = null;
    try {
      revision = await gitText(root, ['rev-parse', `${ref.localSha}^{commit}`]);
    } catch {
      // Reported by target as fail-closed.
    }
    const key = revision ?? ref.localSha;
    const at = byRevision.get(key) ?? { revision, object: ref.localSha, refs: [] };
    if (!at.refs.includes(ref.ref)) at.refs.push(ref.ref);
    byRevision.set(key, at);
  }
  return [...byRevision.values()];
}

async function resolveHeadCommit(root) {
  try {
    return await gitText(root, ['rev-parse', 'HEAD^{commit}']);
  } catch {
    return null;
  }
}

/** Gate every revision a push delivers, once per distinct commit. */
async function runPushGates({ root, manifest, pushed, profile = null, failFast = undefined }) {
  const notes = [];
  const parsed = pushed === undefined || String(pushed).trim() === '' ? null : parsePushedRefs(pushed);
  let targets;
  if (parsed === null || parsed.error !== null) {
    const head = await resolveHeadCommit(root);
    const early =
      manifest === null || manifest === undefined
        ? { declared: [] }
        : prepareDeclaration(manifest, 'prePush', 'pre-push', { profile, failFast });
    if (early.result) return { ...early.result, targets: [], notes: [...(early.result.notes ?? []), ...notes] };
    targets = [{ revision: head ?? 'HEAD', object: head ?? 'HEAD', refs: ['HEAD'], manual: true }];
    notes.push(
      head === null
        ? 'manual run: there is no ref list on stdin and no commit at HEAD, so there is no tree to run a gate against'
        : `manual run: no ref list on stdin, so the gates run against HEAD (${head.slice(0, 12)})`,
    );
    if (parsed?.error !== null && parsed?.error !== undefined) {
      notes.push(`the push ref list could not be read (${parsed.error}); the gates run against HEAD instead`);
    }
  } else {
    const refs = parsed.refs ?? [];
    const deletions = refs.filter((r) => r.localSha === ZERO_SHA);
    if (deletions.length > 0) {
      notes.push(`deletion(s) push no tree, so nothing runs for: ${deletions.map((d) => d.ref).join(', ')}`);
    }
    targets = await pushedRevisions(root, refs);
    if (targets.length === 0) {
      const head = await resolveHeadCommit(root);
      targets = [{ revision: head ?? 'HEAD', object: head ?? 'HEAD', refs: deletions.map((d) => d.ref), manual: true }];
      notes.push(
        'the push carries deletions only, so there is no pushed tree; the gates run against HEAD and the non-code classification reports the deletions',
      );
    }
  }

  const results = [];
  for (const target of targets) {
    results.push({ manual: target.manual === true, ...(await runPushTarget(root, manifest, target, pushed, notes, { profile, failFast })) });
  }
  const targetNotes = results.flatMap((r) =>
    (r.notes ?? []).map((n) => (results.length > 1 ? `${r.revision === null ? r.ref : r.revision.slice(0, 12)}: ${n}` : n)),
  );
  return {
    event: 'pre-push',
    gates: results.flatMap((r) => r.gates.map((g) => ({ ...g, ref: r.ref, revision: r.revision }))),
    targets: results,
    failed: results.some((r) => r.failed),
    notes: [...targetNotes, ...notes],
    ...(results.length === 1 && Array.isArray(results[0].declared) ? { declared: results[0].declared } : {}),
  };
}

/** One revision a push delivers: its tree, its declaration, its gates and its cleanup. */
async function runPushTarget(root, callerManifest, target, pushed, notes, opts = {}) {
  const label = target.refs.join(', ');
  const revision = target.revision;
  if (revision === null) {
    return {
      ref: label,
      revision: null,
      basis: null,
      gates: [
        {
          name: 'head',
          status: 'failed',
          detail: `the pushed object ${String(target.object).slice(0, 12)} is not a commit this repository can check out`,
          remedy: 'push a revision this repository has, or fetch the missing objects and push again',
          adr: null,
        },
      ],
      failed: true,
    };
  }

  const loaded = await readManifestAtRevision(root, revision);
  if (loaded.unreadableRevision) {
    const failedPrep = await preparePushTree(root, revision, { allowCleanHead: false });
    if (failedPrep.path === null) return { ref: label, revision, basis: null, gates: [failedPrep.gate], failed: true };
    await failedPrep.done();
  }
  if (loaded.exists && loaded.manifest === null) {
    return {
      ref: label,
      revision,
      basis: 'revision',
      gates: [
        {
          name: 'config',
          status: 'failed',
          detail: `${MANIFEST_FILE} in ${revision.slice(0, 12)} cannot be read: ${loaded.error}`,
          remedy: 'fix the manifest in that revision and push it again',
          adr: null,
        },
      ],
      failed: true,
    };
  }

  let basis = 'revision';
  let basisManifest = loaded.manifest;
  if (!loaded.exists) {
    basis = 'caller';
    basisManifest = callerManifest ?? null;
    if (basisManifest === null) {
      return {
        ref: label,
        revision,
        basis: null,
        gates: [
          {
            name: 'config',
            status: 'failed',
            detail: `neither ${revision.slice(0, 12)} nor the caller checkout carries ${MANIFEST_FILE}, so the gate list is unknown`,
            remedy: `commit ${MANIFEST_FILE} into the pushed revision, then push again`,
            adr: null,
          },
        ],
        failed: true,
      };
    }
    notes.push(`${revision.slice(0, 12)} carries no ${MANIFEST_FILE}; its gates are the caller checkout's declaration`);
  }

  const declaration = prepareDeclaration(basisManifest, 'prePush', 'pre-push', opts);
  if (declaration.result) {
    return {
      ref: label,
      revision,
      basis,
      gates: declaration.result.gates,
      failed: declaration.result.failed,
      notes: declaration.result.notes ?? [],
      declared: declaration.result.declared ?? [],
    };
  }

  let skipTest =
    (await resolveNonCodeSkip(root, basisManifest, pushed, { targetRefs: target.refs })) ??
    (await resolveAlreadyPassedSkip(root, revision));
  if (skipTest !== null && declaration.declared.every((name) => name === 'test')) {
    return {
      ref: label,
      revision,
      basis,
      declared: declaration.declared,
      gates: declaration.declared.map((name) => ({
        name,
        status: 'skipped',
        detail: skipTest.reason,
        adr: skipTest.adr,
        exitCode: null,
      })),
      failed: false,
    };
  }

  let focusTest = null;
  let pushRanges = null;
  let rerun = null;
  const declaredCfg = basisManifest?.gates;
  const focusedMode = declaredCfg?.focusedMode === 'precise' ? 'precise' : 'file';
  const baseBranch = declaredCfg?.prePushBaseBranch ?? null;
  if (skipTest === null && declaration.declared.includes('test')) {
    const thresholdValue = declaredCfg?.prePushFocusedCommits;
    const rawTestCmd =
      typeof declaredCfg?.commands?.test === 'string'
        ? declaredCfg.commands.test
        : typeof declaredCfg?.commands?.test?.cmd === 'string'
          ? declaredCfg.commands.test.cmd
          : null;
    const focusDetails = await focusedThreshold(root, pushed, {
      threshold: Number.isInteger(thresholdValue) && thresholdValue > 0 ? thresholdValue : 1,
      testCommand: rawTestCmd,
      spec: basisManifest?.test?.runner ?? null,
      targetRefs: target.refs,
      baseBranch,
      returnDetails: true,
    });
    if (focusDetails !== null) {
      focusTest = focusDetails.files;
      pushRanges = focusDetails.ranges;
    }
    rerun = await rerunFailures(root, revision);
    if (focusTest !== null && rerun === null) {
      const focusedDigest = focusedConfigDigest({ spec: basisManifest?.test?.runner ?? null, files: focusTest, focusedMode });
      const focusedSkip = await resolveFocusedPassedSkip(root, revision, { gateConfigDigest: focusedDigest });
      if (focusedSkip !== null) {
        skipTest = focusedSkip;
        if (declaration.declared.every((name) => name === 'test')) {
          return {
            ref: label,
            revision,
            basis,
            declared: declaration.declared,
            gates: declaration.declared.map((name) => ({
              name,
              status: 'skipped',
              detail: skipTest.reason,
              adr: skipTest.adr,
              exitCode: null,
            })),
            failed: false,
          };
        }
      }
    }
  }

  const symlinks = Array.isArray(basisManifest?.gates?.worktreeSymlinks) ? basisManifest.gates.worktreeSymlinks : [];
  let touchedFiles = null;
  if (typeof pushed === 'string' && pushed.trim() !== '') {
    const parsed = parsePushedRefs(pushed);
    if (parsed.error === null && parsed.refs.length > 0) {
      const targetRefs = new Set(target.refs);
      const matching = parsed.refs.filter((r) => targetRefs.has(r.ref) && r.localSha !== ZERO_SHA);
      if (matching.length > 0) {
        const union = new Set();
        let ok = true;
        for (const ref of matching) {
          let fromSha = ref.remoteSha;
          if (fromSha === ZERO_SHA) {
            const candidate = await resolveBaseBranch(root, baseBranch);
            const mergeBase = candidate
              ? await gitText(root, ['merge-base', candidate, ref.localSha], { allowFailure: true })
              : null;
            if (!mergeBase) {
              ok = false;
              break;
            }
            fromSha = mergeBase;
          }
          try {
            for (const f of await gitPaths(root, ['diff', '--name-only', `${fromSha}..${revision}`])) {
              union.add(f);
            }
          } catch {
            ok = false;
            break;
          }
        }
        if (ok) touchedFiles = [...union];
      }
    }
  }
  const prepared = await preparePushTree(root, revision, { allowCleanHead: true, symlinks });
  if (prepared.path === null) return { ref: label, revision, basis: null, gates: [prepared.gate], failed: true };
  try {
    const run = await runGatesAt('pre-push', {
      root: prepared.path,
      ledgerRoot: root,
      manifest: basisManifest,
      declared: declaration.declared,
      key: 'prePush',
      skipTest,
      focusTest,
      pushRanges,
      focusedMode,
      rerun,
      subjectRevision: revision,
      touchedFiles,
      concurrency: declaration.concurrency,
      failFast: declaration.failFast,
    });
    return { ref: label, revision, basis, declared: declaration.declared, gates: run.gates, failed: run.failed };
  } finally {
    await prepared.done();
  }
}

/**
 * Format one event's gate run into lines for terminal output.
 */
export function renderGateReport(event, declared, result) {
  const lines = [`hooks    ${event}`];
  const gateLines = (gates) => {
    const out = [];
    for (const g of gates) {
      out.push(`${g.status.toUpperCase().padEnd(8)} ${g.name.padEnd(20)} ${g.detail}${g.adr ? `  [${g.adr}]` : ''}`);
      if (g.remedy) out.push(`        remedy: ${g.remedy}`);
      if (g.output) out.push(...g.output.split('\n').map((l) => `        ${l}`));
    }
    return out;
  };
  const targets = result.targets ?? [];
  const grouped = targets.length > 1 || targets.some((t) => t.manual !== true);
  if (grouped) {
    for (const target of targets) {
      lines.push(
        `target   ${target.ref}  ${target.revision === null ? '(no commit)' : target.revision.slice(0, 12)}  basis: ${target.basis ?? 'unknown'}`,
      );
      lines.push(...gateLines(target.gates));
    }
  } else {
    lines.push(`gates    ${(result.declared ?? declared ?? []).join(', ') || '(none declared)'}`);
    lines.push(...gateLines(result.gates));
  }
  lines.push(result.failed ? 'BLOCKED  at least one gate failed' : 'PASSED');
  return lines;
}
