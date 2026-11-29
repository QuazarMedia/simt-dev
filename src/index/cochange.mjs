import { git, gitText } from '../sys/git.mjs';
import { GIT_SHA, parseNameLog } from '../sys/git-history.mjs';
import { isTestPath } from '../testing/paths.mjs';
import { cmp } from '../util/sort.mjs';
import {
  buildCommitFtsRows, COMMIT_BODY_BYTES, COMMIT_SOURCE_CAP, COMMIT_TEST_CAP,
  isUntangledCommit, truncateUtf8, writeCommitFts,
} from './commit-ir.mjs';
import { mineChangeGrammar, writeChangeGrammar } from './change-grammar.mjs';
import { buildCommitGraphRows, writeCommitGraph } from './commit-walk.mjs';
import { parseUnifiedHunks, writeTranslationModel } from './translation.mjs';

export const COCHANGE_WINDOW = 500;
const HALF_LIFE = 100;
const SOURCE_CAP = COMMIT_SOURCE_CAP;
const TEST_CAP = COMMIT_TEST_CAP;
const PARTNER_CAP = 12;
const MIN_SUPPORT = 2;
const MIN_CONFIDENCE = 0.25;

export const COCHANGE_DDL = 'create table if not exists cochange('
  + 'src_path text not null, dst_path text not null, confidence real not null, '
  + 'lift real not null, support integer not null, decayed_weight real not null, '
  + 'primary key(src_path, dst_path)) without rowid';

export function parseCochangeLog(raw) {
  return parseNameLog(raw, ['parents', 'subject', 'body']).map(({ sha, paths, parents, subject, body }) => ({
    sha,
    paths,
    parents: parents.split(' ').filter(Boolean),
    subject: String(subject ?? ''),
    body: truncateUtf8(body ?? '', COMMIT_BODY_BYTES),
  }));
}

function recordOf({ sha, paths, subject, body, hunks = null }) {
  return {
    sha,
    paths,
    subject: subject ?? '',
    body: body ?? '',
    ...(Array.isArray(hunks) ? { hunks } : {}),
  };
}

const HUNK_HEADER_RE = /(?:^|\n)\0([0-9a-f]{40,64})\0/g;

async function fetchCommitHunks(root, rows) {
  const shas = [];
  const seen = new Set();
  for (const row of rows ?? []) {
    if (!row?.sha || !GIT_SHA.test(row.sha) || seen.has(row.sha)) continue;
    if (!isUntangledCommit(row.paths ?? [], root)) continue;
    seen.add(row.sha);
    shas.push(row.sha);
  }
  const bySha = new Map();
  if (!shas.length) return bySha;
  let raw = '';
  try {
    raw = await git(
      root,
      ['log', '--no-walk=unsorted', '--stdin', '--unified=0', '--no-renames', '--format=%x00%H%x00'],
      { input: `${shas.join('\n')}\n` },
    );
  } catch {
    return bySha;
  }
  const matches = [...raw.matchAll(HUNK_HEADER_RE)];
  for (let i = 0; i < matches.length; i += 1) {
    const sha = matches[i][1];
    const bodyStart = matches[i].index + matches[i][0].length;
    const bodyEnd = i + 1 < matches.length ? matches[i + 1].index : raw.length;
    bySha.set(sha, parseUnifiedHunks(raw.slice(bodyStart, bodyEnd)));
  }
  return bySha;
}

function attachHunks(rows, hunksBySha) {
  return rows.map((row) => ({
    ...row,
    hunks: hunksBySha.get(row.sha) ?? (Array.isArray(row.hunks) ? row.hunks : []),
  }));
}

async function logRange(root, revision, { merges = false, limit = COCHANGE_WINDOW } = {}) {
  const args = ['log', '--topo-order', '--format=%x00%H%x00%P%x00%s%x00%b%x00', '--name-only', '--no-renames', '-z',
    '--max-count=' + limit];
  if (!merges) args.push('--no-merges');
  return parseCochangeLog(await git(root, [...args, revision, '--']));
}

function extendsHistory(rows, previous) {
  return rows.length > 0 && rows.length <= COCHANGE_WINDOW && rows.every(({ parents }, index) =>
    parents.length === 1 && parents[0] === (rows[index + 1]?.sha ?? previous));
}

