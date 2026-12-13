import { realpath } from 'node:fs/promises';

import { loadDecisionCatalog } from './catalog.mjs';
import {
  authorityEdgesByTarget,
  incomparableAuthorityConflicts,
  sameOriginAuthorityConflicts,
  stronglyConnectedComponents,
} from './authority-graph.mjs';
import { remedyFor } from '../kernel/finding-rows.mjs';
import { decisionKey, parseDecisionKey, proseSupersessionClaims } from './index.mjs';

const EDGE_KINDS = new Set(['superseded', 'narrowed', 'withdrawn']);
const AUTHORITY_FINDING_CODES = new Set([
  'decision-authority-missing-target',
  'decision-authority-ambiguous-target',
  'decision-authority-missing-ruling',
  'decision-authority-missing-pin',
  'decision-authority-digest-drift',
  'decision-authority-cycle',
  'decision-incomparable-replacements',
  'decision-authority-conflict',
]);

function normaliseKind(value) {
  const verb = String(value ?? '').toLowerCase();
  if (verb.startsWith('narrow')) return 'narrowed';
  if (verb.startsWith('withdraw')) return 'withdrawn';
  return 'superseded';
}

function proposal(record) {
  return /^(?:draft|proposed|proposal)\b/i.test(record.status ?? '');
}

function inactivityReason(record) {
  if (proposal(record)) return 'proposal';
  if (record.accepted) return record.conflicts?.length ? 'invalid' : null;
  if (record.conflicts?.length) return 'invalid';
  if (/^(?:rejected|declined)\b/i.test(record.status ?? '')) return 'not-accepted';
  return record.supersededBy?.length ? null : 'not-accepted';
}

function inactiveRecord(record) {
  return inactivityReason(record) !== null;
}

function localNumber(record) {
  return Number(String(record.localId).replace(/^ADR-/i, ''));
}

function boundTarget(source, target) {
  const parsed = parseDecisionKey(target);
  return parsed ? decisionKey(parsed.source, parsed.localId) : decisionKey(source, target);
}

function declarations(record) {
  return record.frontmatter?.supersedes ?? [];
}

function declarationTarget(record, entry) {
  return decisionKey(entry.source ?? record.source, entry.adr);
}

function edgeSignature(edge) {
  return JSON.stringify([
    edge.from,
    edge.target,
    edge.scope,
    edge.ruling ?? null,
    edge.kind,
    edge.digest ?? null,
  ]);
}

function groupRecords(records) {
  const grouped = new Map();
  for (const record of records) {
    const rows = grouped.get(record.key) ?? [];
    rows.push(record);
    grouped.set(record.key, rows);
  }
  return grouped;
}

function findingSignature(finding) {
  return JSON.stringify([
    finding.code,
    finding.detail,
    finding.keys,
    finding.source ?? null,
    finding.path ?? null,
  ]);
}

function uniqueFinding(findings, signatures, candidate) {
  const signature = findingSignature(candidate);
  if (signatures.has(signature)) return false;
  signatures.add(signature);
  findings.push({ ...candidate, signature });
  return true;
}

