// `simt rules` - the rule catalogue and its provenance.
//
// A rule is only meaningful if you can answer "why is this here?". Three
// commands, mirroring the skill surface deliberately: `list` is the catalogue,
// `show` is one body, `why` is the decision chain behind it.
//
// The load-bearing one is `why`. Every rule body cites the ADR that settled it,
// so the citation can be resolved: title, status, and - the part that matters -
// whether the record is still in force. A record accepted and reversed by a
// later one the same day must not print its old ruling as current; that would
// hand a reader a decision nobody is following.
//
// A rule that cites nothing is a finding, not an empty answer. It is reported as
// one, because "this rule has no decision behind it" is exactly the fact a
// reviewer needs and exactly the fact an empty output would hide.

import { realpath } from 'node:fs/promises';
import { repoContext } from '../context.mjs';
import { join, relative, resolve, sep } from 'node:path';
import { renderDecisionsIndex, renderRepositoryDecisionsIndex } from '../decisions/index-doc.mjs';
import { decisionReadErrors, incompleteLines, partitionReadErrors, unreadRecord } from '../decisions/read-errors.mjs';
import { applyPlan, change } from '../write/plan.mjs';
import { readBefore } from '../diff.mjs';
import { EXIT, emit, emitJson, fail, isJson } from '../output/index.mjs';
import { select, shadowRules } from '../projection/project.mjs';
import { loadMdcRules } from '../projection/mdc.mjs';
import { citations, decisionKey, DECISIONS_DIR, parseDecisionKey, redactEstate } from '../decisions/index.mjs';
import { canonicalId } from '../decisions/record-id.mjs';
import { loadDecisionAuthority } from '../decisions/authority.mjs';
import { resolveDecisionSources } from '../decisions/source.mjs';
import { DEFAULT_SOURCE_ID, PACKAGE_SOURCE_ID } from '../decisions/config.mjs';
import { nearMatches } from '../resolve/near.mjs';
import { CLI } from '../name.mjs';
import { commandRoot } from '../repo-root.mjs';

const PACKAGE_ROOT = resolve(DECISIONS_DIR, '..', '..');
const kb = (bytes) => `${(bytes / 1000).toFixed(1)}k`;

/**
 * `simt-applies` is the string "always" for core and an array for profiles.
 *
 * An opt-in rule has an EMPTY array, and `-` is a true reading of that which answers
 * none of the questions a reader has. `simt-opt-in` is why it is empty — detection cannot
 * distinguish a repository with the problem from one without it, so the repository
 * declares it — and that is the fact worth printing. It only became visible when the
 * per-surface rules entered this catalogue; before that the rule was not listed at all.
 */
function appliesLabel(rule) {
  if (rule.applies === 'always') return 'always';
  if (rule.optIn === true) return 'opt-in (the repo declares it)';
  if (Array.isArray(rule.applies)) return rule.applies.join(',') || '-';
  return '-';
}

/** Sorted for run-to-run diffability: the catalogue is read by agents, not just humans. */
function sorted(rules) {
  return [...rules].sort((a, b) => a.id.localeCompare(b.id));
}

async function load(root, ctx = repoContext(root)) {
  const rules = await ctx.rules();
  const broken = rules.filter((r) => r.error);
  return { rules: [...rules, ...(await loadPerSurfaceRules())], broken };
}

/**
 * The `.mdc` rules, in the shape this file's three commands print.
 *
 * `loadRules` reads `rules/*.md` and `rules/stacks/*.md`, which is every rule that is a
 * *stack profile* — and the four per-surface rules are not that. They are projected by
 * `ruleBodies` inside `desiredRegion` rather than by `select`, so they were invisible to
 * `rules list`, `rules show` and `rules why`: a reader could be told by an agent to run
 * `simt rules why test-gate` and be met with "no rule with that id", for a rule that was
 * in their own `AGENTS.md` at the time.
 *
 * Deliberately NOT added to `loadRules`. That function's result is `select`ed and
 * `render`ed into the region, so putting these there would project every one of them
 * twice — once as a profile section and once as `## Process: <id>` — which is the
 * duplication ADR-046 exists to prevent. The catalogue is the right layer for this: it is
 * a view, and a view may be wider than what one projection writes.
 */
