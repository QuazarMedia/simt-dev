import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';

import { MANIFEST_FILE } from '../name.mjs';
import { resolveDecisionSources } from './source.mjs';

function configurationFailure(resolved) {
  return Object.assign(new Error(`invalid decision configuration: ${resolved.findings.map((entry) => entry.detail).join('; ')}`), {
    remedy: resolved.findings.find((entry) => entry.remedy)?.remedy ?? `repair the decisions keys in ${MANIFEST_FILE}`,
    exitCode: 3,
  });
}

async function resolvedSources(root) {
  const resolved = await resolveDecisionSources(root);
  if (!resolved.ok) throw configurationFailure(resolved);
  return { resolved, repositories: resolved.sources.filter((source) => source.kind === 'repository') };
}

/** The single repository decision directory for legacy single-source callers. */
export async function decisionsDir(root) {
  const { resolved, repositories } = await resolvedSources(root);
  if (repositories.length === 1) return repositories[0].dir;
  if (repositories.length > 1) {
    throw Object.assign(new Error('multiple repository decision sources are configured; this lookup requires one source'), {
      remedy: 'use the source-aware decision resolver, or keep one repository source under decisions',
      exitCode: 3,
    });
  }
  const packageSource = resolved.sources.find((source) => source.kind === 'package');
  if (await realpath(resolve(root)) === packageSource.root) return packageSource.dir;
  throw Object.assign(new Error('no repository decision source is configured'), {
    remedy: 'declare a source under decisions.sources or remove the explicit empty registry',
    exitCode: 3,
  });
}

/** The legacy frontmatter exemption for single-source callers. */
export async function decisionsCutoff(root) {
  const { resolved, repositories } = await resolvedSources(root);
  if (repositories.length === 1) return repositories[0].historicalCutoff;
  if (repositories.length > 1) {
    throw Object.assign(new Error('multiple repository decision sources have different cutoff policies'), {
      remedy: 'read historicalCutoff from the resolved source instead of the single-directory compatibility API',
      exitCode: 3,
    });
  }
  const packageSource = resolved.sources.find((source) => source.kind === 'package');
  return await realpath(resolve(root)) === packageSource.root ? packageSource.historicalCutoff : 0;
}
