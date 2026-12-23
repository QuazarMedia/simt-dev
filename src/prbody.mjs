// The `simt pr-body` engine.
//
// A pull request body assembled from what the tool already knows, rather than
// what its author remembers to write: the evidence block from the ledger ,
// the decision records the diff touches, the gate state from the last check,
// and the residual risk in ADR-008's verdict vocabulary. Read-only throughout:
// it names the tree, reads the ledger, reads the check cache and diffs names,
// and writes nothing, so it needs no preview, no `--yes` and no journal entry.
//
// The base defaults to the branch's upstream fork point (`origin/main`, then
// `main`), and `--base` names anything else. When no base resolves, the body
// falls back to the working-tree diff against HEAD: a report that refused
// without a base would be useless on a repository with a single branch.

import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { readLedger, treeId } from './ledger/index.mjs';
import { CLI } from './name.mjs';
import { readCheckState } from './status.mjs';
import { readManifest } from './projection/manifest.mjs';
import { parseFrontmatter } from './text/frontmatter.mjs';
import { loadDecisionAuthority } from './decisions/authority.mjs';
import { canonicalId } from './decisions/record-id.mjs';
import { resolveDecisionSources } from './decisions/source.mjs';
import { clean, optionalOf, parseDocument } from './plan/parser.mjs';
import { loadPlanState } from './plan/state.mjs';
import { isRuntimePath } from './state.mjs';
import { git, gitText } from './sys/git.mjs';

/**
 * The ref the body diffs against: the override when given, else the first
 * candidate that shares history with HEAD. Returns the ref, or null when the
 * repository has a single branch and the body should diff the worktree.
 */
async function resolveBase(root, override = null) {
  if (override !== null && override !== undefined && String(override) !== '') {
    try {
      await git(root, ['rev-parse', '--verify', '--quiet', `${override}^{commit}`]);
      return { base: String(override), error: null };
    } catch {
      return { base: null, error: `unknown base ${override}` };
    }
  }
  for (const candidate of ['origin/main', 'main', 'origin/master', 'master']) {
    try {
      await git(root, ['merge-base', 'HEAD', candidate]);
      return { base: candidate, error: null };
    } catch {
      // Not present or shares no history; the next candidate may.
    }
  }
  return { base: null, error: null };
}

/**
 * Every path the pull request would carry: the branch range when there is a
 * base, plus whatever the worktree adds on top. Sorted, deduplicated, and
 * without machine-local state: the ledger and the check cache prove the body,
 * they are not its content. Tracked documents in the .simt/docs namespace are content
 * (ADR-304).
 */
async function changedPaths(root, base) {
  const paths = new Set();
  const add = (stdout) => {
    for (const line of String(stdout ?? '').split('\n')) {
      const trimmed = line.trim();
      if (trimmed !== '' && !isRuntimePath(trimmed)) paths.add(trimmed);
    }
  };
  if (base !== null) {
    try {
      const stdout = await gitText(root, ['diff', '--name-only', `${base}...HEAD`], {
        maxBuffer: 16 << 20,
      });
      add(stdout);
    } catch {
      // An unborn HEAD or an unreadable range contributes nothing; the worktree
      // reads below still answer.
    }
  }
  for (const args of [
    ['diff', '--name-only', 'HEAD'],
    ['ls-files', '--others', '--exclude-standard'],
  ]) {
    try {
      const stdout = await gitText(root, args, { maxBuffer: 16 << 20 });
      add(stdout);
    } catch {
      // Not a repository, or no commit yet: the body reports the absence.
    }
  }
  return [...paths].sort();
}

/**
 * The decision records the diff touches: one entry per `docs/decisions/*.md`
 * in the changed paths, carrying the id from the filename and the title and
 * status from the file itself. Sorted by id; a file that will not parse is
 * reported with what it has rather than dropping the row.
 */