async function loadPerSurfaceRules() {
  const mdc = await loadMdcRules();
  return mdc.map((r) => ({
    ...r,
    // These have no `simt-title`; their `description` is what a reader sees in the
    // generated file, so it is the title here rather than a column of blanks.
    title: r.title ?? r.description ?? null,
    // `mdc` rather than `central`: the column exists so a reader can tell where a rule
    // came from, and "central" is true of all of them and useless for this distinction.
    origin: 'per-surface',
    fallback: false,
  }));
}

// --- list ---------------------------------------------------------------------

export async function listCommand(args, flags) {
  const root = flags.root ?? null;
  // With --root the question becomes "which of these apply to me", which is a
  // different answer from the catalogue and the one an agent usually wants.
  const { rules, broken, notes } = await rulesCatalogue(root, { selectFor: root });
  const selection = root ? new Set(rules.filter((r) => r.selected).map((r) => r.id)) : null;

  if (isJson(flags)) {
    emitJson(
      {
                ok: broken.length === 0,
                command: 'rules list',
                root,
                rules,
                notes,
              },
    );
    return broken.length === 0 ? EXIT.OK : EXIT.FAIL;
  }

  const total = rules.reduce((n, r) => n + r.bytes, 0);
  const local = rules.filter((r) => r.origin === 'local').length;
  const rows = sorted(rules);

  // Column widths are measured from the data rather than hardcoded. `simt-applies` is a
  // list of signals whose length is the whole point of the column, so a fixed pad
  // silently pushed the title out of alignment for exactly the profiles a reader
  // most wants to compare. Measured widths are still deterministic for a given
  // rule set, which is what run-to-run diffability needs.
  const widths = {
    id: Math.max(2, ...rows.map((r) => r.id.length)),
    bytes: Math.max(5, ...rows.map((r) => kb(r.bytes).length)),
    origin: Math.max(6, ...rows.map((r) => r.origin.length)),
    applies: Math.max(7, ...rows.map((r) => appliesLabel(r).length)),
  };

  // The selection marker stays welded to the id: it is a mark on that row, not a
  // column of its own, and `*connectiq` is greppable where `*  connectiq` is not.
  const render = (mark, id, bytes, origin, applies, title) =>
    `${mark}${id.padEnd(widths.id)}  ${bytes.padStart(widths.bytes)}  ${origin.padEnd(widths.origin)}  ${applies.padEnd(widths.applies)}  ${title}`;

  const lines = [
    `${rules.length} rules, ${kb(total)}${local > 0 ? `, ${local} local` : ''}${selection ? '' : ' (pass --root to see which apply to a repo)'}`,
    '',
    render(' ', 'id', 'bytes', 'origin', 'applies', 'title'),
  ];

  for (const rule of rows) {
    const mark = selection && selection.has(rule.id) ? '*' : ' ';
    lines.push(
      render(mark, rule.id, kb(rule.bytes), rule.origin, appliesLabel(rule), rule.title ?? '(no title)'),
    );
  }

  for (const rule of broken) {
    lines.push('', `BROKEN  ${rule.source}: ${rule.error}`);
  }
  if (selection) {
    lines.push('', `* selected for ${root}`);
    for (const note of notes) lines.push(`  note ${note}`);
  }
  if (root) {
    const locals = rules.filter((r) => r.origin === 'local');
    if (locals.length > 0) lines.push('', `local profiles come from ${locals.map((r) => r.source).join(', ')}`);
  }

  emit(lines.join('\n'));
  return broken.length === 0 ? EXIT.OK : EXIT.FAIL;
}

async function selectionFor(rules, root, ctx = repoContext(root)) {
  const { stack, facts } = await ctx.fingerprint();
  const { selected, notes } = select(rules, stack, facts);
  return { selected: new Set(selected.map((r) => r.id)), notes };
}

// --- cores: one computation for the CLI and the MCP tools  ----------------
//
// `rules_list` and `rules_why` in the MCP surface rebuilt this catalogue from the
// same modules with narrower loads: the MCP list missed the per-surface rules and
// the MCP why failed on them, because neither shared the catalogue below. The
// commands render these facts for terminals; the tools return them as JSON. The
// CLI keeps its field names; the tools adopt them.
//
// A core throws when it cannot answer: the message names the problem, `remedy`
// names the next command, and `exitCode` is the exit the CLI leaves with.
function rulesFailure(message, remedy, exitCode) {
  throw Object.assign(new Error(message), { remedy, exitCode });
}

