import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';

import { compose, diff, inject, parse, BEGIN, END } from '../src/projection/markers.mjs';
import { provenanceDigest, provenanceInputs } from '../src/projection/rules.mjs';
import { BASELINES } from '../src/projection/baselines.mjs';

const HAND = ['# My Project', '', 'Hand-written guidance that must survive.', ''].join('\n');

test('markers: an absent region parses as absent, not as malformed', () => {
  const state = parse(HAND);
  assert.equal(state.status, 'absent');
});

test('markers: parse round-trips and recovers the provenance sha', () => {
  const region = compose('body line', { sha: 'abc1234', sources: ['rules/core.md'] });
  const state = parse(`${HAND}\n${region}\n`);
  assert.equal(state.status, 'ok');
  assert.equal(state.sha, 'abc1234');
  assert.match(state.body, /simt:sources=rules\/core\.md/);
  assert.match(state.before, /Hand-written guidance/);
});

test('markers: injecting preserves every byte outside the region', () => {
  const before = `${HAND}\n${compose('v1', { sha: 'aaaaaaa' })}\n\n## Local section\n\nlocal only.\n`;
  const after = inject(before, 'v2', { sha: 'bbbbbbb' });
  assert.equal(after.action, 'updated');
  assert.match(after.text, /Hand-written guidance that must survive\./);
  assert.match(after.text, /## Local section/);
  assert.match(after.text, /local only\./);
  assert.match(after.text, /^v2$/m);
  assert.doesNotMatch(after.text, /^v1$/m);
});

test('markers: inject is idempotent', () => {
  // The property that keeps CI from flaking: running sync twice must be a no-op.
  const once = inject(HAND, 'the body', { sha: 'abc1234' });
  const twice = inject(once.text, 'the body', { sha: 'abc1234' });
  assert.equal(twice.action, 'unchanged');
  assert.equal(twice.text, once.text);

  const third = inject(twice.text, 'the body', { sha: 'abc1234' });
  assert.equal(third.text, once.text);
});

test('markers: a missing region is added without destroying the document', () => {
  const result = inject(HAND, 'new body', { sha: 'abc1234' });
  assert.equal(result.action, 'added');
  assert.match(result.text, /Hand-written guidance/);
  assert.match(result.text, /new body/);
  assert.ok(result.text.startsWith('# My Project'));
});

test('markers: a doc without a trailing newline is handled', () => {
  const noNewline = '# Title\n\ntext';
  const result = inject(noNewline, 'body', { sha: 'abc1234' });
  assert.equal(result.action, 'added');
  assert.ok(result.text.startsWith('# Title\n\ntext\n'));
  assert.equal(inject(result.text, 'body', { sha: 'abc1234' }).action, 'unchanged');
});

test('markers: an unbalanced begin is malformed, never silently appended to', () => {
  // Appending a second region here would duplicate every rule in the document
  // while reporting success. This is the failure the engine exists to prevent.
  const broken = `${HAND}\n${BEGIN}\nbody with no end\n`;
  const state = parse(broken);
  assert.equal(state.status, 'malformed');
  assert.match(state.reason, /no matching end marker/);

  const result = inject(broken, 'new', { sha: 'abc1234' });
  assert.equal(result.action, 'malformed');
  assert.equal(result.text, broken, 'a malformed document must not be rewritten');
});

test('markers: an end before any begin is malformed', () => {
  const broken = `${HAND}\n${END}\n${BEGIN}\nbody\n${END}\n`;
  const state = parse(broken);
  assert.equal(state.status, 'malformed');
  assert.match(state.reason, /end marker before any begin/);
});

test('markers: two regions are reported rather than merged', () => {
  const broken = `${BEGIN}\na\n${END}\n${BEGIN}\nb\n${END}\n`;
  assert.equal(parse(broken).status, 'malformed');
});

test('markers: nested markers are malformed', () => {
  assert.equal(parse(`${BEGIN}\na\n${BEGIN}\nb\n${END}\n`).status, 'malformed');
  assert.equal(parse(`${BEGIN}\na\n${END}\n${END}\n`).status, 'malformed');
});

test('markers: markers inside a fenced code block are documentation, not control', () => {
  // A repo whose AGENTS.md explains this mechanism must not confuse the engine.
  const doc = [
    '# Rules',
    '',
    '## How the projection works',
    '',
    '```markdown',
    `${BEGIN}`,
    'example body',
    `${END}`,
    '```',
    '',
  ].join('\n');
  const state = parse(doc);
  assert.equal(state.status, 'absent');

  const result = inject(doc, 'real body', { sha: 'abc1234' });
  assert.equal(result.action, 'added');
  // The documented example survives; the real region is added after it.
  assert.match(result.text, /```markdown/);
  assert.match(result.text, /example body/);
  assert.match(result.text, /real body/);
  assert.equal(inject(result.text, 'real body', { sha: 'abc1234' }).action, 'unchanged');
});

test('markers: diff reports without writing', () => {
  const meta = { sha: 'abc1234' };
  const current = inject(HAND, 'v1', meta).text;
  assert.equal(diff(current, 'v1', meta).action, 'unchanged');
  assert.equal(diff(current, 'v2', meta).action, 'updated');
  assert.equal(diff(HAND, 'v1', meta).action, 'added');
  assert.equal(diff(`${BEGIN}\nunclosed\n`, 'v1', meta).action, 'malformed');
});

test('markers: diff says whether a region was there at all, and what it said', () => {
  // `action` cannot answer either question. `added` covers both "the file is empty" and
  // "the file is 300 bytes of somebody's own prose", and `updated` covers both "the rules
  // moved" and "the seam did" — so a caller that needs either fact reads the wrong one.
  // `upgrade` reads both, which is why they are reported rather than recomputed.
  const meta = { sha: 'abc1234' };
  const current = inject(HAND, 'v1', meta).text;

  const absent = diff(HAND, 'v1', meta);
  assert.equal(absent.region, 'absent');
  assert.equal(absent.previousBody, '');

  const ok = diff(current, 'v1', meta);
  assert.equal(ok.region, 'ok');
  assert.match(ok.previousBody, /simt:generated/, 'the previous body is the region body, header included');

  // A wrong seam with the correct body: `updated`, and the previous body is still
  // readable, which is what tells a caller the rules did not change (ADR-037).
  const badSeam = current.replace('v1', 'v1\n');
  const seam = diff(badSeam, 'v1', meta);
  assert.equal(seam.action, 'updated');
  assert.match(seam.previousBody, /v1/);

  assert.equal(diff(`${BEGIN}\nunclosed\n`, 'v1', meta).region, 'malformed');
});

test('markers: a changed sha alone counts as drift', () => {
  // The body is byte-identical but was produced by an older simt-dev. That is
  // exactly the drift the provenance header exists to surface, so `simt check`
  // must not treat it as unchanged.
  const old = inject(HAND, 'body', { sha: 'aaaaaaa' }).text;
  const same = { sha: 'aaaaaaa' };
  const newer = { sha: 'bbbbbbb' };
  assert.equal(diff(old, 'body', same).action, 'unchanged');
  assert.equal(diff(old, 'body', newer).action, 'updated');
  assert.equal(parse(old).sha, 'aaaaaaa');
});

test('markers: compose refuses to write a stamp it could not read back', () => {
  // The failure this prevents: `headSha()` used to fall back to the string `unknown`,
  // the marker grammar reads `[0-9a-f]{7,40}`, so the tool wrote a stamp its own parser
  // rejected — and then compared that stamp against a real pin as though the two were
  // versions. Every npm install got one, because the published tarball has no `.git`.
  // A writer that cannot emit an unreadable value is what makes that unrepresentable.
  for (const bad of [undefined, null, '', 'unknown', 'not-a-sha', 'ABC1234', 'abc123', 42, {}]) {
    assert.throws(() => compose('body', { sha: bad }), /compose: sha/, `accepted ${JSON.stringify(bad)}`);
  }
  // And what it does accept is exactly what the reader accepts, in both surfaces.
  const region = compose('body', { sha: 'abc1234' });
  assert.equal(parse(region).sha, 'abc1234');
  assert.equal(parse(compose('body', { sha: 'abc1234' }, 'hash'), 'hash').sha, 'abc1234');
  assert.equal(parse(compose('body', { sha: 'a'.repeat(40) })).sha, 'a'.repeat(40));
});

test('markers: a content digest is a stamp the grammar accepts', async () => {
  // The stamp is now a digest of the content that leaves the package rather than a
  // commit id, so it is 40 hex characters. This asserts the real value is readable by
  // the real parser, which is the property that failed: writing and reading must share
  // one grammar.
  const digest = await provenanceDigest();
  assert.match(digest, /^[0-9a-f]{40}$/);
  const state = parse(compose('body', { sha: digest }));
  assert.equal(state.sha, digest);
  // Stable across calls: a stamp that changed when nothing changed would report drift
  // on every run, which is the estate's own rule that a report must be a fact.
  assert.equal(await provenanceDigest(), digest);
});

test('markers: the digest covers the rule bodies and not the baselines (S53, ADR-134)', async () => {
  // The set is the claim, and the set is what was wrong. `provenanceDigest` hashed
  // `rules/` and `graph/` only, so the shared `.editorconfig` block — a string every
  // adopting repository receives — changed without moving the stamp. `check` still saw
  // it, because `check` compares bytes; `upgrade` did not, and reported the pin as
  // unchanged while restamping a region whose content had moved.
  //
  // The set is asserted from both directions. The rule bodies are in it, because a rule
  // edit must restamp every region it projects. The baselines are not: ADR-134 made them
  // files a repository opts into by carrying them, and hashing their bodies meant one
  // edit here restamped the AGENTS.md of every repository, adopted baseline or not.
  const inputs = await provenanceInputs();
  const paths = inputs.map((i) => i.path);
  for (const b of BASELINES) {
    assert.equal(
      paths.includes(`baselines/${b.file}`),
      false,
      `${b.file} is a file a repository opts into, not rule content (ADR-134)`,
    );
  }
  // ...and nothing else from `src/` sneaked in with them. `src/` as a directory stays
  // excluded: a refactor that projects identical bytes must not move anyone's stamp.
  assert.equal(paths.some((p) => p.startsWith('src/')), false, paths.filter((p) => p.startsWith('src/')).join(', '));
  // `rules/` is still covered, so the ruling above did not narrow it. The registry
  // (`graph/`) is workspace data the package no longer ships (ADR-061), so a set that
  // hashed it would stamp consumers whose bytes it never wrote.
  assert.ok(paths.some((p) => p.startsWith('rules/')), 'the shared rules are not in the digest');
  assert.equal(paths.some((p) => p.startsWith('graph/')), false, 'the registry no longer ships, so it is not a projected byte');
});

test('markers: the digest is a function of exactly its inputs, in order (S53)', async () => {
  // The negative control the previous test cannot give: a stamp that ignored one of its
  // own entries would still pass every assertion about the entries. So this rebuilds the
  // digest from the published list using the documented framing, and then changes one
  // byte of one entry and requires the value to move.
  const rehash = (inputs) => {
    const h = createHash('sha256');
    for (const { path, bytes } of inputs) {
      h.update(`${path}:${bytes.length}:`);
      h.update(bytes);
    }
    return h.digest('hex').slice(0, 40);
  };
  const inputs = await provenanceInputs();
  assert.equal(rehash(inputs), await provenanceDigest());

  const changed = inputs.map((i, n) => (n === 0 ? { ...i, bytes: Buffer.from(`${i.bytes} `) } : i));
  assert.notEqual(rehash(changed), await provenanceDigest(), 'a rule body is in the list but not in the hash');
  // And the negative the defect needed: nothing under `baselines/` is an input, so an
  // edit to a baseline body cannot move a stamp at all (ADR-134).
  assert.equal(inputs.some((i) => i.path.startsWith('baselines/')), false);
});

test('markers: compose emits begin before end and carries the header inside', () => {
  const region = compose('x', { sha: 'abc1234', sources: ['a', 'b'] });
  assert.ok(region.startsWith(BEGIN));
  assert.ok(region.indexOf(BEGIN) < region.indexOf('simt:sha'));
  assert.ok(region.indexOf('simt:sha') < region.indexOf(END));
});

test('markers: compose is already in the shape a formatter would write it', () => {
  // The regression, and it was found by committing to a real repo: simt-space has a
  // prettier pre-commit hook. It rewrote the freshly generated region on the very
  // first commit - a blank line after the header comment, plus the trailing newline -
  // and `check` reported drift on a repo whose own tooling was working correctly. A
  // projection that emits text a formatter will change is a fight it loses, so it
  // emits the formatter's shape from the start.
  const region = compose('body line', { sha: 'abc1234' });
  assert.ok(region.endsWith('\n'), 'the region must end with a newline');
  const lines = region.replace(/\n$/, '').split('\n');
  assert.equal(lines.at(-1), END, 'the last line is the end marker, with nothing after it');
  const header = lines.findIndex((l) => l.startsWith('<!-- Generated content. Do not edit by hand'));
  assert.ok(header > 0, 'the do-not-edit comment must be inside the region');
  const bodyAt = lines.indexOf('body line');
  assert.equal(lines[bodyAt - 1], '', 'a blank line separates the header comment from the body');
});
// Added after bunnyland-server's `git diff --check` gate reported
// `AGENTS.md:573: new blank line at EOF` on a freshly adopted file. The suite was
// green through the defect because every assertion compared the region BODY, and
// the stray byte sat after END where no comparison looked.
test('adding a region leaves exactly one newline at end of file', () => {
  for (const prefix of ['', 'line one', 'line one\n', 'a\n\n']) {
    const { text } = inject(prefix, 'BODY', { sha: 'abc1234' });
    assert.ok(!text.endsWith('\n\n'), `blank line at EOF for ${JSON.stringify(prefix)}`);
    assert.ok(text.endsWith(`${END}\n`), `region not terminated once for ${JSON.stringify(prefix)}`);
  }
});

test('the added and updated paths agree on the bytes around the region', () => {
  const meta = { sha: 'abc1234' };
  const added = inject('intro\n', 'BODY', meta).text;
  const updated = inject(added, 'BODY2', meta).text;
  assert.ok(updated.endsWith(`${END}\n`), 'an update must leave the region terminated');
  assert.ok(!updated.endsWith('\n\n'), 'an update must not introduce a trailing blank line');
});

// simt-blog's `format:check` failed on a correct generated region: prettier treats
// an HTML comment after a paragraph as a new block and inserts the separating
// blank line itself. The region must already be in that shape, or a repo whose
// formatter works correctly is permanently red on a file the tool owns.
test('the region carries a blank line on both sides of the body', () => {
  const { text } = inject('prose\n', 'BODY', { sha: 'abc1234' });
  const bodyStart = text.indexOf('BODY');
  assert.ok(text.slice(bodyStart - 2, bodyStart) === '\n\n', 'no blank line before the body');
  assert.ok(text.slice(bodyStart + 4, bodyStart + 6) === '\n\n', 'no blank line before END');
  assert.ok(text.endsWith(`${END}\n`), 'region must still terminate exactly once');
});

// The seam between hand-written text and the region, measured against Prettier 3.8.1:
// an HTML comment after a paragraph, a heading, a list or a fenced block starts a new
// block, so a formatter inserts the separating blank line and `--check` then exits 1.
// The list case is worse than a missing blank line — with no gap, Prettier reads the
// region as a continuation of the last item and indents every line of it.
//
// Every case here was run through `prettier --check` first, and every one failed. The
// assertions are about the bytes rather than about prettier, because prettier is not a
// dependency of this package and cannot be in the suite (ADR-012).
test('a region is separated from hand-written text by a blank line, whatever precedes it', () => {
  // Spelled with the legacy prefix on purpose: every region in an adopted repository
  // is, until the first sync after the rename. The seam logic must hold through that
  // migration, not only on a region the tool just wrote.
  const REGION = '<!-- simt-dev:begin -->\n<!-- simt-dev:generated -->\n<!-- simt-dev:sha=abc1234 -->\nOLD\n\n<!-- simt-dev:end -->\n';
  const preceding = {
    paragraph: 'intro para\n',
    heading: '# Title\n\nintro para\n',
    list: 'intro para\n\n- one\n- two\n',
    fence: 'intro para\n\n```js\nconst a = 1;\n```\n',
    quote: 'intro para\n\n> quoted\n',
    // Already correct. Must not gain a second blank line — a formatter collapses those
    // and `check` must not manufacture drift out of a file nobody has touched.
    'blank already': 'intro para\n\n',
  };
  for (const [name, prefix] of Object.entries(preceding)) {
    const { text } = inject(prefix + REGION, 'NEW', { sha: 'abc1234' });
    const at = text.indexOf(BEGIN);
    assert.ok(at > 0, `${name}: no text before the region to separate it from`);
    assert.ok(text.slice(at - 2, at) === '\n\n', `${name}: the region needs a blank line before it`);
    assert.equal(
      text.slice(0, at).match(/\n+$/)[0].length,
      2,
      `${name}: exactly one blank line, not a run of them`,
    );
    // The old region ran to END and nothing followed it. The rewritten one differs from
    // `REGION` (it carries the new body and the do-not-edit note), so compare against
    // where END actually landed rather than against the old length.
    assert.ok(text.endsWith(`${END}\n`), `${name}: the region must still terminate exactly once`);
    assert.equal(text.slice(at + text.slice(at).indexOf(END) + END.length), '\n', `${name}: nothing may follow END`);
  }
});

// The seam is only one half of the defect. A region whose BODY matches but whose seam
// does not was reported `unchanged`, because the comparison was on the body alone — so
// `check` found no drift, `sync` never rewrote it, and the repository stayed red on its
// own formatter with no remedy the tool offered. This is the second half, and it is the
// one a formatter-shaped assertion cannot catch on its own.
test('a matching body behind a wrong seam is drift, because sync has to repair it', () => {
  // Built from a real composed region rather than a hand-written one, then had its
  // separating blank line removed. A hand-written region does not carry the do-not-edit
  // note, so the body would differ and this would have been testing something else —
  // which is how it passed while the check it was meant to police was removed.
  const composed = inject('intro para\n', 'BODY', { sha: 'abc1234' }).text;
  const wrong = composed.replace('intro para\n\n', 'intro para\n');
  assert.notEqual(wrong, composed, 'the fixture must actually differ from a correct file');

  // First run repairs the seam. Second run must then be quiet, or the repair is not
  // idempotent and `check` reports drift on a file nobody has touched since.
  const repaired = inject(wrong, 'BODY', { sha: 'abc1234' });
  assert.equal(repaired.action, 'updated', 'a body that matches behind a wrong seam is still drift');
  assert.equal(repaired.text, composed);
  assert.equal(
    inject(repaired.text, 'BODY', { sha: 'abc1234' }).action,
    'unchanged',
    'the repair must settle, or sync would rewrite the file on every run',
  );
  assert.ok(
    inject(repaired.text, 'BODY', { sha: 'abc1234' }).text === repaired.text,
    'and it must settle byte for byte',
  );
});

// The rename moved the region namespace from `simt-dev:` to `simt:` (ADR-056), the
// second on-disk name to move after the manifest. These tests are what make the move
// safe: a region stamped with the legacy prefix is read, and the first write migrates
// it in place. Without them, the rename would read every adopted repository as
// unadopted - the manifest's exact failure, in a file that cannot be renamed.
const LEGACY_REGION = [
  '<!-- simt-dev:begin -->',
  '<!-- simt-dev:generated -->',
  '<!-- simt-dev:sha=abc1234 -->',
  '',
  'OLD',
  '',
  '<!-- simt-dev:end -->',
].join('\n') + '\n';

test('markers: a legacy-spelled region is read, and its provenance recovered', () => {
  const state = parse(`${HAND}\n${LEGACY_REGION}`);
  assert.equal(state.status, 'ok', 'a legacy region is a region, not an absence');
  assert.equal(state.sha, 'abc1234', 'the stamp is recovered from either spelling');
});

test('markers: the first sync after the rename migrates a legacy region in place', () => {
  const result = inject(`${HAND}\n${LEGACY_REGION}`, 'OLD', { sha: 'abc1234' });
  assert.equal(result.action, 'updated', 'a legacy region drifts exactly once');
  assert.match(result.text, /<!-- simt:begin -->/, 'the markers are rewritten to the new namespace');
  assert.match(result.text, /simt:generated/, 'the header is rewritten to the new namespace');
  assert.doesNotMatch(result.text, /simt-dev:/, 'the window closes: the legacy spelling is not re-emitted');
  assert.match(result.text, /Hand-written guidance/, 'bytes outside the region are untouched');
  const again = inject(result.text, 'OLD', { sha: 'abc1234' });
  assert.equal(again.action, 'unchanged', 'and the migrated region is stable');
});

test('markers: a file holding both spellings is reported malformed, not merged', () => {
  // Only a hand edit can produce this: the tool writes one region per file and finds it
  // by either spelling. Guessing which region wins would silently delete the other;
  // reporting it is what forces a human to look.
  const text = `${HAND}\n${LEGACY_REGION}${compose('NEW', { sha: 'abc1234' })}`;
  assert.equal(parse(text).status, 'malformed');
});

test('markers: the hash dialect reads legacy and writes new', () => {
  const legacy = ['# simt-dev:begin', '# simt-dev:sha=abc1234', 'OLD', '# simt-dev:end'].join('\n') + '\n';
  const state = parse(legacy, 'hash');
  assert.equal(state.status, 'ok');
  assert.equal(state.sha, 'abc1234');
  const result = inject(legacy, 'OLD', { sha: 'abc1234' }, { style: 'hash' });
  assert.equal(result.action, 'updated');
  assert.match(result.text, /^# simt:begin$/m);
  assert.doesNotMatch(result.text, /simt-dev:/);
  assert.equal(inject(result.text, 'OLD', { sha: 'abc1234' }, { style: 'hash' }).action, 'unchanged');
});

// `where: 'top'` puts the region above the file's own settings, so a region that has
// been moved below them is drift even when every body byte matches. Position is the
// test there: the seam between region and text is a repair artifact under top
// placement, and comparing it would report the file that needs the move as settled
// (review 0003 Q26).
test('a top-placed region below the settings is drift, and the repair moves it back', () => {
  const atBottom = `${HAND}\n${compose('the body', { sha: 'abc1234' })}`;
  const moved = inject(atBottom, 'the body', { sha: 'abc1234' }, { where: 'top' });
  assert.equal(moved.action, 'updated', 'a region below the settings is drift under top placement');
  assert.ok(moved.text.startsWith(BEGIN), 'the region must land above the hand-written text');
  assert.match(moved.text, /Hand-written guidance that must survive\./, 'the settings survive the move');

  // The repair settles: a region already at the top with a matching body is unchanged,
  // so running sync twice is a no-op.
  const again = inject(moved.text, 'the body', { sha: 'abc1234' }, { where: 'top' });
  assert.equal(again.action, 'unchanged');
  assert.equal(again.text, moved.text);

  // `diff` is what `check` reads; it must see the same drift and settle the same way.
  assert.equal(diff(atBottom, 'the body', { sha: 'abc1234' }, { where: 'top' }).action, 'updated');
  assert.equal(diff(moved.text, 'the body', { sha: 'abc1234' }, { where: 'top' }).action, 'unchanged');
});

test('top placement adds an absent region above the settings', () => {
  const result = inject(HAND, 'the body', { sha: 'abc1234' }, { where: 'top' });
  assert.equal(result.action, 'added');
  assert.ok(result.text.startsWith(BEGIN));
  assert.match(result.text, /Hand-written guidance that must survive\./);
  assert.equal(
    inject(result.text, 'the body', { sha: 'abc1234' }, { where: 'top' }).action,
    'unchanged',
    'and it settles there',
  );
});

// Review 0007 CL08. The marker regexes are anchored to the end of a line, and a file
// checked out with CRLF endings leaves a `\r` there: the region read as absent, `check`
// said UNMANAGED, and the remedy it printed (`sync --yes`) appended a second region.
const toCrlf = (text) => text.replace(/\n/g, '\r\n');
const bareLf = /(?<!\r)\n/;

test('CL08: a CRLF document parses, and an adopted region in it is current', () => {
  const meta = { sha: 'abc1234' };
  const lf = inject(HAND, 'the body', meta).text;
  const crlf = toCrlf(lf);

  assert.equal(parse(crlf).status, 'ok', 'a marker line ending in CR is still a marker');
  assert.equal(parse(crlf).sha, 'abc1234');
  assert.ok(parse(crlf).before.startsWith(toCrlf(HAND)), 'the bytes before the region are read as they are, CR included');

  const again = inject(crlf, 'the body', meta);
  assert.equal(again.action, 'unchanged', 'one sync does not rewrite a CRLF file that is already current');
  assert.equal(again.text, crlf);
  assert.equal(diff(crlf, 'the body', meta).action, 'unchanged');
});

test('CL08: a stale region in a CRLF document is rewritten in CRLF, once', () => {
  const crlf = toCrlf(inject(HAND, 'v1', { sha: 'abc1234' }).text);

  const next = inject(crlf, 'v2', { sha: 'abc1234' });
  assert.equal(next.action, 'updated');
  assert.doesNotMatch(next.text, bareLf, 'no line of a CRLF file may end in a bare LF');
  assert.equal((next.text.match(new RegExp(BEGIN, 'g')) ?? []).length, 1, 'exactly one region');
  assert.match(next.text, /^v2\r$/m);
  assert.equal(inject(next.text, 'v2', { sha: 'abc1234' }).action, 'unchanged', 'and it settles');
});

test('CL08: a region added to a CRLF document is written with CRLF endings', () => {
  const crlfHand = toCrlf(HAND);
  const added = inject(crlfHand, 'the body', { sha: 'abc1234' });
  assert.equal(added.action, 'added');
  assert.doesNotMatch(added.text, bareLf);
  assert.ok(added.text.startsWith(crlfHand), 'the hand-written bytes survive exactly');
  assert.equal(inject(added.text, 'the body', { sha: 'abc1234' }).action, 'unchanged');
});

test('CL08: a LF document keeps LF endings', () => {
  const added = inject(HAND, 'the body', { sha: 'abc1234' });
  assert.doesNotMatch(added.text, /\r/);
});

test('CL08: the hash dialect keeps a CRLF file in CRLF', () => {
  const meta = { sha: 'abc1234' };
  const crlf = toCrlf(inject('root = true\n', 'a = 1', meta, { style: 'hash', where: 'top' }).text);
  assert.equal(parse(crlf, 'hash').status, 'ok');
  const next = inject(crlf, 'a = 2', meta, { style: 'hash', where: 'top' });
  assert.equal(next.action, 'updated');
  assert.doesNotMatch(next.text, bareLf);
  assert.match(next.text, /^root = true\r$/m);
});

test('CL08: a code fence that is never closed is reported, and nothing is appended', () => {
  // The fence swallows every marker after it, so the region this would add is invisible
  // to `parse` and the next run adds another: 16851, 33679, 50507 bytes.
  const doc = ['# Notes', '', 'Before the fence.', '```sh', 'npm test', ''].join('\n');
  const result = inject(doc, 'the body', { sha: 'abc1234' });
  assert.equal(result.action, 'malformed');
  assert.equal(result.text, doc, 'the document is not rewritten');
  assert.equal(result.line, 4, 'the finding names the line that opened the fence');
  assert.match(result.reason, /fence/);
  assert.equal(diff(doc, 'the body', { sha: 'abc1234' }).action, 'malformed');
});

test('CL08: an unclosed fence that already hides a region is malformed, not absent', () => {
  // What a second `sync` used to see: the first run's region, inside the fence.
  const hidden = ['```sh', 'npm test', BEGIN, 'old', END, ''].join('\n');
  const state = parse(hidden);
  assert.equal(state.status, 'malformed');
  assert.equal(state.line, 1);
  assert.match(state.reason, /fence/);
  assert.equal(inject(hidden, 'new', { sha: 'abc1234' }).text, hidden);
});

test('CL08: a fence that closes still hides the markers it documents', () => {
  const doc = ['```md', BEGIN, 'example', END, '```', ''].join('\n');
  assert.equal(parse(doc).status, 'absent');
  assert.equal(inject(doc, 'real', { sha: 'abc1234' }).action, 'added');
});
