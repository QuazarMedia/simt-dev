// Data-driven repository agentHooks policy engine (GH12, ADR-282).
//
// Evaluates simt.json `agentHooks` declarations:
//   - `protectedPaths`: globs blocked or warned on writes and shell redirections
//   - `blockedCommands`: AST matchers ({ bin, sub, flag, argPattern }) over parsed invocations
//   - `policies`: per-policy overrides ("deny" | "warn" | "off")

import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

import { MANIFEST_FILE, MANIFEST_LEGACY } from '../name.mjs';

export const EMPTY_AGENT_HOOKS = Object.freeze({
  socket: true,
  timeoutMs: 100,
  protectedPaths: [],
  blockedCommands: [],
  policies: {},
});

const configCache = new Map();
const globRegexCache = new Map();

function mtimeOrNull(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Load `agentHooks` configuration from `simt.json` (or legacy `simt-dev.json`),
 * cached per root against the manifest's mtime so hot-path hook calls avoid re-parsing.
 */
export function readAgentHooksConfig(root) {
  if (!root) return EMPTY_AGENT_HOOKS;
  const primary = join(root, MANIFEST_FILE);
  const path = existsSync(primary) ? primary : join(root, MANIFEST_LEGACY);
  const mtimeMs = mtimeOrNull(path);
  if (mtimeMs === null) {
    configCache.set(root, { path, mtimeMs: null, config: EMPTY_AGENT_HOOKS });
    return EMPTY_AGENT_HOOKS;
  }
  const cached = configCache.get(root);
  if (cached && cached.path === path && cached.mtimeMs === mtimeMs) return cached.config;

  let raw = null;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    raw = null;
  }
  const ah = raw && typeof raw === 'object' && raw.agentHooks && typeof raw.agentHooks === 'object'
    ? raw.agentHooks
    : null;
  const config = ah
    ? {
        socket: ah.socket !== false,
        timeoutMs: Number.isInteger(ah.timeoutMs) && ah.timeoutMs > 0 ? ah.timeoutMs : 100,
        protectedPaths: Array.isArray(ah.protectedPaths) ? ah.protectedPaths.filter((p) => typeof p === 'string' && p.length > 0) : [],
        blockedCommands: Array.isArray(ah.blockedCommands) ? ah.blockedCommands.filter((r) => r && typeof r === 'object') : [],
        policies: ah.policies && typeof ah.policies === 'object' && !Array.isArray(ah.policies) ? { ...ah.policies } : {},
      }
    : EMPTY_AGENT_HOOKS;
  configCache.set(root, { path, mtimeMs, config });
  return config;
}

function globToRegExp(glob) {
  let cached = globRegexCache.get(glob);
  if (cached) return cached;
  let re = '^';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
      continue;
    }
    if (ch === '?') {
      re += '[^/]';
      continue;
    }
    re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  re += '$';
  cached = new RegExp(re);
  globRegexCache.set(glob, cached);
  return cached;
}

/**
 * Match a repository-relative path against a `protectedPaths` glob.
 * Patterns without a slash (e.g. `.env*`, `*.pem`) match both at root and any nested basename.
 */