export function resolveDecisionAuthority(catalog) {
  const records = Array.isArray(catalog?.records) ? catalog.records.map((record) => ({
    ...record,
    supersedes: [...(record.supersedes ?? [])],
    supersededBy: record.supersededBy
      ? (Array.isArray(record.supersededBy) ? [...record.supersededBy] : [record.supersededBy])
      : [],
    supersedesRulings: (record.supersedesRulings ?? []).map((edge) => ({ ...edge })),
    partial: (record.partial ?? []).map((edge) => ({ ...edge })),
    conflicts: [...(record.conflicts ?? [])],
    rulings: [],
    effective: null,
  })) : [];
  const sources = Array.isArray(catalog?.sources) ? catalog.sources : [];
  const findings = (catalog?.findings ?? []).map((finding) => ({ ...finding, signature: null }));
  const findingSignatures = new Set(findings.map(findingSignature));
  const conflicts = [];
  const blocked = new Set();
  const withheld = new Set();
  const invalidOrigins = new Set();
  const grouped = groupRecords(records);
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  for (const record of records) {
    if (record.conflicts.length === 0) continue;
    blocked.add(record.key);
    withheld.add(record.key);
  }
  const incomingWhole = new Map();
  const incomingPartial = new Map();
  for (const candidate of records) {
    if (inactiveRecord(candidate)) continue;
    for (const entry of declarations(candidate)) {
      const target = declarationTarget(candidate, entry);
      const index = entry.ruling == null
        ? incomingWhole
        : incomingPartial;
      const key = entry.ruling == null
        ? JSON.stringify([target, normaliseKind(entry.kind)])
        : JSON.stringify([target, entry.ruling, normaliseKind(entry.kind)]);
      const origins = index.get(key) ?? new Set();
      origins.add(candidate.key);
      index.set(key, origins);
    }
  }
  const edges = [];
  const edgeIndex = new Map();

  function report(code, detail, keys = [], options = {}) {
    const uniqueKeys = [...new Set(keys.filter(Boolean))];
    const finding = {
      code,
      status: code,
      severity: options.advisory ? 'info' : options.blocking === false ? 'warning' : 'error',
      blocking: options.advisory !== true && options.blocking !== false,
      source: options.source ?? null,
      path: options.path ?? null,
      key: uniqueKeys.length === 1 ? uniqueKeys[0] : null,
      keys: uniqueKeys,
      detail,
      remedy: options.remedy ?? null,
      signature: null,
    };
    const added = uniqueFinding(findings, findingSignatures, finding);
    if (!added) return null;
    if (finding.blocking) {
      for (const key of uniqueKeys) blocked.add(key);
    }
    if (AUTHORITY_FINDING_CODES.has(code)) {
      conflicts.push({ ...finding, signature: undefined });
      for (const key of uniqueKeys) withheld.add(key);
    }
    if (options.withhold) {
      for (const key of uniqueKeys) withheld.add(key);
    }
    if (options.invalidateOrigin) invalidOrigins.add(options.invalidateOrigin);
    return finding;
  }

  for (const finding of findings) {
    if (!finding.blocking) continue;
    const keys = finding.keys?.length ? finding.keys : finding.key ? [finding.key] : [];
    for (const key of keys) {
      blocked.add(key);
      withheld.add(key);
    }
    if (keys.length && AUTHORITY_FINDING_CODES.has(finding.code)) {
      conflicts.push({ ...finding, signature: undefined });
    }
  }

  for (const [key, rows] of grouped) {
    if (rows.length < 2) continue;
    for (const row of rows) {
      row.conflicts.push('decision-duplicate-key');
      blocked.add(key);
      withheld.add(key);
    }
  }

  function addEdge(edge) {
    if (!edge?.from || !edge?.target) return;
    const signature = edgeSignature(edge);
    const existing = edgeIndex.get(signature);
    if (existing) {
      if (existing.origin === 'prose' && edge.origin === 'structured') {
        edges.splice(edges.indexOf(existing), 1);
      } else {
        return;
      }
    }
    edgeIndex.set(signature, edge);
    edges.push(edge);
  }

  function legacyEdgeState(fromKey) {
    const fromRecord = grouped.get(fromKey)?.[0];
    if (!fromRecord) return { active: true, reason: null };
    const reason = inactivityReason(fromRecord);
    return { active: reason === null, reason };
  }

  for (const record of records) {
    const reason = inactivityReason(record);
    const inactive = reason !== null;
    for (const entry of declarations(record)) {
      addEdge({
        from: record.key,
        target: declarationTarget(record, entry),
        scope: entry.ruling == null ? 'record' : 'ruling',
        ruling: entry.ruling ?? null,
        kind: entry.kind,
        digest: entry.digest ?? null,
        origin: 'structured',
        claimant: record.key,
        valid: !inactive,
        active: !inactive,
        reason,
      });
    }
    if (inactive) continue;
    const source = sourceById.get(record.source);
    if (source && localNumber(record) > source.historicalCutoff) continue;
    for (const claim of proseSupersessionClaims(record.status)) {
      if (claim.direction !== 'active' || !claim.adr) continue;
      const targetKey = boundTarget(record.source, claim.source ? decisionKey(claim.source, claim.adr) : claim.adr);
      const partial = claim.ruling != null;
      if (partial && declarations(record).some((entry) => (
        declarationTarget(record, entry) === targetKey
        && entry.ruling === claim.ruling
        && normaliseKind(entry.kind) === normaliseKind(claim.kind)
      ))) continue;
      if (!partial && declarations(record).some((entry) => (
        entry.ruling == null
        && declarationTarget(record, entry) === targetKey
        && normaliseKind(entry.kind) === normaliseKind(claim.kind)
      ))) continue;
      addEdge({
        from: record.key,
        target: targetKey,
        scope: partial ? 'ruling' : 'record',
        ruling: partial ? claim.ruling : null,
        kind: normaliseKind(claim.kind),
        digest: null,
        origin: 'prose',
        claimant: record.key,
        valid: true,
        active: true,
        reason: null,
      });
    }
    for (const entry of record.partial) {
      if (!entry.by) {
        // A claim with no target is a dead end in any source: the reader is told a ruling
        // moved and cannot follow it. ADR-307 makes it blocking for the package too, so a
        // shipped status line that names nothing fails the gate instead of shipping.
        report(
          'decision-authority-missing-target',
          `${record.key} names a ruling supersession without identifying the replacing record`,
          [record.key],
          {
            blocking: true,
            withhold: true,
            invalidateOrigin: record.key,
            source: record.source,
            path: record.path,
            remedy: 'Name the replacing decision explicitly in the status line.',
          },
        );
        continue;
      }
      const fromKey = boundTarget(record.source, entry.by);
      if (entry.ruling == null) {
        report(
          'decision-authority-missing-ruling',
          `${record.key} names ${fromKey} as narrowing a ruling without identifying which ruling`,
          [record.key, fromKey],
          {
            blocking: source?.kind !== 'package',
            withhold: true,
            invalidateOrigin: source?.kind !== 'package' ? record.key : null,
            source: record.source,
            path: record.path,
            remedy: 'Identify the ruling number in structured supersession frontmatter.',
          },
        );
        continue;
      }
      const fromRecord = grouped.get(fromKey)?.[0];
      const fromSource = fromRecord ? sourceById.get(fromRecord.source) : null;
      if (fromRecord && fromSource && localNumber(fromRecord) > fromSource.historicalCutoff) {
        report(
          'decision-authority-prose-only',
          `${record.key} names ${fromKey} in prose, but post-cutoff prose does not establish authority`,
          [record.key, fromKey],
          {
            blocking: fromSource?.kind !== 'package',
            withhold: true,
            invalidateOrigin: fromSource?.kind !== 'package' ? record.key : null,
            source: record.source,
            path: record.path,
          },
        );
        continue;
      }
      const legacyState = legacyEdgeState(fromKey);
      addEdge({
        from: fromKey,
        target: record.key,
        scope: 'ruling',
        ruling: entry.ruling ?? null,
        kind: entry.kind,
        digest: null,
        origin: 'prose',
        claimant: record.key,
        valid: legacyState.active,
        active: legacyState.active,
        reason: legacyState.reason,
      });
    }
    for (const target of record.supersededBy) {
      const fromKey = boundTarget(record.source, target);
      const fromRecord = grouped.get(fromKey)?.[0];
      const fromSource = fromRecord ? sourceById.get(fromRecord.source) : null;
      if (fromRecord && fromSource && localNumber(fromRecord) > fromSource.historicalCutoff) {
        report(
          'decision-authority-prose-only',
          `${record.key} names ${fromKey} in prose, but post-cutoff prose does not establish authority`,
          [record.key, fromKey],
          {
            blocking: fromSource?.kind !== 'package',
            withhold: true,
            invalidateOrigin: fromSource?.kind !== 'package' ? record.key : null,
            source: record.source,
            path: record.path,
          },
        );
        continue;
      }
      const legacyState = legacyEdgeState(fromKey);
      addEdge({
        from: fromKey,
        target: record.key,
        scope: 'record',
        ruling: null,
        kind: 'superseded',
        digest: null,
        origin: 'prose',
        claimant: record.key,
        valid: legacyState.active,
        active: legacyState.active,
        reason: legacyState.reason,
      });
    }
  }

  for (const record of records) {
    if (inactiveRecord(record)) continue;
    const source = sourceById.get(record.source);
    if (!source || localNumber(record) <= source.historicalCutoff) continue;
    const declared = declarations(record);
    const structuredWhole = new Set(declared.filter((entry) => entry.ruling == null).map((entry) => (
      JSON.stringify([declarationTarget(record, entry), normaliseKind(entry.kind)])
    )));
    const structuredPartial = declared.filter((entry) => entry.ruling != null).map((entry) => ({
      target: declarationTarget(record, entry),
      ruling: entry.ruling,
      kind: normaliseKind(entry.kind),
    }));
    for (const claim of proseSupersessionClaims(record.status)) {
      if (claim.direction !== 'active' || !claim.adr) continue;
      const target = boundTarget(record.source, claim.source ? decisionKey(claim.source, claim.adr) : claim.adr);
      const covered = claim.ruling == null
        ? structuredWhole.has(JSON.stringify([target, normaliseKind(claim.kind)]))
        : structuredPartial.some((entry) => (
          entry.target === target && entry.ruling === claim.ruling && entry.kind === normaliseKind(claim.kind)
        ));
      if (covered) continue;
      const scope = claim.ruling == null ? 'whole-record' : `ruling ${claim.ruling}`;
      const code = source?.kind !== 'package' && claim.ruling != null
        ? 'prose-partial-supersession'
        : 'decision-authority-prose-only';
      report(
        code,
        `${record.key} describes a ${scope} supersession in prose that its structured frontmatter does not declare`,
        [record.key, target],
        {
          blocking: source?.kind !== 'package',
          withhold: true,
          invalidateOrigin: source?.kind !== 'package' ? record.key : null,
          source: record.source,
          path: record.path,
          remedy: `Declare the ${target} ${scope} supersession in simt-supersedes.`,
        },
      );
    }
    for (const target of record.supersededBy) {
      const from = boundTarget(record.source, target);
      const covered = incomingWhole.get(JSON.stringify([record.key, 'superseded']))?.has(from) === true;
      if (covered) continue;
      report(
        'decision-authority-prose-only',
        `${record.key} describes a whole-record supersession in prose that incoming structured frontmatter does not declare`,
        [record.key, from],
        {
          blocking: source?.kind !== 'package',
          withhold: true,
          invalidateOrigin: source?.kind !== 'package' ? record.key : null,
          source: record.source,
          path: record.path,
          remedy: `Declare this whole-record supersession in ${from}'s simt-supersedes.`,
        },
      );
    }
    for (const entry of record.partial) {
      const from = entry.by ? boundTarget(record.source, entry.by) : null;
      if (!from) {
        report(
          'decision-authority-missing-target',
          `${record.key} names a ruling supersession without identifying the replacing record`,
          [record.key],
          {
            blocking: true,
            withhold: true,
            invalidateOrigin: record.key,
            source: record.source,
            path: record.path,
            remedy: 'Name the replacing decision explicitly in the status line.',
          },
        );
        continue;
      }
      if (entry.ruling == null) continue;
      const covered = incomingPartial
        .get(JSON.stringify([record.key, entry.ruling, normaliseKind(entry.kind)]))
        ?.has(from) === true;
      if (covered) continue;
      report(
        source?.kind !== 'package' ? 'prose-partial-supersession' : 'decision-authority-prose-only',
        `${record.key} describes a ruling supersession in prose that incoming structured frontmatter does not declare`,
        [record.key, from],
        {
          blocking: source?.kind !== 'package',
          withhold: true,
          invalidateOrigin: source?.kind !== 'package' ? record.key : null,
          source: record.source,
          path: record.path,
          remedy: `Declare this ruling supersession in ${from}'s simt-supersedes.`,
        },
      );
    }
  }

  for (const edge of edges) {
    if (!edge.active) {
      if (edge.reason === 'invalid') continue;
      const pending = edge.reason === 'proposal';
      report(
        pending ? 'decision-proposal-edge' : 'decision-inactive-edge',
        pending
          ? `${edge.from} proposes ${edge.kind} ${edge.target}${edge.scope === 'ruling' ? ` ruling ${edge.ruling}` : ''}; proposal edges do not select authority`
          : `${edge.from} is not accepted and cannot assert ${edge.kind} ${edge.target}${edge.scope === 'ruling' ? ` ruling ${edge.ruling}` : ''}`,
        [edge.from, edge.target],
        { advisory: true, source: grouped.get(edge.from)?.[0]?.source },
      );
      continue;
    }
    const targets = grouped.get(edge.target) ?? [];
    const from = grouped.get(edge.from)?.[0];
    if (!from) {
      edge.valid = false;
      edge.reason = 'missing-replacement';
      report(
        'decision-authority-missing-target',
        `${edge.target} names ${edge.from} as its replacing decision, but that record is missing`,
        [edge.target, edge.from],
        {
          blocking: edge.origin === 'structured',
          source: targets[0]?.source,
          path: targets[0]?.path,
          remedy: 'Add the named replacement or correct the legacy supersession prose.',
        },
      );
      continue;
    }
    if (!EDGE_KINDS.has(edge.kind)) {
      edge.valid = false;
      edge.reason = 'invalid-kind';
      report(
        'decision-authority-conflict',
        `${edge.from} declares unknown supersession kind ${edge.kind}`,
        [edge.from, edge.target],
        {
          source: from?.source,
          path: from?.path,
          remedy: 'Use superseded, narrowed or withdrawn.',
          invalidateOrigin: edge.origin === 'structured' ? edge.from : null,
        },
      );
      continue;
    }
    if (!targets.length) {
      edge.valid = false;
      edge.reason = 'missing-target';
      report(
        'decision-authority-missing-target',
        `${edge.from} targets missing decision ${edge.target}`,
        [edge.from, edge.target],
        {
          blocking: edge.origin === 'structured',
          source: from?.source,
          path: from?.path,
          remedy: 'Add the target decision or correct the structured target.',
          invalidateOrigin: edge.origin === 'structured' ? edge.from : null,
        },
      );
      continue;
    }
    if (targets.length > 1) {
      edge.valid = false;
      edge.reason = 'ambiguous-target';
      report(
        'decision-authority-ambiguous-target',
        `${edge.from} targets ${edge.target}, which has ${targets.length} records`,
        [edge.from, edge.target],
        {
          source: from?.source,
          path: from?.path,
          remedy: 'Remove the duplicate target identity before resolving the edge.',
          invalidateOrigin: edge.origin === 'structured' ? edge.from : null,
        },
      );
      continue;
    }
    const target = targets[0];
    // The package is the baseline a repository decides against; a package record that
    // replaced a repository's own ruling would let an upgrade silently reverse it.
    if (sourceById.get(from.source)?.kind === 'package' && sourceById.get(target.source)?.kind === 'repository') {
      edge.valid = false;
      edge.reason = 'package-over-repository';
      report(
        'decision-authority-package-over-repository',
        `${edge.from} is a package decision and cannot ${edge.kind} the repository decision ${edge.target}`,
        [edge.from, edge.target],
        {
          source: from.source,
          path: from.path,
          remedy: remedyFor('decision-authority-package-over-repository'),
          invalidateOrigin: edge.from,
        },
      );
      continue;
    }
    if (edge.from.split(':', 1)[0] !== edge.target.split(':', 1)[0] && !edge.digest) {
      edge.valid = false;
      edge.reason = 'missing-pin';
      const blocking = edge.origin === 'structured'
        || sourceById.get(edge.claimant.split(':', 1)[0])?.kind !== 'package';
      report(
        'decision-authority-missing-pin',
        `${edge.from} targets ${edge.target} across sources without pinning its digest`,
        [edge.from, edge.target],
        {
          blocking,
          source: from?.source,
          path: from?.path,
          remedy: `Add the target's ${target.digest} digest to the structured edge.`,
          invalidateOrigin: blocking ? edge.claimant : null,
        },
      );
      continue;
    }
    if (edge.origin === 'structured' && !edge.digest) {
      report(
        'decision-authority-legacy-unpinned',
        `${edge.from} targets ${edge.target} without a digest; the same-source legacy edge remains valid`,
        [edge.from, edge.target],
        {
          advisory: true,
          source: from?.source,
          path: from?.path,
          remedy: 'Pin the target digest in a future structured declaration; no ADR is rewritten automatically.',
        },
      );
    }
    if (edge.digest && edge.digest !== target.digest) {
      edge.valid = false;
      edge.reason = 'digest-drift';
      report(
        'decision-authority-digest-drift',
        `${edge.from} pins ${edge.digest} for ${edge.target}, whose raw bytes now hash to ${target.digest}`,
        [edge.from, edge.target],
        {
          source: from?.source,
          path: from?.path,
          remedy: 'Review the changed target and pin its current digest explicitly; authority is not inferred across drift.',
          invalidateOrigin: edge.from,
        },
      );
      continue;
    }
    if (edge.scope === 'ruling') {
      const numbers = target.summary?.allRulingNumbers ?? target.summary?.rulingNumbers ?? [];
      if (!numbers.includes(edge.ruling)) {
        edge.valid = false;
        edge.reason = 'missing-ruling';
        report(
          'decision-authority-missing-ruling',
          `${edge.from} targets ruling ${edge.ruling} of ${edge.target}, which has no such ruling`,
          [edge.from, edge.target],
          {
            blocking: edge.origin === 'structured',
            source: from?.source,
            path: from?.path,
            remedy: 'Correct the ruling number or add the missing ruling to the target decision.',
            invalidateOrigin: edge.origin === 'structured' ? edge.from : null,
          },
        );
        continue;
      }
    }
  }

  let byTarget = authorityEdgesByTarget(edges);
  sameOriginAuthorityConflicts(byTarget, report, invalidOrigins);
  for (const edge of edges) {
    if (!edge.valid || !edge.active || !invalidOrigins.has(edge.from)) continue;
    edge.valid = false;
    edge.active = false;
    edge.reason = 'invalid-origin';
  }
  byTarget = authorityEdgesByTarget(edges);

  const graph = new Map();
  for (const edge of edges) {
    if (!edge.valid || !edge.active || !grouped.has(edge.target)) continue;
    const targets = graph.get(edge.from) ?? new Set();
    targets.add(edge.target);
    graph.set(edge.from, targets);
  }
  for (const component of stronglyConnectedComponents(graph)) {
    if (component.length < 2 && !(graph.get(component[0])?.has(component[0]))) continue;
    report(
      'decision-authority-cycle',
      `Supersession cycle has no inferred winner: ${component.sort().join(' -> ')} -> ${component.sort()[0]}`,
      component,
      {
        blocking: false,
        remedy: 'Withdraw an edge or add an explicit, digest-pinned chain that orders the records.',
      },
    );
  }

  incomparableAuthorityConflicts(byTarget, graph, report);

  for (const edge of edges) {
    if (edge.valid && edge.active && edge.scope === 'record' && edge.kind !== 'narrowed') withheld.add(edge.target);
  }

  const effective = [];
  const historical = [];
  const proposals = [];
  const wholeEdges = new Map();
  const rulingEdges = new Map();
  for (const edge of edges) {
    if (!edge.valid || !edge.active) continue;
    const index = edge.scope === 'record' ? wholeEdges : rulingEdges;
    const entries = index.get(edge.target) ?? [];
    entries.push(edge);
    index.set(edge.target, entries);
  }
  const conflictCodesByKey = new Map();
  for (const finding of findings) {
    if (!AUTHORITY_FINDING_CODES.has(finding.code)) continue;
    const keys = finding.keys?.length ? finding.keys : finding.key ? [finding.key] : [];
    for (const key of keys) {
      const codes = conflictCodesByKey.get(key) ?? new Set();
      codes.add(finding.code);
      conflictCodesByKey.set(key, codes);
    }
  }
  for (const record of records) {
    const codes = [...new Set([
      ...record.conflicts,
      ...(conflictCodesByKey.get(record.key) ?? []),
    ])];
    record.conflicts = codes;
    const eligible = record.accepted && !proposal(record) && !withheld.has(record.key);
    const numbers = record.summary?.allRulingNumbers ?? record.summary?.rulingNumbers ?? [];
    const wholeReplacements = wholeEdges.get(record.key) ?? [];
    const narrowedWhole = wholeReplacements.some((edge) => edge.kind === 'narrowed');
    record.rulings = numbers.map((number) => {
      const replacements = (rulingEdges.get(record.key) ?? []).filter((edge) => edge.ruling === number);
      const withdrawn = replacements.some((edge) => edge.kind === 'withdrawn');
      const superseded = replacements.some((edge) => edge.kind === 'superseded');
      const narrowed = narrowedWhole || replacements.some((edge) => edge.kind === 'narrowed');
      const status = !eligible ? 'historical' : withdrawn ? 'withdrawn' : superseded ? 'superseded' : narrowed ? 'narrowed' : 'effective';
      return {
        number,
        effective: eligible && status !== 'superseded' && status !== 'withdrawn',
        status,
        supersededBy: [...new Set([...wholeReplacements, ...replacements].map((edge) => edge.from))],
      };
    });
    record.effective = eligible && (record.rulings.length === 0 || record.rulings.some((ruling) => ruling.effective));
    record.supersededBy = [...new Set([
      ...record.supersededBy,
      ...wholeReplacements.filter((edge) => edge.kind !== 'narrowed').map((edge) => edge.from),
    ])].sort();
    if (proposal(record)) proposals.push(record);
    else if (record.effective) effective.push(record);
    else historical.push(record);
  }

  const publicConflicts = conflicts.map(({ signature, ...conflict }) => conflict);
  return {
    ok: findings.every((finding) => !finding.blocking),
    records,
    effective,
    historical,
    proposals,
    conflicts: publicConflicts,
    findings: findings.map(({ signature, ...finding }) => finding),
    edges,
    sources,
    basis: {
      rule: 'Accepted structured edges select authority; number, recency, repetition and retrieval score do not.',
      edges: edges.length,
      structuredEdges: edges.filter((edge) => edge.origin === 'structured').length,
      proseEdges: edges.filter((edge) => edge.origin === 'prose').length,
      proseEdgesBySource: Object.fromEntries([...new Set(edges.map((edge) => edge.from.split(':', 1)[0]))]
        .map((source) => [source, edges.filter((edge) => edge.origin === 'prose' && edge.from.startsWith(`${source}:`)).length])),
      blockingRecords: blocked.size,
      withheldRecords: withheld.size,
      sources: sources.map((source) => source.id),
    },
  };
}

export async function loadDecisionAuthority(inputRoot, options = {}) {
  const catalog = await loadDecisionCatalog(inputRoot, { ...options, all: options.all ?? true });
  return resolveDecisionAuthority(catalog);
}

export async function lintDecisionAuthority(inputRoot, options = {}) {
  const authority = await loadDecisionAuthority(inputRoot, options);
  const root = await realpath(inputRoot).catch(() => String(inputRoot));
  const packageCheckout = authority.sources.length === 1
    && authority.sources[0].kind === 'package'
    && root === authority.sources[0].root;
  const findings = authority.findings
    .filter((finding) => (
      packageCheckout
      || finding.blocking
      || !(finding.source === 'simt' || (finding.keys?.length && finding.keys.every((key) => key.startsWith('simt:'))))
    ))
    .map((finding) => ({
      ...finding,
      file: finding.path ?? null,
    }));
  return {
    ok: findings.every((finding) => !finding.blocking),
    findings,
    authority,
  };
}