async function changedDecisions(root, paths) {
  const pathSet = new Set(paths);
  const out = [];
  const seenPaths = new Set();
  const authority = await loadDecisionAuthority(root).catch(() => null);
  if (authority) {
    for (const record of authority.records ?? []) {
      if (record.sourceKind === 'package' || !pathSet.has(record.path)) continue;
      seenPaths.add(record.path);
      out.push({
        path: record.path,
        id: record.localId,
        key: record.key,
        source: record.source,
        title: record.title,
        status: record.status,
        effective: Boolean(record.effective),
      });
    }
  }
  const resolved = await resolveDecisionSources(root).catch(() => null);
  const dirs = resolved?.ok ? resolved.sources.filter((s) => s.kind === 'repository').map((s) => s.dir) : [];
  for (const relDir of dirs) {
    const absDir = join(root, relDir);
    const names = paths.filter((p) => !seenPaths.has(p) && p.startsWith(`${relDir}/`) && p.toLowerCase().endsWith('.md'));
    if (names.length === 0) continue;
    try {
      await readdir(absDir);
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      const named = /^ADR-\d{3,}/i.exec(name.slice(relDir.length + 1))?.[0];
      const id = named ? canonicalId(named) : name;
      let title = id;
      let status = 'unknown';
      try {
        const text = await readFile(join(root, name), 'utf8');
        const { body } = parseFrontmatter(text);
        const heading = /^#\s+(.*)$/m.exec(body)?.[1] ?? id;
        title = heading.replace(/^ADR-\d{3,}\s*[—–-]\s*/i, '').trim() || id;
        status = /^Status:\s*(.+)$/im.exec(body)?.[1].trim() ?? 'unknown';
      } catch {
        // An unreadable record is still a changed decision; the body says so
        // rather than silently omitting a file the diff names.
      }
      out.push({ path: name, id, key: null, source: null, title, status, effective: false });
    }
  }
  return out.sort((a, b) => (a.key ?? a.id).localeCompare(b.key ?? b.id) || a.path.localeCompare(b.path));
}

