// A skill file's frontmatter is YAML, and a description is read as YAML says it reads
// (review 0007 CL17). Each case below is a spelling the specification allows and a
// line-by-line reader gets wrong: it returned the first line of a two-line description,
// kept a stray quote, cut a quoted `#` off as a comment and stopped a folded scalar at its
// first blank line. The reader's answer ships, because the disclosure section of every
// adopter's AGENTS.md is built from it.

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { compileSkill } from '../src/graph/compile.mjs';
import { checkSkill, readFrontmatter } from '../src/graph/spec.mjs';
import { installedSkills, projectedSkill } from '../src/projection/disclosure.mjs';
import { frontmatterBlock, parseFrontmatter, stripFrontmatter } from '../src/text/frontmatter.mjs';

const doc = (front, body = 'Body.\n') => `---\n${front}\n---\n${body}`;
const description = (front) => readFrontmatter(doc(front)).meta.description;

test('a plain description continues over the lines indented under it', () => {
  assert.equal(
    description('description: Use when releasing a package: cutting a version,\n  tagging it and publishing.'),
    'Use when releasing a package: cutting a version, tagging it and publishing.',
  );
  assert.equal(description('description:\n  Use when editing\n  a widget.'), 'Use when editing a widget.');
});

test('a plain scalar ends at its comment and at the next key', () => {
  assert.equal(description('description: Use when editing # not this\nname: widget'), 'Use when editing');
  assert.equal(description('description: Use when editing\n# a comment line\n  not part of it'), 'Use when editing');
  const read = readFrontmatter(doc('description: Use when editing\nname: widget'));
  assert.equal(read.meta.name, 'widget');
});

test('a double-quoted scalar spans lines, folds them, and keeps its own punctuation', () => {
  assert.equal(
    description('description: "Use when writing\n  C # code and\n  more"'),
    'Use when writing C # code and more',
  );
  assert.equal(description('description: "Use … C # code"'), 'Use … C # code');
  assert.equal(description('description: "Foo bar" # a note'), 'Foo bar');
  assert.equal(description('description: "a\\tb \\"q\\" \\u00e9 \\\\ \\x41"'), 'a\tb "q" é \\ A');
  assert.equal(description('description: "one\n\n  two"'), 'one\ntwo');
  assert.equal(description('description: "joined\\\n    here"'), 'joinedhere');
});

test('a single-quoted scalar spans lines and doubles its quote', () => {
  assert.equal(description("description: 'It''s for  C # code\n  and more' # note"), "It's for  C # code and more");
});

test('a quoted scalar that never closes, or has text after it, is read as written', () => {
  assert.equal(description('description: "never closes\nname: widget'), '"never closes');
  assert.equal(description('description: "closed" and then more'), '"closed" and then more');
});

test('a folded scalar keeps its paragraphs, and an indentation indicator is not its value', () => {
  assert.equal(
    description('description: >\n  First paragraph\n  continues here.\n\n  Second paragraph.\n\nname: widget'),
    'First paragraph continues here.\nSecond paragraph.\n',
  );
  assert.equal(description('description: >-\n  Use when\n  editing.'), 'Use when editing.');
  assert.equal(description('description: >2\n  Use when\n  editing.\nname: widget'), 'Use when editing.\n');
  assert.equal(description('description: >+\n  Use when editing.\n\nname: widget'), 'Use when editing.\n\n');
  assert.equal(description('description: >2-\n   indented\n  base'), ' indented\nbase');
  assert.equal(description('description: >-  # a comment\n  Use when editing.'), 'Use when editing.');
});

test('a literal scalar keeps its line breaks', () => {
  assert.equal(description('description: |\n  line one\n  line two\n\n  line four'), 'line one\nline two\n\nline four\n');
  assert.equal(description('description: |-\n  line one\n  line two'), 'line one\nline two');
  assert.equal(description('description: |1\n   leading space'), '  leading space\n');
});

test('a block scalar ends at the first line that is less indented, and its lines keep their dashes', () => {
  const read = readFrontmatter('---\ndescription: |\n  above\n  ----\n  ---not a close\n  below\nname: widget\n---\nBody.\n');
  assert.equal(read.meta.description, 'above\n----\n---not a close\nbelow\n');
  assert.equal(read.meta.name, 'widget');
  assert.equal(read.body, 'Body.\n');
});

