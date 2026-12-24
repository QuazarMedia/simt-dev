import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { CLI, MANIFEST_FILE, MANIFEST_LEGACY } from '../name.mjs';
import { loadManifest, manifestPath } from '../manifest/schema.mjs';
import { manifestText, writeManifest } from '../projection/manifest.mjs';
import { loadDecisionCatalog } from '../decisions/catalog.mjs';
import { resolveDecisionDeclaration, resolveDecisionSources } from '../decisions/source.mjs';
import {
  BUILTIN_DECISION_PROFILES,
  DEFAULT_DECISIONS_DIR,
  DEFAULT_DECISION_INDEX,
  DEFAULT_MAX_RECORD_BYTES,
  DEFAULT_SOURCE_ID,
} from '../decisions/config.mjs';
import { commitJournal, ignoreJournal, journalIgnoreNext, journaledRemoveFile, journaledWriteFile } from '../journal.mjs';
import { diffField, emitDiffs, readBefore } from '../diff.mjs';
import { EXIT, fail, present, writeMode } from '../output/index.mjs';
import { PLAN_CONFIG_KEYS, planConfigProblems } from '../plan/config.mjs';
import { loadFormat } from '../plan/template.mjs';
import { LIFECYCLE_EVENTS } from '../hooks/lifecycle-events.mjs';
import { KEYS as MANIFEST_KEYS } from '../manifest/schema.mjs';
import { lifecycleHookProblems } from '../manifest/lifecycle.mjs';
import { commandRoot } from '../repo-root.mjs';
import { detailsOf, emitReport, finding } from '../report.mjs';
import { invalidateCheckCache } from '../status.mjs';

const EMBED_USE = 'local.embed.use';
const KEYS = new Set([
  'decisions',
  'decisions.dir',
  'decisions.sourceId',
  'decisions.profile',
  'decisions.template',
  'decisions.index',
  'decisions.historicalCutoff',
  'decisions.maxRecordBytes',
  'decisions.sources',
  EMBED_USE,
  ...PLAN_CONFIG_KEYS,
  ...LIFECYCLE_EVENTS.map((row) => `gates.${row.key}`),
]);
// What `conf lint` reports from the decision sources; a record's own defects are `decide lint`'s.
const SOURCE_FINDINGS = new Set([
  'decision-config-invalid',
  'decision-source-ambiguous',
  'decision-profile-ambiguous',
  'decision-file-unrecognized',
]);
const STRUCTURED = new Set(['decisions', 'decisions.sources']);
const NUMERIC = new Set(['historicalCutoff', 'maxRecordBytes']);
const NULLABLE = new Set(['template', 'index']);
const PLAN_STRUCTURED = new Set([
  'plans',
  'plans.directories',
  'plans.states',
  'plans.columns',
  'plans.id',
  'plans.id.headers',
  'plans.dependency',
  'plans.dependency.empty',
  'plans.wave',
  'plans.wave.label',
  'plans.wave.members',
  'plans.section',
  'plans.archivableKinds',
  'plans.limits',
  'plans.limits.ignore',
  'plans.selection',
  'plans.selection.tierOrder',
  'plans.slice',
]);
const PLAN_NUMERIC = new Set(['depth', 'maxFiles', 'maxFileBytes', 'maxTotalBytes', 'leaseTtlSeconds', 'briefBudget']);
const PLAN_BOOLEAN = new Set(['notes', 'includeArchived', 'reviewGate', 'cleanupBrief', 'requireAcceptance']);
const PLAN_CONFIG_ROOTS = new Set(['template', 'archivableKinds', 'archiveDirectory', 'limits', 'selection', 'slice']);
const isGateKey = (key) => LIFECYCLE_EVENTS.some((row) => key === `gates.${row.key}`);
const isPlanKey = (key) => key === 'plans' || key.startsWith('plans.');
const planStructured = (key) => PLAN_STRUCTURED.has(key) || key.startsWith('plans.columns.');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const reason = (error) => String(error?.message ?? error).split('\n')[0];
const keyList = [...KEYS].join(', ');

function unknownKey(key) {
  return fail(`unknown configuration key \`${key}\``, EXIT.USAGE, `choose one of: ${keyList}`);
}

