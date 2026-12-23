// The decision half of `doctor`: what the configured decision sources and their authority say
// is wrong, as findings, and the one-line summary the report prints.

import { decisionSeverity, remedyFor } from '../kernel/finding-registry.mjs';
import { CLI } from '../name.mjs';
import { loadDecisionAuthority } from '../decisions/authority.mjs';
import { refreshRepositoryIndex, repositoryIndexState } from '../decisions/index-doc.mjs';
import { resolveDecisionSources } from '../decisions/source.mjs';
import { BASIS_SQL, governanceBasis, governanceInputState } from '../index/governance-store.mjs';
import { candidatePaths } from '../index/overlay.mjs';
import { sourceRoots } from '../index/govern.mjs';
import { readSqliteRows } from '../index/persist.mjs';
import { gitPaths } from '../sys/git.mjs';
import { SPEC_PATHS } from './spec.mjs';

/**
 * @param {string[]|null} signals the signals the run already fingerprinted, so the governance
 *   input is not read through a second listing of the tracked files
 */
export async function decisionDiagnosis(root, withDiffs, manifestError = null, signals = null) {
  const authority = await loadDecisionAuthority(root).catch(() => null);
  const [resolved, inputState] = await Promise.all([
    resolveDecisionSources(root),
    governanceInputState(root, { cachedSignals: signals }).catch(() => null),
  ]);
  let cacheState = 'cold';
  if (inputState) {
    const listed = await gitPaths(root, ['ls-files']).catch(() => []);
    const files = new Set(candidatePaths(listed.map((path) => ({ path }))).map(({ path }) => path));
    const ctx = { files, commands: new Set(SPEC_PATHS), roots: sourceRoots(files) };
    const basis = await governanceBasis(root, ctx, inputState).catch(() => null);
    const cached = await readSqliteRows(root, BASIS_SQL).catch(() => ({ error: true, rows: [] }));
    if (!cached.error && cached.rows.length > 0) {
      cacheState = basis && cached.rows[0]?.value === basis.basis ? 'warm' : 'stale';
    }
  }
  const indexState = await repositoryIndexState(root, authority);
  const findings = [];
  const packageCheckout = authority?.sources?.length === 1
    && authority.sources[0].kind === 'package'
    && root === authority.sources[0].root;
  if (authority) {
    for (const finding of authority.findings ?? []) {
      const isPackageOnly = !packageCheckout
        && !finding.blocking
        && (finding.source === 'simt' || (finding.keys?.length && finding.keys.every((key) => key.startsWith('simt:'))));
      if (isPackageOnly) continue;
      if (manifestError && finding.code === 'decision-config-invalid') continue;
      findings.push({
        id: finding.code,
        severity: decisionSeverity(finding),
        detail: finding.detail,
        remedy: finding.remedy ?? `run: ${CLI} decide lint`,
        why: 'decision authority and configuration belong to a human; doctor never guesses a conflict winner or edits an ADR',
        safe: false,
      });
    }
  } else if (!resolved.ok && !manifestError) {
    for (const entry of resolved.findings) {
      findings.push({
        id: entry.code,
        detail: entry.detail,
        remedy: entry.remedy ?? `run: ${CLI} conf lint`,
        why: 'authority configuration fails closed until repaired by a human',
        safe: false,
      });
    }
  }
  if (indexState.stale) {
    const before = withDiffs ? (indexState.before ?? '') : null;
    findings.push({
      id: 'decision-index-stale',
      detail: `repository decision index is stale: ${indexState.relPath}`,
      remedy: remedyFor('decision-index-stale'),
      why: null,
      safe: true,
      diffs: withDiffs ? [{ path: indexState.relPath, before, after: indexState.after }] : [],
      apply: async (rt, journal) => {
        await refreshRepositoryIndex(rt, {
          journal,
          owner: 'doctor',
          reason: 'regenerate configured repository decision index',
          label: 'doctor --fix',
        });
      },
    });
  }
  return {
    summary: {
      ok: resolved.ok && (authority?.ok ?? false),
      sources: resolved.sources.map((s) => ({
        id: s.id,
        kind: s.kind,
        dir: s.dir,
        profile: s.profile,
        ...(s.kind === 'repository' && {
          dirOrigin: s.dirOrigin,
          profileOrigin: s.profileOrigin,
          unrecognized: (authority?.findings ?? []).filter((f) => f.code === 'decision-file-unrecognized' && f.source === s.id).length,
        }),
      })),
      index: indexState.configured ? { path: indexState.relPath, state: indexState.stale ? 'stale' : 'current' } : null,
      cache: cacheState,
      conflicts: authority?.conflicts?.length ?? 0,
    },
    findings,
  };
}
