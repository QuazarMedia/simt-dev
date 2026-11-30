// The test-path convention: is this repository-relative path a test?
//
// The directories are structural (`test/`, `tests/`, `spec/`, `__tests__/`, `src/test/`)
// and the suffixes are file conventions. A language's own convention arrives as data —
// the ecosystem records' `testConventions` (ADR-013) — so a new language lands in a
// record, not in this file.
//
// This module lives outside `src/bench/` because the index, the gate and the map all ask
// this question. Production code importing it from the bench made the bench a
// requirement for commands that never run a benchmark.
import { testConventions } from '../ecosystem/records.mjs';

/**
 * The `testConventions` records' `base` sources, compiled once.
 *
 * De-duplicated because a language may share a pattern with a sibling (the JVM pattern
 * matches both `.java` and `.kt`); a duplicate RegExp is the same check run twice.
 */
const patternsByRoot = new Map();

/**
 * The record-declared patterns for one repository.
 *
 * Computed per root and cached: a repository may declare its own language and its own
 * test naming in `.simt/ecosystems/`, and reading the shipped set once at module load
 * meant those conventions never ran. A caller with no root gets the
 * shipped set, which is what a path-only question has always meant.
 */
function langTestPatterns(root) {
  const key = root ?? '';
  if (!patternsByRoot.has(key)) {
    const sources = [...new Set(testConventions(root).flatMap((record) => record.base ?? []))];
    patternsByRoot.set(
      key,
      sources.length ? new RegExp(sources.map((src) => `(?:${src})`).join('|')) : null,
    );
  }
  return patternsByRoot.get(key);
}

const TEST_DIR_SEGMENT = /(?:^|\/)(?:__tests__|test|tests|spec|src\/test)\//;
const TEST_FILE_SUFFIX = /(?:\.|_)(?:test|spec)\.[A-Za-z0-9]+$/;

/**
 * Classify whether a repository-relative path is a test file.
 *
 * @param {string} relPath forward-slash repository-relative path
 * @returns {boolean}
 */
export function isTestPath(relPath, root = null) {
  let norm = String(relPath);
  if (norm.includes('\\')) norm = norm.replaceAll('\\', '/');
  if (norm.startsWith('./')) norm = norm.slice(2);
  if (!norm) return false;

  if (TEST_DIR_SEGMENT.test(norm)) return true;

  const slash = norm.lastIndexOf('/');
  const base = slash < 0 ? norm : norm.slice(slash + 1);
  if (TEST_FILE_SUFFIX.test(base)) return true;
  const langRe = langTestPatterns(root);
  if (langRe && langRe.test(base)) return true;

  return false;
}
