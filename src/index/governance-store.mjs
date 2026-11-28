import { readFile, readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';

import { SPEC_PATHS } from '../commands/spec.mjs';
import { loadCorpus, RULE_DIRS } from '../commands/why.mjs';
import { decisionsDir } from '../decisions/dir.mjs';
import { loadDecisionAuthority } from '../decisions/authority.mjs';
import { registryLocation } from '../graph/load.mjs';
import { digestOf } from '../knowledge/observations.mjs';
import { LESSONS_DIR } from '../memory/lessons.mjs';
import { MANIFEST_FILE, MANIFEST_LEGACY } from '../name.mjs';
import { packageVersion } from '../package-version.mjs';
import { fingerprint } from '../resolve/fingerprint.mjs';
import { cmp } from '../util/sort.mjs';
import { eligibleSkillScopes, resolveToken, scopeHits, sourceRoots } from './govern.mjs';
import { CODEOWNERS_PATHS, ownersOf } from './impact.mjs';
import { candidatePaths } from './live.mjs';
import { readSqliteBatch, readSqliteRows } from './persist.mjs';
import { decisionGovernanceInput } from './decision-store.mjs';

import { GOVERNANCE_BASIS_KEY } from './governance-persist.mjs';
const MARKDOWN = /\.mdc?$/u;

export const BASIS_SQL = `select value from meta where key = '${GOVERNANCE_BASIS_KEY}'`;
export const RELATION_SQL = `select e.src, e.kind as relation, e.dst, n.kind, n.id, n.detail, n.superseded_by as supersededBy,
  n.source, n.authority, n.effective, n.conflicts
  from governance_edges e join governance_nodes n on n.key = e.src
  where (e.kind = 'governs_path' and e.dst in (select value from json_each(?)))
     or (e.kind = 'governs_command' and ?)`;

async function matchingFiles(root, dir, pattern) {
  const folder = join(root, dir);
  const names = await readdir(folder).catch(() => []);
  return names.filter((name) => pattern.test(name)).map((name) => join(folder, name));
}

async function metadata(path) {
  try {
    const info = await stat(path);
    return [path, info.size, info.mtimeMs, info.ctimeMs];
  } catch {
    return [path, null];
  }
}

export async function governanceInputState(root, { trackedPaths = null, cachedSignals = null } = {}) {
  root = await realpath(root);
  const [dir, registry, signals, decisions] = await Promise.all([
    decisionsDir(root).catch(() => null),
    registryLocation({ root }),
    Array.isArray(cachedSignals) ? cachedSignals : fingerprint(root, { trackedPaths }).then((fp) => fp.signals),
    decisionGovernanceInput(root),
  ]);
  const sources = [
    ...[MANIFEST_FILE, MANIFEST_LEGACY, ...CODEOWNERS_PATHS].map((path) => join(root, path)),
    ...(registry.where ? [registry.where] : []),
    ...(await Promise.all([
      ...[...RULE_DIRS, LESSONS_DIR].map((path) => matchingFiles(root, path, MARKDOWN)),
    ])).flat(),
  ].sort(cmp);
  const revisions = [];
  for (let start = 0; start < sources.length; start += 64) {
    revisions.push(...await Promise.all(sources.slice(start, start + 64).map(metadata)));
  }
  return { dir, revisions, signals, decisions };
}

export async function governanceBasis(root, ctx, inputState) {
  const state = inputState ?? await governanceInputState(root);
  const { dir, revisions, signals, decisions } = state;
  const files = ctx.filesList ?? (ctx.filesSorted ? [...ctx.files] : [...ctx.files].sort(cmp));
  const basis = digestOf(JSON.stringify([2, packageVersion(), new Date().toISOString().slice(0, 10), dir,
    decisions, revisions, files, [...ctx.commands].sort(cmp), [...signals].sort(cmp)]));
  return { basis, dir, signals };
}

async function ownersText(root) {
  for (const path of CODEOWNERS_PATHS) {
    const body = await readFile(join(root, path), 'utf8').catch(() => null);
    if (body !== null) return body;
  }
  return '';
}

function replacementKeys(record) {
  const keys = new Set();
  if (record.supersededBy) {
    for (const key of Array.isArray(record.supersededBy) ? record.supersededBy : [record.supersededBy]) keys.add(key);
  }
  for (const ruling of record.rulings ?? []) {
    for (const key of ruling.supersededBy ?? []) keys.add(key);
  }
  return [...keys].sort(cmp);
}

export async function governanceSnapshot(root, ctx, { targets = ctx.files, basis, authority = null, decisionInput = null } = {}) {
  const stamp = basis ?? await governanceBasis(root, ctx);
  const facts = decisionInput ?? (await governanceInputState(root)).decisions;
  const view = authority ?? await loadDecisionAuthority(root);
  const [policy, owners] = await Promise.all([loadCorpus(root), ownersText(root)]);
  const nodes = new Map();
  const edges = new Map();
  const tokens = new Map();
  function node(kind, id, detail, supersededBy = null, metadata = {}) {
    const key = `${kind}:${id}`;
    if (!nodes.has(key)) nodes.set(key, { key, kind, id, detail, supersededBy, ...metadata });
    return key;
  }
  function edge(src, kind, dst) {
    edges.set(JSON.stringify([src, kind, dst]), { src, kind, dst });
  }
  for (const decision of view.records) {
    const src = node('decision', decision.key, decision.title, replacementKeys(decision).join(' ') || null, {
      source: decision.source,
      authority: decision.sourceKind === 'package' ? 'baseline' : 'repository',
      effective: Boolean(decision.effective),
      conflicts: decision.conflicts ?? [],
    });
    for (const token of decision.affects) {
      if (!tokens.has(token)) tokens.set(token, resolveToken(token, ctx));
      const resolved = tokens.get(token);
      if (resolved.kind === 'command') edge(src, 'governs_command', resolved.id);
      for (const path of resolved.paths ?? []) if (targets.has(path)) edge(src, 'governs_path', path);
    }
  }
  for (const authorityEdge of view.edges ?? []) {
    if (!authorityEdge.valid) continue;
    const src = `decision:${authorityEdge.from}`;
    const dst = `decision:${authorityEdge.target}`;
    if (nodes.has(src) && nodes.has(dst)) edge(src, 'supersedes', dst);
  }
  for (const skill of policy.skills) {
    const src = node('skill', skill.id, skill.detail);
    for (const signal of skill.stack ?? []) edge(src, 'applies_to_stack', signal);
  }
  for (const [kind, rows] of [['rule', policy.rules], ['gate', policy.gates], ['lesson', policy.lessons]]) {
    for (const { id, detail } of rows) node(kind, id, detail);
  }
  const scopes = { ...policy, skills: eligibleSkillScopes(policy.skills, { tree: [...ctx.files], repoSignals: stamp.signals }) };
  for (const path of targets) {
    for (const hit of scopeHits(path, scopes)) edge(node(hit.kind, hit.id, hit.detail), 'governs_path', path);
    if (owners) for (const owner of ownersOf(owners, path)) edge(node('owner', owner, 'CODEOWNERS'), 'governs_path', path);
  }
  return {
    basis: stamp.basis,
    nodes,
    edges: [...edges.values()],
    decisions: {
      authority: view,
      sourceConfigs: Object.fromEntries(facts.sources.map((fact) => [fact.source.id, fact.source.configDigest])),
    },
  };
}

export async function prepareGovernance(root, listed) {
  const files = new Set(candidatePaths(listed).map(({ path }) => path));
  const ctx = { files, commands: new Set(SPEC_PATHS), roots: sourceRoots(files) };
  const inputState = await governanceInputState(root);
  const basis = await governanceBasis(root, ctx, inputState);
  const cached = await readSqliteRows(root, BASIS_SQL);
  if (!cached.error && cached.rows[0]?.value === basis.basis) return { snapshot: null, signals: basis.signals };
  const authority = await loadDecisionAuthority(root);
  const snapshot = await governanceSnapshot(root, ctx, { basis, authority, decisionInput: inputState.decisions });
  return { snapshot, signals: basis.signals };
}

function decodeNode(row) {
  const node = {
    kind: row.kind,
    id: row.id,
    detail: row.detail,
    supersededBy: row.supersededBy,
  };
  if (row.source != null) node.source = row.source;
  if (row.authority != null) node.authority = row.authority;
  if (row.effective != null) node.effective = Boolean(row.effective);
  if (row.conflicts) {
    try { node.conflicts = JSON.parse(row.conflicts); } catch { node.conflicts = []; }
  }
  return node;
}

export async function readGovernance(root, ctx, targets, { includeCommands = false, observedBasis, inputState = null, preloaded = null } = {}) {
  const state = inputState ?? await governanceInputState(root);
  const basis = observedBasis ?? await governanceBasis(root, ctx, state);
  if (preloaded && preloaded.basis === basis.basis && [...targets].every((t) => preloaded.targets.has(t)) && (!includeCommands || preloaded.includeCommands)) {
    const rows = preloaded.rows.filter(({ relation, dst }) =>
      (relation === 'governs_path' && targets.has(dst)) || (relation === 'governs_command' && includeCommands));
    return {
      basis: 'sqlite',
      nodes: new Map(rows.map(({ src, ...row }) => [src, decodeNode(row)])),
      edges: rows.map(({ src, relation, dst }) => ({ src, kind: relation, dst })),
    };
  }
  const cached = await readSqliteBatch(root, [[BASIS_SQL], [RELATION_SQL, [JSON.stringify([...targets]), Number(includeCommands)]]]);
  const [metadata, rows] = cached.results ?? [[], []];
  if (!cached.error && metadata[0]?.value === basis.basis) return {
    basis: 'sqlite',
    nodes: new Map(rows.map(({ src, ...row }) => [src, decodeNode(row)])),
    edges: rows.map(({ src, relation, dst }) => ({ src, kind: relation, dst })),
  };
  const snapshot = await governanceSnapshot(root, ctx, { targets, basis, decisionInput: state.decisions });
  return { ...snapshot, basis: 'worktree' };
}
