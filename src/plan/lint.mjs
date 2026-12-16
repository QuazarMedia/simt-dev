// Static tracker linter (PS06).

import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import { ALIASES, GROUP_DEFAULTS, SPEC_PATHS } from '../commands/spec.mjs';
import { CLI } from '../name.mjs';
import { verdict, widen } from '../report.mjs';
import { LOCAL_DIR } from '../state.mjs';
import { buildPlanGraph, extractSliceFiles, pathsOverlap } from './graph.mjs';
import { cleanToken, hitsFor, matchesDoc, namedDocument, sectionFor, sliceKey } from './parser.mjs';
import { loadPlanState } from './state.mjs';

const SPEC_PATH_SET = new Set(SPEC_PATHS);
const SPEC_GROUP_SET = new Set([...GROUP_DEFAULTS.keys(), ...SPEC_PATHS.map((p) => p.split(' ')[0])]);

async function listWorktreeSlugs(root, worktreeDir) {
  try {
    const entries = await readdir(join(root, worktreeDir), { withFileTypes: true });
    return new Map(
      entries
        .filter((e) => e.isDirectory())
        .map((e) => [e.name.toLowerCase(), `${worktreeDir}/${e.name}`]),
    );
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return new Map();
    throw error;
  }
}

// A dependency chain in either direction already serialises two slices, so their shared files
// cannot be edited concurrently; the remedy this check gives is exactly that chain.
function dependsTransitively(graph, fromUid, toUid) {
  const seen = new Set();
  const stack = [fromUid];
  while (stack.length > 0) {
    const uid = stack.pop();
    if (uid === toUid) return true;
    if (seen.has(uid)) continue;
    seen.add(uid);
    stack.push(...(graph.depsOf.get(uid) ?? []));
  }
  return false;
}

function hasAcceptance(section) {
  if (!section) return false;
  return /\*\*Accept(?:ance)?\.?\*\*|^Accept(?:ance)?\s*[:.]|^#{1,6}\s+Acceptance\b/im.test(section);
}

function headingToken(text) {
  const plain = cleanToken(text).replace(/^\d+[.)]\s+/, '');
  return plain.split(/(?:\s+|—|–|:)/)[0]?.trim() ?? '';
}