function unsupportedManifest(loaded) {
  return loaded.problems.find((problem) => problem.startsWith('unsupported manifest version')) ?? null;
}

function resolvedFacts(resolved) {
  return {
    sources: resolved.sources,
    index: resolved.index,
    indexPath: resolved.indexPath,
    maxRecordBytes: resolved.maxRecordBytes,
  };
}

function shownValue(manifest, resolved, key) {
  const declaration = isObject(manifest?.decisions) ? manifest.decisions : null;
  if (key === 'decisions') {
    return isObject(manifest) && Object.hasOwn(manifest, 'decisions')
      ? { value: manifest.decisions, origin: 'manifest' }
      : { value: null, origin: 'default' };
  }
  const field = key.slice('decisions.'.length);
  if (declaration !== null && Object.hasOwn(declaration, field)) {
    return { value: declaration[field], origin: 'manifest' };
  }
  if (field === 'index') {
    return { value: resolved.index ?? DEFAULT_DECISION_INDEX, origin: 'default' };
  }
  if (field === 'maxRecordBytes') {
    return { value: resolved.maxRecordBytes ?? DEFAULT_MAX_RECORD_BYTES, origin: 'default' };
  }
  if (field === 'sources') return { value: null, origin: 'shorthand' };
  if (declaration !== null && Object.hasOwn(declaration, 'sources')) {
    return { value: null, origin: 'registry' };
  }

  const source = resolved.sources.find((entry) => entry.kind === 'repository');
  if (field === 'dir') return { value: source?.dir ?? DEFAULT_DECISIONS_DIR, origin: source?.dirOrigin ?? 'default' };
  if (field === 'sourceId') return { value: source?.id ?? DEFAULT_SOURCE_ID, origin: 'default' };
  if (field === 'profile') return { value: source?.profile ?? BUILTIN_DECISION_PROFILES[0], origin: source?.profileOrigin ?? 'default' };
  if (field === 'template') return { value: source?.template ?? null, origin: 'default' };
  if (field === 'historicalCutoff') return { value: source?.historicalCutoff ?? 0, origin: 'default' };
  return { value: null, origin: 'default' };
}

function renderShow(payload) {
  const lines = [
    `key        ${payload.key}`,
    `value      ${JSON.stringify(payload.value)}`,
    `origin     ${payload.origin}`,
    ...payload.resolved.sources.map((source) => {
      const origin = (value) => (value === undefined ? '' : ` (${value})`);
      return `source     ${source.id}  ${source.kind}  ${source.dir}${origin(source.dirOrigin)}  profile=${source.profile}${origin(source.profileOrigin)}`;
    }),
    `index      ${payload.resolved.index === null ? 'disabled' : payload.resolved.index}`,
    `max bytes  ${payload.resolved.maxRecordBytes}`,
  ];
  if (payload.ok === false) lines.push(...payload.problems.map((problem) => `problem    ${problem}`));
  return lines.join('\n');
}

