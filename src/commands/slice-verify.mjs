// Branch sync and acceptance verification commands for slices (`sync`, `verify`).

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { hasPassingTestRun, treeId } from '../ledger/index.mjs';
import { CLI } from '../name.mjs';
import { EXIT, emit, emitJson, fail, isJson, note, writeMode } from '../output/index.mjs';
import { parseSliceSection } from '../plan/brief.mjs';
import { git, gitText } from '../sys/git.mjs';
import {
  passingReceiptsForTree,
  readCombinedLedger,
  resolveTarget,
  worktreeTelemetrySummary,
} from './slice-continuation.mjs';
import { gitDetail, gitStatusZ } from './slice-shared.mjs';
import { ALIASES, GROUP_DEFAULTS, SPEC_PATHS } from './spec.mjs';

const SYNC_STRATEGIES = new Set(['rebase', 'merge']);
const TEST_CMD_RE = /^(?:node\s+--test\b|npm\s+(?:run\s+)?test\b|pytest\b|uv\s+run\b.*\bpytest\b|poetry\s+run\b.*\bpytest\b|\.\/gradlew\s+test\b)/i;
const TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.py|[^/]+_test\.(?:py|go)|[^/]+\.(?:test|spec)\.[a-z0-9]+)$/i;

export async function syncSlice(root, id, flags) {
  const mode = writeMode(flags);
  const strategy = flags.strategy ?? 'rebase';
  if (!SYNC_STRATEGIES.has(strategy)) {
    return fail(
      `--strategy takes rebase or merge; received ${strategy}`,
      EXIT.USAGE,
      `run: ${CLI} slice sync ${id} --strategy rebase`,
    );
  }

  const target = await resolveTarget(root, id, flags, { requireWorktree: true });
  if (target.error) return fail(target.error, target.code, target.remedy);
  const { main, id: sliceId, doc, branch, worktree, worktreeRel } = target;

  const mainBranch = await gitText(main, ['rev-parse', '--abbrev-ref', 'HEAD']).catch(() => 'HEAD');
  const mainHead = await gitText(main, ['rev-parse', 'HEAD']).catch(() => null);
  if (!mainHead) {
    return fail(`main checkout ${main} has no HEAD commit to sync against`, EXIT.FAIL, `create an initial commit first`);
  }
  const targetRef = mainBranch !== 'HEAD' ? mainBranch : mainHead;
  const tel = await worktreeTelemetrySummary(worktree, mainHead);

  if (tel.behind === 0) {
    if (isJson(flags)) {
      emitJson({
        ok: true,
        command: 'slice sync',
        root,
        id: sliceId,
        strategy,
        upToDate: true,
        ahead: tel.ahead,
        behind: 0,
        mainHead,
        worktreeHead: tel.head,
      });
      return EXIT.OK;
    }
    emit([
      `repo     ${root}`,
      `slice    ${sliceId}  ${branch}  (${worktreeRel})`,
      `sync     up to date with ${targetRef} (+${tel.ahead}/-0)`,
    ].join('\n'));
    return EXIT.OK;
  }

  const docOpt = doc ? ` --doc ${JSON.stringify(doc)}` : '';
  const apply = `run: ${CLI} slice sync ${sliceId} --strategy ${strategy}${docOpt} --yes`;
  const isDirty = tel.dirtyCount > 0 || tel.untrackedCount > 0;

  if (!mode.apply) {
    if (isJson(flags)) {
      emitJson({
        ok: true,
        command: 'slice sync',
        root,
        id: sliceId,
        dryRun: true,
        strategy,
        upToDate: false,
        ahead: tel.ahead,
        behind: tel.behind,
        dirty: isDirty,
        dirtyCount: tel.dirtyCount,
        untrackedCount: tel.untrackedCount,
        targetRef,
        mainHead,
        remedy: apply,
      });
      return EXIT.OK;
    }
    emit([
      `repo     ${root}`,
      `slice    ${sliceId}  ${branch}  (${worktreeRel})`,
      `sync     ${tel.behind} commit(s) behind ${targetRef} (+${tel.ahead}/-${tel.behind}) via ${strategy}`,
      ...(isDirty ? [`warn     worktree has ${tel.dirtyCount} dirty, ${tel.untrackedCount} untracked file(s); commit or stash before --yes`] : []),
      `apply    ${apply}`,
    ].join('\n'));
    return EXIT.OK;
  }

  if (isDirty) {
    return fail(
      `worktree ${worktreeRel} has uncommitted changes (${tel.dirtyCount} dirty, ${tel.untrackedCount} untracked); commit or clean before syncing`,
      EXIT.FAIL,
      `commit or clean changes in ${worktreeRel}, then retry: ${CLI} slice sync ${sliceId} --strategy ${strategy} --yes`,
    );
  }

  try {
    if (strategy === 'rebase') {
      await git(worktree, ['rebase', targetRef]);
    } else {
      await git(worktree, ['merge', '--no-edit', targetRef]);
    }
  } catch (error) {
    const conflictOut = await git(worktree, ['diff', '--name-only', '--diff-filter=U'], { allowFailure: true }).catch(() => '');
    const statusConflicts = (await gitStatusZ(worktree))
      .filter((e) => e.x === 'U' || e.y === 'U' || (e.x === 'A' && e.y === 'A') || (e.x === 'D' && e.y === 'D'))
      .map((e) => e.path);
    const conflicts = [...new Set([
      ...String(conflictOut ?? '').split('\n').map((s) => s.trim()).filter(Boolean),
      ...statusConflicts,
    ])];

    await git(worktree, [strategy === 'rebase' ? 'rebase' : 'merge', '--abort'], { allowFailure: true });
    const detail = conflicts.length > 0
      ? `conflicting path(s): ${conflicts.join(', ')}`
      : gitDetail(error);
    return fail(
      `${strategy} conflict syncing ${sliceId} onto ${targetRef} (${detail}); aborted and left worktree clean`,
      EXIT.FAIL,
      `resolve conflicts manually in ${worktreeRel} or try --strategy ${strategy === 'rebase' ? 'merge' : 'rebase'}`,
    );
  }

  const newHead = await gitText(worktree, ['rev-parse', 'HEAD']).catch(() => null);
  const newAhead = Number(await gitText(worktree, ['rev-list', '--count', `${mainHead}..HEAD`]).catch(() => '0'));
  if (isJson(flags)) {
    emitJson({
      ok: true,
      command: 'slice sync',
      root,
      id: sliceId,
      strategy,
      synced: true,
      targetRef,
      mainHead,
      previousHead: tel.head,
      worktreeHead: newHead,
      ahead: newAhead,
      behind: 0,
    });
    return EXIT.OK;
  }
  emit([
    `repo     ${root}`,
    `slice    ${sliceId}  ${branch}  (${worktreeRel})`,
    `synced   ${strategy} onto ${targetRef} (${(tel.head ?? '').slice(0, 7)} -> ${(newHead ?? '').slice(0, 7)}, +${newAhead}/-0)`,
  ].join('\n'));
  return EXIT.OK;
}

