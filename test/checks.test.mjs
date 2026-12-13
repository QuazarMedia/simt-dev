// A marked line becomes a checker, and the projection keeps the name (R19, ADR-088).
//
// The accept is the file-length rule: the prose leaves, the checker runs, and a
// file past the ceiling fails. Compliance of the probes is not measured here.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cmd, git } from './fixture.mjs';
import { EXPLAIN_CODES } from '../src/explain.mjs';
import {
  CHECKER_NON_BLOCKING, CHECKERS, checkDefect, checkNonBlocking, checkStatuses, foldChecks, runDeclaredChecks,
} from '../src/kernel/checks.mjs';
import { desiredRegion, loadRules } from '../src/projection/rules.mjs';
import { buildManifest } from '../src/projection/manifest.mjs';
import { packageVersion } from '../src/package-version.mjs';
import { checkCommand } from '../src/commands/sync.mjs';

async function repo() {
  const root = await mkdtemp(join(tmpdir(), 'simt-checks-'));
  await git(['init', '-q', root]);
  await writeFile(join(root, 'pyproject.toml'), '[project]\nname = "x"\n');
  await mkdir(join(root, '.simt', 'profiles'), { recursive: true });
  await writeFile(
    join(root, '.simt', 'profiles', 'house.md'),
    [
      '---',
      'simt-id: house-checks',
      'simt-title: House checks',
      'simt-applies: [python]',
      'simt-priority: hard',
      '---',
      '',
      '# House checks',
      '',
      '- Keep the licence. <!-- simt-check: required-file LICENSE -->',
      '- Do not edit the vendored tree. <!-- simt-check: forbidden-path-edit vendor -->',
      '- No TODO left in the change. <!-- simt-check: forbid-regex \\bTODO\\b -->',
      '- Imports point one way. <!-- simt-check: import-direction -->',
      '',
    ].join('\n'),
  );
  const manifest = buildManifest({ root, stack: ['python'], sha: 'abc', version: packageVersion() });
  await writeFile(join(root, 'simt.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'initial']);
  return root;
}

test('the file-length line leaves the projection and the neighbours stay', async () => {
  const sample = [
    '- No type-system escapes.',
    '- A file past the trigger needs a reason; one past the ceiling is split.',
    '  Generated files are exempt. <!-- simt-check: max-file-lines -->',
    '- Never weaken a control.',
  ].join('\n');
  const folded = foldChecks(sample);
  const enforced = '- Enforced: by `simt check`: a file longer than `limits.fileLines.warn` lines warns and one longer than `limits.fileLines.error` fails (both are set in `simt.json`)';
  assert.equal(
    folded.body,
    ['- No type-system escapes.', enforced, '- Never weaken a control.'].join('\n'),
  );

  const rules = await loadRules();
  const core = rules.find((r) => r.id === 'core');
  assert.equal(core.error, null);
  const shipped = foldChecks(core.body);
  assert.ok(shipped.changed);
  assert.ok(shipped.body.includes(enforced));
  assert.doesNotMatch(shipped.body, /needs a stated reason to stay/);
  assert.ok(Buffer.byteLength(shipped.body) < Buffer.byteLength(core.body));

  const root = await repo();
  const region = await desiredRegion(root, {});
  assert.ok(region.body.includes(enforced));
  assert.doesNotMatch(region.body, /needs a stated reason to stay/);
  assert.match(region.notes.join('\n'), /enforced: \d+ line/);
});

// ADR-319: the projected line is the same bytes in every repository, so it cannot carry a
// number that is only the default in some of them.
test('the projected file-length line states no line count', async () => {
  const line = foldChecks('- x <!-- simt-check: max-file-lines -->').body;
  assert.doesNotMatch(line, /\d/);
  const root = await repo();
  const region = await desiredRegion(root, {});
  const enforced = region.body.split('\n').find((l) => l.includes('limits.fileLines.warn'));
  assert.ok(enforced, 'the region names the warn tier');
  assert.doesNotMatch(enforced, /\d/);
});

test('a checker that is not built keeps its instruction', () => {
  const body = '- Imports point one way. <!-- simt-check: import-direction -->\n';
  const folded = foldChecks(body);
  assert.match(folded.body, /Imports point one way/);
  assert.doesNotMatch(folded.body, /Enforced:/);
  assert.doesNotMatch(folded.body, /simt-check/);
});

test('a marker this tool cannot run is a broken rule', () => {
  assert.match(checkDefect('- x <!-- simt-check: invent -->'), /not a checker/);
  assert.match(checkDefect('- x <!-- simt-check: forbid-regex ( -->'), /not a regular expression/);
  assert.equal(checkDefect('- x\n'), null);
});

test('the ceiling fails, the trigger warns, and a named generator is exempt', async () => {
  const root = await repo();
  const rules = await loadRules(root);
  const selected = rules.filter((r) => r.error === null && (r.id === 'core' || r.id === 'house-checks'));

  const warn = `${'x\n'.repeat(401)}`;
  await writeFile(join(root, 'long.js'), warn);
  await git(['-C', root, 'add', 'long.js']);
  const warned = await runDeclaredChecks(root, selected, { limits: { fileLines: { warn: 400, error: 1000 } } });
  assert.ok(warned.some((f) => f.status === 'file-lines-warn' && f.file === 'long.js'));
  assert.ok(!warned.some((f) => f.status === 'file-lines' && f.file === 'long.js'));

  await writeFile(join(root, 'long.js'), `${'x\n'.repeat(1001)}`);
  await git(['-C', root, 'add', 'long.js']);
  const failed = await runDeclaredChecks(root, selected, { limits: { fileLines: { warn: 400, error: 1000 } } });
  assert.ok(failed.some((f) => f.status === 'file-lines' && f.file === 'long.js'));

  await mkdir(join(root, 'gen'), { recursive: true });
  await writeFile(join(root, 'gen', 'out.js'), `${'x\n'.repeat(1001)}`);
  await git(['-C', root, 'add', 'gen/out.js']);
  const exempt = await runDeclaredChecks(root, selected, {
    limits: { fileLines: { warn: 400, error: 1000, exclude: ['gen'] } },
  });
  assert.ok(!exempt.some((f) => f.file === 'gen/out.js'));
  assert.ok(exempt.some((f) => f.file === 'long.js' && f.status === 'file-lines'));

  await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(join(root, 'node_modules', 'pkg', 'long.js'), `${'x\n'.repeat(1001)}`);
  await git(['-C', root, 'add', 'node_modules/pkg/long.js']);
  const vendored = await runDeclaredChecks(root, selected, { limits: { fileLines: { warn: 400, error: 1000 } } });
  assert.ok(!vendored.some((f) => f.file.startsWith('node_modules/')));

  await writeFile(join(root, 'region.md'), `<!-- simt:generated -->\n${'x\n'.repeat(1001)}`);
  await git(['-C', root, 'add', 'region.md']);
  const marked = await runDeclaredChecks(root, selected, { limits: { fileLines: { warn: 400, error: 1000 } } });
  assert.ok(!marked.some((f) => f.file === 'region.md'));
});

test('excludeTextFiles skips text files by extension', async () => {
  const root = await repo();
  const rules = (await loadRules(root)).filter((r) => r.error === null && (r.id === 'core' || r.id === 'house-checks'));
  const big = `${'x\n'.repeat(1001)}`;

  // Text files that would exceed the ceiling.
  await writeFile(join(root, 'README.md'), big);
  await writeFile(join(root, 'notes.txt'), big);
  await mkdir(join(root, 'docs'), { recursive: true });
  await writeFile(join(root, 'docs', 'guide.rst'), big);
  await mkdir(join(root, 'src'), { recursive: true });
  await writeFile(join(root, 'src', 'app.js'), big);
  for (const f of ['README.md', 'notes.txt', 'docs/guide.rst', 'src/app.js']) {
    await git(['-C', root, 'add', f]);
  }

  // Without excludeTextFiles: all four are flagged.
  const all = await runDeclaredChecks(root, rules, { limits: { fileLines: { warn: 400, error: 1000 } } });
  for (const f of ['README.md', 'notes.txt', 'docs/guide.rst', 'src/app.js']) {
    assert.ok(all.some((x) => x.file === f && x.status === 'file-lines'), `${f} should be flagged`);
  }

  // With excludeTextFiles: text files are skipped, the JS file is still flagged.
  const skipped = await runDeclaredChecks(root, rules, { limits: { fileLines: { warn: 400, error: 1000, excludeTextFiles: true } } });
  assert.ok(!skipped.some((f) => f.file === 'README.md'), '.md is excluded');
  assert.ok(!skipped.some((f) => f.file === 'notes.txt'), '.txt is excluded');
  assert.ok(!skipped.some((f) => f.file === 'docs/guide.rst'), '.rst under docs/ is excluded by its extension');
  assert.ok(skipped.some((f) => f.file === 'src/app.js' && f.status === 'file-lines'), '.js is still checked');
});

test('excludeTextFiles is false by default when not set', async () => {
  const root = await repo();
  const rules = (await loadRules(root)).filter((r) => r.error === null && (r.id === 'core' || r.id === 'house-checks'));
  await writeFile(join(root, 'README.md'), `${'x\n'.repeat(1001)}`);
  await git(['-C', root, 'add', 'README.md']);
  const findings = await runDeclaredChecks(root, rules, { limits: { fileLines: { warn: 400, error: 1000 } } });
  assert.ok(findings.some((f) => f.file === 'README.md' && f.status === 'file-lines'), 'text file is checked when excludeTextFiles is absent');
});

test('the diff checkers see a change and not the tree it started from', async () => {
  const root = await repo();
  const rules = (await loadRules(root)).filter((r) => r.id === 'house-checks');
  const manifest = { limits: { fileLines: { warn: 400, error: 1000 } } };

  const before = await runDeclaredChecks(root, rules, manifest);
  assert.ok(before.some((f) => f.status === 'required-file'));
  assert.ok(before.some((f) => f.status === 'check-unbuilt'));
  assert.ok(!before.some((f) => f.status === 'forbid-regex'));

  await writeFile(join(root, 'LICENSE'), 'mit\n');
  await writeFile(join(root, 'src.js'), 'const pending = "TODO";\n');
  await mkdir(join(root, 'vendor'), { recursive: true });
  await writeFile(join(root, 'vendor', 'lib.js'), 'x\n');
  const after = await runDeclaredChecks(root, rules, manifest);
  assert.ok(!after.some((f) => f.status === 'required-file'));
  assert.ok(after.some((f) => f.status === 'forbid-regex' && f.file === 'src.js'));
  assert.ok(after.some((f) => f.status === 'forbidden-path' && f.file === 'vendor/lib.js'));
});

test('check reports the ceiling', async () => {
  const root = await repo();
  await writeFile(join(root, 'huge.js'), `${'x\n'.repeat(1001)}`);
  await git(['-C', root, 'add', 'huge.js']);
  let out = '';
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...rest) => {
    out += chunk;
    return write(chunk, ...rest);
  };
  try {
    const code = await checkCommand([], { root });
    assert.equal(code, 1);
    assert.match(out, /FILE-LINES\s+huge\.js/);
  } finally {
    process.stdout.write = write;
  }
});

// Review 0007 CL01: a git failure is a finding, never an empty answer. A checker that
// cannot read the tree has not passed it.
const selectedRules = async (root) => (await loadRules(root))
  .filter((r) => r.error === null && (r.id === 'core' || r.id === 'house-checks'));
const lengthPolicy = { limits: { fileLines: { warn: 400, error: 1000 } } };

async function withEnv(patch, run) {
  const saved = Object.fromEntries(Object.keys(patch).map((key) => [key, process.env[key]]));
  Object.assign(process.env, patch);
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('git missing from PATH is a blocking finding, not a pass', async () => {
  const root = await repo();
  const rules = await selectedRules(root);
  await mkdir(join(root, 'vendor'), { recursive: true });
  await writeFile(join(root, 'vendor', 'lib.js'), 'x\n');
  const baseline = await runDeclaredChecks(root, rules, lengthPolicy);
  assert.ok(baseline.some((f) => f.status === 'forbidden-path'), 'with git the vendor edit is found');

  const findings = await withEnv({ PATH: join(root, 'no-such-bin') }, () => runDeclaredChecks(root, rules, lengthPolicy));
  const blocked = findings.filter((f) => f.status === 'git-unreadable');
  assert.equal(blocked.length, 1, JSON.stringify(findings));
  assert.match(blocked[0].detail, /git is not installed or not on PATH/);
  assert.match(blocked[0].detail, /max-file-lines/);
  assert.match(blocked[0].detail, /forbidden-path-edit/);
  assert.match(blocked[0].remedy, cmd('install git'));
  assert.match(blocked[0].remedy, cmd('{cli} check'));
});

test('a corrupt index is a blocking finding that names git’s error and the repair', async () => {
  const root = await repo();
  const rules = await selectedRules(root);
  await writeFile(join(root, '.git', 'index'), Buffer.alloc(100, 0xe5));

  const plain = await runDeclaredChecks(root, rules, lengthPolicy);
  const blocked = plain.filter((f) => f.status === 'git-unreadable');
  assert.equal(blocked.length, 1, JSON.stringify(plain));
  assert.match(blocked[0].detail, /index file corrupt/);
  assert.match(blocked[0].remedy, /git reset/);
  assert.match(blocked[0].remedy, /git rev-parse --git-path index/);
  assert.ok(!plain.some((f) => f.status === 'file-lines'), 'no checker answers from an unreadable tree');

  // The graph path used to throw out of `check` for the same index; one rule serves both.
  const graph = { limits: { ...lengthPolicy.limits, graph: { cycles: true } } };
  const withGraph = await runDeclaredChecks(root, rules, graph);
  const graphBlocked = withGraph.filter((f) => f.status === 'git-unreadable');
  assert.equal(graphBlocked.length, 1, JSON.stringify(withGraph));
  assert.match(graphBlocked[0].detail, /index file corrupt/);
  assert.equal(graphBlocked[0].remedy, blocked[0].remedy);
  assert.equal(graphBlocked[0].file, blocked[0].file);
});

test('outside a repository the git-backed checkers say they did not run', async () => {
  const root = await mkdtemp(join(tmpdir(), 'simt-checks-nogit-'));
  await writeFile(join(root, 'pyproject.toml'), '[project]\nname = "x"\n');
  await mkdir(join(root, '.simt', 'profiles'), { recursive: true });
  await writeFile(join(root, '.simt', 'profiles', 'house.md'), [
    '---', 'simt-id: house-checks', 'simt-title: House checks', 'simt-applies: [python]', 'simt-priority: hard', '---', '',
    '- Keep the licence. <!-- simt-check: required-file LICENSE -->',
    '- No TODO left. <!-- simt-check: forbid-regex \\bTODO\\b -->', '',
  ].join('\n'));
  const rules = await selectedRules(root);
  await withEnv({ GIT_CEILING_DIRECTORIES: tmpdir() }, async () => {
    const findings = await runDeclaredChecks(root, rules, lengthPolicy);
    const skipped = findings.filter((f) => f.status === 'check-unbuilt');
    assert.equal(skipped.length, 1, JSON.stringify(findings));
    assert.match(skipped[0].detail, /not a git repository/);
    assert.match(skipped[0].detail, /max-file-lines, forbid-regex/);
    assert.doesNotMatch(skipped[0].detail, /required-file/, 'a checker that needs no git did run');
    assert.match(skipped[0].remedy, cmd('{cli} check'));
    assert.ok(!findings.some((f) => f.status === 'git-unreadable'));
    assert.ok(findings.some((f) => f.status === 'required-file'), 'the checkers that need no tree still ran');
  });
});

test('a repository with no commits still counts its staged files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'simt-checks-nocommit-'));
  await git(['init', '-q', root]);
  await writeFile(join(root, 'long.js'), 'x\n'.repeat(1001));
  await git(['-C', root, 'add', 'long.js']);
  const findings = await runDeclaredChecks(root, [{ id: 'length', source: 'house.md', body: '- File length. <!-- simt-check: max-file-lines -->' }], lengthPolicy);
  assert.ok(findings.some((f) => f.status === 'file-lines' && f.file === 'long.js'));
  assert.ok(!findings.some((f) => f.status === 'git-unreadable' || f.status === 'check-unbuilt'));
});

// Review 0007 CL03: a marker is read to its closing `-->`, keeps its argument byte for
// byte, and means something only on a list item.
test('a marker argument may contain > and is enforced, not copied into the projection', async () => {
  const body = '- Keep the type honest. <!-- simt-check: forbid-regex Array<any> -->\n';
  assert.equal(checkDefect(body), null);
  const folded = foldChecks(body);
  assert.equal(folded.enforced.length, 1);
  assert.doesNotMatch(folded.body, /simt-check/);
  assert.match(folded.body, /Enforced: added lines matching `Array<any>` are rejected/);

  const root = await repo();
  await writeFile(join(root, 'a.ts'), 'const a: Array<any> = [];\n');
  const findings = await runDeclaredChecks(root, [{ id: 'types', source: 'house.md', body }], null);
  assert.ok(findings.some((f) => f.status === 'forbid-regex' && f.file === 'a.ts'), JSON.stringify(findings));
});

test('a marker argument keeps its whitespace', async () => {
  const root = await repo();
  const rules = [{ id: 'spaces', source: 'house.md', body: '- Two spaces. <!-- simt-check: forbid-regex a  b -->\n' }];
  await writeFile(join(root, 'one.txt'), 'x a b y\n');
  assert.deepEqual(await runDeclaredChecks(root, rules, null), []);
  await writeFile(join(root, 'two.txt'), 'x a  b y\n');
  const findings = await runDeclaredChecks(root, rules, null);
  assert.deepEqual(findings.map((f) => f.file), ['two.txt']);
  assert.match(foldChecks(rules[0].body).body, /`a {2}b`/);
});

test('a marker outside a list item is a defect that names it', () => {
  const table = '| Rule | Check |\n| --- | --- |\n| x | y <!-- simt-check: max-file-lines --> |\n';
  assert.match(checkDefect(table), /outside a list item/);
  assert.match(checkDefect('## A heading <!-- simt-check: required-file LICENSE -->\n'), /outside a list item/);
  assert.match(checkDefect('A paragraph. <!-- simt-check: required-file LICENSE -->\n'), /outside a list item/);
  // A defective rule is left exactly as written; the table is not replaced by one line.
  assert.equal(foldChecks(table).body, table);
  assert.equal(checkDefect('1. A numbered item. <!-- simt-check: required-file LICENSE -->\n'), null);
  assert.equal(checkDefect('  - A nested item. <!-- simt-check: required-file LICENSE -->\n'), null);
});

test('marker text that is not a complete marker is a defect', () => {
  assert.match(checkDefect('- x <!-- simt-check: required-file LICENSE\n'), /not a complete marker/);
  assert.match(checkDefect('- x simt-check: required-file LICENSE\n'), /not a complete marker/);
  assert.match(checkDefect('- x <!-- simt-check : required-file LICENSE -->\n'), /not a complete marker/);
  assert.match(checkDefect('- x <!-- simt-check: required-file A --> and <!-- simt-check: required-file B -->\n'), /more than one/);
  assert.equal(checkDefect('- Name the `simt-check` comment in backticks.\n'), null);
});

test('a code fence is as long as the line that opened it', async () => {
  const body = [
    '- A real item.',
    '',
    '````md',
    '```',
    '- A sample. <!-- simt-check: required-file SAMPLE -->',
    '```',
    '- Still a sample. <!-- simt-check: required-file ALSO-SAMPLE -->',
    '````',
    '',
  ].join('\n');
  assert.equal(checkDefect(body), null);
  const folded = foldChecks(body);
  assert.equal(folded.changed, false);
  const root = await repo();
  const findings = await runDeclaredChecks(root, [{ id: 'sample', source: 'house.md', body }], null);
  assert.deepEqual(findings, []);
});

test('an unclosed code fence is a defect, and a tilde fence is not closed by backticks', () => {
  assert.match(checkDefect('```js\nstuff\n- x <!-- simt-check: required-file Y -->\n'), /never closed/);
  assert.match(checkDefect('~~~\n```\n- x\n'), /never closed/);
  assert.equal(checkDefect('~~~\n```\n~~~\n- x <!-- simt-check: required-file Y -->\n'), null);
});

test('a rule that carries an inert marker fails the gate as a rule defect', async () => {
  const root = await repo();
  await writeFile(join(root, '.simt', 'profiles', 'broken.md'), [
    '---', 'simt-id: broken-marker', 'simt-title: Broken marker', 'simt-applies: [python]', 'simt-priority: hard', '---', '',
    '- Typos happen. <!-- simt-check: forbid-regex Array<any> -- >', '',
  ].join('\n'));
  const rule = (await loadRules(root)).find((r) => r.id === 'broken-marker');
  assert.match(rule.error, /not a complete marker/);
});

// Review 0007 CL04: a path argument is a path. `vendor/` and `./vendor` mean `vendor`,
// and a pattern is refused instead of matching nothing.
test('forbidden-path-edit and required-file take a path, written any of the usual ways', async () => {
  for (const spelling of ['vendor', 'vendor/', './vendor', './vendor/']) {
    const root = await repo();
    await mkdir(join(root, 'vendor'), { recursive: true });
    await writeFile(join(root, 'vendor', 'v.txt'), 'a\n');
    await git(['-C', root, 'add', 'vendor/v.txt']);
    await git(['-C', root, 'commit', '-qm', 'vendor']);
    await writeFile(join(root, 'vendor', 'v.txt'), 'b\n');
    const rules = [{ id: 'paths', source: 'house.md', body: `- Hands off. <!-- simt-check: forbidden-path-edit ${spelling} -->\n` }];
    const findings = await runDeclaredChecks(root, rules, null);
    assert.deepEqual(findings.map((f) => `${f.status}:${f.file}`), ['forbidden-path:vendor/v.txt'], spelling);
  }
  const root = await repo();
  await writeFile(join(root, 'LICENSE'), 'mit\n');
  const required = [{ id: 'paths', source: 'house.md', body: '- Keep it. <!-- simt-check: required-file ./LICENSE -->\n' }];
  assert.deepEqual(await runDeclaredChecks(root, required, null), []);
  assert.match(foldChecks(required[0].body).body, /`LICENSE` must exist/);
});

test('a glob in a path argument is a defect that names the checker', () => {
  for (const arg of ['vendor/**', 'vendor/*.js', 'src/{a,b}', 'docs/?.md']) {
    assert.match(checkDefect(`- x <!-- simt-check: forbidden-path-edit ${arg} -->\n`), /forbidden-path-edit takes a path, not a pattern/, arg);
  }
  assert.match(checkDefect('- x <!-- simt-check: required-file LICENSE* -->\n'), /required-file takes a path, not a pattern/);
  // Brackets are ordinary characters in a file name: `[id].tsx` is a Next.js route.
  assert.equal(checkDefect('- x <!-- simt-check: forbidden-path-edit app/[id]/page.tsx -->\n'), null);
});

test('a path argument that names the repository itself is a defect', () => {
  for (const arg of ['.', './', '/', '../x', '/etc']) {
    assert.match(checkDefect(`- x <!-- simt-check: forbidden-path-edit ${arg} -->\n`), /path inside the repository/, arg);
  }
});

// Review 0007 CL05: the line counter counts every tracked file its own exemptions do not
// name; the secret scan's deny list does not decide what is long.
const lengthRule = [{ id: 'length', source: 'house.md', body: '- File length. <!-- simt-check: max-file-lines -->' }];
const policy = { limits: { fileLines: { warn: 400, error: 1000 } } };
const longText = 'x\n'.repeat(1500);

async function bare(files) {
  const root = await mkdtemp(join(tmpdir(), 'simt-lines-'));
  await git(['init', '-q', root]);
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(root, path, '..'), { recursive: true });
    await writeFile(join(root, path), body);
  }
  await git(['-C', root, 'add', '-A']);
  await git(['-C', root, 'commit', '-qm', 'base', '--allow-empty']);
  return root;
}