test('the closing delimiter is a whole line', () => {
  const parsed = parseFrontmatter('---\na: 1\n---x\nb: 2\n---\nbody\n');
  assert.equal(parsed.front, 'a: 1\n---x\nb: 2');
  assert.equal(parsed.body, 'body\n');
  assert.equal(parseFrontmatter('---\na: 1\n---  \nbody\n').body, 'body\n');
  assert.equal(frontmatterBlock('---\na: 1\n---x\n'), null);
  assert.equal(stripFrontmatter('---\na: 1\n---x\n---\n\nbody\n'), 'body\n');
});

test('an empty block is a block, and does not swallow the document up to the next rule', () => {
  const parsed = parseFrontmatter('---\n---\nbody\n\n---\n\nmore\n');
  assert.equal(parsed.front, '');
  assert.equal(parsed.body, 'body\n\n---\n\nmore\n');
  assert.equal(stripFrontmatter('---\n---\nbody\n---\nmore\n'), 'body\n---\nmore\n');
});

test('a document with CRLF line endings reads the same', () => {
  const lf = doc('name: widget\ndescription: >-\n  Use when\n  editing.\nmetadata:\n  owner: team');
  const crlf = lf.replace(/\n/g, '\r\n');
  assert.deepEqual(readFrontmatter(crlf).meta, readFrontmatter(lf).meta);
  assert.equal(readFrontmatter(crlf).meta.description, 'Use when editing.');
});

test('metadata is a map whatever it holds, and the values keep their YAML type', () => {
  const read = readFrontmatter(
    doc('name: widget\nmetadata:\n  owner: "Platform # team"\n  note: >-\n    folded\n    text\n  version: 1.0\n  enabled: true\n  empty:\nlicense: MIT'),
  );
  assert.deepEqual(read.meta.metadata, {
    owner: 'Platform # team',
    note: 'folded text',
    version: '1.0',
    enabled: 'true',
    empty: '',
  });
  assert.deepEqual(read.metadataKinds, { owner: 'string', note: 'string', version: 'number', enabled: 'boolean', empty: 'null' });
  assert.equal(read.meta.license, 'MIT');
  assert.deepEqual(read.present, ['name', 'metadata', 'license']);

  assert.deepEqual(readFrontmatter(doc('metadata: {a: b, "c d": "e, f"}')).meta.metadata, { a: 'b', 'c d': 'e, f' });
  assert.deepEqual(readFrontmatter(doc('metadata: just text')).meta.metadata, {});
  assert.equal(readFrontmatter(doc('metadata: just text')).kinds.metadata, 'string');
  assert.deepEqual(readFrontmatter(doc('metadata:')).meta.metadata, {});
  assert.equal(readFrontmatter(doc('name: widget')).meta.metadata, undefined);
});

test('a sequence under a key is that key, not the next one', () => {
  const read = readFrontmatter(doc('allowed-tools:\n- Read\n- Bash\nmetadata:\n  a: b\nname: widget'));
  assert.deepEqual(read.present, ['allowed-tools', 'metadata', 'name']);
  assert.equal(read.kinds['allowed-tools'], 'collection');
  assert.deepEqual(read.meta.metadata, { a: 'b' });
  assert.equal(read.meta.name, 'widget');
});

test('a scalar says which YAML type it is', () => {
  const read = readFrontmatter(doc('a: 12\nb: 1.5\nc: true\nd: ~\ne:\nf: hello\ng: "12"\nh: 0x1F\ni: 2024-01-01 notes'));
  assert.deepEqual(read.kinds, { a: 'number', b: 'number', c: 'boolean', d: 'null', e: 'null', f: 'string', g: 'string', h: 'number', i: 'string' });
  assert.equal(read.meta.a, '12');
});

test('the specification checks see the whole description', () => {
  const line = 'word '.repeat(79).trim();
  const text = doc(`name: widget\ndescription: ${line}\n  ${line}\n  ${line}`);
  const { errors } = checkSkill({ directoryName: 'widget', text, at: 'widget' });
  assert.ok(errors.some((e) => /description is 1184 characters; the specification allows at most 1024/.test(e)), `${errors}`);

  const short = checkSkill({
    directoryName: 'widget',
    text: doc('name: widget\ndescription: Use when\n  editing a widget file, and say so.'),
    at: 'widget',
  });
  assert.deepEqual(short.warnings, [], 'the second line is part of the description');
  assert.deepEqual(short.errors, []);
});

