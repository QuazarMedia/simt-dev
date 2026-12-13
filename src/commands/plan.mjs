import { relative } from 'node:path';
import { EXIT, emit, emitJson, fail, isJson, writeMode } from '../output/index.mjs';
import {
  docStatusLines,
  formatCounts,
  planAdd,
  planBatch,
  planDone,
  planGraph,
  planLabels,
  planLint,
  planNew,
  planNext,
  planShow,
  planStatus,
  renderMermaidGraph,
} from '../plan/index.mjs';
import { planList } from '../plan/list.mjs';
import { planArchive } from '../plan/archive.mjs';
import { diffField, emitDiffs } from '../diff.mjs';
import { CLI } from '../name.mjs';
import { commandRoot } from '../repo-root.mjs';
import { emitReport } from '../report.mjs';
import { MANIFEST_FILE } from '../name.mjs';

// Preview unless --yes, and --dry-run wins even then. A tracker row marked done
// for a commit that was never written is a claim the next reader will believe.

export async function planCommand(sub, args, flags) {
  const root = commandRoot(flags);
  if (sub === 'status') return runStatus(root, flags);
  if (sub === 'labels') return runLabels(root, flags);
  if (sub === 'list') return runList(root, flags);
  if (sub === 'next') return runNext(root, args[0] ?? null, flags);
  if (sub === 'batch') return runBatch(root, flags);
  if (sub === 'graph') return runGraph(root, flags);
  if (sub === 'lint') return runLint(root, flags);
  if (sub === 'show') {
    if (!args[0]) return fail('plan show needs a slice id', EXIT.USAGE, `run: ${CLI} plan status`);
    return runShow(root, args[0], flags);
  }
  if (sub === 'new') {
    const title = args.join(' ').trim();
    if (!title) return fail('plan new needs a document title', EXIT.USAGE, `run: ${CLI} plan new "<title>"`);
    return runNew(root, title, flags);
  }
  if (sub === 'add') {
    if (args.length < 3) {
      return fail('plan add needs <doc> <id> "<title>"', EXIT.USAGE, `run: ${CLI} plan add <doc> <id> "<title>"`);
    }
    return runAdd(root, args[0], args[1], args.slice(2).join(' '), flags);
  }
  if (sub === 'archive') {
    if (!args[0]) return fail('plan archive needs a slice id or a document name', EXIT.USAGE, `run: ${CLI} plan status`);
    return runArchive(root, args[0], flags);
  }
  if (sub === 'done') {
    if (!args[0]) return fail('plan done needs a slice id', EXIT.USAGE, `run: ${CLI} plan next`);
    return runDone(root, args[0], args[1] ?? null, flags);
  }
  if (!sub) {
    return fail('plan needs a subcommand', EXIT.USAGE, `run: ${CLI} plan status  |  ${CLI} plan list  |  ${CLI} plan next  |  ${CLI} plan labels  |  ${CLI} plan done <id>  |  ${CLI} plan archive <id>`);
  }
  return fail(`unknown plan subcommand ${sub}`, EXIT.USAGE, `run: ${CLI} plan status`);
}

async function runList(root, flags) {
  const result = await planList(root, {
    includeArchived: flags.all === true,
    archivedOnly: flags.archived === true,
  });
  if (result.error) return fail(result.error, EXIT.USAGE, result.remedy);
  if (isJson(flags)) {
    emitJson({ ok: true, command: 'plan list', ...result });
    return EXIT.OK;
  }
  const lines = [
    `repo     ${result.root}`,
    `template ${result.template}`,
    `dirs     ${result.directories.map((dir) => `${dir.kind} (${dir.path})`).join(', ')}`,
    `scope    ${result.scope}`,
    '',
  ];
  if (result.documents.length === 0) lines.push(`(no documents in the ${result.scope} scope)`);
  for (const dir of result.directories) {
    const docs = result.documents.filter((doc) => doc.kind === dir.kind);
    if (result.documents.length > 0) lines.push(`${dir.kind}:`);
    for (const doc of docs) {
      const marker = doc.archived ? '  [archived]' : '';
      const title = doc.title ? `  ${doc.title}` : '';
      lines.push(`  ${doc.path}${marker}${title}`);
    }
    if (result.documents.length > 0 && docs.length === 0) lines.push('  (none)');
  }
  const archiveCounts = Object.entries(result.archivedByKind)
    .filter(([, count]) => count > 0)
    .map(([kind, count]) => `${kind}: ${count}`);
  const breakdown = archiveCounts.length > 0 ? `  (${archiveCounts.join(', ')})` : '';
  lines.push('', `archived ${result.archived}${breakdown}`);
  if (result.remedy) lines.push(`remedy  ${result.remedy}`);
  emit(lines.join('\n'));
  return EXIT.OK;
}