test('a tracked file under .simt counts like any other', async () => {
  const root = await bare({
    '.simt/docs/plans/0001-big.md': longText,
    'docs-big.md': longText,
    'node_modules/dep/index.js': longText,
  });
  const findings = await runDeclaredChecks(root, lengthRule, policy);
  assert.deepEqual(findings.filter((f) => f.status === 'file-lines').map((f) => f.file).sort(), ['.simt/docs/plans/0001-big.md', 'docs-big.md']);
});

test('a comment that mentions the generated marker does not exempt the file', async () => {
  const region = ['<!-- simt:begin -->', '<!-- simt:generated -->', '<!-- simt:sha=abcdef0 -->', ...Array(1100).fill('line'), '<!-- simt:end -->', ''].join('\n');
  const root = await bare({
    'mention.py': `# keeps the simt:generated marker out of this file\n${'x = 1\n'.repeat(1100)}`,
    'generated.md': region,
    'fenced.md': `\`\`\`\n<!-- simt:begin -->\n<!-- simt:generated -->\n<!-- simt:end -->\n\`\`\`\n${'prose\n'.repeat(1100)}`,
  });
  const findings = await runDeclaredChecks(root, lengthRule, policy);
  assert.deepEqual(findings.filter((f) => f.status === 'file-lines').map((f) => f.file).sort(), ['fenced.md', 'mention.py']);
});