function classifyCliInvocation(rawToken) {
  const cleaned = rawToken.trim().replace(/^`|`$/g, '');
  const parts = cleaned.split(/\s+/).filter(Boolean);
  if (parts.length < 2 || parts[0] !== CLI) return null;
  const words = [];
  for (const part of parts.slice(1)) {
    if (part.startsWith('-')) break;
    if (/^[<[\]{}]/.test(part) || part.includes('<') || part.includes('>')) break;
    words.push(part);
    if (words.length === 2) break;
  }
  if (words.length === 0) return null;
  if (words[0] === `${CLI}-dev`) return null;

  if (words.length >= 2) {
    const pair = `${words[0]} ${words[1]}`;
    if (SPEC_PATHS.includes(pair) || ALIASES.has(pair)) {
      return { command: cleaned, resolved: ALIASES.get(pair) ?? pair, dispatchable: true };
    }
    if (GROUP_DEFAULTS.has(words[0])) {
      if (/^[a-z][a-z-]*$/.test(words[1])) {
        return {
          command: cleaned,
          resolved: pair,
          dispatchable: false,
          reason: `unknown ${words[0]} subcommand '${words[1]}' (ADR-194)`,
        };
      }
      const def = `${words[0]} ${GROUP_DEFAULTS.get(words[0])}`;
      return { command: cleaned, resolved: def, dispatchable: true };
    }
    if (SPEC_PATHS.includes(words[0]) || ALIASES.has(words[0])) {
      return { command: cleaned, resolved: ALIASES.get(words[0]) ?? words[0], dispatchable: true };
    }
    return {
      command: cleaned,
      resolved: pair,
      dispatchable: false,
      reason: `'${pair}' is not registered in the CLI spec (ADR-194)`,
    };
  }

  const single = words[0];
  if (SPEC_PATHS.includes(single) || ALIASES.has(single) || GROUP_DEFAULTS.has(single)) {
    return { command: cleaned, resolved: ALIASES.get(single) ?? single, dispatchable: true };
  }
  return {
    command: cleaned,
    resolved: single,
    dispatchable: false,
    reason: `'${single}' is not registered in the CLI spec (ADR-194)`,
  };
}