async function runStatus(root, flags) {
  const result = await planStatus(root, {
    active: flags.active === true,
    archived: flags.archived === true,
    doc: flags.doc ?? null,
  });
  if (result.error) return fail(result.error, EXIT.USAGE, result.remedy);
  if (isJson(flags)) {
    emitJson({ ok: true, command: 'plan status', ...result });
    return EXIT.OK;
  }
  const lines = [`repo     ${root}`, `template ${result.template}`, `dirs     ${result.directories.join(', ')}`];
  const visible = result.scope === 'all' && !flags.doc && result.active?.documents > 0
    ? result.documents.filter((doc) => !doc.archived)
    : result.documents;
  if (visible.length === 0) lines.push(`(no tracker in ${result.directories.join(' or ')})`);
  for (const doc of visible) {
    const share = doc.progress.percent === null ? '' : `  progress=${doc.progress.percent}%`;
    const tag = doc.archived ? '  [archived]' : '';
    lines.push(`${doc.name}${tag}  slices=${doc.slices}  ${formatCounts(doc.counts, result.stateOrder)}${share}`);
    // Only when the tracker carries a tier column at all: an untagged count on a table
    // with no tier column is every slice, and says nothing about the plan.
    const tiers = formatCounts(doc.tiers);
    if (tiers !== '') lines.push(`  tiers  ${tiers}${doc.untagged > 0 ? `  untagged=${doc.untagged}` : ''}`);
    const waves = formatCounts(doc.waves);
    if (waves !== '') lines.push(`  waves  ${waves}`);
    const lanes = formatCounts(doc.lanes);
    if (lanes !== '') lines.push(`  lanes  ${lanes}${doc.unlaned > 0 ? `  unlaned=${doc.unlaned}` : ''}`);
  }
  if (result.scope === 'all' && !flags.doc && result.archived?.documents > 0 && result.active?.documents > 0) {
    const archCounts = formatCounts(result.archived.totals, result.stateOrder) || '-';
    const archPct = result.archived.progress.percent === null ? '' : `  progress=${result.archived.progress.percent}%`;
    lines.push('', `archived ${result.archived.documents} doc(s)  ${archCounts}${archPct}`);
  }
  lines.push('', `total    ${formatCounts(result.totals, result.stateOrder) || '-'}`);
  // The percent is rounded, so done and remaining travel with it: 99% of 150 rows and 99%
  // of 1500 are different amounts of work, and the counts are what say which one it is.
  const { percent, done, remaining } = result.progress;
  if (percent !== null) lines.push(`progress ${percent}%  done=${done}  remaining=${remaining}`);
  // A tracker with neither a tier column nor a wave table gets neither line: an empty
  // heading reads as "the tool looked and found something worth saying".
  const tierLine = formatCounts(result.tiers);
  if (tierLine !== '') lines.push(`tiers    ${tierLine}${result.untagged > 0 ? `  untagged=${result.untagged}` : ''}`);
  const waveLine = formatCounts(result.waves);
  if (waveLine !== '') lines.push(`waves    ${waveLine}`);
  const laneLine = formatCounts(result.lanes);
  if (laneLine !== '') lines.push(`lanes    ${laneLine}${result.unlaned > 0 ? `  unlaned=${result.unlaned}` : ''}`);
  lines.push(`ready    ${result.ready}`);
  if (result.diagnostics?.length) {
    lines.push('', 'diagnostics:');
    for (const diag of result.diagnostics) lines.push(`  ${diag.code}: ${diag.message}`);
  }
  emit(lines.join('\n'));
  return EXIT.OK;
}