test('check --root below the repository root agrees with a standalone copy', async () => {
  const files = { 'src/app.js': 'x\n', 'tracked-long.js': longText, 'docs/readme.md': 'ok\n' };
  const nested = await bare(Object.fromEntries(Object.entries(files).map(([path, body]) => [`pkg/${path}`, body])));
  await writeFile(join(nested, 'pkg', 'untracked-long.js'), longText);
  await writeFile(join(nested, 'pkg', 'src', 'app.js'), longText);
  await writeFile(join(nested, 'outside.js'), longText);
  const standalone = await bare(files);
  await writeFile(join(standalone, 'untracked-long.js'), longText);
  await writeFile(join(standalone, 'src', 'app.js'), longText);
  const summary = (findings) => findings.filter((f) => f.status === 'file-lines').map((f) => f.file).sort();
  const inner = summary(await runDeclaredChecks(join(nested, 'pkg'), lengthRule, policy));
  assert.deepEqual(inner, ['src/app.js', 'tracked-long.js', 'untracked-long.js']);
  assert.deepEqual(summary(await runDeclaredChecks(standalone, lengthRule, policy)), inner);
});

test('excludeTextFiles is decided by the extension, so code under docs is counted', async () => {
  const root = await bare({ 'docs/example.py': longText, 'docs/guide.md': longText, 'notes.txt': longText, 'doc/tool.js': longText });
  const findings = await runDeclaredChecks(root, lengthRule, { limits: { fileLines: { warn: 400, error: 1000, excludeTextFiles: true } } });
  assert.deepEqual(findings.filter((f) => f.status === 'file-lines').map((f) => f.file).sort(), ['doc/tool.js', 'docs/example.py']);
});