function decisionOrigin(record) {
  return record.sourceKind === 'package' || record.source === PACKAGE_SOURCE_ID ? 'package' : 'repo';
}

function publicDecision(record) {
  return {
    ...record,
    id: record.localId,
    key: record.key,
    origin: decisionOrigin(record),
    conflicts: [...(record.conflicts ?? [])],
  };
}

/** The decision keys a rule rests on; every surface reads a rule's provenance through this. */
function ruleCitations(rule, view) {
  if (rule.origin === 'local') {
    const repositories = (view?.sources ?? []).filter((source) => source.kind === 'repository');
    return citations(rule.body, repositories.length === 1 ? repositories[0].id : DEFAULT_SOURCE_ID);
  }
  // Another source's id in shipped text names no record of the reader's: it is an example.
  return citations(rule.body, PACKAGE_SOURCE_ID).filter((key) => parseDecisionKey(key)?.source === PACKAGE_SOURCE_ID);
}

function effectiveDecision(record, view, decisions) {
  const index = new Map(decisions.map((decision) => [decision.key, decision]));
  const incoming = new Map();
  const outgoing = new Map();
  for (const edge of view.edges ?? []) {
    if (!edge.valid || !edge.active || edge.scope !== 'record' || edge.kind === 'narrowed') continue;
    const replacements = incoming.get(edge.target) ?? new Set();
    replacements.add(edge.from);
    incoming.set(edge.target, replacements);
    const targets = outgoing.get(edge.from) ?? new Set();
    targets.add(edge.target);
    outgoing.set(edge.from, targets);
  }
  const chain = new Map();
  const terminals = new Map();
  const visiting = new Set();
  const visited = new Set();
  function visit(current) {
    if (current.conflicts?.length) return;
    if (current.effective) {
      terminals.set(current.key, current);
      return;
    }
    if (visiting.has(current.key) || visited.has(current.key)) return;
    visiting.add(current.key);
    for (const key of [...(incoming.get(current.key) ?? [])].sort()) {
      const next = index.get(key);
      if (!next) continue;
      chain.set(next.key, next);
      visit(next);
    }
    visiting.delete(current.key);
    visited.add(current.key);
  }
  visit(record);
  if (terminals.size === 1) {
    const ordered = [];
    const seen = new Set();
    const active = new Set();
    function order(key) {
      if (seen.has(key) || active.has(key)) return;
      active.add(key);
      for (const target of [...(outgoing.get(key) ?? [])].sort()) {
        if (chain.has(target)) order(target);
      }
      active.delete(key);
      seen.add(key);
      ordered.push(key);
    }
    for (const key of [...chain.keys()].sort()) order(key);
    chain.clear();
    for (const key of ordered) chain.set(key, index.get(key));
  }
  return {
    record: terminals.size === 1 ? [...terminals.values()][0] : null,
    chain: [...chain.values()].filter((decision) => decision.key !== record.key).map(publicDecision),
  };
}