// What the tool read, and what it could read. A tracker whose `Sizing` column carries the
// tier answers `plan next --tier L` with "no queued slices in tier L", which is also the
// answer when there is no L slice at all; this is the command that tells them apart, and
// the one an agent runs before editing a table the tool does not understand.
async function runLabels(root, flags) {
  const result = await planLabels(root);
  if (result.error) return fail(result.error, EXIT.USAGE, result.remedy);
  if (isJson(flags)) {
    emitJson({ ok: true, command: 'plan labels', ...result });
    return EXIT.OK;
  }
  const keys = Object.keys(result.columns);
  const width = Math.max(...keys.map((key) => key.length), 'wave'.length);
  const lines = [
    `repo     ${root}`,
    `template ${result.template}  (${result.source})`,
    `dirs     ${result.directories.join(', ')}`,
    '',
  ];
  for (const key of keys) {
    lines.push(`  ${key.padEnd(width)}  ${result.columns[key].join(', ') || '(none)'}`);
  }
  lines.push(`  ${'wave'.padEnd(width)}  ${result.wave.label.join(', ')} / ${result.wave.members.join(', ')}`);
  lines.push(`  ${'states'.padEnd(width)}  ${result.states.join(', ')}`);
  for (const doc of result.documents) {
    lines.push('', doc.name, `  header     ${doc.columns.join(' | ')}`);
    const hits = Object.entries(doc.matched)
      .filter(([, value]) => value !== null)
      .map(([key, value]) => `${key}: ${value}`);
    lines.push(`  matched    ${hits.join('  ') || '(none)'}`);
    if (doc.unmatched.length > 0) {
      lines.push(`  unmatched  ${doc.unmatched.join(', ')}`);
      lines.push(`  fix        name it under plans.columns in ${MANIFEST_FILE}: ${keys.join(', ')}`);
    }
  }
  emit(lines.join('\n'));
  return EXIT.OK;
}

// What is waiting on a person or a model, and who. Printed with the answer rather than by a
// second command: the reader deciding what to do next needs both facts at once.
function awaitingLines(result) {
  if (!result.awaitingReview?.length) return [];
  return [
    '',
    'awaiting review:',
    ...result.awaitingReview.map((row) => `  ${row.id}  ${row.doc}${row.reviewer ? `  reviewer: ${row.reviewer}` : ''}`),
  ];
}

function cycleLines(result) {
  if (!result.cycles?.length) return [];
  return [
    '',
    'cycles:',
    ...result.cycles.map((cycle) => `  ${cycle.chain.join(' -> ')}`),
  ];
}

async function runNext(root, id, flags) {
  const result = await planNext(root, id, {
    tier: flags.tier ?? null,
    wave: flags.wave ?? null,
    lane: flags.lane ?? null,
    doc: flags.doc ?? null,
    strategy: flags.strategy ?? null,
    includeArchived: flags.includeArchived === true ? true : null,
  });
  if (result.error) return fail(result.error, EXIT.USAGE, result.remedy);
  if (isJson(flags)) {
    emitJson({ ok: true, command: 'plan next', ...result });
    return EXIT.OK;
  }
  if (!result.next) {
    const lines = [`repo     ${root}`, result.reason];
    if (result.blocked?.length) {
      lines.push('', 'blocked:');
      for (const row of result.blocked) {
        const unknown = row.unknownDependencies.length ? `  unknown: ${row.unknownDependencies.join(', ')}` : '';
        lines.push(`  ${row.id}  ${row.doc}  depends on: ${row.dependsOn || '(none)'}${unknown}`);
      }
    }
    lines.push(...cycleLines(result));
    lines.push(...awaitingLines(result));
    emit(lines.join('\n'));
    return EXIT.OK;
  }
  const next = result.next;
  const sel = result.selection;
  const head = [
    `repo     ${root}`,
    `slice    ${next.id}  ${next.doc}`,
    `state    ${next.state}`,
    ...(next.tier ? [`tier     ${next.tier}`] : []),
    ...(next.lane ? [`lane     ${next.lane}`] : []),
    ...(next.reviewer ? [`reviewer ${next.reviewer}`] : []),
    ...(next.waves?.length ? [`wave     ${next.waves.join(", ")}`] : []),
    `depends  ${next.dependsOn || '(none)'}`,
    `bytes    ${next.sectionBytes}`,
    ...(sel ? [`select   ${sel.strategy}  score=${sel.score}  unblocks=${sel.unblocks}  depth=${sel.criticalDepth}  tie=${sel.tieBreaker}`] : []),
    '',
    next.section || '(no section for this id)',
    ...cycleLines(result),
    ...awaitingLines(result),
  ];
  emit(head.join('\n'));
  return EXIT.OK;
}

