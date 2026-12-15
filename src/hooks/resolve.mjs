// Resolve a gate to something executable, or explain precisely why it cannot be.
//
// ADR-010: nothing here invokes `npx` or `npm exec`. Script gates go through the
// repo's own manager, and staged gates resolve binaries from ecosystem data (ADR-013).

import { access } from 'node:fs/promises';
import { constants } from 'node:fs';
import { extname, join } from 'node:path';

import { ecosystemFormatters } from '../ecosystem/records.mjs';
import { MANIFEST_FILE } from '../name.mjs';
import {
  chunkFilesForArgv,
  commandPlaceholders,
  hasFilesPlaceholder,
  matchesGateFilter,
  substitutePlaceholders,
  tokenizeArgv,
} from './argv-template.mjs';
import { FORMATTABLE, gateCommandSpec } from './gates.mjs';

async function isExecutable(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function existsAny(root, paths) {
  for (const rel of paths ?? []) {
    try {
      await access(join(root, rel));
      return true;
    } catch {
      // Absent.
    }
  }
  return false;
}

async function findOnPath(tool) {
  const dirs = (process.env.PATH ?? '').split(':').filter(Boolean);
  for (const dir of dirs) {
    const candidate = join(dir, tool);
    if (await isExecutable(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolve the formatter binary a `staged` gate should invoke, driven by ecosystem records.
 */
export async function resolveStagedTool(root, gate, fallbackRoot = null, { staged = [] } = {}) {
  const ecoList = ecosystemFormatters(root);
  const byTool = new Map(ecoList.map((f) => [f.tool, f]));
  const roots = fallbackRoot === null || fallbackRoot === root ? [root] : [root, fallbackRoot];
  const stagedExts = new Set(staged.map((f) => extname(f).toLowerCase()).filter(Boolean));
  const tried = [];

  // Node/explicit gate.tools first if locally installed, plus non-Node ecosystem tools
  // when their markers or staged file extensions match the repository.
  const candidates = [];
  const seenTools = new Set();
  const pushCandidate = (fmt) => {
    if (!fmt || seenTools.has(fmt.tool)) return;
    seenTools.add(fmt.tool);
    candidates.push(fmt);
  };

  for (const fmt of ecoList) {
    if (fmt.pathLookup === false) pushCandidate(fmt);
  }
  for (const toolName of gate.tools ?? []) {
    pushCandidate(
      byTool.get(toolName) ?? {
        tool: toolName,
        localBins: [`node_modules/.bin/${toolName}`],
        pathLookup: false,
        extensions: [...FORMATTABLE],
        writeArgs: ['--write'],
        checkArgs: ['--check'],
      },
    );
  }
  for (const fmt of ecoList) {
    if (fmt.pathLookup !== true) continue;
    const hasMarker = await existsAny(root, fmt.markers ?? []);
    const hasStagedMatch = (fmt.extensions ?? []).some((e) => stagedExts.has(e.toLowerCase()));
    if (hasMarker || hasStagedMatch) pushCandidate(fmt);
  }

  for (const fmt of candidates) {
    const localBins = fmt.localBins ?? [`node_modules/.bin/${fmt.tool}`];
    for (const rel of localBins) {
      for (const base of roots) {
        const path = join(base, rel);
        if (await isExecutable(path)) return { tool: fmt.tool, path, tried, spec: fmt };
        // Keep `tried` deterministic with existing contract when only default Node tools apply.
        if ((gate.tools ?? []).includes(fmt.tool) || fmt.pathLookup === true) {
          tried.push(path);
        }
      }
    }
    if (fmt.pathLookup === true) {
      const onPath = await findOnPath(fmt.tool);
      if (onPath !== null) return { tool: fmt.tool, path: onPath, tried, spec: fmt };
      tried.push(fmt.tool);
    }
  }

  return { tool: null, path: null, tried, spec: null };
}

/** Does package.json declare this script? */
export function hasScript(pkg, script) {
  if (!pkg || typeof pkg.scripts !== 'object' || pkg.scripts === null) return false;
  return typeof pkg.scripts[script] === 'string' && pkg.scripts[script].length > 0;
}

function unfilled(name, gate, reason) {
  return {
    ok: false,
    gate: name,
    kind: gate.kind,
    reason: `gates.commands["${name}"]: ${reason}`,
    remedy: `rewrite gates.commands["${name}"] as an argv template without shell operators, using only placeholders its event defines`,
  };
}

/**
 * Build the argv or shell command for a gate, or return a structured refusal.
 */
export async function resolveGate(
  gate,
  { root, pkg, staged = [], commands, runner = null, fallbackRoot = null, checkOnly = false, trackedFiles = null, placeholders = null },
) {
  const name = gate.name;
  const rawDeclared = commands?.[name];
  const spec = rawDeclared !== undefined ? gateCommandSpec(rawDeclared) : null;

  if (rawDeclared !== undefined) {
    if (spec === null) {
      return {
        ok: false,
        gate: name,
        kind: gate.kind,
        reason: `gates.commands["${name}"] is empty`,
        remedy: `set gates.commands["${name}"] to the command that proves it, or remove "${name}" from ${MANIFEST_FILE} gates`,
      };
    }

    const candidateFiles = checkOnly ? (trackedFiles ?? []) : staged;
    const filteredTargets =
      spec.extensions || spec.paths ? candidateFiles.filter((f) => matchesGateFilter(f, spec)) : candidateFiles;

    if (hasFilesPlaceholder(spec.cmd)) {
      if (filteredTargets.length === 0) {
        return {
          ok: true,
          kind: gate.kind,
          argv: null,
          targets: [],
          staged: spec.staged,
          declared: true,
          detail: `no ${checkOnly ? 'tracked' : 'staged'} files this gate handles`,
        };
      }
      const parsed = tokenizeArgv(spec.cmd);
      if (!parsed.ok) {
        return {
          ok: false,
          gate: name,
          kind: gate.kind,
          reason: `gates.commands["${name}"]: ${parsed.reason}`,
          remedy: `rewrite gates.commands["${name}"] as an argv template without shell operators`,
        };
      }
      const filled = placeholders === null ? { ok: true, tokens: parsed.tokens } : substitutePlaceholders(parsed.tokens, placeholders);
      if (!filled.ok) return unfilled(name, gate, filled.reason);
      const chunks = chunkFilesForArgv(filled.tokens, filteredTargets);
      return {
        ok: true,
        kind: gate.kind,
        argv: chunks[0],
        chunks,
        targets: filteredTargets,
        staged: spec.staged === true || gate.kind === 'staged',
        checkOnly,
        shell: false,
        declared: true,
        timeout: spec.timeout,
        cwd: spec.cwd,
        detail: `declared staged command (${filteredTargets.length} file(s)): ${spec.cmd}`,
      };
    }

    if (placeholders !== null && commandPlaceholders(spec.cmd).length > 0) {
      const parsed = tokenizeArgv(spec.cmd);
      if (!parsed.ok) {
        return unfilled(name, gate, parsed.reason);
      }
      const filled = substitutePlaceholders(parsed.tokens, placeholders);
      if (!filled.ok) return unfilled(name, gate, filled.reason);
      return {
        ok: true,
        kind: gate.kind,
        argv: filled.tokens,
        chunks: [filled.tokens],
        shell: false,
        declared: true,
        staged: spec.staged,
        targets: filteredTargets,
        timeout: spec.timeout,
        cwd: spec.cwd,
        detail: `declared command: ${spec.cmd}`,
      };
    }

    return {
      ok: true,
      kind: gate.kind,
      argv: spec.cmd.split(/\s+/).filter(Boolean),
      command: spec.cmd,
      shell: true,
      declared: true,
      staged: spec.staged,
      targets: filteredTargets,
      timeout: spec.timeout,
      cwd: spec.cwd,
      detail: `declared command: ${spec.cmd}`,
    };
  }

  if (gate.kind === 'builtin') {
    return {
      ok: true,
      kind: gate.kind,
      argv: null,
      builtin: gate.name,
      detail: `built-in: ${gate.name}`,
    };
  }

  if (gate.kind === 'staged') {
    const candidateFiles = checkOnly ? (trackedFiles ?? []) : staged;
    const tool = await resolveStagedTool(root, gate, fallbackRoot, { staged: candidateFiles });
    if (tool.path === null) {
      return {
        ok: false,
        gate: name,
        kind: gate.kind,
        reason: `no formatter binary in node_modules/.bin (looked for ${(gate.tools ?? []).join(', ')})`,
        remedy: `run the repo install command, or remove "format" from ${MANIFEST_FILE} gates`,
      };
    }
    const allowedExts = new Set((tool.spec?.extensions ?? [...FORMATTABLE]).map((e) => e.toLowerCase()));
    const files = candidateFiles.filter((f) => allowedExts.has(extname(f).toLowerCase()));
    if (files.length === 0) {
      return {
        ok: true,
        kind: gate.kind,
        argv: null,
        targets: [],
        detail: `no ${checkOnly ? 'tracked' : 'staged'} files this gate handles (looked for ${[...allowedExts].join(', ')})`,
      };
    }
    const modeArgs = checkOnly ? (tool.spec?.checkArgs ?? ['--check']) : (tool.spec?.writeArgs ?? ['--write']);
    const chunks = chunkFilesForArgv([tool.path, ...modeArgs, '{files}'], files);
    const label = tool.path.includes('node_modules/.bin/') ? `node_modules/.bin/${tool.tool}` : tool.tool;
    return {
      ok: true,
      kind: gate.kind,
      argv: [tool.path, ...modeArgs, ...files],
      chunks,
      targets: files,
      staged: !checkOnly,
      checkOnly,
      failOnStdout: checkOnly && tool.spec?.failOnStdout === true,
      detail: `${files.length} ${checkOnly ? 'tracked' : 'staged'} file(s) via ${label}${checkOnly ? ' (check)' : ''}`,
    };
  }

  if (gate.kind === 'script') {
    const script = gate.script;
    if (!hasScript(pkg, script)) {
      return {
        ok: false,
        gate: name,
        kind: gate.kind,
        reason: `package.json declares no "${script}" script`,
        remedy: `add "${script}" to scripts, or remove "${name}" from ${MANIFEST_FILE} gates`,
      };
    }
    const { runScriptArgv, runScript } = await import('../ecosystem/node-runner.mjs');
    const manager = runner ?? pkg?.packageManager?.split('@')?.[0] ?? 'npm';
    const known = ['npm', 'pnpm', 'yarn', 'bun'].includes(manager) ? manager : 'npm';
    return {
      ok: true,
      kind: gate.kind,
      argv: runScriptArgv(known, script),
      detail: runScript(known, script),
    };
  }

  if (gate.kind === 'command') {
    return {
      ok: false,
      gate: name,
      kind: gate.kind,
      reason: `no command declared for this gate in ${MANIFEST_FILE}`,
      remedy: `set gates.commands["${name}"] to the command that proves it, or remove "${name}" from ${MANIFEST_FILE} gates`,
    };
  }

  return {
    ok: false,
    gate: name,
    kind: 'unknown',
    reason: `unknown gate kind "${gate.kind}"`,
    remedy: `report unknown gate kind "${gate.kind}" as a bug in simt-dev`,
  };
}