function decisionFacts(record, view, decisions) {
  const incoming = (view.edges ?? [])
    .filter((edge) => edge.valid && edge.active && edge.target === record.key);
  const replacements = incoming
    .map((edge) => {
      const decision = decisions.find((candidate) => candidate.key === edge.from);
      return decision ? {
        kind: edge.kind,
        ruling: edge.ruling ?? null,
        id: decision.localId,
        key: decision.key,
        title: decision.title,
        status: decision.status,
        effective: Boolean(decision.effective),
        conflicts: [...(decision.conflicts ?? [])],
      } : null;
    })
    .filter(Boolean);
  const partial = incoming
    .filter((edge) => edge.scope === 'ruling')
    .map((edge) => {
      const decision = decisions.find((candidate) => candidate.key === edge.from);
      return decision ? {
        ruling: edge.ruling,
        kind: edge.kind,
        by: record.source === PACKAGE_SOURCE_ID || decision.source !== record.source ? decision.key : decision.localId,
        byKey: decision.key,
      } : null;
    })
    .filter(Boolean)
    .sort((a, b) => (a.ruling ?? 0) - (b.ruling ?? 0) || a.kind.localeCompare(b.kind) || a.byKey.localeCompare(b.byKey));
  const partialClaims = [...partial];
  const seenPartial = new Set(partial.map((entry) => JSON.stringify([entry.ruling, entry.kind, entry.byKey])));
  for (const entry of record.partial ?? []) {
    const byKey = entry.by ? parseDecisionKey(entry.by) ? entry.by : decisionKey(record.source, entry.by) : null;
    const signature = JSON.stringify([entry.ruling ?? null, entry.kind, byKey]);
    if (seenPartial.has(signature)) continue;
    seenPartial.add(signature);
    partialClaims.push({
      ruling: entry.ruling ?? null,
      kind: entry.kind,
      by: record.source === PACKAGE_SOURCE_ID || !entry.by?.startsWith(`${record.source}:`) ? byKey : parseDecisionKey(byKey)?.localId ?? entry.by,
      byKey,
    });
  }
  partialClaims.sort((a, b) => (a.ruling ?? 0) - (b.ruling ?? 0) || a.kind.localeCompare(b.kind) || String(a.byKey).localeCompare(String(b.byKey)));
  const summary = {
    ...record.summary,
    ruled: record.summary?.ruled ?? [],
  };
  const effective = effectiveDecision(record, view, decisions);
  const replacing = incoming.filter((edge) => edge.scope === 'record' && edge.kind !== 'narrowed');
  return {
    ...publicDecision(record),
    summary,
    partial: partialClaims,
    replacements,
    supersededBy: replacing.length === 1 ? replacing[0].from : null,
    inForce: effective.record ? publicDecision(effective.record) : null,
    chain: effective.chain,
  };
}

/** A bare id means the repository's record; the package's answers only where it has none. */
function repositoryFirst(records) {
  const repository = records.filter((decision) => decision.origin === 'repo');
  return repository.length > 0 ? repository : records;
}

function unknownSource(source, sources, existing) {
  rulesFailure(
    `no decision source "${source}"; this repository's sources are ${sources.join(', ')}`,
    existing.length > 0
      ? `run: ${existing.map((decision) => `${CLI} rules why ${decision.key}`).join(' or ')}`
      : `list the known decisions with: ${CLI} rules decisions`,
    EXIT.USAGE,
  );
}

/** The canonical decision index, with legacy bare-ID provenance kept alongside it. */
async function loadDecisionsFor(root, all) {
  const view = await loadDecisionAuthority(root ?? PACKAGE_ROOT, { all });
  const errors = decisionReadErrors(view);
  const decisions = view.records.map(publicDecision);
  const origins = {};
  const byKey = {};
  for (const decision of decisions) {
    if (decision.origin === 'repo' || !Object.hasOwn(origins, decision.id)) origins[decision.id] = decision.origin;
    byKey[decision.key] = decision.origin;
  }
  return {
    ok: errors.length === 0,
    decisions,
    errors,
    ...(await partitionReadErrors(view)),
    origins,
    byKey,
    findings: view.findings,
    authority: view,
  };
}

/** A refused repository authority still answers from the package baseline (ADR-270 ruling 5). */
function requirePackageOnly(refusal, keys) {
  if (refusal && keys.some((key) => parseDecisionKey(key)?.source !== PACKAGE_SOURCE_ID)) {
    rulesFailure(refusal.detail, refusal.remedy, EXIT.CONFIG);
  }
}

/** The catalogue both surfaces answer from: every rule, its decisions, and the selection. */
export async function rulesCatalogue(root, { selectFor = null, ctx = null } = {}) {
  const { rules, broken } = await load(root, ctx ?? repoContext(root));
  // `selectFor` is a different repository: the caller asked for the catalogue here and
  // the selection there, so it gets its own context rather than this repository answer.
  const selection = selectFor ? await selectionFor(rules, selectFor, repoContext(selectFor)) : null;
  const resolved = await resolveDecisionSources(root ?? PACKAGE_ROOT);
  return {
    rules: sorted(rules).map((r) => {
      const decisionKeys = ruleCitations(r, resolved);
      return {
        id: r.id,
        title: r.title,
        origin: r.origin,
        source: r.source,
        applies: r.applies,
        optIn: r.optIn ?? false,
        fallback: r.fallback,
        bytes: r.bytes,
        error: r.error,
        adrs: decisionKeys.map((key) => parseDecisionKey(key)?.localId ?? key),
        decisionKeys,
        selected: selection ? selection.selected.has(r.id) : null,
      };
    }),
    broken,
    notes: selection?.notes ?? [],
  };
}