function ledgerMatchesTest(receipts, target, testFiles = []) {
  const normalizedTarget = target.replace(/\s+/g, ' ').trim();
  const isFullSuite = /\bnpm\s+(?:run\s+)?test\b/.test(normalizedTarget);
  for (const r of receipts) {
    const cmd = String(r.cmd ?? '').replace(/\s+/g, ' ').trim();
    if (!cmd) continue;
    if (cmd === normalizedTarget) return r;
    if (/\bnpm\s+(?:run\s+)?test\b/.test(cmd) && (isFullSuite || testFiles.length > 0)) return r;
  }
  if (testFiles.length > 0) {
    const coveredBy = testFiles.map((f) => receipts.find((r) => String(r.cmd ?? '').includes(f)));
    if (coveredBy.every(Boolean)) return coveredBy[0];
  }
  return null;
}

export async function verifySlice(root, id, flags) {
  const target = await resolveTarget(root, id, flags, { requireWorktree: false });
  if (target.error) return fail(target.error, target.code, target.remedy);

  const { main, id: sliceId, doc, section, worktree, worktreeRel, worktreeExists } = target;
  const targetRoot = worktreeExists ? worktree : main;
  const mainHead = await gitText(main, ['rev-parse', 'HEAD']).catch(() => null);
  const currentTree = await treeId(targetRoot);
  const entries = await readCombinedLedger(main, worktreeExists ? worktree : null);
  const receipts = passingReceiptsForTree(entries, currentTree);

  const changedSet = new Set();
  if (worktreeExists && mainHead) {
    const committedDiff = await git(worktree, ['diff', '--name-only', `${mainHead}..HEAD`], { allowFailure: true }).catch(() => '');
    for (const line of String(committedDiff ?? '').split('\n')) {
      if (line.trim()) changedSet.add(line.trim());
    }
  }
  for (const entry of await gitStatusZ(targetRoot)) {
    if (entry.path) changedSet.add(entry.path);
  }
  const changedFiles = [...changedSet].sort();

  const extracted = parseSliceSection(section);
  const proved = [];
  const unverified = [];
  const seenCli = new Set();
  const seenCmds = new Set();
  const coveredFiles = new Set();

  for (const match of String(section ?? '').matchAll(/`([^`\n]{2,140})`/g)) {
    const token = match[1].trim();
    if (!token.startsWith(`${CLI} `)) continue;
    const checked = classifyCliInvocation(token);
    if (!checked || seenCli.has(checked.resolved)) continue;
    seenCli.add(checked.resolved);
    if (checked.dispatchable) {
      proved.push({ kind: 'cli-command', item: checked.command, resolved: checked.resolved, reason: 'dispatches in CLI spec' });
    } else {
      unverified.push({ kind: 'cli-command', item: checked.command, resolved: checked.resolved, reason: checked.reason });
    }
  }

  for (const cmd of extracted.commands) {
    if (!TEST_CMD_RE.test(cmd) || seenCmds.has(cmd)) continue;
    seenCmds.add(cmd);
    const namedFiles = (cmd.match(/[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+\.[a-z0-9]+/g) ?? [])
      .filter((f) => TEST_FILE_RE.test(f));
    for (const f of namedFiles) coveredFiles.add(f);

    const missingFiles = namedFiles.filter((f) => !existsSync(join(targetRoot, f)));
    if (missingFiles.length > 0) {
      unverified.push({
        kind: 'test-command',
        item: cmd,
        reason: `missing test file(s) on disk: ${missingFiles.join(', ')}`,
      });
      continue;
    }
    const receipt = ledgerMatchesTest(receipts, cmd, namedFiles);
    if (receipt) {
      proved.push({
        kind: 'test-command',
        item: cmd,
        reason: `passing ledger evidence on tree ${currentTree.slice(0, 7)} (${receipt.cmd})`,
      });
    } else {
      unverified.push({
        kind: 'test-command',
        item: cmd,
        reason: `no passing ledger evidence on current tree ${currentTree.slice(0, 7)}`,
      });
    }
  }

  for (const path of extracted.paths) {
    if (!TEST_FILE_RE.test(path) || coveredFiles.has(path)) continue;
    coveredFiles.add(path);
    if (!existsSync(join(targetRoot, path))) {
      unverified.push({ kind: 'test-file', item: path, reason: `test file ${path} is missing on disk` });
      continue;
    }
    const receipt = ledgerMatchesTest(receipts, path, [path]);
    if (receipt) {
      proved.push({
        kind: 'test-file',
        item: path,
        reason: `passing ledger evidence on tree ${currentTree.slice(0, 7)} (${receipt.cmd})`,
      });
    } else {
      unverified.push({
        kind: 'test-file',
        item: path,
        reason: `missing passing test run for ${path} on tree ${currentTree.slice(0, 7)}`,
      });
    }
  }

  if (changedFiles.length > 0 && seenCmds.size === 0 && coveredFiles.size === 0) {
    if (hasPassingTestRun(entries, currentTree)) {
      proved.push({ kind: 'test-evidence', item: `tree ${currentTree.slice(0, 7)}`, reason: 'passing test evidence in ledger' });
    } else {
      unverified.push({
        kind: 'test-evidence',
        item: `tree ${currentTree.slice(0, 7)}`,
        reason: `worktree has ${changedFiles.length} changed file(s) and no passing test evidence on current tree`,
      });
    }
  }

  const verified = unverified.length === 0;
  const payload = {
    ok: verified,
    command: 'slice verify',
    root,
    id: sliceId,
    doc,
    worktree: worktreeExists ? worktreeRel : null,
    tree: currentTree,
    verified,
    proved,
    unverified,
    changedFiles,
    ledgerReceipts: receipts.length,
  };

  if (isJson(flags)) {
    emitJson(payload);
    return verified ? EXIT.OK : EXIT.FAIL;
  }

  if (!verified && receipts.length === 0 && seenCmds.size > 0) {
    note(`note     run tests via \`${CLI} gate\` or \`${CLI} tests --run\` to record ledger evidence on ${currentTree.slice(0, 7)}`);
  }

  const lines = [
    `repo     ${root}`,
    `slice    ${sliceId}  ${doc ?? 'prompt'}  tree=${currentTree.slice(0, 7)}  (${changedFiles.length} changed file(s))`,
    `verify   ${verified ? 'VERIFIED' : 'UNVERIFIED'}  (${proved.length} proved, ${unverified.length} unverified)`,
    ...proved.map((p) => `  + [${p.kind}] ${p.item} — ${p.reason}`),
    ...unverified.map((u) => `  ! [${u.kind}] ${u.item} — ${u.reason}`),
  ];
  emit(lines.join('\n'));
  return verified ? EXIT.OK : EXIT.FAIL;
}