/** Keep the old window only when Git proves the new history is a linear extension. */
export async function updateCochangeHistory(root, prior = null) {
  if (prior?.head && GIT_SHA.test(prior.head)) {
    const range = prior.head + '..HEAD';
    try {
      const updated = await logRange(root, range, { merges: true, limit: COCHANGE_WINDOW + 1 });
      if (extendsHistory(updated, prior.head)) {
        const priorRecords = Array.isArray(prior.commitRecords)
          ? prior.commitRecords
          : prior.commits.map((paths) => ({ sha: '', paths, subject: '', body: '' }));
        const needBackfill = priorRecords.some((r) => isUntangledCommit(r?.paths ?? [], root) && !Array.isArray(r?.hunks));
        const hunksBySha = await fetchCommitHunks(
          root,
          needBackfill ? [...updated, ...priorRecords] : updated,
        );
        return {
          head: updated[0].sha,
          commits: [...updated.map(({ paths }) => paths), ...prior.commits].slice(0, COCHANGE_WINDOW),
          commitRecords: attachHunks([...updated.map(recordOf), ...priorRecords], hunksBySha).slice(0, COCHANGE_WINDOW),
          scanned: updated.length,
          rebuilt: false,
        };
      }
    } catch {
      // A removed revision after a history rewrite cannot anchor the previous window.
    }
  }
  const head = await gitText(root, ['rev-parse', '--verify', '-q', 'HEAD'], { allowFailure: true });
  if (head === null) return { head: '', commits: [], commitRecords: [], scanned: 0, rebuilt: prior?.head !== '' };
  if (prior?.head === head && Array.isArray(prior.commitRecords)) {
    const needBackfill = prior.commitRecords.some((r) => isUntangledCommit(r?.paths ?? [], root) && !Array.isArray(r?.hunks));
    if (!needBackfill) return { ...prior, scanned: 0, rebuilt: false };
    const hunksBySha = await fetchCommitHunks(root, prior.commitRecords);
    return {
      ...prior,
      commitRecords: attachHunks(prior.commitRecords, hunksBySha),
      scanned: 0,
      rebuilt: false,
    };
  }
  const rows = await logRange(root, head);
  const hunksBySha = await fetchCommitHunks(root, rows);
  return {
    head,
    commits: rows.map(({ paths }) => paths),
    commitRecords: attachHunks(rows.map(recordOf), hunksBySha),
    scanned: rows.length,
    rebuilt: true,
  };
}

/** The input is newest first. Rejected commits still age the accepted observations. */
export function mineCochange(commits, { root = null, eligible = null } = {}) {
  const weights = new Map();
  const pairs = new Map();
  let total = 0;
  for (const [age, paths] of commits.slice(0, COCHANGE_WINDOW).entries()) {
    const unique = [...new Set(paths)].sort(cmp);
    if (!unique.length || unique.length > SOURCE_CAP + TEST_CAP) continue;
    const tests = unique.filter((path) => isTestPath(path, root)).length;
    if (tests > TEST_CAP || unique.length - tests > SOURCE_CAP) continue;
    const weight = 2 ** (-age / HALF_LIFE) / Math.log2(1 + unique.length);
    total += weight;
    const current = eligible === null ? unique : unique.filter((path) => eligible.has(path));
    for (const [index, path] of current.entries()) {
      weights.set(path, (weights.get(path) ?? 0) + weight);
      for (let next = index + 1; next < current.length; next += 1) {
        const key = path + '\0' + current[next];
        const pair = pairs.get(key) ?? { support: 0, weight: 0 };
        pair.support += 1;
        pair.weight += weight;
        pairs.set(key, pair);
      }
    }
  }

  const byPath = new Map();
  function add(src, dst, support, decayedWeight) {
    const confidence = decayedWeight / weights.get(src);
    if (confidence < MIN_CONFIDENCE) return;
    const lift = confidence * total / weights.get(dst);
    const rows = byPath.get(src) ?? [];
    rows.push({ src, dst, kind: 'cochange', confidence, lift, support, decayedWeight, weight: confidence });
    byPath.set(src, rows);
  }
  for (const [key, { support, weight }] of pairs) {
    if (support < MIN_SUPPORT) continue;
    const [src, dst] = key.split('\0', 2);
    add(src, dst, support, weight);
    add(dst, src, support, weight);
  }
  const rank = (a, b) => b.confidence - a.confidence || b.lift - a.lift || b.support - a.support || cmp(a.dst, b.dst);
  return [...byPath].sort(([a], [b]) => cmp(a, b)).flatMap(([, rows]) => rows.sort(rank).slice(0, PARTNER_CAP));
}

export async function buildCochange(root, prior, paths, { refresh = false } = {}) {
  const history = await updateCochangeHistory(root, prior);
  const hunksUpdated = history.commitRecords.some((r, i) => Array.isArray(r.hunks) && !Array.isArray(prior?.commitRecords?.[i]?.hunks));
  if (!refresh && !hunksUpdated && prior?.head === history.head) return null;
  return {
    ...history,
    root,
    rows: mineCochange(history.commits, { root, eligible: paths }),
    commitFtsRows: buildCommitFtsRows(history.commitRecords, { root, eligible: paths }),
    commitGraphRows: buildCommitGraphRows(history.commitRecords, { root, eligible: paths }),
    changeGrammarRules: mineChangeGrammar(history.commits, { root, eligible: paths }),
  };
}

export function writeCochange(db, history) {
  db.exec(COCHANGE_DDL);
  db.exec('delete from cochange');
  const insert = db.prepare('insert into cochange values (?, ?, ?, ?, ?, ?)');
  for (const { src, dst, confidence, lift, support, decayedWeight } of history.rows) {
    insert.run(src, dst, confidence, lift, support, decayedWeight);
  }
  writeCommitFts(db, history.commitFtsRows ?? []);
  writeCommitGraph(db, history.commitGraphRows ?? []);
  writeChangeGrammar(db, history.changeGrammarRules ?? []);
  writeTranslationModel(db, history.commitRecords ?? [], { root: history.root ?? null });
  const meta = db.prepare('insert into meta(key, value) values (?, ?) on conflict(key) do update set value = excluded.value');
  meta.run('last_cochange_sha', history.head);
  meta.run('cochange_commits', JSON.stringify(history.commits));
  meta.run('commit_ir_records', JSON.stringify(history.commitRecords ?? []));
}
