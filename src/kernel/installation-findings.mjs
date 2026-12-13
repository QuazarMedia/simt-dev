// The findings about how a repository is installed, as `check` and `doctor` both report them.
//
// A version pin of another release, a gate that cannot run, a `gates.cwd` that points
// nowhere, a quarantined ecosystem record, a pack that cannot be produced and a manifest a
// formatter rewrote are one set of facts about one repository. `doctor` collected its own
// beside `check`'s and the two disagreed about the same tree: `doctor` exited 0 over every
// one of these while `check` failed on it (ADR-330).
//
// The order is the order `check` has always printed them in, and its output is pinned
// byte for byte: a finding moved within this list is a change to the gate's JSON.

import { ecosystemFindings } from '../ecosystem/records.mjs';
import { readCapability } from '../hooks/capability.mjs';
import { resolveGateCwd } from '../hooks/cwd.mjs';
import { remedyFor, slotOf } from './finding-rows.mjs';
import { MANIFEST_FILE } from '../name.mjs';
import { assertVersionPin } from '../package-version.mjs';
import { resolvePacks } from '../packs.mjs';
import { gateList, manifestDrift, unrunnableGates } from '../projection/manifest.mjs';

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
 * What a parsed manifest says about this installation, as findings, and how many of its
 * declared gates will not run.
 *
 * The gate runs from whatever binary resolved it. For a repository without npm that is
 * the release binary in `.simt/bin` (ADR-098), and the only thing that knows which
 * version it should be is the pin the repository recorded at adoption. A stale binary
 * would run a different gate than CI does, so the mismatch fails the gate rather than
 * warning.
 *
 * `gatesNotRun` counts a gate once per reason it will not run: the findings whose row is
 * in the `gates` slot, an unrunnable declaration or a cwd that does not resolve. An
 * `unknown-gate-cwd` names no declared gate, so it has no slot and does not count. `drift` is
 * the manifest-drift finding, which is also the last of `findings`, handed back so a caller that
 * reports the same defect with a repair attached can leave this one out.
 *
 * @param {string} root
 * @param {{manifest: object, ctx: object}} read the parsed manifest and the run's context
 * @returns {Promise<{findings: {file: string, status: string, detail: string, remedy: string}[], drift: object|null, gatesTotal: number, gatesNotRun: number}>}
 */
export async function installationFindings(root, { manifest, ctx }) {
  const findings = [];
  const mismatch = assertVersionPin(manifest);
  if (mismatch) {
    findings.push({ file: MANIFEST_FILE, status: 'version-mismatch', detail: mismatch, remedy: remedyFor('version-mismatch') });
  }
  // A declared gate this repo cannot run fails closed on every commit once hooks are
  // installed. Reported here rather than left to `hooks status`, so the repo is red
  // before anyone installs anything rather than after.
  const unrunnable = unrunnableGates(manifest, await readCapability(root));
  findings.push(...unrunnable);
  const cwdFindings = await gateCwdFindings(root, manifest);
  findings.push(...cwdFindings);
  // A record under `.simt/ecosystems/` that did not validate is quarantined at load,
  // and this is where the reader is told so. Silence was the old behaviour: the record
  // was half-applied, or dropped, and every command that read it disagreed with the
  // reader about what the repository had configured.
  findings.push(...ecosystemFindings(root));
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

  return {
    findings,
    drift: drift ?? null,
    gatesTotal: gateList(manifest, 'preCommit').length + gateList(manifest, 'prePush').length,
    gatesNotRun: [...unrunnable, ...cwdFindings].filter((f) => slotOf(f.status) === 'gates').length,
  };
}
