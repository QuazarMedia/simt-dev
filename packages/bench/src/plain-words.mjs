// The plain-words stratum (dev:ADR-318): past commits reworded as user requests. The rewording
// happens outside this module, which calls no model: it exports what the writer may see, then
// turns a fixed file of rewordings into a corpus manifest.

import { basename, extname } from 'node:path';

import { STOPWORDS, tokenize } from '../../../src/text/tokens.mjs';
import { listUntangledCommits } from './mine.mjs';
import {
  PLAIN_WORDS_STRATUM, assembleV4Manifest, goldSymbolNames, mineCommitStrata, readGoldTextsAtBase,
} from './multitask-corpus.mjs';

/** Largest share of a prompt's distinct non-stop-word tokens that may also be in the commit subject. */
export const MAX_SUBJECT_OVERLAP = 0.3;

const FULL_SHA = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const COMPOUND = /[_-]|[a-z0-9][A-Z]|[A-Z]{2}[a-z]{2}/;

const contentWords = (text) => new Set(tokenize(text).filter((word) => !STOPWORDS.has(word)));
const spellingKey = (word) => word.replace(/[_-]/g, '').toLowerCase();
const mentions = (text, name) => new RegExp(
  `(?<![\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`, 'i',
).test(text);

export function subjectOverlap(prompt, subject) {
  const words = [...contentWords(prompt)];
  const subjectWords = contentWords(subject);
  return words.length ? words.filter((word) => subjectWords.has(word)).length / words.length : 0;
}

/** Null for an accepted rewording, else `{ reason, detail }`. */
export function rejectPlainPrompt(prompt, { subject, files }, fileTexts = {}) {
  if (typeof prompt !== 'string' || contentWords(prompt).size === 0) return { reason: 'empty-prompt', detail: null };
  const lower = prompt.toLowerCase();
  const path = files.find((file) => file.includes('/') && lower.includes(file.toLowerCase()));
  if (path) return { reason: 'gold-path', detail: path };
  // Only compound names count without an extension: `map`, `store` or `status` are both ordinary
  // English and file or symbol names, and rejecting them would reject nearly every prompt.
  const keys = new Set(prompt.split(/[^A-Za-z0-9_-]+/).map(spellingKey));
  const names = (name) => {
    const bare = name.replace(/^_+|_+$/g, '');
    return COMPOUND.test(bare) && keys.has(spellingKey(bare));
  };
  const file = files.find((gold) => {
    const name = basename(gold);
    return (name.includes('.') && mentions(prompt, name)) || names(basename(gold, extname(gold)));
  });
  if (file) return { reason: 'gold-file-name', detail: basename(file) };
  const symbol = goldSymbolNames(files, fileTexts).find(names);
  if (symbol) return { reason: 'gold-identifier', detail: symbol };
  const overlap = subjectOverlap(prompt, subject);
  return overlap > MAX_SUBJECT_OVERLAP ? { reason: 'subject-overlap', detail: overlap.toFixed(3) } : null;
}

/** The commits of a sha list, of `{ sha }` rows, or of a corpus manifest. */
export function commitShas(value) {
  const rows = Array.isArray(value) ? value : value?.tasks;
  if (!Array.isArray(rows)) throw new Error('expected a list of commit shas or a corpus manifest');
  // A manifest's generated or composite rows may carry no sha; a listed sha must be a full one,
  // because an abbreviated one would match nothing and report two panels disjoint.
  const shas = Array.isArray(value) ? rows.map((row) => row?.sha ?? row) : rows.flatMap(({ sha }) => sha ?? []);
  const bad = shas.find((sha) => !FULL_SHA.test(sha));
  if (bad !== undefined) throw new Error(`not a full commit sha: ${bad}`);
  return new Set(shas);
}

export function sharedCommits(left, right) {
  const other = commitShas(right);
  return [...commitShas(left)].filter((sha) => other.has(sha));
}

async function eligibleCommits(root, { ref, limit }) {
  const mined = await listUntangledCommits(root, { ref, limit, firstParent: true });
  if (!mined.ok) throw new Error(`could not mine plain-words history from ${root}: ${mined.error}`);
  return mined.commits;
}

/**
 * What the writer of the rewordings may see: the commit message, never a path or a gold label.
 * Each `exclude` entry is a list `commitShas` reads.
 */
export async function exportWriterInput(root, { ref = 'HEAD', limit = 400, exclude = [] } = {}) {
  const skip = new Set(exclude.flatMap((list) => [...commitShas(list)]));
  const commits = await eligibleCommits(root, { ref, limit: limit + skip.size });
  return commits.filter(({ sha }) => !skip.has(sha)).slice(0, limit)
    .map(({ sha, subject, body }) => ({ sha, subject, body }));
}

/**
 * A panel from fixed rewordings `[{ sha, prompt }]`: the plain-words task of each commit beside its
 * mined strata, so a severe loss is counted once per commit across them. Any rejected rewording
 * fails the build, listed on `error.rejected`.
 */
export async function buildPlainWordsPanel(root, prompts, { ref = 'HEAD', exclude = [] } = {}) {
  if (!Array.isArray(prompts) || prompts.length === 0) throw new Error('prompts must be a non-empty list of { sha, prompt }');
  const bySha = new Map();
  for (const { sha, prompt } of prompts) {
    if (bySha.has(sha)) throw new Error(`prompts repeat commit ${sha}`);
    bySha.set(sha, prompt);
  }
  const shas = commitShas(prompts);
  const shared = exclude.flatMap((other) => sharedCommits([...shas], other));
  if (shared.length) throw new Error(`prompts share ${shared.length} excluded commit(s): ${shared.join(' ')}`);

  const commits = (await eligibleCommits(root, { ref, limit: Infinity })).filter(({ sha }) => shas.has(sha));
  const found = new Set(commits.map(({ sha }) => sha));
  const rejected = [...shas].filter((sha) => !found.has(sha))
    .map((sha) => ({ sha, reason: 'ineligible-commit', detail: ref }));
  const tasks = [];
  const gold = {};
  for (const { sha, base, subject, files } of commits) {
    const prompt = bySha.get(sha);
    const rejection = rejectPlainPrompt(prompt, { subject, files }, await readGoldTextsAtBase(root, base, files));
    if (rejection) rejected.push({ sha, ...rejection });
    const id = `plain-${sha}`;
    tasks.push({ id, stratum: PLAIN_WORDS_STRATUM, prompt, base, sha, split: 'heldout' });
    gold[id] = { files: [...files] };
  }
  if (rejected.length) {
    const error = new Error(`${rejected.length} of ${bySha.size} rewordings rejected`);
    error.rejected = rejected;
    throw error;
  }
  const mined = await mineCommitStrata(root, commits);
  return assembleV4Manifest(root, {
    ref,
    trainingCutSha: commits.at(-1).base,
    tasks: [...tasks, ...mined.tasks],
    gold: { ...gold, ...mined.gold },
  });
}