/**
 * The provenance facts for one rule or one decision record, in the shape the
 * JSON documents carry. Text renders from the same facts; nothing re-derives.
 */
export async function rulesWhyFacts(root, what, { all = false, ctx = null } = {}) {
  const { effective: rules } = shadowRules((await load(root, ctx ?? repoContext(root))).rules);
  const qualified = parseDecisionKey(what);
  if (qualified || /^ADR-\d{3,}$/i.test(what)) {
    const localId = qualified?.localId ?? canonicalId(what);
    const key = qualified ? decisionKey(qualified.source, localId) : null;
    const { decisions, refusal, incomplete, origins, byKey, authority } = await loadDecisionsFor(root, all);
    requirePackageOnly(refusal, [key ?? localId]);
    const numbered = decisions.filter((decision) => decision.localId === localId);
    const candidates = key ? decisions.filter((decision) => decision.key === key) : numbered;
    const answers = key ? candidates : repositoryFirst(candidates);
    // A bare id is the repository's first, so its unread record must not yield to the package's.
    const unread = key
      ? incomplete.find((entry) => entry.key === key)
      : !answers.some((decision) => decision.origin === 'repo') && incomplete.find((entry) => parseDecisionKey(entry.key).localId === localId);
    if (unread) {
      const { message, remedy } = unreadRecord(unread);
      rulesFailure(message, remedy, EXIT.USAGE);
    }
    const record = answers.length === 1 ? answers[0] : null;
    if (!record) {
      const sources = authority.sources.map((source) => source.id);
      if (qualified && !sources.includes(qualified.source)) unknownSource(qualified.source, sources, repositoryFirst(numbered));
      const reason = candidates.length > 1
        ? `${localId} is ambiguous across decision sources; use ${candidates.map((decision) => decision.key).join(' or ')}`
        : `no decision record ${key ?? localId}`;
      rulesFailure(reason, `list the known decisions with: ${CLI} rules decisions`, EXIT.USAGE);
    }
    const facts = decisionFacts(record, authority, decisions);
    return {
      direction: 'decision',
      id: record.localId,
      key: record.key,
      matches: candidates.map((decision) => ({ id: decision.localId, key: decision.key, origin: decision.origin })),
      adr: facts,
      origins,
      byKey,
      supersededBy: facts.supersededBy ? decisions.find((decision) => decision.key === facts.supersededBy) ?? null : null,
      replacement: facts.inForce && facts.inForce.key !== facts.key ? facts.inForce : null,
      inForce: facts.inForce,
      rules: rules.filter((r) => ruleCitations(r, authority).includes(record.key)).map((r) => r.id),
      incomplete,
    };
  }
  const rule = rules.find((r) => r.id === what);
  if (!rule) {
    const near = nearMatches(what, rules.map((r) => r.id));
    rulesFailure(
      `no rule with id "${what}"${near.length > 0 ? ` (did you mean ${near.join(', ')}?)` : ''}`,
      `run: ${CLI} rules list`,
      EXIT.USAGE,
    );
  }
  const { decisions, refusal, incomplete, origins, byKey, authority } = await loadDecisionsFor(root, all);
  const index = new Map(decisions.map((decision) => [decision.key, decision]));
  const cited = ruleCitations(rule, authority);
  requirePackageOnly(refusal, cited);
  const others = rules.filter((r) => r.id !== rule.id && ruleCitations(r, authority).some((c) => cited.includes(c)));
  return {
    direction: 'rule',
    id: rule.id,
    rule: rule.id,
    title: rule.title ?? null,
    source: rule.source,
    origin: rule.origin,
    adrs: cited.map((key) => {
      const decision = index.get(key);
      return decision ? decisionFacts(decision, authority, decisions) : {
        id: parseDecisionKey(key)?.localId ?? key,
        key,
        missing: true,
      };
    }),
    decisionKeys: cited,
    uncited: cited.length === 0,
    others: others.map((r) => r.id),
    origins,
    byKey,
    incomplete,
  };
}

