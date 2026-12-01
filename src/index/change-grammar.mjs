import { isMetaDocPath } from '../brief/kind.mjs';
import { cmp } from '../util/sort.mjs';
import { isUntangledCommit } from './commit-ir.mjs';
import { readSqliteRows } from './persist.mjs';

export const CHANGE_GRAMMAR_DDL = `create table if not exists change_grammar(
  lhs text not null,
  rhs text not null,
  support integer not null,
  confidence real not null,
  lift real not null,
  primary key(lhs, rhs)
) without rowid`;

export const GRAMMAR_MIN_SUPPORT = 3;
export const GRAMMAR_MIN_CONFIDENCE = 0.4;
export const GRAMMAR_MIN_LIFT = 2.0;

const PLACEHOLDER = '{x}';
const GENERIC_STEMS = new Set(['index', 'main', 'mod', 'init', 'lib', 'app', 'util', 'utils', 'types', 'common', 'readme']);
const round6 = (v) => Math.round(v * 1e6) / 1e6;

function fileStem(path) {
  const slash = path.lastIndexOf('/');
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  // Strip `.test.<ext>` / `.spec.<ext>` or single `.<ext>` so `foo.mjs` and `foo.test.mjs` share stem `foo`.
  const stripped = base.replace(/\.(?:test|spec)\.[^.]+$/i, '').replace(/\.[^.]+$/i, '');
  return { slash, base, stem: stripped };
}

