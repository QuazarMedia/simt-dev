// `simt graph lint` - verify the hand-authored registry against reality.
//
// Implementation sequence step 2. This command is the reason hand-authoring the
// registry is safe: 38 nodes across 6 repos is bookkeeping that rots silently.
//
// Output is line-oriented and bounded. A lint failure names
// the offending node, the file it disagrees with, and both numbers.

import { EXIT, fail } from '../output/index.mjs';
import { loadRegistry } from '../graph/load.mjs';
import { resolveContext } from '../graph/location.mjs';
import { lintLocalPins } from '../graph/pins.mjs';
import { deferredThresholdOf } from '../graph/shape.mjs';
import { pinResolvers } from '../graph/sources.mjs';
import { lintSpec } from '../graph/speccheck.mjs';
import { SPEC, SPEC_SOURCE } from '../graph/spec.mjs';
import { CLI } from '../name.mjs';
import { detailsOf, emitReport, finding } from '../report.mjs';

export async function lintCommand(positional, flags) {
  const spec = flags.spec ?? null;
  if (spec !== null && spec !== SPEC) {
    return fail(`unknown --spec "${spec}"`, EXIT.USAGE, `the one specification this lints is: ${SPEC}`);
  }

  const strict = flags.strict === true;

  // The resolved path comes back from the loader, because when no positional is given it
  // falls back to the member that holds the registry in this workspace (ADR-061) - and the
  // reader should see where it actually looked, not a constant that no longer exists.
  //
  // The repository, the registry and the workspace are resolved once, here, and every pass
  // below reads that one answer.
  const context = await resolveContext(flags, { path: positional[0] ?? null });
  const { registry, verified, workspace, path, sources, findings: loaded } = await loadRegistry(
    positional[0] ?? null,
    flags,
    { context },
  );
  const findings = [...loaded];

  // The conformance pass is separate from the registry pass on purpose. The registry
  // answers "does the bookkeeping match the files"; the specification answers "would a
  // client accept these files". It takes the skills' locations from the registry, so one
  // that did not load leaves it nothing to read, and it says so once.
  //
  // The pass runs only when asked for (`--spec`): without it the default lint reported 37
  // warnings for a pass the payload claimed never ran (`spec: null`), and `ok` stayed true
  // over errors the spec pass had just found. It reads every skill whose body this machine
  // holds, whether or not the byte counts of the others were verified; the skills it could
  // not read are one warning that names them.
  let specReport = { findings: [], checked: 0 };
  if (spec !== null) {
    if (registry) {
      specReport = await lintSpec(registry, pinResolvers(context));
    } else {
      findings.push(
        finding({
          code: 'spec-unchecked',
          severity: 'warning',
          subject: path,
          detail: 'spec pass skipped: there is no registry to name the skills',
        }),
      );
    }
  }
  findings.push(...specReport.findings);

  // A source nobody measured is green by default (ADR-014: absence is not drift), and a
  // gate that wants the measurement asks for it, because its answer is the difference
  // between "the byte counts are right" and "nobody looked".
  if (strict) {
    for (const source of sources.unmeasured) {
      findings.push(
        finding({
          code: 'source-unmeasured',
          subject: `${source.skill}: ${source.repo}/${source.path}`,
          detail: `${source.skill}: ${source.repo}/${source.path} was not measured: ${source.reason}`,
        }),
      );
    }
  }

  // The repository's own `localSkills` records are pins too, measured against the copies it
  // holds. Without a registry to describe them they are still the repository's claims, so
  // they are checked whether or not one loaded.
  const local = await lintLocalPins(context, { strict });
  findings.push(...local.findings);

  const errors = detailsOf(findings, 'error');
  const warnings = detailsOf(findings, 'warning');

  return emitReport({
    command: 'graph lint',
    findings,
    strict,
    flags,
    payload: {
      registry: path,
      capabilities: registry?.capabilities?.length ?? 0,
      skills: registry?.skills?.length ?? 0,
      // `verified: false` means some byte counts in the registry were NOT checked
      // against files on disk. It is not a failure unless `--strict` is given - it is the
      // difference between "the registry is right" and "the registry could not be
      // checked", and an agent that cannot see the difference will trust a number nobody
      // measured (ADR-014).
      verified,
      strict,
      // What was measured and what was not, by skill and declared repository. `verified`
      // is derived from these lists, so a reader who wants more than the boolean has the
      // sources it counted.
      sources,
      // The repository's `localSkills` pins, counted the way `sources` counts the registry's.
      pins: local.pins,
      workspace,
      // Present only when asked for, so a reader of the default output is not told
      // about a pass that never ran. `null` is the honest value; `true` would be a
      // claim about conformance nobody checked.
      spec: spec === null ? null : { name: SPEC, source: SPEC_SOURCE, checked: specReport.checked },
      errors,
      warnings,
    },
    render: ({ exit }) => {
      if (!registry) {
        // The default remedy for this exit code is `run: simt graph lint`, which from
        // inside `graph lint` is circular: the reader just ran it and got this. Name the
        // argument the command takes, because an explicit path is the way out (ADR-061).
        return fail(
          errors.length > 0 ? errors.join('\n') : `${path}: unreadable`,
          exit,
          `run: ${CLI} graph lint <path-to-registry>`,
        );
      }

      const coverage = `${sources.measured.length} of ${sources.declared} declared sources measured`;
      const verdict = errors.length > 0
        ? `FAIL - ${errors.length} ${errors.length === 1 ? 'error' : 'errors'}`
        : verified
          ? 'OK - every declared source measured'
          : `OK - structural checks only: ${coverage}; ${CLI} graph lint --strict fails on the rest`;
      const lines = [
        // The verdict leads, because the lines below it are the evidence for it and a reader
        // who stops at the first line should have what the exit code says.
        `verdict   ${verdict}`,
        `registry  ${path}`,
        `nodes     ${registry.skills.length} skills, ${registry.capabilities.length} capabilities`,
        `verified  ${verified ? 'byte counts checked against disk' : `${coverage}; the rest are unchecked - see WARN below`}`,
      ];
      if (spec !== null) {
        lines.push(
          `spec      ${specReport.checked} skills checked against ${SPEC_SOURCE}` +
            `${specReport.checked === 0 ? ' (none had a readable SKILL.md)' : ''}`,
        );
      }

      if (local.pins.declared > 0) {
        const { declared, measured } = local.pins;
        lines.push(
          `pins      ${measured.length === declared ? `${declared} localSkills` : `${measured.length} of ${declared} localSkills`} ` +
            `${declared === 1 ? 'record' : 'records'} checked against the installed ${declared === 1 ? 'copy' : 'copies'}`,
        );
      }

      const threshold = deferredThresholdOf(registry);
      const deferred = registry.skills.filter((s) => s.bytes > threshold);
      lines.push(
        `deferred  ${deferred.length} over ${threshold} bytes ` +
          `(${deferred.map((s) => s.name).join(', ') || 'none'})`,
      );

      if (warnings.length > 0) {
        lines.push('', `WARN ${warnings.length}`);
        for (const warning of warnings) lines.push(`  ${warning}`);
      }
      if (errors.length > 0) {
        lines.push('', `FAIL ${errors.length}`);
        for (const error of errors) lines.push(`  ${error}`);
      }
      return lines.join('\n');
    },
  });
}