// --- show ---------------------------------------------------------------------

export async function showCommand(args, flags) {
  const id = args[0];
  if (!id) return fail('rules show needs a rule id', EXIT.USAGE, `usage: ${CLI} rules show <id>`);

  const root = commandRoot(flags);
  const { effective: rules, shadowed } = shadowRules((await load(root)).rules);
  const rule = rules.find((r) => r.id === id);
  if (!rule) {
    const near = nearMatches(id, rules.map((r) => r.id));
    return fail(
      `no rule with id "${id}"${near.length > 0 ? ` (did you mean ${near.join(', ')}?)` : ''}`,
      EXIT.USAGE,
      `run: ${CLI} rules list`,
    );
  }

  const shadows = shadowed.filter((s) => s.ok && s.id === id).map((s) => s.replaced);
  const resolved = await resolveDecisionSources(root);
  const decisionKeys = ruleCitations(rule, resolved);
  const adrs = decisionKeys.map((key) => parseDecisionKey(key)?.localId ?? key);
  if (isJson(flags)) {
    emitJson({ ok: !rule.error, ...rule, shadows, adrs, decisionKeys });
    return rule.error ? EXIT.FAIL : EXIT.OK;
  }

  emit(
    [
      rule.id,
      rule.title ?? '(no title)',
      '',
      `applies     ${appliesLabel(rule)}${rule.fallback ? ' (fallback)' : ''}`,
      `origin      ${rule.origin}`,
      `source      ${rule.source}`,
      ...shadows.map((replaced) => `shadows     ${replaced}`),
      `bytes       ${rule.bytes}`,
      `adrs        ${decisionKeys.length > 0 ? decisionKeys.join(', ') : 'NONE - no decision is cited by this rule'}`,
      '',
      rule.body,
    ].join('\n'),
  );
  return rule.error ? EXIT.FAIL : EXIT.OK;
}

// --- why ----------------------------------------------------------------------

/**
 * Two directions, because both questions get asked:
 *   `rules why <rule-id>`  -> which decisions settled this rule, and are they in force
 *   `rules why <ADR-010>`  -> which rules rest on this decision
 */
export async function whyCommand(args, flags) {
  const what = args[0];
  if (!what) return fail('rules why needs a rule id or an ADR id', EXIT.USAGE, `usage: ${CLI} rules why <rule-id|ADR-NNN|source:ADR-NNN>`);

  let facts;
  try {
    facts = await rulesWhyFacts(commandRoot(flags), what, { all: flags.all === true });
  } catch (error) {
    return fail(error.message, error.exitCode ?? EXIT.FAIL, error.remedy);
  }

  if (isJson(flags)) {
    emitJson({ ok: true, command: 'rules why', ...facts });
    return EXIT.OK;
  }

  return facts.direction === 'decision' ? adrDirection(facts, flags) : ruleDirection(facts, flags);
}

function emitProvenance(lines, { incomplete }) {
  const unread = incompleteLines(incomplete);
  emit([...lines, ...(unread.length > 0 ? ['', ...unread] : [])].join('\n'));
}

