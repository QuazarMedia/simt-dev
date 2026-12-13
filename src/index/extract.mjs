// Line extractors for the languages the index maps.
//
// A structural parser is more accurate and is not a dependency. These read one
// line at a time: an export, a definition, an import. That is enough for a map
// and an import graph, and it is the same result on every machine.

import { cmp } from '../util/sort.mjs';
import { extractBindings } from './bindings.mjs';
import { extractReferences } from './references.mjs';
import { scanSource } from './syntax.mjs';
// the extension table is the records' `languages[].exts` (ADR-013: content is data,
// the engine is code). A new language lands in a record, not a row the extractor edits.
import { languageExts } from '../ecosystem/records.mjs';

const IDENT = '[A-Za-z_$][\\w$]*';

const EXTS = languageExts();

/**
 * Symbols and import specifiers in one blob.
 *
 * @param {string} filePath
 * @param {string} text
 * @param {string} lang
 * @returns {{symbols: object[], imports: string[], namedImports: object[], reexports: object[]}}
 */
export function extract(filePath, text, lang, { references = false } = {}) {
  const fn = LANGUAGES[lang]?.extract;
  if (!fn || text.includes('\0')) return { symbols: [], imports: [], namedImports: [], reexports: [] };
  const found = fn(text);
  const symbols = [];
  const seen = new Set();
  for (const row of found.symbols) {
    const key = `${row.name}\0${row.kind}\0${row.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    symbols.push({
      path: filePath,
      name: row.name,
      kind: row.kind,
      line: row.line,
      sig: row.sig,
      exported: row.exported ? 1 : 0,
    });
  }
  symbols.sort(bySymbol);
  return { symbols, imports: found.imports, ...extractSymbolEvidence(filePath, text, lang, references) };
}

export function extractSymbolEvidence(filePath, text, lang, references) {
  if (!references) return extractBindings(filePath, text, lang);
  const tokens = scanSource(text, lang);
  const ranges = [];
  const bindings = extractBindings(filePath, text, lang, tokens, ranges);
  return {
    ...bindings,
    chunk: extractReferences(filePath, text, lang, { tokens, bindings: bindings.namedImports, ranges }),
  };
}

/**
 * Import specifiers become edges. A relative one points at a tracked file when
 * one matches; a non-relative one goes through the language's namespace
 * strategy below.
 */
export function resolveImports(filePath, imports, files, lang, resolve = createImportResolver(files)) {
  const edges = [];
  const seen = new Set();
  for (const spec of imports) {
    const dst = resolve(filePath, spec, lang) ?? spec;
    if (seen.has(dst)) continue;
    seen.add(dst);
    edges.push({ src: filePath, dst, kind: 'import', weight: 1 });
  }
  edges.sort(byEdge);
  return edges;
}

export function createImportResolver(files) {
  const have = typeof files?.has === 'function' ? files : new Set(files);
  let stems;
  const directories = new Map();
  return (filePath, spec, lang) => {
    if (!spec) return null;
    if (!relativeSpec(spec)) {
      if (lang === 'go' || lang === 'csharp') {
        if (!directories.has(lang)) directories.set(lang, indexDirs(have, lang === 'go' ? '.go' : '.cs'));
      } else stems ??= indexByStem(have);
    }
    return resolveOne(filePath, spec, have, stems, directories.get(lang), lang);
  };
}

/** Stem (basename) to tracked paths, so a namespace lookup touches its stem group, not the tree. */
function indexByStem(have) {
  const map = new Map();
  for (const file of have) {
    const stem = file.slice(file.lastIndexOf('/') + 1);
    const list = map.get(stem);
    if (list) list.push(file);
    else map.set(stem, [file]);
  }
  return map;
}

/** Directory to files of one extension, for the languages whose imports name a package, not a file. */
function indexDirs(have, ext) {
  const map = new Map();
  for (const file of have) {
    if (!file.endsWith(ext)) continue;
    const dir = file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : '';
    const list = map.get(dir);
    if (list) list.push(file);
    else map.set(dir, [file]);
  }
  return map;
}

/**
 * One strategy per namespace language.
 *
 * Outside JS/TS, imports name namespaces: `com.foo.Bar`, `pkg.mod`,
 * `example.com/mod/pkg`, `crate::a::b`, `A.B.C`. Each builder maps the spec
 * to ordered path candidates; the first candidate with exactly one tracked hit
 * wins, several hits stay the raw specifier (ambiguous is not resolved), and
 * none keeps the old behaviour. Languages whose imports cannot name a file -
 * a C# `using` names a namespace shared by many files, a Go import names a
 * package - resolve only the single-file case and keep the rest as specs.
 */
function nonRelativeCandidates(spec, lang) {
  if (lang === 'kotlin' || lang === 'java') {
    const parts = spec.split('.');
    if (parts.length < 2 || parts.some((p) => p === '')) return null;
    return dottedFileCandidates(parts, lang === 'kotlin' ? ['.kt', '.kts'] : ['.java'], null);
  }
  if (lang === 'python') {
    const parts = spec.split('.');
    if (parts.some((p) => p === '')) return null;
    const base = parts.join('/');
    return [`${base}.py`, `${base}/__init__.py`];
  }
  if (lang === 'rust') {
    const parts = spec.split('::');
    if (parts[0] === 'crate' || parts[0] === 'self' || parts[0] === 'super') parts.shift();
    else if (parts[0] === '') return null;
    if (parts.length === 0 || parts.some((p) => p === '')) return null;
    return dottedFileCandidates(parts, ['.rs'], 'mod.rs');
  }
  return null;
}

/**
 * Full dotted path first, then dropping a trailing Uppercase segment: a nested
 * type lives in its outer file (`com.foo.Outer.Inner` → `Outer.kt`). The drop
 * stops at a lowercase segment, so `java.util.List` never becomes `util.java` -
 * a stdlib import must not resolve to a coincidental file of that name.
 */
function dottedFileCandidates(parts, exts, modFile) {
  const out = [];
  const segs = [...parts];
  for (;;) {
    const base = segs.join('/');
    for (const ext of exts) out.push(`${base}${ext}`);
    if (modFile) out.push(`${base}/${modFile}`);
    const last = segs[segs.length - 1] ?? '';
    const outer = segs[segs.length - 2] ?? '';
    if (segs.length < 2 || !/^[A-Z]/.test(last) || (segs.length > 2 && !/^[A-Z]/.test(outer))) break;
    segs.pop();
  }
  return out;
}

/** First candidate with exactly one tracked hit wins; several hits are ambiguous, not resolved. */
function suffixHit(candidates, have, stems) {
  for (const candidate of candidates) {
    if (have.has(candidate)) return candidate;
    const stem = candidate.slice(candidate.lastIndexOf('/') + 1);
    const hits = (stems.get(stem) ?? []).filter((f) => f === candidate || f.endsWith(`/${candidate}`));
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return null;
  }
  return null;
}

/**
 * A package import resolves to its directory's single file, and only then.
 *
 * Stripping from the left is the go.mod-prefix strategy without reading go.mod:
 * whatever the module prefix is, it is the part that does not match. A package
 * of several files has no single answer a file edge could name, so it stays a
 * specifier rather than pointing at an arbitrary member.
 */
function dirHit(spec, dirs) {
  const parts = spec.replace(/\\/g, '/').replace(/^\.\//, '').split('/').filter((p) => p !== '');
  for (let i = 0; i < parts.length; i += 1) {
    const suffix = parts.slice(i).join('/');
    const found = [];
    for (const [dir, members] of dirs) {
      if (dir === suffix || (suffix !== '' && dir.endsWith(`/${suffix}`))) found.push(...members);
    }
    if (found.length === 1) return found[0];
    if (found.length > 1) return null;
  }
  return null;
}

/**
 * An explicit extension that names the sibling language.
 *
 * TypeScript sources import their compiled shape (`./b.js` for `b.ts`), and
 * Node's ESM resolution requires it; the tracked tree holds the source, so
 * the edge must try the source extension before giving up and storing the
 * specifier raw.
 */
const EXT_SWAPS = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };

function resolveOne(filePath, spec, files, stems, dirs, lang) {
  const rel = relativeSpec(spec);
  if (rel === null) {
    if (lang === 'go' || lang === 'csharp') {
      // Namespace-as-directory: `A.B.C` and `example.com/mod/pkg` use dots and
      // slashes interchangeably for what is a directory on disk.
      const dotted = lang === 'csharp' ? String(spec).replace(/\\/g, '/').split('.').join('/') : String(spec);
      return dirHit(dotted, dirs);
    }
    const candidates = nonRelativeCandidates(String(spec), lang);
    if (candidates === null) return null;
    return suffixHit(candidates, files, stems);
  }
  const dir = filePath.includes('/') ? filePath.slice(0, filePath.lastIndexOf('/')) : '';
  const base = slash(dir, rel);
  const candidates = [base];
  if (lang === 'python') candidates.push(base ? `${base}/__init__.py` : '__init__.py');
  const dot = base.lastIndexOf('.');
  const bare = dot > base.lastIndexOf('/') ? null : base;
  if (bare !== null) {
    for (const ext of EXTS[lang] ?? []) {
      candidates.push(bare + ext, `${bare}/index${ext}`);
    }
  }
  for (const candidate of candidates) {
    if (files.has(candidate)) return candidate;
  }
  for (const [from, tos] of Object.entries(EXT_SWAPS)) {
    if (!base.endsWith(from)) continue;
    for (const to of tos) {
      const swapped = base.slice(0, -from.length) + to;
      if (files.has(swapped)) return swapped;
    }
  }
  return null;
}

function relativeSpec(spec) {
  if (spec.startsWith('./') || spec.startsWith('../')) return spec;
  if (!spec.startsWith('.')) return null;
  let dots = 0;
  while (spec[dots] === '.') dots += 1;
  const rest = spec.slice(dots).replaceAll('.', '/');
  let prefix = '.';
  for (let i = 1; i < dots; i += 1) prefix += '/..';
  return rest === '' ? prefix : `${prefix}/${rest}`;
}

function slash(dir, rel) {
  const parts = [];
  if (dir !== '') parts.push(...dir.split('/'));
  for (const part of rel.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

function bySymbol(a, b) {
  return a.line - b.line || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0);
}

function byEdge(a, b) {
  return cmp(a.src, b.src) || cmp(a.dst, b.dst) || cmp(a.kind, b.kind);
}


function sigOf(line) {
  return line.trim().slice(0, 200);
}

function add(symbols, name, kind, line, raw, exported) {
  if (!name) return;
  symbols.push({ name, kind, line, sig: sigOf(raw), exported });
}

function skipLine(line) {
  return line === '' || line.startsWith('//') || line.startsWith('#') || line.startsWith('/*') || line.startsWith('*');
}

function scan(text, onLine) {
  const symbols = [];
  const imports = [];
  const lines = text.split('\n');
  const state = {};
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const line = raw.trim();
    if (skipLine(line)) continue;
    onLine(line, raw, i + 1, symbols, imports, state);
  }
  return { symbols, imports };
}

/**
 * Import specifiers in a script, including an import that spans lines.
 *
 * Single-line regexes missed the case the review caught : an import whose
 * `from` lands several lines below the `import`. Buffering until the closing
 * quote (or `;`) sees the whole statement before deciding what it names.
 * Moved here from `tests.mjs` so the index and the test mapping read the same
 * bytes; `tests.mjs` re-exports it, so its importers do not move.
 */
export function scriptSpecifiers(text) {
  const specs = [];
  const lines = String(text).split('\n');
  let buf = '';
  let open = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!open) {
      if (!/^(?:import|export)\b/.test(trimmed)) continue;
      // A declaration is not an import. Capturing it would swallow the next
      // import's `from` and report a specifier the file does not have.
      if (/^export\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var)\b/.test(trimmed) && !trimmed.includes(' from ')) continue;
      buf = trimmed;
      open = true;
    } else {
      buf += `\n${trimmed}`;
    }
    const done = /\bfrom\s+['"][^'"]+['"]/.test(buf) || /^import\s+['"][^'"]+['"]/.test(buf) || buf.includes(';') || buf.length > 2000;
    if (!done) continue;
    const from = buf.match(/\bfrom\s+['"]([^'"]+)['"]/);
    const side = buf.match(/^import\s+['"]([^'"]+)['"]/);
    if (from) specs.push(from[1]);
    else if (side) specs.push(side[1]);
    buf = '';
    open = false;
  }
  for (const match of String(text).matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(match[1]);
  for (const match of String(text).matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.push(match[1]);
  return [...new Set(specs)];
}

function script(text) {
  const { symbols } = scan(text, (line, raw, lineNo, symbols) => {
    let m;
    if ((m = line.match(new RegExp(`^export\\s+(?:default\\s+)?(?:async\\s+)?function\\s*\\*?\\s*(${IDENT})`)))) {
      add(symbols, m[1], 'function', lineNo, raw, 1);
    } else if ((m = line.match(new RegExp(`^export\\s+(?:default\\s+)?(?:abstract\\s+)?class\\s+(${IDENT})`)))) {
      add(symbols, m[1], 'class', lineNo, raw, 1);
    } else if ((m = line.match(new RegExp(`^export\\s+(?:const|let|var)\\s+(${IDENT})`)))) {
      add(symbols, m[1], 'const', lineNo, raw, 1);
    } else if ((m = line.match(/^export\s+(type|interface|enum)\s+/))) {
      const name = line.match(new RegExp(`^export\\s+${m[1]}\\s+(${IDENT})`));
      if (name) add(symbols, name[1], m[1] === 'type' ? 'type' : m[1], lineNo, raw, 1);
    } else if (/^export\s+(?:type\s+)?\{/.test(line)) {
      const body = line.slice(line.indexOf('{') + 1, line.indexOf('}'));
      for (const part of body.split(',')) {
        const bit = part.trim();
        if (bit === '') continue;
        const sides = bit.split(/\s+as\s+/);
        const name = (sides[1] ?? sides[0]).trim();
        if (new RegExp(`^${IDENT}$`).test(name)) add(symbols, name, 'const', lineNo, raw, 1);
      }
    } else if ((m = line.match(new RegExp(`^(?:export\\s+)?(?:async\\s+)?function\\s*\\*?\\s*(${IDENT})`)))) {
      add(symbols, m[1], 'function', lineNo, raw, line.startsWith('export ') ? 1 : 0);
    } else if ((m = line.match(new RegExp(`^(?:export\\s+)?(?:abstract\\s+)?class\\s+(${IDENT})`)))) {
      add(symbols, m[1], 'class', lineNo, raw, line.startsWith('export ') ? 1 : 0);
    }
  });
  return { symbols, imports: scriptSpecifiers(text) };
}

const KT_MOD = '(?:public|private|internal|protected|open|data|sealed|abstract|enum|inner|value|annotation|suspend|override|operator|inline)';

function kotlin(text) {
  return scan(text, (line, raw, lineNo, symbols, imports) => {
    const imp = line.match(/^import\s+([\w.]+)/);
    if (imp) imports.push(imp[1]);
    const m = line.match(new RegExp(`^(?:${KT_MOD}\\s+)*(class|interface|object|fun)\\s+(${IDENT})`));
    if (!m) return;
    const head = line.slice(0, line.indexOf(m[2]));
    const exported = !/\b(?:private|internal)\b/.test(head);
    add(symbols, m[2], m[1] === 'fun' ? 'function' : m[1], lineNo, raw, exported);
  });
}

function java(text) {
  return scan(text, (line, raw, lineNo, symbols, imports) => {
    const imp = line.match(/^import\s+(?:static\s+)?([\w.]+)\s*;/);
    if (imp) imports.push(imp[1]);
    const m = line.match(new RegExp(`^(public\\s+)?(?:(?:abstract|final|sealed|static)\\s+)*(class|interface|enum|record)\\s+(${IDENT})`));
    if (!m) return;
    add(symbols, m[3], m[2], lineNo, raw, m[1] ? 1 : 0);
  });
}

function python(text) {
  return scan(text, (line, raw, lineNo, symbols, imports) => {
    if (raw[0] === ' ' || raw[0] === '\t') return;
    const from = line.match(/^from\s+(\S+)\s+import\s+(.+)/);
    const imp = line.match(/^import\s+(\S+)/);
    if (from) {
      if (from[1] === '.') {
        for (const part of from[2].split(',')) {
          const name = part.trim().split(/\s+as\s+/)[0].trim();
          if (name !== '' && name !== '*') imports.push(`./${name}`);
        }
      } else imports.push(from[1]);
    } else if (imp) imports.push(imp[1].replace(/,$/, ''));
    let m;
    if ((m = line.match(new RegExp(`^(?:async\\s+)?def\\s+(${IDENT})`)))) {
      add(symbols, m[1], 'function', lineNo, raw, m[1].startsWith('_') ? 0 : 1);
    } else if ((m = line.match(new RegExp(`^class\\s+(${IDENT})`)))) {
      add(symbols, m[1], 'class', lineNo, raw, m[1].startsWith('_') ? 0 : 1);
    }
  });
}

function go(text) {
  return scan(text, (line, raw, lineNo, symbols, imports, state) => {
    if (line === 'import (') {
      state.group = true;
      return;
    }
    if (state.group) {
      if (line === ')') state.group = false;
      else {
        const q = line.match(/"([^"]+)"/);
        if (q) imports.push(q[1]);
      }
      return;
    }
    const one = line.match(/^import\s+"([^"]+)"/);
    if (one) imports.push(one[1]);
    const fn = line.match(new RegExp(`^func\\s+(?:\\([^)]*\\)\\s*)?(${IDENT})`));
    const type = line.match(new RegExp(`^type\\s+(${IDENT})`));
    const name = fn?.[1] ?? type?.[1];
    if (!name) return;
    const exported = name[0] !== name[0].toLowerCase();
    add(symbols, name, fn ? 'function' : 'type', lineNo, raw, exported);
  });
}

function rust(text) {
  return scan(text, (line, raw, lineNo, symbols, imports) => {
    const use = line.match(/^use\s+([^;{]+)/);
    if (use) imports.push(use[1].trim());
    if (/^pub\s*\(/.test(line)) return;
    const pub = line.match(new RegExp(`^pub\\s+(?:async\\s+)?(fn|struct|enum|trait|type|const|mod)\\s+(${IDENT})`));
    if (pub) {
      add(symbols, pub[2], pub[1] === 'fn' ? 'function' : pub[1], lineNo, raw, 1);
      return;
    }
    const fn = line.match(new RegExp(`^(?:async\\s+)?fn\\s+(${IDENT})`));
    if (fn) add(symbols, fn[1], 'function', lineNo, raw, 0);
  });
}

function swift(text) {
  return scan(text, (line, raw, lineNo, symbols, imports) => {
    const imp = line.match(/^import\s+(\S+)/);
    if (imp) imports.push(imp[1]);
    const m = line.match(new RegExp(`^(?:(public|open|internal|private|fileprivate)\\s+)?(?:(?:static|class|final|override)\\s+)*(func|class|struct|enum|protocol|actor)\\s+(${IDENT})`));
    if (!m) return;
    add(symbols, m[3], m[2] === 'func' ? 'function' : m[2], lineNo, raw, m[1] === 'public' || m[1] === 'open' ? 1 : 0);
  });
}

function dart(text) {
  return scan(text, (line, raw, lineNo, symbols, imports) => {
    const imp = line.match(/^import\s+['"]([^'"]+)['"]/);
    if (imp) imports.push(imp[1]);
    const type = line.match(new RegExp(`^(?:class|enum|mixin|extension|typedef)\\s+(${IDENT})`));
    if (type) {
      add(symbols, type[1], 'class', lineNo, raw, type[1].startsWith('_') ? 0 : 1);
      return;
    }
    const fn = line.match(new RegExp(`^(?!if\\b|for\\b|while\\b|switch\\b|catch\\b)(?:[\\w.?<>]+\\s+)+(${IDENT})\\s*\\(`));
    if (fn && raw[0] !== ' ' && raw[0] !== '\t') add(symbols, fn[1], 'function', lineNo, raw, fn[1].startsWith('_') ? 0 : 1);
  });
}

function ruby(text) {
  return scan(text, (line, raw, lineNo, symbols, imports) => {
    const req = line.match(/^require(?:_relative)?\s+['"]([^'"]+)['"]/);
    if (req) imports.push(req[1]);
    if (raw[0] === ' ' || raw[0] === '\t') return;
    const type = line.match(/^(class|module)\s+([A-Z]\w*)/);
    if (type) {
      add(symbols, type[2], type[1], lineNo, raw, 1);
      return;
    }
    const fn = line.match(/^def\s+(?:self\.)?([A-Za-z_][\w?!]*)/);
    if (fn) add(symbols, fn[1], 'function', lineNo, raw, 1);
  });
}

function csharp(text) {
  return scan(text, (line, raw, lineNo, symbols, imports) => {
    const use = line.match(/^using\s+([A-Za-z0-9_.]+)\s*;/);
    if (use) imports.push(use[1]);
    const m = line.match(new RegExp(`^(?:(public|private|internal|protected)\\s+)?(?:(?:static|sealed|abstract|partial|readonly)\\s+)*(class|interface|enum|record|struct)\\s+(${IDENT})`));
    if (!m) return;
    add(symbols, m[3], m[2], lineNo, raw, m[1] === 'public' ? 1 : 0);
  });
}

/**
 * One row per language this tool states a position on: the extractor that reads it, and
 * whether its import lines become graph edges, `resolved`, or are not read at all, `none`.
 * A language no row names has no extractor and reads as `none`. The `none` rows are the
 * languages the shipped ecosystem records name without an extractor, so that leaving one out
 * is a decision the suite asks for and not a gap nobody saw.
 *
 * @type {Record<string, {extract?: (text: string) => object, imports: 'resolved'|'none'}>}
 */
const LANGUAGES = {
  javascript: { extract: script, imports: 'resolved' },
  typescript: { extract: script, imports: 'resolved' },
  kotlin: { extract: kotlin, imports: 'resolved' },
  java: { extract: java, imports: 'resolved' },
  python: { extract: python, imports: 'resolved' },
  go: { extract: go, imports: 'resolved' },
  rust: { extract: rust, imports: 'resolved' },
  swift: { extract: swift, imports: 'resolved' },
  dart: { extract: dart, imports: 'resolved' },
  ruby: { extract: ruby, imports: 'resolved' },
  csharp: { extract: csharp, imports: 'resolved' },
  c: { imports: 'none' },
  cpp: { imports: 'none' },
  erlang: { imports: 'none' },
  fsharp: { imports: 'none' },
  hcl: { imports: 'none' },
  php: { imports: 'none' },
};

/** Whether the graph carries a language's imports: a file in any other is invisible to it. */
export function importsOf(lang) {
  return Object.hasOwn(LANGUAGES, lang) ? LANGUAGES[lang].imports : 'none';
}

/** The languages whose imports this tool reads, in declaration order. */
export const IMPORT_LANGUAGES = Object.freeze(Object.keys(LANGUAGES).filter((lang) => LANGUAGES[lang].imports === 'resolved'));

/** The languages a row declares, so a test can hold them against the ecosystem records. */
export const DECLARED_LANGUAGES = Object.freeze(Object.keys(LANGUAGES));