export function matchesProtectedGlob(relPath, glob) {
  const norm = String(relPath ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
  const cleanGlob = String(glob ?? '').replaceAll('\\', '/').replace(/^\.\//, '');
  if (!norm || !cleanGlob) return false;
  if (globToRegExp(cleanGlob).test(norm)) return true;
  if (!cleanGlob.includes('/')) {
    return globToRegExp(cleanGlob).test(basename(norm));
  }
  return false;
}

function asArray(val) {
  if (typeof val === 'string') return [val];
  if (Array.isArray(val)) return val.filter((v) => typeof v === 'string');
  return null;
}

function matchesInvocation(inv, match) {
  if (!match || typeof match !== 'object') return false;
  const bins = asArray(match.bin);
  if (bins !== null && !bins.includes(inv.bin)) return false;

  const subs = asArray(match.sub);
  if (subs !== null && (!inv.sub || !subs.includes(inv.sub))) return false;

  const flags = asArray(match.flag);
  if (flags !== null) {
    const opts = inv.opts instanceof Set ? inv.opts : new Set(inv.opts ?? []);
    if (!flags.some((f) => opts.has(f))) return false;
  }

  if (typeof match.argPattern === 'string' && match.argPattern.length > 0) {
    let re;
    try {
      re = new RegExp(match.argPattern);
    } catch {
      return false;
    }
    const rawArgs = Array.isArray(inv.rawArgs) ? inv.rawArgs : [];
    const joined = rawArgs.join(' ');
    if (!re.test(joined) && !rawArgs.some((arg) => re.test(arg))) return false;
  }
  return true;
}

/** Collect custom policy IDs that `SIMT_ALLOW` may validly name. */
export function customPolicyIds(config = EMPTY_AGENT_HOOKS) {
  const ids = [];
  if (Array.isArray(config?.protectedPaths) && config.protectedPaths.length > 0) {
    ids.push('protected-path');
  }
  for (const rule of config?.blockedCommands ?? []) {
    if (typeof rule?.id === 'string' && rule.id !== '') ids.push(rule.id);
  }
  return ids;
}

/**
 * Evaluate repo-configured `protectedPaths` and `blockedCommands` against normalized facts.
 */
export function evaluateCustomRules({ event = 'pre-tool-use', facts = {}, config = null } = {}) {
  if (event !== 'pre-tool-use') return [];
  const cfg = config ?? facts.agentHooks ?? EMPTY_AGENT_HOOKS;
  const policiesMode = cfg.policies ?? {};
  const findings = [];

  // 1. Protected paths on direct tool writes and shell redirection/mutation targets.
  const protectedGlobs = Array.isArray(cfg.protectedPaths) ? cfg.protectedPaths : [];
  if (protectedGlobs.length > 0 && Array.isArray(facts.writes) && facts.writes.length > 0) {
    const mode = policiesMode['protected-path'] ?? 'deny';
    if (mode !== 'off') {
      for (const write of facts.writes) {
        const candidate = write.relPath ?? write.path;
        if (typeof candidate !== 'string' || candidate === '') continue;
        const hit = protectedGlobs.find((glob) => matchesProtectedGlob(candidate, glob));
        if (hit) {
          findings.push({
            id: 'protected-path',
            action: mode,
            adr: null,
            message: `Path "${candidate}" is protected by agentHooks.protectedPaths (${hit})`,
          });
          break;
        }
      }
    }
  }

  // 2. AST-matched blockedCommands evaluated against parsed shell invocations.
  const blockedRules = Array.isArray(cfg.blockedCommands) ? cfg.blockedCommands : [];
  if (blockedRules.length > 0 && facts.shell?.parsed === true && Array.isArray(facts.shell.invocations)) {
    for (const rule of blockedRules) {
      if (typeof rule?.id !== 'string' || !rule.match) continue;
      const mode = policiesMode[rule.id] ?? rule.action ?? 'deny';
      if (mode === 'off') continue;
      if (facts.shell.invocations.some((inv) => matchesInvocation(inv, rule.match))) {
        findings.push({
          id: rule.id,
          action: mode,
          adr: rule.adr ?? null,
          message: rule.reason,
        });
      }
    }
  }

  return findings;
}

/**
 * Summarize configured custom rules and policy overrides for `explain` and `hooks status`.
 */
export function summarizeAgentHooksConfig(config = EMPTY_AGENT_HOOKS) {
  const cfg = config ?? EMPTY_AGENT_HOOKS;
  return {
    protectedPaths: [...(cfg.protectedPaths ?? [])],
    blockedCommands: (cfg.blockedCommands ?? []).map((r) => ({
      id: r.id,
      action: cfg.policies?.[r.id] ?? r.action ?? 'deny',
      match: r.match,
    })),
    policies: { ...(cfg.policies ?? {}) },
  };
}