function ruleDirection(facts, flags) {
  const lines = [`${facts.rule} - ${facts.title ?? '(no title)'}`, '', `source  ${facts.source} (${facts.origin})`];

  if (facts.uncited) {
    lines.push(
      '',
      'provenance  NONE',
      '  this rule cites no decision, so nothing settles it and nothing can overturn it.',
      '  Either cite the ADR that produced it, or accept that it is this repo\'s own policy.',
    );
    emitProvenance(lines, facts);
    return EXIT.OK;
  }

  lines.push('', `settled by ${facts.adrs.length} decision${facts.adrs.length === 1 ? '' : 's'}`);
  for (const d of facts.adrs) {
    const label = d.key ?? d.id;
    if (d.missing) {
      const unread = facts.incomplete.find((entry) => entry.key === d.key);
      if (unread) {
        lines.push(`  ${label}  UNREAD - the record exists but could not be read`);
        continue;
      }
      lines.push(`  ${label}  MISSING - the rule cites it, but neither this repo nor this installation has a record of it`);
      lines.push(`          remedy: list the known decisions with: ${CLI} rules decisions`);
      continue;
    }
    lines.push(`  ${label}  [${d.origin ?? 'package'}]  ${d.title}`);
    lines.push(`          ${d.status}${d.effective ? '' : ' (not in force)'}`);
    for (const conflict of d.conflicts ?? []) lines.push(`          CONFLICT ${conflict}`);
    if (d.supersededBy) {
      lines.push(`          SUPERSEDED by ${d.supersededBy} - read that record instead`);
    } else if (d.effective === false && !d.inForce) {
      lines.push('          NO UNIQUE EFFECTIVE REPLACEMENT - this record cannot be applied as policy');
    }
  }

  // The reverse edge is what makes this useful for maintaining the set: which
  // rules would a change to one decision touch?
  if (facts.others.length > 0) {
    lines.push('', `shares a decision with ${facts.others.join(', ')}`);
  }

  emitProvenance(lines, facts);
  return EXIT.OK;
}

function adrDirection(facts, flags) {
  const d = facts.adr;
  const restates = facts.rules;

  const lines = [
    `${d.key ?? d.id} - ${d.title}`,
    '',
    `origin    ${d.origin ?? 'package'} (${d.source ?? 'simt'})`,
    `status    ${d.status}${d.effective ? '' : ' (not in force)'}`,
    `restates  ${restates.length > 0 ? restates.join(', ') : '(no rule cites it)'}`,
  ];
  for (const conflict of d.conflicts ?? []) lines.push(`conflict  ${conflict}`);
  if (d.supersededBy) lines.push(`SUPERSEDED by ${d.supersededBy} - this record is retained as evidence, not as policy.`);
  if (d.supersedes.length > 0) lines.push(`supersedes  ${d.supersedes.join(', ')}`);

  const replacement = facts.inForce && facts.inForce.key !== d.key ? facts.inForce : null;
  if (!facts.inForce && d.effective === false) {
    lines.push('', 'in force   NONE - no unique effective replacement establishes policy for this record');
    emitProvenance(lines, facts);
    return EXIT.OK;
  }
  const effective = replacement ?? d;

  if (replacement) {
    lines.push(
      '',
      `instead     ${replacement.key ?? replacement.id} - ${replacement.title}`,
      `            status ${replacement.status}`,
    );
    if (d.chain.length > 1) lines.push(`chain      ${d.chain.map((record) => record.key).join(' -> ')}`);
  }

  const estate = (value) => effective.origin === 'package' ? redactEstate(value) : value;

  // The reason the ruling is printed at all, and not a pointer to this command: the
  // reader arrived here from a `(ADR-NNN)` citation in a rule, and the only question
  // that citation raises is "why am I being told this?". A title and a status answer
  // "does it exist and is it current", which is the smaller half.
  //
  // `## Context` is deliberately absent. It is a survey of what particular
  // repositories used to say - true, citable, and following none of it from a repo
  // that owns none of those files.
  if (effective.summary.ruled.length > 0) {
    lines.push('', replacement ? 'ruled now' : 'ruled');
    for (const r of effective.summary.ruled) lines.push(`  - ${estate(r)}`);
    // The count, because the excerpt above is two rulings and a record may carry eight.
    // Without it the header reads as a claim about everything the record settled, which
    // is how a reader goes looking for a ruling that was never printed and concludes it
    // does not exist.
    const shown = effective.summary.ruled.length;
    const total = effective.summary.rulingCount ?? shown;
    if (total > shown) {
      lines.push(
        `  (${shown} of ${total} rulings shown; the rest: ${CLI} rules why ${effective.key ?? effective.id} --all)`,
      );
    }
  }
  if (effective.summary.rejected.length > 0) {
    // The rejected alternatives are the part a reader cannot reconstruct. A ruling is
    // only legible against the option it refused. Estate names in that option are
    // redacted: they name files the reader does not have.
    lines.push('', 'rejected');
    for (const r of effective.summary.rejected) lines.push(`  - ${estate(r)}`);
  }
  if (effective.summary.writtenAgainst.length > 0) {
    lines.push(
      '',
      'written against  repositories this record surveyed',
      '                the ruling above is the part that generalises; those files are not yours.',
    );
  }

  emitProvenance(lines, facts);
  // A superseded record is not a failure; it is the supersession rule working.
  // The caller asked a question and got a true answer.
  return EXIT.OK;
}