async function runBatch(root, flags) {
  const result = await planBatch(root, {
    capacity: flags.capacity ?? 4,
    tier: flags.tier ?? null,
    wave: flags.wave ?? null,
    lane: flags.lane ?? null,
    doc: flags.doc ?? null,
    strategy: flags.strategy ?? null,
    allowBusyLane: flags.allowBusyLane === true,
  });
  if (result.error) return fail(result.error, EXIT.USAGE, result.remedy);
  if (isJson(flags)) {
    emitJson({ ok: true, command: 'plan batch', ...result });
    return EXIT.OK;
  }
  const lines = [
    `repo     ${root}`,
    `strategy ${result.strategy}  capacity=${result.capacity}  selected=${result.batch.length}`,
  ];
  if (result.batch.length === 0) {
    lines.push('', '(no conflict-free ready slices)');
  } else {
    lines.push('', 'batch:');
    for (const item of result.batch) {
      const meta = [item.lane ? `lane=${item.lane}` : null, item.tier ? `tier=${item.tier}` : null, `unblocks=${item.unblocks}`]
        .filter(Boolean)
        .join('  ');
      lines.push(`  ${item.id}  ${item.doc}  ${meta}`);
      lines.push(`    ${item.startCommand}`);
    }
  }
  if (result.deferred.length > 0) {
    lines.push('', 'deferred:');
    for (const item of result.deferred) {
      const against = item.conflictsWith ? ` (${item.conflictsWith})` : '';
      lines.push(`  ${item.id}  ${item.doc}  ${item.reason}${against}`);
    }
  }
  if (result.active.length > 0) {
    lines.push('', 'active:');
    for (const item of result.active) {
      const place = item.worktree ?? item.state;
      lines.push(`  ${item.id}${item.doc ? `  ${item.doc}` : ''}${item.lane ? `  lane=${item.lane}` : ''}  ${place}`);
    }
  }
  lines.push(...cycleLines(result));
  emit(lines.join('\n'));
  return EXIT.OK;
}

async function runArchive(root, id, flags) {
  const mode = writeMode(flags);
  const result = await planArchive(root, id, {
    dryRun: !mode.apply,
    force: Boolean(flags.force),
    doc: flags.doc ?? null,
  });
  if (result.error) return fail(result.error, EXIT.USAGE, result.remedy);
  if (isJson(flags)) {
    emitJson({ ok: true, command: 'plan archive', ...result });
    return EXIT.OK;
  }
  const lines = [`repo     ${root}`, `document ${result.doc}  (${result.rows} row(s))`];
  if (result.dryRun) {
    lines.push(`dry-run  ${result.from} -> ${result.to}`);
    lines.push(`status   ${result.status}`);
    if (result.unfinished > 0) lines.push(`forced   ${result.unfinished} unfinished row(s) would be archived`);
    if (result.remedy) lines.push(`apply    ${result.remedy}`);
  } else {
    lines.push(`archived ${result.from} -> ${result.to}`);
    lines.push(`status   ${result.status}`);
    if (result.references && result.references.length > 0) {
      lines.push('');
      lines.push(`stale refs ${result.references.length} file(s) still reference ${result.from}:`);
      for (const ref of result.references) {
        lines.push(`  ${ref.file}:${ref.line}  → use ${result.to}`);
      }
    }
  }
  emit(lines.join('\n'));
  return EXIT.OK;
}

async function runDone(root, id, sha, flags) {
  const mode = writeMode(flags);
  const result = await planDone(root, id, {
    sha,
    test: flags.test ?? null,
    note: flags.note ?? null,
    state: flags.state ?? null,
    doc: flags.doc ?? null,
    verifySha: flags.verifySha === true,
    dryRun: !mode.apply,
  });
  if (result.error) return fail(result.error, EXIT.USAGE, result.remedy);
  // The `--diff` pair: the one changed tracker row . The sides ride on the
  // result from `planDone`, captured pre-write, so the diff is true in preview
  // and in apply alike. When nothing changed the sides are equal and the diff
  // renders empty.
  const diffs =
    flags.diff === true && result.beforeLine !== undefined
      ? [{ path: relative(root, result.file), before: result.beforeLine, after: result.afterLine }]
      : [];
  if (isJson(flags)) {
    emitJson({ ok: true, command: 'plan done', ...result, ...diffField(diffs, flags) });
    return EXIT.OK;
  }
  const lines = [`repo     ${root}`];
  if (result.dryRun) {
    lines.push(`dry-run  ${result.id}  ${result.doc}  line ${result.line}`);
    lines.push(result.wouldChange ? `would    ${result.from} -> ${result.to}` : `state    ${result.from}`);
    if (result.remedy) lines.push(`apply    ${result.remedy}`);
  } else {
    lines.push(`changed  ${result.changed ? 'yes' : 'no'}  ${result.id}  ${result.doc}  line ${result.line}`);
    lines.push(result.from === result.to ? `state    ${result.to}` : `state    ${result.from} -> ${result.to}`);
  }
  lines.push(...docStatusLines(result.docStatus));
  if (result.evidenceRecorded) {
    const parts = [result.sha, result.test ? `test: ${result.test}` : null, result.note].filter(Boolean);
    lines.push(`evidence ${parts.join('  ')}`);
  } else if (result.evidenceNote) lines.push(`note     ${result.evidenceNote}`);
  emit(lines.join('\n'));
  // After the report: the report says what, the diff shows it .
  emitDiffs(diffs, flags);
  return EXIT.OK;
}