function replaceStemInBasename(path, stem) {
  const slash = path.lastIndexOf('/');
  const dir = slash >= 0 ? path.slice(0, slash + 1) : '';
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const escaped = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[-_.])${escaped}(?=$|[-_.])`);
  if (!re.test(base)) return null;
  const replaced = base.replace(re, `$1${PLACEHOLDER}`);
  return replaced === base ? null : `${dir}${replaced}`;
}

/**
 * Extract template/fixed `(lhs, rhs)` abstractions from a pair of co-changed paths.
 * Returns up to two rules:
 *  - paired `{x}` template when both files share a non-generic filename stem
 *  - fixed-RHS rule (`lhsTemplate => pathB` and `pathA => pathB`)
 */
export function abstractCochangePair(pathA, pathB) {
  const out = [];
  if (!pathA || !pathB || pathA === pathB) return out;
  const { stem: stemA } = fileStem(pathA);
  const { stem: stemB } = fileStem(pathB);

  const validStemA = stemA.length >= 2 && !GENERIC_STEMS.has(stemA.toLowerCase());
  const validStemB = stemB.length >= 2 && !GENERIC_STEMS.has(stemB.toLowerCase());

  if (validStemA) {
    const templA = replaceStemInBasename(pathA, stemA);
    const templB = replaceStemInBasename(pathB, stemA);
    if (templA && templB) {
      out.push({ lhs: templA, rhs: templB });
    } else if (templA && !validStemB) {
      out.push({ lhs: templA, rhs: pathB });
    } else if (templA) {
      out.push({ lhs: templA, rhs: pathB });
    }
  }
  if (!validStemA && validStemB) {
    // No `{x}` in rhs without `{x}` in lhs; singleton fixed rule handles this below.
  }
  // Fixed singleton rule `pathA => pathB`
  out.push({ lhs: pathA, rhs: pathB });
  return out;
}

/**
 * Mine change-set grammar rules `A => B` over untangled commits.
 */
export function mineChangeGrammar(commits, {
  root = null,
  eligible = null,
  minSupport = GRAMMAR_MIN_SUPPORT,
  minConfidence = GRAMMAR_MIN_CONFIDENCE,
  minLift = GRAMMAR_MIN_LIFT,
} = {}) {
  const lhsCounts = new Map();
  const rhsCounts = new Map();
  const pairCounts = new Map();
  let totalCommits = 0;

  for (const commit of commits ?? []) {
    const rawPaths = Array.isArray(commit) ? commit : (commit?.paths ?? []);
    const unique = [...new Set(rawPaths)].sort(cmp);
    if (!isUntangledCommit(unique, root)) continue;
    const live = eligible === null ? unique : unique.filter((p) => eligible.has(p));
    if (live.length < 2) continue;
    totalCommits += 1;

    const commitLhs = new Set();
    const commitRhs = new Set();
    const commitPairs = new Set();

    for (let i = 0; i < live.length; i += 1) {
      for (let j = 0; j < live.length; j += 1) {
        if (i === j) continue;
        for (const { lhs, rhs } of abstractCochangePair(live[i], live[j])) {
          commitLhs.add(lhs);
          commitRhs.add(rhs);
          commitPairs.add(`${lhs}\0${rhs}`);
        }
      }
    }
    for (const lhs of commitLhs) lhsCounts.set(lhs, (lhsCounts.get(lhs) ?? 0) + 1);
    for (const rhs of commitRhs) rhsCounts.set(rhs, (rhsCounts.get(rhs) ?? 0) + 1);
    for (const key of commitPairs) pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
  }

  if (totalCommits === 0) return [];
  const rules = [];
  for (const [key, support] of pairCounts) {
    if (support < minSupport) continue;
    const [lhs, rhs] = key.split('\0', 2);
    const lhsCount = lhsCounts.get(lhs) ?? 0;
    const rhsCount = rhsCounts.get(rhs) ?? 0;
    if (!(lhsCount > 0) || !(rhsCount > 0)) continue;
    const confidence = support / lhsCount;
    if (confidence < minConfidence) continue;
    const lift = (support * totalCommits) / (lhsCount * rhsCount);
    if (lift < minLift) continue;
    rules.push({
      lhs,
      rhs,
      support,
      confidence: round6(confidence),
      lift: round6(lift),
    });
  }
  return rules.sort((a, b) => (
    b.confidence - a.confidence
    || b.lift - a.lift
    || b.support - a.support
    || cmp(a.lhs, b.lhs)
    || cmp(a.rhs, b.rhs)
  ));
}

export function writeChangeGrammar(db, rules) {
  db.exec(CHANGE_GRAMMAR_DDL);
  db.exec('delete from change_grammar');
  const insert = db.prepare(
    'insert into change_grammar(lhs, rhs, support, confidence, lift) values (?, ?, ?, ?, ?)',
  );
  for (const row of rules ?? []) {
    insert.run(row.lhs, row.rhs, row.support, row.confidence, row.lift);
  }
  db.prepare('insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value')
    .run('change_grammar', '1');
}

export async function readChangeGrammar(root) {
  const { rows, error } = await readSqliteRows(
    root,
    'select lhs, rhs, support, confidence, lift from change_grammar order by confidence desc, lift desc, support desc, lhs asc, rhs asc',
    [],
    { legacySql: null },
  );
  if (error) return [];
  return rows;
}

const compiledCache = new Map();

function compileTemplate(lhs) {
  let fn = compiledCache.get(lhs);
  if (fn) return fn;
  if (!lhs.includes(PLACEHOLDER)) {
    fn = (path) => (path === lhs ? '' : null);
  } else {
    const idx = lhs.indexOf(PLACEHOLDER);
    const prefix = lhs.slice(0, idx).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const suffix = lhs.slice(idx + PLACEHOLDER.length).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`^${prefix}([^/]+)${suffix}$`);
    fn = (path) => {
      const m = re.exec(path);
      return m ? m[1] : null;
    };
  }
  compiledCache.set(lhs, fn);
  return fn;
}

export function instantiateRule(rule, anchorPath) {
  const bound = compileTemplate(rule.lhs)(anchorPath);
  if (bound === null) return null;
  if (!rule.rhs.includes(PLACEHOLDER)) return rule.rhs;
  if (!bound) return null;
  return rule.rhs.replaceAll(PLACEHOLDER, bound);
}

/**
 * Complete change-set partners for the top-3 fused files using mined grammar rules.
 * Requires each instantiated target path to exist in `existingPaths`.
 */
export function completeChangeSet(topFiles, rules, existingPaths, {
  allowTarget = null,
  topN = 3,
  intent = 'default',
  isMeta = null,
} = {}) {
  if (!Array.isArray(topFiles) || !topFiles.length || !Array.isArray(rules) || !rules.length) return [];
  const metaCheck = isMeta ?? isMetaDocPath;
  const top3 = topFiles.slice(0, topN);
  const maxRank = top3[0]?.rank ?? 1;
  const bestByTarget = new Map();

  for (let i = 0; i < top3.length; i += 1) {
    const anchor = top3[i];
    if (!anchor?.path) continue;
    const pRelevant = typeof anchor.probability === 'number' && Number.isFinite(anchor.probability)
      ? Math.max(0, Math.min(1, anchor.probability))
      : Math.max(0.25, Math.min(1, maxRank > 0 ? (anchor.rank / maxRank) * (1 / (1 + 0.25 * i)) : 1 / (i + 1)));
    for (const rule of rules) {
      const target = instantiateRule(rule, anchor.path);
      if (!target || target === anchor.path) continue;
      if (!existingPaths.has(target)) continue;
      if (allowTarget && !allowTarget(target)) continue;
      const sup = Math.max(0, Number(rule.support ?? 0));
      const liftVal = Math.max(1, Number(rule.lift ?? 1));
      const smoothedConf = Number(rule.confidence ?? 0)
        * (sup > 0 ? sup / (sup + 2) : 0.5)
        * Math.min(1, Math.log2(liftVal) / 2);
      const metaDamp = (intent !== 'docs' && metaCheck(target)) ? 0.25 : 1;
      const weight = round6(smoothedConf * pRelevant * metaDamp);
      if (!(weight > 0)) continue;
      const prev = bestByTarget.get(target);
      if (!prev || weight > prev.weight || (weight === prev.weight && cmp(anchor.path, prev.anchor) < 0)) {
        bestByTarget.set(target, {
          path: target,
          weight,
          metaDamped: true,
          anchor: anchor.path,
          lhs: rule.lhs,
          rhs: rule.rhs,
          confidence: rule.confidence,
          lift: rule.lift,
          support: rule.support,
        });
      }
    }
  }
  return [...bestByTarget.values()].sort((a, b) => b.weight - a.weight || cmp(a.path, b.path));
}

/**
 * Apply `setCompletion` strictly below rank 3 so top-3 order and MRR head are
 * never degraded while mined `{x}`/singleton partners enter ranks 4..N.
 */
export function applySetCompletion(ranked, completions, {
  protectedHead = 3,
  intent = 'default',
  isMeta = null,
} = {}) {
  if (!Array.isArray(ranked) || ranked.length === 0 || !Array.isArray(completions) || completions.length === 0) {
    return { ranked, applied: [] };
  }
  const metaCheck = isMeta ?? isMetaDocPath;
  const head = ranked.slice(0, protectedHead);
  const headPaths = new Set(head.map((r) => r.path));
  const byPath = new Map();
  for (const row of ranked.slice(protectedHead)) {
    byPath.set(row.path, { ...row });
  }
  const tailCeiling = head.at(-1)?.rank ?? ranked[0].rank;
  const tailScale = Math.max(tailCeiling * 0.99, 1e-6);
  const applied = [];

  for (const item of completions) {
    if (headPaths.has(item.path)) continue;
    const damp = (intent !== 'docs' && metaCheck(item.path) && item.metaDamped !== true) ? 0.25 : 1;
    applied.push(item);
    const existing = byPath.get(item.path);
    const bonus = tailScale * Math.min(1, item.weight * damp);
    if (existing) {
      existing.rank = Math.min(tailScale, existing.rank + bonus * 0.5);
      existing.completion = item;
    } else {
      byPath.set(item.path, {
        path: item.path,
        rank: Math.min(tailScale, bonus),
        score: item.weight,
        resolver: 0,
        completion: item,
      });
    }
  }

  const tail = [...byPath.values()].sort((a, b) => (
    a.rank !== b.rank ? (a.rank < b.rank ? 1 : -1) : cmp(a.path, b.path)
  ));
  return { ranked: [...head, ...tail], applied };
}