// --- decisions ------------------------------------------------------------------

/** Every known decision record, preserving bare ids beside canonical source keys. */
export async function decisionsCommand(args, flags) {
  const root = commandRoot(flags);
  const { ok, decisions, errors, origins, byKey, authority } = await loadDecisionsFor(root, flags.all === true);
  if (!ok) {
    return fail(errors[0], EXIT.CONFIG, 'the decision records must be readable to list them');
  }
  const rootDir = await realpath(resolve(root));
  const packageRoot = await realpath(PACKAGE_ROOT);
  const replacements = new Map();
  for (const edge of authority.edges ?? []) {
    if (!edge.valid || !edge.active || edge.scope !== 'record' || edge.kind === 'narrowed') continue;
    const keys = replacements.get(edge.target) ?? new Set();
    keys.add(edge.from);
    replacements.set(edge.target, keys);
  }
  const rows = [...decisions]
    .sort((a, b) => a.source.localeCompare(b.source) || Number(a.localId.replace(/^ADR-/i, '')) - Number(b.localId.replace(/^ADR-/i, '')) || a.path.localeCompare(b.path))
    .map((d) => ({
      id: d.localId,
      key: d.key,
      source: d.source,
      title: d.title,
      status: d.status,
      origin: d.origin,
      effective: Boolean(d.effective),
      conflicts: [...(d.conflicts ?? [])],
      supersedes: [...(d.supersedes ?? [])],
      supersededBy: (replacements.get(d.key)?.size === 1 ? [...replacements.get(d.key)][0] : null),
      file: relative(d.origin === 'package' ? DECISIONS_DIR : rootDir, d.absolutePath).split(sep).join('/'),
      absolutePath: d.absolutePath,
    }));

  if (flags.yes === true) {
    let index;
    let after;
    let label;
    const packageCheckout = rootDir === packageRoot;
    if (packageCheckout) {
      index = join(PACKAGE_ROOT, 'docs', 'decisions-index.md');
      after = renderDecisionsIndex(rows.filter((row) => row.origin === 'package'));
      label = 'docs/decisions-index.md';
    } else {
      const resolved = await resolveDecisionSources(rootDir);
      if (!resolved.ok) return fail(resolved.problems.join('; '), EXIT.CONFIG, 'repair the decisions keys in simt.json');
      if (!resolved.indexPath) return fail('repository decision index generation is disabled', EXIT.CONFIG, 'set decisions.index to a repository-relative Markdown path');
      index = resolved.indexPath;
      after = renderRepositoryDecisionsIndex(rows.filter((row) => row.origin === 'repo'), { indexPath: index });
      label = relative(rootDir, index).split(sep).join('/');
    }
    await applyPlan(
      rootDir,
      [change({ path: index, before: await readBefore(index), after, owner: 'rules decisions', reason: 'the index follows the decision files' })],
      { mode: { apply: true }, label: 'rules decisions' },
    );
    emit(`wrote ${label} (${rows.filter((row) => packageCheckout ? row.origin === 'package' : row.origin === 'repo').length} decisions)`);
    return EXIT.OK;
  }

  if (isJson(flags)) {
    emitJson({ ok: true, command: 'rules decisions', root, decisions: rows, origins, byKey });
    return EXIT.OK;
  }

  const repo = rows.filter((r) => r.origin === 'repo').length;
  const lines = [
    `${rows.length} decisions${root && repo > 0 ? ` (${repo} from this repository extend the shipped set)` : ''}`,
    '',
    'key                    origin   title',
  ];
  for (const r of rows) {
    const head = r.status.length > 80 ? `${r.status.slice(0, 80)}...` : r.status;
    lines.push(`${r.key.padEnd(22)}  ${r.origin.padEnd(7)}  ${r.title} — ${head}`);
  }
  emit(lines.join('\n'));
  return EXIT.OK;
}