async function runGraph(root, flags) {
  const format = flags.format ?? (isJson(flags) ? 'json' : 'text');
  if (!['text', 'mermaid', 'json'].includes(format)) {
    return fail(`--format takes text, mermaid, json; received ${format}`, EXIT.USAGE, `run: ${CLI} plan graph --format text`);
  }
  const result = await planGraph(root, {
    doc: flags.doc ?? null,
    includeArchived: flags.includeArchived === true,
  });
  if (result.error) return fail(result.error, EXIT.USAGE, result.remedy);
  if (format === 'json' || isJson(flags)) {
    emitJson({ ok: true, command: 'plan graph', ...result });
    return EXIT.OK;
  }
  if (format === 'mermaid') {
    emit(renderMermaidGraph(result));
    return EXIT.OK;
  }
  const lines = [
    `repo     ${root}`,
    `nodes    ${result.nodes.length}  edges=${result.edges.length}  cycles=${result.cycles.length}`,
  ];
  if (result.criticalPath.length > 0) {
    lines.push(`critical ${result.criticalPath.join(' -> ')}`);
  }
  if (result.waves.length > 0) {
    lines.push('', 'waves:');
    for (const w of result.waves) lines.push(`  ${w.wave}: ${w.slices.join(', ')}`);
  }
  if (result.nodes.length > 0) {
    lines.push('', 'nodes:');
    for (const n of result.nodes) {
      const meta = [n.state, n.tier ? `tier=${n.tier}` : null, n.lane ? `lane=${n.lane}` : null, `layer=${n.layer}`, `depth=${n.criticalDepth}`, `unblocks=${n.transitiveUnblocks}`]
        .filter(Boolean)
        .join('  ');
      lines.push(`  ${n.key}  ${meta}`);
    }
  }
  if (result.edges.length > 0) {
    lines.push('', 'edges:');
    for (const e of result.edges) lines.push(`  ${e.from} -> ${e.to}`);
  }
  lines.push(...cycleLines(result));
  emit(lines.join('\n'));
  return EXIT.OK;
}

async function runLint(root, flags) {
  const result = await planLint(root, {
    doc: flags.doc ?? null,
    includeArchived: flags.includeArchived === true,
    strict: flags.strict === true,
  });
  if (result.error) return fail(result.error, EXIT.USAGE, result.remedy);
  const { findings, summary } = result;
  return emitReport({
    command: 'plan lint',
    findings,
    strict: result.strict,
    flags,
    payload: {
      command: 'plan lint',
      root: result.root,
      doc: result.doc,
      includeArchived: result.includeArchived,
      strict: result.strict,
      summary,
    },
    render: ({ ok }) => {
      const lines = [
        `repo     ${root}`,
        `status   ${ok ? 'pass' : 'fail'}  errors=${summary.errors}  warnings=${summary.warnings}`,
      ];
      if (findings.length > 0) {
        lines.push('');
        for (const f of findings) {
          lines.push(`${f.severity.toUpperCase()}  ${f.code}${f.subject ? `  ${f.subject}` : ''}  ${f.detail}`);
          if (f.remedy) lines.push(`  remedy: ${f.remedy}`);
        }
      }
      return lines.join('\n');
    },
  });
}