// Review 0007 CL06: one policy for the check, the hook and the schema.
test('a partial limits.fileLines block is read with the default for the tier it does not name', async () => {
  const root = await bare({ 'gen/out.js': longText, 'src/mid.js': 'x\n'.repeat(900), 'src/big.js': longText });
  const findings = await runDeclaredChecks(root, lengthRule, { limits: { fileLines: { exclude: ['gen'] } } });
  assert.deepEqual(findings.map((f) => `${f.status}:${f.file}`).sort(), ['file-lines-warn:src/mid.js', 'file-lines:src/big.js']);
});

test('an exclude entry is a path, however it is written, and an entry that matches nothing is named', async () => {
  const root = await bare({ 'gen/out.js': longText, 'vendor/v.js': longText, 'one.json': longText, 'src/a.js': 'x\n' });
  const exclude = ['./gen/', 'vendor', 'one.json', 'gen/**', '/lib', 'missing/'];
  const findings = await runDeclaredChecks(root, lengthRule, { limits: { fileLines: { exclude } } });
  assert.deepEqual(findings.filter((f) => f.status === 'file-lines'), []);
  const advisory = findings.filter((f) => f.status === 'file-lines-warn' && f.file === 'simt.json');
  assert.deepEqual(advisory.map((f) => f.detail.match(/"([^"]+)"/)[1]).sort(), ['/lib', 'gen/**', 'missing/']);
  assert.match(advisory[0].remedy, /limits\.fileLines\.exclude/);
  // A changed-files run sees only part of the tree, so it cannot say that nothing matches.
  const scoped = await runDeclaredChecks(root, lengthRule, { limits: { fileLines: { exclude } } }, { changed: true });
  assert.deepEqual(scoped.filter((f) => f.file === 'simt.json'), []);
});

test('an unused exclude entry is advisory and never fails the gate by itself', async () => {
  const root = await bare({ 'src/a.js': 'x\n' });
  const findings = await runDeclaredChecks(root, lengthRule, { limits: { fileLines: { exclude: ['nowhere'] } } });
  assert.deepEqual(findings.map((f) => f.status), ['file-lines-warn']);
});

// Review 0007 CL07: a remedy names what to do, and explain says the same.
test('the remedies of the checks that need a direction or a path agree with explain', async () => {
  const root = await repo();
  await mkdir(join(root, 'vendor'), { recursive: true });
  await writeFile(join(root, 'vendor', 'v.txt'), 'a\n');
  await git(['-C', root, 'add', 'vendor/v.txt']);
  await git(['-C', root, 'commit', '-qm', 'vendor']);
  await writeFile(join(root, 'vendor', 'v.txt'), 'b\n');
  const rules = [
    { id: 'paths', source: 'house.md', body: '- Hands off. <!-- simt-check: forbidden-path-edit vendor -->\n- Layers. <!-- simt-check: import-direction -->\n' },
  ];
  const rows = await runDeclaredChecks(root, rules, null);
  const unbuilt = rows.find((row) => row.status === 'check-unbuilt');
  assert.match(unbuilt.remedy, /architecture\.layers or architecture\.forbid in simt\.json/);
  assert.ok(EXPLAIN_CODES['check-unbuilt'].fix.includes('architecture.layers or architecture.forbid'));
  const hit = rows.find((row) => row.status === 'forbidden-path');
  assert.match(hit.remedy, /^revert the change to vendor\/v\.txt, move the work to a path the rule allows, or amend the rule that forbids vendor$/);
  assert.match(EXPLAIN_CODES['forbidden-path'].fix, /Revert the touch, move the work to an allowed path, or amend the rule/);
  for (const row of rows) assert.doesNotMatch(row.remedy ?? '', /leave the instruction|edit the source the rule names/);
});

// Review 0007 CL21: a checker is one registry row, and the parser, the projected sentence, the
// runner and the blocking classification all read it.
test('a checker is one registry row: parsed, summarised, run and classified from it', async () => {
  const diffs = [];
  const registry = {
    ...CHECKERS,
    'no-wip-file': {
      arg: 'path',
      summary: (arg) => `\`${arg}\` is never committed`,
      needs: 'diff',
      run: (check, { data }) => {
        diffs.push(data);
        return data.files.filter(({ path }) => path === check.arg)
          .map(({ path }) => ({ file: path, status: 'wip-file', detail: 'a work-in-progress file', remedy: 'delete it' }));
      },
      statuses: { 'wip-file': 'advisory' },
    },
  };
  const line = (arg) => `- No WIP file. <!-- simt-check: no-wip-file ${arg} -->`;

  assert.equal(checkDefect(line('./WIP.md'), registry), null);
  assert.match(checkDefect(line('./WIP.md')), /names "no-wip-file", which is not a checker/, 'the shipped table is untouched');
  assert.match(checkDefect(line('src/*'), registry), /no-wip-file takes a path, not a pattern/);
  assert.match(checkDefect(line(''), registry), /no-wip-file needs its argument/);
  assert.match(checkDefect(line('../x'), registry), /no-wip-file needs a path inside the repository/);
  assert.match(checkDefect('- x <!-- simt-check: nope -->', registry), /the checkers are .*no-wip-file/);

  assert.equal(foldChecks(line('./WIP.md'), registry).body, '- Enforced: `WIP.md` is never committed');
  assert.match(foldChecks(line('./WIP.md')).body, /no-wip-file/, 'without the row the line is left as written');

  const root = await bare({ 'a.txt': 'a\n' });
  await writeFile(join(root, 'WIP.md'), 'draft\n');
  await writeFile(join(root, 'NOTES.md'), 'draft\n');
  const rules = [{ id: 'wip', source: 'house.md', body: `${line('WIP.md')}\n${line('NOTES.md')}\n${line('ABSENT.md')}\n` }];
  const rows = await runDeclaredChecks(root, rules, null, { registry });
  assert.deepEqual(rows.map(({ file, status }) => [file, status]), [['WIP.md', 'wip-file'], ['NOTES.md', 'wip-file']]);
  assert.equal(diffs.length, 3, 'one call per declared argument');
  assert.ok(diffs.every((diff) => diff === diffs[0]), 'the diff is read once for every call');

  assert.equal(checkNonBlocking(registry).has('wip-file'), true);
  assert.equal(checkNonBlocking().has('wip-file'), false);
  assert.deepEqual(await runDeclaredChecks(root, rules, null), [], 'the shipped runner does not know the row');
});

test('a graph row reads the graph once and a manifest switches it on', async () => {
  const graphs = [];
  const row = (name) => ({
    marker: false,
    needs: 'graph',
    enabled: (manifest) => manifest?.[name] === true,
    run: (check, { data }) => {
      graphs.push(data);
      return [{ file: check.source, status: name, detail: `${data.files.size} files`, remedy: 'none' }];
    },
    statuses: { [name]: 'blocking' },
  });
  const registry = {
    ...CHECKERS,
    'first-policy': row('first-policy'),
    'second-policy': row('second-policy'),
    'plain-policy': {
      marker: false,
      needs: 'none',
      enabled: (manifest) => manifest?.['plain-policy'] === true,
      run: (check) => [{ file: check.source, status: 'plain-policy', detail: 'ran', remedy: 'none' }],
      statuses: { 'plain-policy': 'advisory' },
    },
  };
  const root = await bare({ 'a.mjs': 'import "./b.mjs";\n', 'b.mjs': 'export const b = 1;\n' });
  assert.deepEqual(await runDeclaredChecks(root, [], {}, { registry }), []);
  const rows = await runDeclaredChecks(root, [], { 'first-policy': true, 'second-policy': true, 'plain-policy': true }, { registry });
  assert.deepEqual(rows.map(({ status, detail }) => [status, detail]),
    [['first-policy', '2 files'], ['second-policy', '2 files'], ['plain-policy', 'ran']]);
  assert.equal(graphs.length, 2);
  assert.equal(graphs[0].files, graphs[1].files, 'each row is handed a view of one graph, not a second read');
});

test('a status the checkers emit is classified once, and the finding registry classifies it the same way', async () => {
  const { isAdvisory } = await import('../src/kernel/finding-registry.mjs');
  for (const [status, weight] of checkStatuses()) {
    assert.equal(isAdvisory(status), weight === 'advisory', `${status} is ${weight} here and the other way in the finding registry`);
    assert.ok(status in EXPLAIN_CODES, `${status} has no explain entry`);
  }
  for (const status of CHECKER_NON_BLOCKING) assert.ok(isAdvisory(status), status);
  assert.deepEqual([...CHECKER_NON_BLOCKING].sort(), [...checkNonBlocking()].sort());
  assert.throws(() => checkStatuses({ a: { statuses: { x: 'blocking' } }, b: { statuses: { x: 'advisory' } } }), /b declares x advisory, and another row declares it blocking/);
  assert.throws(() => checkStatuses({ a: { statuses: { x: 'maybe' } } }), /a declares x as "maybe"/);
  assert.throws(() => checkStatuses({ a: { statuses: { 'git-unreadable': 'advisory' } } }), /git-unreadable/);
});

test('every status a checks module emits is declared by a row', async () => {
  const declared = new Set(checkStatuses().keys());
  for (const file of ['checks', 'graph-checks', 'graph-invariants']) {
    const text = await readFile(new URL(`../src/kernel/${file}.mjs`, import.meta.url), 'utf8');
    const emitted = [...text.replace(/\s+/g, ' ').matchAll(/\bstatus:\s*'([a-z-]+)'/g)].map((match) => match[1]);
    assert.ok(emitted.length > 0, file);
    for (const status of emitted) assert.ok(declared.has(status), `${file} emits ${status}, which no CHECKERS row declares`);
  }
});

test('every shipped row says how it is parsed, what it reads and what it can emit', () => {
  for (const [name, row] of Object.entries(CHECKERS)) {
    assert.ok(['none', 'diff', 'worktree', 'graph'].includes(row.needs), `${name} needs`);
    assert.equal(typeof row.run, 'function', `${name} run`);
    assert.ok(Object.keys(row.statuses).length > 0, `${name} statuses`);
    if (row.marker !== false) assert.ok(['none', 'path', 'regex'].includes(row.arg), `${name} arg`);
  }
  assert.match(checkDefect('- x <!-- simt-check: limits.graph -->'), /not a checker/, 'a manifest row is not a marker');
  assert.match(checkDefect('- x <!-- simt-check: constructor -->'), /not a checker/);
});