function extractCliCommands(section) {
  if (!section) return [];
  const commands = [];
  for (const match of section.matchAll(/`([^`\n]+)`/g)) {
    const raw = match[1].trim();
    if (!raw.startsWith(`${CLI} `)) continue;
    const words = raw
      .slice(CLI.length + 1)
      .trim()
      .split(/\s+/)
      .filter((w) => w && !w.startsWith('-') && !w.startsWith('<') && !w.startsWith('[') && !w.startsWith('{'));
    if (words.length === 0) continue;
    const first = words[0];
    const second = words[1] && /^[a-z][a-z0-9-]*$/.test(words[1]) ? words[1] : null;
    commands.push({ raw, first, second });
  }
  return commands;
}

function isKnownCliCommand({ first, second }) {
  if (second && (SPEC_PATH_SET.has(`${first} ${second}`) || ALIASES.has(`${first} ${second}`))) return true;
  if (SPEC_PATH_SET.has(first) || ALIASES.has(first) || SPEC_GROUP_SET.has(first)) {
    // If the group has subcommands, reject an unknown subcommand unless it's clearly a positional arg.
    if (!second) return true;
    const prefix = `${first} `;
    const hasSubcommands = SPEC_PATHS.some((p) => p.startsWith(prefix));
    if (!hasSubcommands) return true;
    // Allow positional/help tokens after single-verb or subcommand-taking commands only if not a mistyped subcommand?
    // Actually if `first` has subcommands (e.g. `plan`, `slice`), only accept known `first second` or if `first` has a defaultFor and second isn't lowercase verb.
    return SPEC_PATH_SET.has(`${first} ${second}`) || ALIASES.has(`${first} ${second}`);
  }
  return false;
}

export async function planLint(
  root,
  { doc = null, includeArchived = false, strict = false, checkCommands = false } = {},
) {
  const loaded = await loadPlanState(root);
  if (loaded.error) return loaded;
  const { docs, slices, format, config } = loaded;

  const scopedDocs = docs.filter((d) => (includeArchived || !d.archived) && matchesDoc(d, doc));
  const scopedDocPaths = new Set(scopedDocs.map((d) => d.path));
  const scopedSlices = slices.filter((s) => scopedDocPaths.has(s.docPath));
  const graph = buildPlanGraph(slices, format);

  const worktreeDir = config?.slice?.worktreeDir ?? `${LOCAL_DIR}/worktrees`;
  const worktrees = await listWorktreeSlugs(root, worktreeDir);
  const startedState = format.roleIds.get('started') ?? null;
  const plannedState = format.roleIds.get('planned') ?? null;

  const findings = [];
  const push = (entry) => findings.push(entry);

  // 1. Malformed table rows & duplicate slice IDs.
  for (const d of scopedDocs) {
    for (const row of d.malformedRows ?? []) {
      push({
        code: 'malformed-row',
        severity: 'error',
        doc: d.name,
        path: d.relativePath,
        line: row.line,
        id: row.id,
        message: `${d.name}:${row.line} ${row.reason}`,
        remedy: `fix the tracker row on line ${row.line} of ${d.relativePath}`,
      });
    }
    for (const diag of d.diagnostics ?? []) {
      push({
        code: diag.code,
        severity: diag.severity ?? 'error',
        doc: d.name,
        path: d.relativePath,
        line: diag.lines?.[0] ?? null,
        id: diag.id,
        message: diag.message,
        remedy: `remove or rename the duplicate row for ${diag.id} in ${d.relativePath}`,
      });
    }
  }

  // 1b. One id minted by two live documents. ADR-279: a bare id is accepted only
  //     while it names exactly one row across the active documents — two live rows
  //     with one id make every bare reference ambiguous before anything references
  //     it. Archived documents are a frozen scope (ruling 2): a collision with one
  //     is resolved by qualifying <doc>:<id> and surfaces through the
  //     ambiguous-dependency check below, never by demanding a rewrite of history.
  const liveById = new Map();
  for (const slice of slices) {
    if (slice.archived) continue;
    const group = liveById.get(slice.id);
    if (group) group.push(slice);
    else liveById.set(slice.id, [slice]);
  }
  for (const [id, group] of liveById) {
    const byDoc = new Map();
    for (const slice of group) {
      if (!byDoc.has(slice.docPath)) byDoc.set(slice.docPath, slice);
    }
    if (byDoc.size < 2) continue;
    const grouped = [...byDoc.values()];
    const docs = grouped.map((slice) => slice.doc);
    if (!docs.some((d) => matchesDoc(d, doc))) continue;
    const first = grouped[0];
    push({
      code: 'duplicate-slice-id',
      severity: 'error',
      doc: first.docName,
      path: first.doc.relativePath,
      line: first.line,
      id,
      message: `duplicate slice id ${id} across documents ${docs.map((d) => d.name).join(', ')}`,
      remedy: `rename the row in one of the documents so ${id} names one slice across live trackers, then verify with: ${CLI} plan lint`,
    });
  }

  // 2. Dependency cycles.
  for (const cycle of graph.cyclesFor(scopedSlices)) {
    push({
      code: 'dependency-cycle',
      severity: 'error',
      doc: cycle.docs[0] ?? null,
      path: null,
      line: null,
      id: cycle.ids[0] ?? null,
      keys: cycle.keys,
      chain: cycle.chain,
      message: cycle.reason,
      remedy: `break the dependency cycle: ${cycle.chain.join(' -> ')}`,
    });
  }

  // 3. Per-slice checks: unknown/ambiguous deps, missing section, missing acceptance, missing evidence, worktree drift, ADR-194 commands.
  const sliceFilesMap = new Map();
  for (const slice of scopedSlices) {
    for (const dep of slice.unknownDeps ?? []) {
      const ambig = hitsFor(slices, dep, null, { includeArchived: true });
      if (ambig.length > 1) {
        push({
          code: 'ambiguous-dependency',
          severity: 'error',
          doc: slice.docName,
          path: slice.doc.relativePath,
          line: slice.line,
          id: slice.id,
          message: `${slice.key} depends on "${dep}", which matches ${ambig.length} documents (${ambig.map((h) => h.docName).join(', ')})`,
          remedy: `qualify the dependency as <doc>:${dep} in ${slice.doc.relativePath}`,
        });
      } else {
        push({
          code: 'unknown-dependency',
          severity: 'error',
          doc: slice.docName,
          path: slice.doc.relativePath,
          line: slice.line,
          id: slice.id,
          message: `${slice.key} depends on unknown slice "${dep}"`,
          remedy: `fix or remove dependency "${dep}" on line ${slice.line} of ${slice.doc.relativePath}`,
        });
      }
    }

    const section = slice.archived ? null : sectionFor(slice.doc, slice.id);
    if (!slice.archived && section === null) {
      push({
        code: 'missing-section',
        severity: 'warning',
        doc: slice.docName,
        path: slice.doc.relativePath,
        line: slice.line,
        id: slice.id,
        message: `${slice.key} has no design section`,
        remedy: `add a ### ${slice.id} section in ${slice.doc.relativePath}`,
      });
    }
    if (!slice.archived && config?.slice?.requireAcceptance === true && section !== null && !hasAcceptance(section)) {
      push({
        code: 'missing-acceptance',
        severity: 'error',
        doc: slice.docName,
        path: slice.doc.relativePath,
        line: slice.line,
        id: slice.id,
        message: `${slice.key} is missing acceptance criteria`,
        remedy: `add an **Acceptance.** block to ${slice.id} in ${slice.doc.relativePath}`,
      });
    }
    // A state the template scopes to other kinds of document is a claim this one cannot make,
    // and a planned row is complete only while the plan it names exists (ADR-337).
    if (!format.allowsState(slice.state, slice.doc.kind)) {
      push({
        code: 'state-outside-kind',
        severity: 'error',
        doc: slice.docName,
        path: slice.doc.relativePath,
        line: slice.line,
        id: slice.id,
        message: `${slice.key} is ${slice.stateRaw}, a state of ${[...format.stateKinds.get(slice.state)].join(', ')} documents, in a ${slice.doc.kind} document`,
        remedy: `run: ${CLI} plan done ${slice.id} --doc ${slice.docName} --state <a state of ${slice.doc.kind} documents> --yes`,
      });
    } else if (plannedState !== null && slice.state === plannedState) {
      if (!namedDocument(format, docs, [slice.plan, slice.evidence], slice.docPath)) {
        push({
          code: 'planned-without-plan',
          severity: 'error',
          doc: slice.docName,
          path: slice.doc.relativePath,
          line: slice.line,
          id: slice.id,
          message: `${slice.key} is ${slice.stateRaw} but names no tracked plan that carries it`,
          remedy: `run: ${CLI} plan done ${slice.id} --doc ${slice.docName} --state ${JSON.stringify(format.canonical(plannedState))} --plan <document> --yes`,
        });
      }
    } else if (format.satisfies.has(slice.state) && slice.evidenceIdx >= 0 && !slice.evidence) {
      push({
        code: 'missing-evidence',
        severity: 'warning',
        doc: slice.docName,
        path: slice.doc.relativePath,
        line: slice.line,
        id: slice.id,
        message: `${slice.key} is ${slice.state} with no SHA or evidence`,
        remedy: `run: ${CLI} plan done ${slice.id} <sha> --doc ${slice.docName} --yes`,
      });
    }

    if (!slice.archived) {
      const wt = worktrees.get(slice.id.toLowerCase()) ?? null;
      if (startedState !== null && slice.state === startedState && !wt) {
        push({
          code: 'state-worktree-drift',
          severity: 'warning',
          doc: slice.docName,
          path: slice.doc.relativePath,
          line: slice.line,
          id: slice.id,
          message: `${slice.key} is ${slice.state} with no active worktree`,
          remedy: `start a worktree with ${CLI} slice start ${slice.id} --yes or mark it complete/queued`,
        });
      } else if (slice.state === format.ready && wt) {
        push({
          code: 'state-worktree-drift',
          severity: 'warning',
          doc: slice.docName,
          path: slice.doc.relativePath,
          line: slice.line,
          id: slice.id,
          message: `${slice.key} is ${slice.state} while active worktree ${wt} exists`,
          remedy: `inspect ${wt} or run ${CLI} slice abandon ${slice.id} --yes`,
        });
      }

      if (!format.satisfies.has(slice.state)) {
        const files = extractSliceFiles(slice);
        if (files.length > 0) sliceFilesMap.set(slice.key, { slice, files });
      }

      if ((checkCommands || strict) && section) {
        for (const cmd of extractCliCommands(section)) {
          if (!isKnownCliCommand(cmd)) {
            push({
              code: 'unknown-command-reference',
              severity: 'warning',
              doc: slice.docName,
              path: slice.doc.relativePath,
              line: slice.line,
              id: slice.id,
              message: `${slice.key} references unknown CLI command "${cmd.raw}"`,
              remedy: `verify command name against ${CLI} --help`,
            });
          }
        }
      }
    }
  }

  // 4. Orphan sections (headings whose leading token matches format.idRe but has no tracker row).
  for (const d of scopedDocs) {
    if (d.archived) continue;
    const rowIds = new Set(d.rows.map((r) => r.id));
    const seenOrphan = new Set();
    for (const h of d.allHeadings ?? []) {
      const token = headingToken(h.text);
      if (!token || !format.idRe.test(token) || rowIds.has(token) || seenOrphan.has(token)) continue;
      seenOrphan.add(token);
      push({
        code: 'orphan-section',
        severity: 'warning',
        doc: d.name,
        path: d.relativePath,
        line: null,
        id: token,
        message: `section "${h.text}" in ${d.name} has no matching tracker row for ${token}`,
        remedy: `add ${token} to the tracker table or remove the orphan heading`,
      });
    }
  }

  // 5. Cross-lane file overlaps among incomplete active slices.
  const entries = [...sliceFilesMap.values()];
  for (let i = 0; i < entries.length; i += 1) {
    for (let j = i + 1; j < entries.length; j += 1) {
      const a = entries[i];
      const b = entries[j];
      if (!a.slice.laneKey || !b.slice.laneKey || a.slice.laneKey === b.slice.laneKey) continue;
      const aUid = sliceKey(a.slice.docPath, a.slice.id);
      const bUid = sliceKey(b.slice.docPath, b.slice.id);
      if (dependsTransitively(graph, aUid, bUid) || dependsTransitively(graph, bUid, aUid)) continue;
      const overlapping = a.files.filter((fa) => b.files.some((fb) => pathsOverlap(fa, fb)));
      if (overlapping.length === 0) continue;
      push({
        code: 'cross-lane-file-overlap',
        severity: 'warning',
        doc: a.slice.docName,
        path: a.slice.doc.relativePath,
        line: a.slice.line,
        id: a.slice.id,
        otherId: b.slice.id,
        files: overlapping,
        message: `${a.slice.key} (${a.slice.lane}) and ${b.slice.key} (${b.slice.lane}) overlap on ${overlapping.join(', ')}`,
        remedy: `add a dependency between ${a.slice.id} and ${b.slice.id} or separate their file ownership`,
      });
    }
  }

  // `message` and `path` stay as they were; `detail` and `subject` are the same two facts in
  // the shape every lint's findings are read in (`src/report.mjs`).
  const shared = findings.map((entry) =>
    widen(entry, {
      subject: entry.path ? `${entry.path}${entry.line ? `:${entry.line}` : ''}` : (entry.doc ?? null),
      detail: entry.message,
    }),
  );
  const { ok, errors, warnings } = verdict({ command: 'plan lint', findings: shared, strict });

  return {
    root,
    doc: doc ?? null,
    includeArchived: Boolean(includeArchived),
    strict: Boolean(strict),
    ok,
    summary: { errors, warnings, total: shared.length },
    findings: shared,
  };
}
