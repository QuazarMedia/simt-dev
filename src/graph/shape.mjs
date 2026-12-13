// What a registry has to be before anything in it can be read.
//
// The structural lint assumes arrays of objects and strings in the places it iterates, and
// every one of its checks reads a field of whatever it is handed. A registry that is `{}`,
// `null` or a list reached those reads and answered with the engine's own TypeError, exit 1,
// and a remedy that sent the reader to `--help`. Shape is therefore its own pass: it runs on
// the parsed file before `lintRegistry` sees it, it reads nothing it has not checked, and a
// registry it refuses is reported as a registry error naming the field, because the reader's
// fix is an edit to that field.

import { isAbsolute } from 'node:path';

/** The version this lint reads. A future shape with the same arrays would otherwise pass
 *  every check below it by coincidence (A30). */
export const SUPPORTED_VERSION = 1;

/** The message for a registry whose `version` is not the one this lint reads, or null. */
export function versionError(registry) {
  return registry?.version === SUPPORTED_VERSION
    ? null
    : `version: ${registry?.version ?? '<missing>'} is not the supported version ${SUPPORTED_VERSION}`;
}

/** The size above which a skill is deferred when the registry names none. */
export const DEFAULT_DEFERRED_THRESHOLD = 20000;

export const isThreshold = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/**
 * The threshold a registry's report and its lint both use: its own when it is a number,
 * the default otherwise. The report used to print "over undefined bytes" for a registry
 * that omitted it while the lint silently used 20000, so the two disagreed about the line.
 */
export function deferredThresholdOf(registry) {
  return isThreshold(registry?.deferredThreshold) ? registry.deferredThreshold : DEFAULT_DEFERRED_THRESHOLD;
}

/** A source's `repo` is a directory name under the workspace, never a path. */
export const isRepoName = (repo) => repo !== '.' && repo !== '..' && !/[\\/]/.test(repo);

/** A source's `path` is relative and never climbs out of its repository. */
export const staysInside = (path) => !isAbsolute(path) && !path.split(/[\\/]/).includes('..');

/** A skill field that holds a list of strings. */
const STRING_LISTS = ['capabilities', 'stack', 'paths', 'keywords', 'requires'];

/** A skill field that holds a list of objects. */
const OBJECT_LISTS = ['variants', 'sources'];

function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** How a value reads in a sentence: the JSON type, with `null` and arrays told apart. */
function kindOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  switch (typeof value) {
    case 'number': return 'a number';
    case 'string': return 'a string';
    case 'boolean': return 'a boolean';
    default: return 'an object';
  }
}

/**
 * Every way the parsed registry is not shaped like one, in file order.
 *
 * Each message begins with the path to the field so a reader can open the file at it. A
 * field is only reported when it is present and the wrong type: an absent `stack` is the
 * structural lint's finding ("needs a stack array"), with the remedy that goes with it, and
 * saying it twice would be two answers to one question.
 *
 * @param {unknown} registry the parsed JSON, whatever it is
 * @returns {string[]} empty when the lint can read the registry
 */
export function registryShapeErrors(registry) {
  if (!isObject(registry)) {
    return [`registry: expected a JSON object with skills and capabilities, found ${kindOf(registry)}`];
  }
  const errors = [];

  const objects = (field, list) => {
    if (list === undefined) {
      errors.push(`${field}: missing; expected an array of objects`);
      return [];
    }
    if (!Array.isArray(list)) {
      errors.push(`${field}: expected an array of objects, found ${kindOf(list)}`);
      return [];
    }
    return list.flatMap((item, i) => {
      if (isObject(item)) return [[`${field}[${i}]`, item]];
      errors.push(`${field}[${i}]: expected an object, found ${kindOf(item)}`);
      return [];
    });
  };

  const strings = (at, field, list) => {
    if (list === undefined) return;
    if (!Array.isArray(list)) {
      errors.push(`${at}: ${field}: expected an array, found ${kindOf(list)}`);
      return;
    }
    list.forEach((item, i) => {
      if (typeof item !== 'string') errors.push(`${at}: ${field}[${i}]: expected a string, found ${kindOf(item)}`);
    });
  };

  objects('capabilities', registry.capabilities);
  for (const [path, skill] of objects('skills', registry.skills)) {
    const at = typeof skill.name === 'string' ? `${path} (${skill.name})` : path;
    for (const field of STRING_LISTS) strings(at, field, skill[field]);
    for (const field of OBJECT_LISTS) {
      const list = skill[field];
      if (list === undefined) continue;
      if (!Array.isArray(list)) {
        errors.push(`${at}: ${field}: expected an array, found ${kindOf(list)}`);
        continue;
      }
      list.forEach((item, i) => {
        if (!isObject(item)) {
          errors.push(`${at}: ${field}[${i}]: expected an object, found ${kindOf(item)}`);
        } else if (field === 'variants') {
          strings(`${at}: variants[${i}]`, 'stack', item.stack);
        }
      });
    }
  }

  if (registry.siblingGroups !== undefined) {
    for (const [path, group] of objects('siblingGroups', registry.siblingGroups)) strings(path, 'members', group.members);
  }

  // Version comes with the shape errors, not instead of them: `{"version": 2}` is wrong
  // in three places, and a reader who fixes only the two the message named would be told
  // about the third on the next run.
  const version = versionError(registry);
  if (errors.length > 0 && version !== null) errors.unshift(version);
  return errors;
}