test('a description counts code points, not the pieces the string is stored in', () => {
  const text = doc(`name: widget\ndescription: "${'😀'.repeat(600)}"`);
  assert.deepEqual(checkSkill({ directoryName: 'widget', text, at: 'widget' }).errors, []);
});

test('a folded description is not charged for the newline its layout ends in', () => {
  const text = doc(`name: widget\ndescription: >\n  ${'a'.repeat(1024)}`);
  assert.deepEqual(checkSkill({ directoryName: 'widget', text, at: 'widget' }).errors, []);
});

test('a metadata value that is not a string is a warning, and so is metadata that is not a map', () => {
  const typed = checkSkill({
    directoryName: 'widget',
    text: doc('name: widget\ndescription: Use when editing a widget and say so.\nmetadata:\n  version: 1.0\n  owner: team'),
    at: 'widget',
  });
  assert.deepEqual(typed.warnings, ['widget: metadata.version is a number, not a string; the specification describes a map of string keys to string values']);

  const flat = checkSkill({
    directoryName: 'widget',
    text: doc('name: widget\ndescription: Use when editing a widget and say so.\nmetadata: team'),
    at: 'widget',
  });
  assert.deepEqual(flat.warnings, ['widget: metadata is a string, not a map of string keys to string values']);
});

test('a field the specification types as a string is an error when YAML reads it as another type', () => {
  const text = doc('name: 123\ndescription: true\ncompatibility: 3.11');
  const { errors } = checkSkill({ directoryName: '123', text, at: 'widget' });
  assert.ok(errors.some((e) => /^widget: name is a number, not a string/.test(e)), `${errors}`);
  assert.ok(errors.some((e) => /^widget: description is a boolean, not a string/.test(e)), `${errors}`);
  assert.ok(errors.some((e) => /^widget: compatibility is a number, not a string/.test(e)), `${errors}`);
  assert.ok(!errors.some((e) => /has no `(name|description)`/.test(e)), `${errors}`);
});

test('disclosure carries the whole trigger, from an installed skill and from a planned one', async () => {
  const cases = {
    plain: ['description: Use when editing a widget:\n  the settings page and its tests.', 'Use when editing a widget: the settings page and its tests.'],
    quoted: ['description: "Use when editing C # code,\n  and only then."', 'Use when editing C # code, and only then.'],
    hash: ['description: "Use … C # code"', 'Use … C # code'],
    folded: ['description: >\n  Open this when editing\n\n  a widget.\n', 'Open this when editing a widget.'],
    indicator: ['description: >2-\n  Open this when\n  editing.', 'Open this when editing.'],
  };
  const root = await mkdtemp(join(tmpdir(), 'simt-frontmatter-'));
  try {
    for (const [name, [front]] of Object.entries(cases)) {
      await mkdir(join(root, '.agents', 'skills', name), { recursive: true });
      await writeFile(join(root, '.agents', 'skills', name, 'SKILL.md'), `---\nname: ${name}\n${front}\n---\n\nBody.\n`);
    }
    const installed = await installedSkills(root);
    for (const [name, [front, trigger]] of Object.entries(cases)) {
      assert.equal(installed.find((s) => s.name === name)?.trigger, trigger, `installed ${name}`);
      const planned = projectedSkill(`---\nname: ${name}\n${front}\n---\n\nBody.\n`, `.agents/skills/${name}/SKILL.md`);
      assert.equal(planned.trigger, trigger, `planned ${name}`);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('what compile writes reads back as what it wrote', () => {
  const compiled = compileSkill(
    { name: 'widget', summary: 'x', paths: [], keywords: [] },
    `---\nname: widget\ndescription: 'He said "use when editing # a widget" and\n  then left.'\nmetadata:\n  owner: team\n---\n\nBody.\n`,
  );
  assert.equal(compiled.description, 'He said "use when editing # a widget" and then left.');
  const read = readFrontmatter(compiled.mainText);
  assert.equal(read.meta.description, compiled.description);
  assert.deepEqual(read.meta.metadata, { owner: 'team' });
});