function declaredAt(value, path) {
  let node = value;
  for (const segment of path) {
    if (!isObject(node) || !Object.hasOwn(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

function renderPlanShow(payload) {
  const lines = [
    `key        ${payload.key}`,
    `value      ${JSON.stringify(payload.value)}`,
    `origin     ${payload.origin}`,
  ];
  if (payload.ok === false) lines.push(...payload.problems.map((problem) => `problem    ${problem}`));
  return lines.join('\n');
}

async function showPlan(root, loaded, key, flags) {
  const problems = loaded.exists && loaded.manifest === null ? [...loaded.problems] : [];
  const declared = loaded.manifest === null ? undefined : declaredAt(loaded.manifest, ['plans']);
  if (declared !== undefined) problems.push(...planConfigProblems(declared));
  let resolved = null;
  if (problems.length === 0) {
    resolved = await loadFormat(root);
    if (resolved.error) problems.push(resolved.error);
  }
  let shown;
  if (key === 'plans') {
    shown = declared !== undefined ? { value: declared, origin: 'manifest' } : { value: null, origin: 'default' };
  } else {
    const path = key.slice('plans.'.length).split('.');
    const value = declared === undefined ? undefined : declaredAt(declared, path);
    if (value !== undefined) {
      shown = { value, origin: 'manifest' };
    } else {
      // Config-only keys default from the compiled policies; template sections
      // default from the delivered body the compiler actually read.
      const defaults = resolved !== null && !resolved.error
        ? (PLAN_CONFIG_ROOTS.has(path[0]) ? resolved.config : resolved.templateBody)
        : null;
      shown = { value: defaults === null ? null : declaredAt(defaults, path) ?? null, origin: 'default' };
    }
  }
  const payload = {
    ok: problems.length === 0,
    command: 'conf show',
    root,
    key,
    ...shown,
    ...(problems.length === 0 ? {} : { problems }),
  };
  present(payload, () => renderPlanShow(payload), flags);
  return problems.length === 0 ? EXIT.OK : EXIT.CONFIG;
}

function gateProblems(manifest, key) {
  const entry = MANIFEST_KEYS.find((candidate) => candidate.key === key);
  const declared = declaredAt(manifest, key.split('.'));
  const own = declared === undefined ? null : entry.check(declared);
  return [...(own === null ? [] : [own]), ...lifecycleHookProblems(manifest).filter((problem) => problem.startsWith(`${key} `))];
}

function showGate(loaded, key, root, flags) {
  const problems = loaded.manifest === null ? [...loaded.problems] : gateProblems(loaded.manifest, key);
  const declared = loaded.manifest === null ? undefined : declaredAt(loaded.manifest, key.split('.'));
  const payload = {
    ok: problems.length === 0,
    command: 'conf show',
    root,
    key,
    ...(declared === undefined ? { value: null, origin: 'default' } : { value: declared, origin: 'manifest' }),
    ...(problems.length === 0 ? {} : { problems }),
  };
  present(payload, () => renderPlanShow(payload), flags);
  return problems.length === 0 ? EXIT.OK : EXIT.CONFIG;
}

function showEmbedUse(loaded, root, flags) {
  const problems = loaded.exists && loaded.manifest === null ? [...loaded.problems] : [];
  const declared = loaded.manifest === null ? undefined : declaredAt(loaded.manifest, EMBED_USE.split('.'));
  if (declared !== undefined && typeof declared !== 'boolean') problems.push(`${EMBED_USE} must be true or false`);
  const payload = {
    ok: problems.length === 0,
    command: 'conf show',
    root,
    key: EMBED_USE,
    ...(declared === undefined ? { value: false, origin: 'default' } : { value: declared, origin: 'manifest' }),
    ...(problems.length === 0 ? {} : { problems }),
  };
  present(payload, () => renderPlanShow(payload), flags);
  return problems.length === 0 ? EXIT.OK : EXIT.CONFIG;
}

export async function confShowCommand(args, flags) {
  if (args.length > 1) return fail('conf show takes at most one key', EXIT.USAGE, `run: ${CLI} conf show [key]`);
  const key = args[0] ?? 'decisions';
  if (!KEYS.has(key)) return unknownKey(key);
  const root = commandRoot(flags);
  const loaded = await loadManifest(root);
  if (isPlanKey(key)) return showPlan(root, loaded, key, flags);
  if (isGateKey(key)) return showGate(loaded, key, root, flags);
  if (key === EMBED_USE) return showEmbedUse(loaded, root, flags);
  const resolved = await resolveDecisionSources(root);
  const shown = shownValue(loaded.manifest, resolved, key);
  const payload = {
    ok: resolved.ok,
    command: 'conf show',
    root,
    key,
    ...shown,
    resolved: resolvedFacts(resolved),
    ...(resolved.ok ? {} : { problems: resolved.problems }),
  };
  present(payload, () => renderShow(payload), flags);
  return resolved.ok ? EXIT.OK : EXIT.CONFIG;
}

export async function confLintCommand(args, flags) {
  if (args.length > 0) return fail('conf lint takes no arguments', EXIT.USAGE, `run: ${CLI} conf lint`);
  const root = commandRoot(flags);
  const catalog = await loadDecisionCatalog(root);
  const problems = catalog.findings
    .filter((entry) => SOURCE_FINDINGS.has(entry.code))
    .map((entry) => finding({
      code: entry.code,
      severity: entry.severity,
      subject: entry.path ?? 'decisions',
      detail: entry.detail,
      remedy: entry.remedy,
    }));
  const loaded = await loadManifest(root);
  if (loaded.exists && loaded.manifest === null) {
    // The decision resolver reads the same manifest, so it has usually said this already.
    for (const problem of loaded.problems) {
      if (!problems.some((entry) => entry.detail === problem)) {
        problems.push(finding({ code: 'manifest-invalid', subject: MANIFEST_FILE, detail: problem }));
      }
    }
  } else {
    if (loaded.manifest !== null) {
      for (const row of LIFECYCLE_EVENTS) {
        for (const problem of gateProblems(loaded.manifest, `gates.${row.key}`)) {
          problems.push(finding({ code: 'manifest-invalid', subject: `gates.${row.key}`, detail: problem }));
        }
      }
    }
    const declared = loaded.manifest === null ? undefined : declaredAt(loaded.manifest, ['plans']);
    if (declared !== undefined) {
      const planProblems = planConfigProblems(declared);
      for (const problem of planProblems) problems.push(finding({ code: 'plan-config-invalid', subject: 'plans', detail: problem }));
      if (planProblems.length === 0) {
        const compiled = await loadFormat(root);
        if (compiled.error) problems.push(finding({ code: 'plan-config-invalid', subject: 'plans', detail: compiled.error }));
      }
    }
  }
  return emitReport({
    command: 'conf lint',
    findings: problems,
    flags,
    payload: { command: 'conf lint', root, problems: detailsOf(problems, 'error'), resolved: resolvedFacts(catalog) },
    render: ({ ok }) => [
      ok
        ? `ok  ${catalog.sources.length} decision source(s); configuration resolves inside the repository`
        : 'invalid  configuration',
      ...problems.flatMap((entry) => [
        `${entry.severity === 'error' ? 'problem' : 'warning'}  ${entry.detail}`,
        ...(entry.remedy ? [`  remedy: ${entry.remedy}`] : []),
      ]),
    ].join('\n'),
  });
}

function parseValue(key, raw) {
  if (key === EMBED_USE) {
    return raw === 'true' || raw === 'false' ? { value: raw === 'true' } : { error: `${key} must be true or false` };
  }
  if (isGateKey(key)) {
    try {
      return { value: JSON.parse(raw) };
    } catch (error) {
      return { error: `${key} must be a JSON list of gate names: ${reason(error)}` };
    }
  }
  if (isPlanKey(key)) {
    const leaf = key.split('.').at(-1);
    if (planStructured(key) || PLAN_NUMERIC.has(leaf)) {
      try {
        return { value: JSON.parse(raw) };
      } catch (error) {
        return { error: `${key} must be JSON: ${reason(error)}` };
      }
    }
    if (PLAN_BOOLEAN.has(leaf)) {
      if (raw === 'true') return { value: true };
      if (raw === 'false') return { value: false };
      return { error: `${key} must be true or false` };
    }
    if (raw.startsWith('"')) {
      try {
        const value = JSON.parse(raw);
        if (typeof value !== 'string') return { error: `${key} must be a string` };
        return { value };
      } catch (error) {
        return { error: `${key} must be a string: ${reason(error)}` };
      }
    }
    return { value: raw };
  }
  if (STRUCTURED.has(key) || NUMERIC.has(key.slice('decisions.'.length))) {
    try {
      return { value: JSON.parse(raw) };
    } catch (error) {
      return { error: `${key} must be JSON: ${reason(error)}` };
    }
  }
  const field = key.slice('decisions.'.length);
  if (NULLABLE.has(field) && raw === 'null') return { value: null };
  if (raw.startsWith('"')) {
    try {
      const value = JSON.parse(raw);
      if (typeof value !== 'string') return { error: `${key} must be a string${NULLABLE.has(field) ? ' or null' : ''}` };
      return { value };
    } catch (error) {
      return { error: `${key} must be a string: ${reason(error)}` };
    }
  }
  return { value: raw };
}

function propose(manifest, key, value, unset) {
  const next = { ...manifest };
  const [section, ...path] = key.split('.');
  if (path.length === 0) {
    if (unset) delete next[section];
    else next[section] = value;
    return { next };
  }
  const current = next[section];
  if (unset && current === undefined) return { next: manifest };
  if (current !== undefined && !isObject(current)) {
    return { error: `${section} must be an object before ${key} can be changed` };
  }
  const declaration = { ...(current ?? {}) };
  let node = declaration;
  for (let i = 0; i < path.length - 1; i += 1) {
    const segment = path[i];
    const child = node[segment];
    if (child === undefined) {
      if (unset) return { next: manifest };
      node[segment] = {};
    } else if (!isObject(child)) {
      return { error: `${section}.${path.slice(0, i + 1).join('.')} must be an object before ${key} can be changed` };
    } else {
      node[segment] = { ...child };
    }
    node = node[segment];
  }
  const leaf = path[path.length - 1];
  if (unset) delete node[leaf];
  else node[leaf] = value;
  next[section] = declaration;
  return { next };
}

function shellQuote(value) {
  const text = String(value);
  return /^[A-Za-z0-9_./:@%+=,-]+$/u.test(text) ? text : `'${text.replaceAll("'", "'\\''")}'`;
}

function commandValue(value) {
  return typeof value === 'string' ? shellQuote(value) : JSON.stringify(value);
}

function applyCommand(sub, key, value) {
  const setting = sub === 'set' ? `${shellQuote(key)} ${commandValue(value)}` : shellQuote(key);
  return `run: ${CLI} conf ${sub} ${setting} --yes`;
}

function legacyManifest(root) {
  return existsSync(join(root, MANIFEST_LEGACY)) && !existsSync(join(root, MANIFEST_FILE)) ? MANIFEST_LEGACY : null;
}

function renderWrite(payload) {
  const lines = [
    `manifest   ${payload.manifest}`,
    `key        ${payload.key}`,
    `value      ${JSON.stringify(payload.value)}`,
  ];
  if (payload.retired !== null) lines.push(`retires    ${payload.retired}`);
  if (payload.addsLocalIgnore) lines.push(`gitignore  .simt/local/`);
  if (!payload.changed) lines.push('unchanged  this setting already has the requested value; nothing to write');
  else lines.push(payload.written ? 'wrote      one setting' : 'would write one setting (preview: no bytes written)');
  if (payload.set !== null) lines.push(`journal    ${payload.set}  (${CLI} undo restores it)`);
  if (payload.remedy !== null) lines.push(`apply      ${payload.remedy}`);
  return lines.join('\n');
}

async function writeConfig(sub, args, flags) {
  const [key, raw] = args;
  let value;
  if (sub === 'set') {
    const parsed = parseValue(key, raw);
    if (parsed.error) return fail(parsed.error, EXIT.USAGE, `run: ${CLI} conf set <key> <value>`);
    value = parsed.value;
  }

  const root = commandRoot(flags);
  const loaded = await loadManifest(root);
  if (loaded.exists && loaded.manifest === null) {
    return fail(`${MANIFEST_FILE}: ${loaded.problems[0] ?? 'unparseable'}`, EXIT.CONFIG, `fix ${MANIFEST_FILE}, then rerun: ${CLI} conf ${sub} ${key}`);
  }
  const unsupported = unsupportedManifest(loaded);
  if (unsupported !== null) return fail(unsupported, EXIT.CONFIG, `use a ${CLI} build that supports this manifest version`);

  const manifest = loaded.manifest ?? {};
  const proposal = propose(manifest, key, value, sub === 'unset');
  if (proposal.error) return fail(proposal.error, EXIT.CONFIG, `set ${key} to a valid value, or unset ${key.split('.')[0]} as a whole`);
  if (sub === 'set' && isGateKey(key)) {
    const problems = gateProblems(proposal.next, key);
    if (problems.length > 0) return fail(problems.join('; '), EXIT.CONFIG, `${key} takes a JSON list of gate names, for example '["lint"]'; nothing was written`);
  }
  if (Object.hasOwn(proposal.next, 'plans') && proposal.next.plans !== undefined) {
    const problems = planConfigProblems(proposal.next.plans);
    if (problems.length > 0) {
      return fail(problems.join('; '), EXIT.CONFIG, 'repair the proposed plans configuration; nothing was written');
    }
    const compiled = await loadFormat(root, { declaration: proposal.next.plans });
    if (compiled.error) return fail(compiled.error, EXIT.CONFIG, compiled.remedy);
  }
  const changed = JSON.stringify(manifest) !== JSON.stringify(proposal.next);
  const resolved = await resolveDecisionDeclaration(root, proposal.next.decisions);
  // An ambiguous repository is no defect of the proposal: refusing on it would refuse the
  // very writes that resolve it, and every unrelated setting until then.
  if (resolved.findings.some((entry) => entry.code === 'decision-config-invalid')) {
    return fail(resolved.problems.join('; '), EXIT.CONFIG, `repair the proposed decision configuration; nothing was written`);
  }

  const mode = writeMode(flags);
  const before = await readBefore(await manifestPath(root));
  const after = changed ? manifestText(proposal.next) : before;
  const retired = changed ? legacyManifest(root) : null;
  const ignoreBefore = changed ? await readBefore(join(root, '.gitignore')) : null;
  const ignoreAfter = changed ? journalIgnoreNext(ignoreBefore ?? '') : null;
  const diffs = [
    { path: MANIFEST_FILE, before: retired === null ? before : null, after },
    ...(retired === null ? [] : [{ path: MANIFEST_LEGACY, before, after: null }]),
    ...(ignoreAfter === null ? [] : [{ path: '.gitignore', before: ignoreBefore, after: ignoreAfter }]),
  ];
  const remedy = changed && !mode.apply ? applyCommand(sub, key, value) : null;
  const payload = {
    ok: true,
    command: `conf ${sub}`,
    root,
    manifest: MANIFEST_FILE,
    key,
    value: sub === 'unset' ? null : value,
    action: changed ? 'write' : 'unchanged',
    changed,
    written: false,
    dryRun: !mode.apply,
    retired,
    addsLocalIgnore: ignoreAfter !== null,
    set: null,
    next: after,
    remedy,
    ...diffField(diffs, flags),
  };

  if (mode.apply && changed) {
    const journal = [];
    if (retired !== null) {
      const bytes = readFileSync(join(root, MANIFEST_LEGACY), 'utf8');
      await journaledWriteFile(root, journal, join(root, MANIFEST_FILE), bytes);
      await journaledRemoveFile(root, journal, join(root, MANIFEST_LEGACY));
    }
    try {
      await writeManifest(root, proposal.next, journal);
    } catch (error) {
      return fail(`${MANIFEST_FILE} could not be written: ${reason(error)}`, EXIT.FAIL, `nothing was recorded: fix the reason, then rerun ${payload.remedy ?? applyCommand(sub, key, value).replace('run: ', '')}`);
    }
    try {
      await ignoreJournal(root, journal);
      payload.set = await commitJournal(root, `conf ${sub}`, journal);
    } catch (error) {
      return fail(`${MANIFEST_FILE} is written, but its journal set is not: ${reason(error)}`, EXIT.FAIL, `the setting stands; ${CLI} undo cannot reverse this write, so inspect ${MANIFEST_FILE} and .gitignore by hand`);
    }
    try {
      await invalidateCheckCache(root);
    } catch (error) {
      return fail(`${MANIFEST_FILE} and its journal are written, but the check cache could not be invalidated: ${reason(error)}`, EXIT.FAIL, `the setting stands and ${CLI} undo can reverse it; remove the stale check cache before reading status`);
    }
    payload.written = true;
  }

  present(payload, () => renderWrite(payload), flags);
  emitDiffs(diffs, flags);
  return EXIT.OK;
}

export async function confSetCommand(args, flags) {
  if (args.length !== 2) return fail('conf set needs a key and a value', EXIT.USAGE, `run: ${CLI} conf set <key> <value> [--yes]`);
  if (!KEYS.has(args[0])) return unknownKey(args[0]);
  return writeConfig('set', args, flags);
}

export async function confUnsetCommand(args, flags) {
  if (args.length !== 1) return fail('conf unset needs one key', EXIT.USAGE, `run: ${CLI} conf unset <key> [--yes]`);
  if (!KEYS.has(args[0])) return unknownKey(args[0]);
  return writeConfig('unset', args, flags);
}