async function runShow(root, id, flags) {
  const result = await planShow(root, id, {
    doc: flags.doc ?? null,
    includeArchived: flags.includeArchived === true ? true : null,
  });
  if (result.error) return fail(result.error, EXIT.USAGE, result.remedy);
  if (isJson(flags)) {
    emitJson({ ok: true, command: 'plan show', ...result });
    return EXIT.OK;
  }
  const s = result.slice;
  const lines = [
    `repo     ${root}`,
    `slice    ${s.key}  (line ${s.line}${s.archived ? ', archived' : ''})`,
    `title    ${s.title || '(none)'}`,
    `state    ${s.state}  ready=${s.ready ? 'yes' : 'no'}${s.inCycle ? '  [CYCLE]' : ''}`,
    ...(s.tier ? [`tier     ${s.tier}`] : []),
    ...(s.lane ? [`lane     ${s.lane}`] : []),
    ...(s.reviewer ? [`reviewer ${s.reviewer}`] : []),
    ...(s.plan ? [`plan     ${s.plan}`] : []),
    ...(s.waves?.length ? [`wave     ${s.waves.join(', ')}`] : []),
    ...(s.evidence ? [`evidence ${s.evidence}`] : []),
    `depends  ${s.dependsOn || '(none)'}`,
    ...(s.upstream.length ? [`upstream ${s.upstream.map((u) => `${u.key}(${u.state})`).join(', ')}`] : []),
    ...(s.downstream.length ? [`unblocks ${s.downstream.map((d) => `${d.key}(${d.state})`).join(', ')}`] : []),
    ...(s.metrics ? [`metrics  layer=${s.metrics.layer}  depth=${s.metrics.criticalDepth}  direct=${s.metrics.directUnblocks}  transitive=${s.metrics.transitiveUnblocks}`] : []),
    ...(s.filesList?.length ? [`files    ${s.filesList.join(', ')}`] : []),
    `worktree ${s.worktree.active ? s.worktree.path : '(none)'}`,
    ...(s.leases.length ? [`leases   ${s.leases.map((l) => `${l.kind}:${l.path} (${l.session})`).join(', ')}`] : []),
    `bytes    ${s.sectionBytes}`,
    '',
    s.section || '(no section for this id)',
  ];
  emit(lines.join('\n'));
  return EXIT.OK;
}

async function runNew(root, title, flags) {
  const mode = writeMode(flags);
  if (flags.milestones === true && flags.slices === true) {
    return fail(
      'plan new takes --milestones or --slices, not both',
      EXIT.USAGE,
      `run: ${CLI} plan new "<title>" --milestones  |  ${CLI} plan new "<title>" --slices`,
    );
  }
  const shape = flags.milestones === true ? 'milestones' : flags.slices === true ? 'slices' : null;
  const result = await planNew(root, title, {
    kind: flags.kind ?? null,
    template: flags.template ?? null,
    lanes: flags.lanes ?? null,
    shape,
    dryRun: !mode.apply,
  });
  if (result.error) return fail(result.error, EXIT.USAGE, result.remedy);
  const diffs = flags.diff === true ? [{ path: result.path, before: null, after: result.text }] : [];
  if (isJson(flags)) {
    emitJson({ ok: true, command: 'plan new', ...result, ...diffField(diffs, flags) });
    return EXIT.OK;
  }
  const lines = [
    `repo     ${root}`,
    `${result.dryRun ? 'dry-run' : 'created'}  ${result.path}  (kind=${result.kind}, shape=${result.shape}, template=${result.template})`,
    ...(result.remedy ? [`apply    ${result.remedy}`] : []),
  ];
  emit(lines.join('\n'));
  emitDiffs(diffs, flags);
  return EXIT.OK;
}

async function runAdd(root, docRef, id, title, flags) {
  const mode = writeMode(flags);
  const result = await planAdd(root, docRef, id, title, {
    depends: flags.depends ?? null,
    tier: flags.tier ?? null,
    lane: flags.lane ?? null,
    reviewer: flags.reviewer ?? null,
    wave: flags.wave ?? null,
    force: Boolean(flags.force),
    dryRun: !mode.apply,
  });
  if (result.error) return fail(result.error, EXIT.USAGE, result.remedy);
  const diffs = flags.diff === true && result.before !== undefined
    ? [{ path: result.path, before: result.before, after: result.after }]
    : [];
  if (isJson(flags)) {
    emitJson({ ok: true, command: 'plan add', ...result, ...diffField(diffs, flags) });
    return EXIT.OK;
  }
  const lines = [
    `repo     ${root}`,
    `${result.dryRun ? 'dry-run' : 'added'}    ${result.id}  ${result.doc}  line ${result.rowLine}`,
    `row      ${result.rowText}`,
    ...(result.remedy ? [`apply    ${result.remedy}`] : []),
  ];
  emit(lines.join('\n'));
  emitDiffs(diffs, flags);
  return EXIT.OK;
}