async function changedSlices(root, base, paths) {
  const loaded = await loadPlanState(root).catch(() => null);
  if (!loaded || loaded.error) return [];
  const pathSet = new Set(paths);
  const ref = base ?? 'HEAD';
  const out = [];
  for (const doc of loaded.docs) {
    if (!pathSet.has(doc.relativePath)) continue;
    const baseText = await gitText(root, ['show', `${ref}:${doc.relativePath}`]).catch(() => null);
    const baseRows = baseText !== null ? parseDocument(loaded.format, baseText).rows : [];
    const baseById = new Map(
      baseRows.map((row) => [
        row.id.toLowerCase(),
        {
          state: row.stateIdx >= 0 ? loaded.format.readState(clean(row.cells[row.stateIdx] ?? '')) : '',
          evidence: row.evidenceIdx >= 0 ? optionalOf(row.cells[row.evidenceIdx] ?? '', loaded.format.empty) : '',
        },
      ]),
    );
    for (const slice of loaded.slices) {
      if (slice.docPath !== doc.path) continue;
      const prev = baseById.get(slice.id.toLowerCase()) ?? null;
      const transitioned = prev === null
        ? slice.state !== loaded.format.ready
        : prev.state !== slice.state || (prev.evidence !== slice.evidence && slice.evidence !== '');
      if (!transitioned) continue;
      const sha = /\b[0-9a-f]{7,64}\b/.exec(slice.evidence ?? '')?.[0] ?? null;
      out.push({
        doc: slice.docName,
        key: slice.key,
        id: slice.id,
        title: slice.title,
        from: prev?.state || null,
        state: slice.state,
        sha,
      });
    }
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Assemble the whole body. Never throws for a missing ledger, cache or base:
 * each absence is a line in the report, because a PR body whose evidence is
 * missing is precisely the case the residual-risk section exists to say out loud.
 */
export async function buildPrBody(root, { base = null } = {}) {
  const resolved = await resolveBase(root, base);
  if (resolved.error !== null) return { error: resolved.error };

  let tree = null;
  let treeError = null;
  try {
    tree = await treeId(root);
  } catch (error) {
    treeError = String(error.message ?? error);
  }

  let entries = [];
  let ledgerErrors = [];
  try {
    const ledger = await readLedger(root);
    entries = tree === null ? [] : ledger.entries.filter((e) => e.tree === tree);
    ledgerErrors = ledger.errors;
  } catch (error) {
    ledgerErrors = [String(error.message ?? error)];
  }

  const { record: cache, stale } = await readCheckState(root).catch(() => ({ record: null, stale: false }));
  const { manifest } = await readManifest(root).catch(() => ({ manifest: null }));
  const declared = [
    ...(manifest?.gates?.preCommit ?? []),
    ...(manifest?.gates?.prePush ?? []),
  ];
  const evidenceMode = manifest?.gates?.evidence;

  const paths = await changedPaths(root, resolved.base);
  const [decisions, slices] = await Promise.all([
    changedDecisions(root, paths),
    changedSlices(root, resolved.base, paths),
  ]);

  const passing = entries.filter((e) => e.exit === 0);
  const unreviewed = [];
  if (tree === null) unreviewed.push(`the tree could not be named (${treeError ?? 'not a git repository'})`);
  else if (passing.length === 0) unreviewed.push('no passing run is recorded for this tree');
  if (cache === null) unreviewed.push('gate state unmeasured (no check has run)');
  else if (stale) {
    const measured = cache.head ? `at ${cache.head.slice(0, 12)}` : 'before the first commit';
    unreviewed.push(`gate state is from an earlier commit (measured ${measured}); run: ${CLI} check`);
  }
  for (const error of ledgerErrors) unreviewed.push(`ledger unreadable: ${error}`);

  // ADR-008's vocabulary, exactly: BLOCK for a known failure, APPROVE WITH
  // RESIDUAL RISK when the review budget ran out before something was read,
  // APPROVE only when everything was. The constraint travels with the verdict:
  // a residual-risk body never converts a known failure into an approval.
  const blocking = cache?.blocking ?? 0;
  const verdict = blocking > 0 ? 'BLOCK' : unreviewed.length > 0 ? 'APPROVE WITH RESIDUAL RISK' : 'APPROVE';

  return {
    error: null,
    base: resolved.base,
    tree,
    evidence: { entries, errors: ledgerErrors },
    decisions,
    slices,
    paths,
    gates: {
      declared,
      evidenceMode: evidenceMode ?? null,
      run: cache === null ? null : { gatesRun: cache.gatesRun, gatesTotal: cache.gatesTotal },
      rulesOk: cache?.rulesOk ?? null,
      hooksOk: cache?.hooksOk ?? null,
      blocking,
      warnings: cache?.warnings ?? 0,
      cached: cache !== null,
      stale,
    },
    verdict,
    unreviewed,
  };
}

/**
 * The markdown body: four sections in a fixed order — evidence, changed
 * decisions, gates, residual risk — so a snapshot can pin it byte for byte.
 */
export function renderPrBody(report) {
  const lines = [];
  lines.push('## Evidence');
  lines.push('');
  if (report.tree === null) {
    lines.push('No tree recorded: run this inside a git repository.');
  } else if (report.evidence.entries.length === 0) {
    lines.push(`tree ${report.tree}`);
    lines.push('No run is recorded for this tree.');
  } else {
    lines.push(`tree ${report.tree}`);
    lines.push('');
    for (const e of report.evidence.entries) {
      lines.push(`- ${e.exit === 0 ? 'pass' : 'fail'} \`${e.cmd}\` (exit ${e.exit}, ${e.summary})`);
    }
  }
  for (const error of report.evidence.errors) lines.push(`- ledger error: ${error}`);
  lines.push('');
  lines.push('## Changed decisions');
  lines.push('');
  if (report.decisions.length === 0) {
    lines.push(`None${report.base === null ? ' (worktree diff against HEAD)' : ` (range ${report.base}...HEAD, plus worktree)`}.`);
  } else {
    for (const d of report.decisions) {
      const label = d.key ?? d.id;
      const eff = d.effective === false ? ', not effective' : '';
      lines.push(`- ${label} — ${d.title} (${d.status}${eff})`);
    }
  }
  if ((report.slices?.length ?? 0) > 0) {
    lines.push('');
    lines.push('## Changed slices');
    lines.push('');
    for (const s of report.slices) {
      const transition = s.from ? `${s.from} -> ${s.state}` : s.state;
      const shaPart = s.sha ? ` · ${s.sha}` : '';
      lines.push(`- \`${s.doc}\` **${s.id}** (${transition}${shaPart})`);
    }
  }
  lines.push('');
  lines.push('## Gates');
  lines.push('');
  if (report.gates.cached) {
    const g = report.gates;
    lines.push(`- rules: ${g.rulesOk ? 'ok' : 'failing'}, hooks: ${g.hooksOk ? 'ok' : 'failing'}`);
    lines.push(`- gates run: ${g.run.gatesRun}/${g.run.gatesTotal}, blocking: ${g.blocking}, warnings: ${g.warnings}`);
    if (g.declared.length > 0) lines.push(`- declared: ${g.declared.join(', ')}`);
    if (g.stale) lines.push('- stale: measured at an earlier commit than this one');
  } else {
    lines.push('No check has run: gate state unmeasured.');
  }
  lines.push('');
  lines.push('## Residual risk (ADR-008)');
  lines.push('');
  lines.push(`Verdict: ${report.verdict}`);
  if (report.unreviewed.length > 0) {
    lines.push('');
    lines.push('Not reviewed:');
    for (const item of report.unreviewed) lines.push(`- ${item}`);
  }
  return `${lines.join('\n')}\n`;
}
