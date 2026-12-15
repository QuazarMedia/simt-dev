// Manifest gate declaration, profile selection, concurrency, and fail-fast policy.

import os from 'node:os';

import { CLI, MANIFEST_FILE } from '../name.mjs';
import { assertVersionPin } from '../package-version.mjs';
import { LIFECYCLE_EVENTS } from './lifecycle-events.mjs';

export const EVENT_KEYS = Object.freeze({
  'pre-commit': 'preCommit',
  'pre-push': 'prePush',
  ...Object.fromEntries(LIFECYCLE_EVENTS.map((row) => [row.event, row.key])),
});

export function defaultConcurrency() {
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : 4;
  return Math.max(1, Math.min(4, cpus));
}

function isNonEmptyStringList(value) {
  return Array.isArray(value) && value.every((name) => typeof name === 'string' && name !== '');
}

function describeShape(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'a list with an entry that is not a gate name';
  if (typeof value === 'object') return 'an object';
  return `a ${typeof value} (${JSON.stringify(value)})`;
}

function configGate(key, declared) {
  return {
    name: 'config',
    status: 'failed',
    detail: `${MANIFEST_FILE} gates.${key} must be a list of gate names; it is ${describeShape(declared)}`,
    remedy: `fix gates.${key} in ${MANIFEST_FILE} by hand; an empty list is a valid declaration`,
    adr: null,
  };
}

/**
 * Resolve the effective gate list, concurrency cap, and failFast setting for `event`
 * after applying any selected profile (`--profile` flag or `SIMT_GATE_PROFILE`).
 */
export function resolveGateProfile(manifest, key, event, { profile = null, failFast = undefined } = {}) {
  const requested = profile ?? (process.env.SIMT_GATE_PROFILE?.trim() || null);
  let profileObj = null;
  if (requested !== null) {
    const profiles = manifest?.gates?.profiles;
    if (profiles === null || typeof profiles !== 'object' || Array.isArray(profiles) || !(requested in profiles)) {
      return {
        result: {
          event,
          gates: [
            {
              name: 'profile',
              status: 'failed',
              detail: `unknown gate profile "${requested}" in ${MANIFEST_FILE} gates.profiles`,
              remedy: `define gates.profiles["${requested}"] in ${MANIFEST_FILE} or omit --profile`,
              adr: null,
            },
          ],
          failed: true,
        },
      };
    }
    profileObj = profiles[requested];
  }

  const declared = profileObj?.[key] !== undefined ? profileObj[key] : manifest?.gates?.[key];
  const rawConcurrency = profileObj?.concurrency ?? manifest?.gates?.concurrency;
  const concurrency =
    Number.isInteger(rawConcurrency) && rawConcurrency > 0 ? Math.min(64, rawConcurrency) : defaultConcurrency();
  const effectiveFailFast =
    typeof failFast === 'boolean'
      ? failFast
      : typeof profileObj?.failFast === 'boolean'
        ? profileObj.failFast
        : typeof manifest?.gates?.failFast === 'boolean'
          ? manifest.gates.failFast
          : event === 'pre-commit';

  return {
    profileName: requested,
    declared,
    concurrency,
    failFast: effectiveFailFast,
  };
}

/**
 * Validate the resolved gate list and binary version pin before executing any gate.
 */
export function prepareDeclaration(manifest, key, event, opts = {}) {
  const resolved = resolveGateProfile(manifest, key, event, opts);
  if (resolved.result) return resolved;

  const { declared, concurrency, failFast, profileName } = resolved;
  if (declared !== undefined && !isNonEmptyStringList(declared)) {
    return { result: { event, gates: [configGate(key, declared)], failed: true } };
  }
  if (!Array.isArray(declared) || declared.length === 0) {
    return {
      result: {
        event,
        gates: [],
        failed: false,
        declared: [],
        notes: [
          `nothing runs on ${event}: ${MANIFEST_FILE} declares no gates.${key}. That is a valid ` +
            `answer when the repo has no tool for any of them - \`${CLI} check\` reports each ` +
            `gate it could not run and why - but it is also what an unfiltered default looks like.`,
        ],
      },
    };
  }

  const mismatch = assertVersionPin(manifest);
  if (mismatch) {
    return {
      result: {
        event,
        gates: [{ name: 'version', status: 'failed', detail: mismatch, remedy: `run: ${CLI} upgrade --yes`, adr: null }],
        failed: true,
      },
    };
  }

  return { declared, concurrency, failFast, profileName };
}
