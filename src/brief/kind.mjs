// What a task is, and which part of the command card that kind needs.
//
// A classification nobody can audit is an opinion. Every branch below names the pattern
// it matched and the field it matched in, and `--explain` prints exactly that, so "why is
// this a bugfix" has an answer that is a string rather than a shrug.
//
// Nothing here reads a clock, the environment or the network. The same task text and the
// same paths give the same kind on every machine, which is the first property the packet
// needs: byte-stable input, byte-stable output.
//
// `classifyIntent` is the v2 reading of the same question, and it returns a vector rather
// than a label. "Fix the docs" is one task with two true descriptions, and "document the
// mutation" is a third: it needs the state observed and does not need it changed. A single
// label forces a choice between them, and the choice is invisible to the reader. `kind`
// stays exactly as it was beside the vector, because a client that reads one label must
// keep working when the tool learns to read several.

/**
 * The kinds a brief knows.
 *
 * `feature`, `bugfix`, `refactor` and `docs` change the tree, and the four of them were
 * once the whole list. A task that changes nothing the tree carries had no kind: reading
 * to find out, running what is already declared, and writing prose that is not a
 * document each fell back to `feature` and were told to run the build.
 */
const KINDS = ['bugfix', 'feature', 'refactor', 'docs', 'research', 'chore', 'writing'];

/**
 * The default kind is the widest one, and that is deliberate.
 *
 * Guessing `feature` for a task that was really a docs change costs the reader a couple
 * of commands they did not need. Guessing `docs` for a task that was really a feature
 * costs them the build command they did need, and they have no way to notice the
 * absence — the brief looks complete either way.
 */
const DEFAULT_KIND = 'feature';

/**
 * Patterns per kind, tried in this order.
 *
 * The order is the decision. A task that says "fix the docs typo" is a bugfix, not a docs
 * change, because the first pattern that matches wins and `fix` is tried before `docs`.
 * `refactor` is tried before `docs` for the same reason: a rename is a rename even when
 * the file it moves is markdown.
 *
 * The three kinds that change no source file sit where their words are unambiguous:
 *
 *   * `chore` after `bugfix` and before `research`, so "call the API and check the
 *     response" is the chore its verb names. A research phrase names no operation
 *     object, so "investigate the deploy" still reads as an investigation.
 *   * `chore` before `refactor`, so "clean up the build cache" is a chore; a bare "clean
 *     up" still names a refactor, which is why the chore pattern names a cache, an
 *     artifact or a workspace.
 *   * `writing` before `refactor`, so "rewrite the intro" is prose; a "rewrite" with no
 *     text object stays a refactor.
 *
 * `docs` stays last among the text kinds because it is the narrowest: when a task names a
 * document and nothing else, it is a docs change. `docs` and `writing` share their command
 * verbs, so a prose task this table calls by the other name is still told the right
 * commands.
 */
const HINTS = [
  [
    'bugfix',
    [
      /\bfix(?:es|ed|ing)?\b/i,
      /\bbug\b/i,
      /\bregressions?\b/i,
      /\bflaky\b/i,
      /\bcrash(?:es|ed|ing)?\b/i,
      /\bbroken\b/i,
      /\bfail(?:s|ed|ing)?\b/i,
      /\bwrong\b/i,
    ],
  ],
  [
    'chore',
    [
      /\bchores?\b/i,
      // `run-tests.mjs` is a filename, not an instruction to run tests. The guard is the
      // filename characters that join a word to the next one.
      /\b(?:run|runs|running|rerun|re-run|execute|executes|executing)\b(?![-_.])[^.!?]*\b(?:script|command|makefile|target|job|pipeline|workflow|migration|recipe|benchmarks?|bench|tests?|suite|linters?|formatters?|typechecks?)\b/i,
      /\b(?:build|rebuild|compile|recompile)\b[^.!?]*\b(?:project|bundle|package|artifacts?|release|site|app|workspace)\b/i,
      // The article guard keeps a noun phrase out: "the release" in "the plan for the
      // release" is the subject of the plan, not an instruction to cut one. The object
      // guard keeps the verb out when its object is not a release: "release the ONNX
      // session" frees a resource, and it is not a chore.
      /(?<!\bthe )(?<!\ba )(?<!\ban )\b(?:release|publish(?:es|ed|ing)?|deploy(?:s|ed|ing|ment)?|rollback|roll back)\b(?!\s+(?:notes?|docs?|documentation|page|announcement|post|copy))[^.!?]*\b(?:versions?|tags?|build|bundle|packages?|artifacts?|environments?|staging|production|servers?|services?|apps?|site|containers?|branches?|releases?)\b/i,
      /\b(?:install|uninstall|upgrade|downgrade|bump|pin)\b[^.!?]*\b(?:dependenc(?:y|ies)|packages?|versions?|lockfile|toolchain|node)\b/i,
      /\b(?:clean ?up|cleanup|prune|purge|remove|delete)\b[^.!?]*\b(?:artifacts?|cache|dist|build|tmp|temp|logs?|branches?|files?|workspace|node_modules)\b/i,
      /\b(?:call|calls|calling|hit|hits|invoke|invokes|invoking|curl|ping|fetch)\b[^.!?]*\b(?:api|rest|endpoint|webhook|url|service)\b/i,
      /\b(?:restart|stop|start|kill|scale)\b[^.!?]*\b(?:server|service|container|daemon|process|worker|database|instance)\b/i,
    ],
  ],
  [
    'research',
    [
      // "Research" is also a noun: a research document is a document, and a
      // `docs(research):` commit scope is a docs change. The guard drops the noun and
      // keeps the verb, so "Research the rates" and "Research ADR-230" still count.
      /\bresearch(?:es|ed|ing|er)?\b(?![)\]])(?!\s+(?:docs?|document(?:s|ation)?|notes?|papers?|plans?|corpus|panel|evidence|results?|questions?|reports?|tracker|summar(?:y|ies))\b)/i,
      /\binvestigat(?:e|es|ed|ing|ion)\b/i,
      /\bexplor(?:e|es|ed|ing|ation)\b/i,
      /\b(?:probe|probes|probing|survey|surveys|compare|compares|comparing|understand|trace|locate|discover|examine)\b/i,
      /\bcheck(?:s|ed|ing)?\s+(?:whether|if|how|why|where|what|which)\b/i,
      /\b(?:find out|look up|look for|search for|dig into|map out)\b/i,
      /\b(?:gather|collect)\b[^.!?]*\b(?:information|facts|evidence|sources|data)\b/i,
      // Runtime evidence only. "Read the config once at startup" is a change to code, and
      // the config is not evidence of what the running system did.
      /\b(?:check|checks|checking|inspect|inspects|inspecting|read|reading|look at|look through)\b[^.!?]*\b(?:logs?|output|errors?|traces?|stack ?traces?|status|health|metrics|history|responses?|state)\b/i,
    ],
  ],
  [
    'writing',
    [
      /\b(?:write|writes|writing|written|draft|drafts|drafted|drafting|author|authored|authoring|compose|composes|composing|edit|edits|edited|editing|revise|revises|revised|revising|rewrite|rewrites|rewriting|proofread|proofreads|proofreading|polish|polishes|translates?|translated|translating|translation)\b[^.!?]*\b(?:docs?|documentation|readme|changelog|plans?|proposals?|specs?|specification|guides?|posts?|articles?|blog|chapters?|announcements?|emails?|summ(?:ary|aries)|reports?|notes?|copy|prose|text|intro|introduction|description|paragraphs?|sections?|words?|wording)\b/i,
      /\b(?:update|updates|updated|updating)\b[^.!?]*\b(?:plans?|proposals?|drafts?|prose|copy|text|announcements?|articles?|posts?|emails?|chapters?|newsletters?)\b/i,
      /\b(?:prose|copy-?edit(?:ing)?|proofread(?:ing)?|blog posts?|press release|release notes|newsletter|landing page copy|marketing copy)\b/i,
      /\btranslat(?:e|es|ed|ing|ion)\b/i,
    ],
  ],
  [
    'refactor',
    [
      /\brefactor(?:s|ed|ing)?\b/i,
      /\brename(?:s|d)?\b/i,
      /\bextract(?:s|ed|ing)?\b/i,
      /\bdeduplicat(?:e|es|ed|ion)\b/i,
      /\brewrite\b/i,
      /\bclean ?up\b/i,
      // "The trigger moves to 800" is a value change, not a move: the plural form is
      // the one that reads as an intransitive verb. The imperative and the past tense
      // stay, because "move the helper" and "moved the helper" are both refactors.
      /\bmove(?:d)?\b/i,
      /\bsplit\b/i,
    ],
  ],
  [
    'docs',
    [
      /\bdocs?\b/i,
      // A document is documentation when a task names it as the thing to change. The
      // noun alone is not evidence: "two live documents" and "a research document" are
      // objects of a code change, and they used to be read as docs tasks. `documentation`
      // has no second sense, and the past and gerund forms are the verb.
      /\bdocumentation\b/i,
      /\bdocument(?:ed|ing)\b/i,
      // The verb: "document the API", "document what to do when".
      /\bdocument\b(?=\s+(?:the|a|an|this|that|these|those|all|each|every|how|why|what|where|which|our|its|their)\b)/i,
      // A named document: "update the documents", "the document". A count or an
      // adjective before it ("two live documents", "a research document") is a noun
      // phrase, not a target; a determiner plus a code noun ("the document store") is
      // not a document either.
      /\b(?:the|these|those|all|our|your|its|their)\s+documents\b/i,
      /\b(?:the|this|that|our|its|their)\s+document\b(?!\s+(?:store|model|parser|reader|writer|database|db|schema|format|type|object|node|tree|element|handler|service|api|endpoint|layer|manager|builder|loader|renderer|template|component|controller|route|query|corpus|fixture|test)\b)/i,
      /\breadme\b/i,
      /\bchangelog\b/i,
      /\btyp(?:o|os)\b/i,
      /\bcomments?\b/i,
      /\bwording\b/i,
      /\bprose\b/i,
    ],
  ],
];

/** Extensions that are prose rather than code. */
const DOC_EXT = new Set(['md', 'mdx', 'markdown', 'txt', 'rst', 'adoc']);

/** Files whose whole name is prose. `LICENSE` has no extension to look at. */
const DOC_NAMES = new Set(['LICENSE', 'NOTICE', 'COPYING', 'AUTHORS', 'CONTRIBUTING']);

const CONFIG_EXT = new Set(['json', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'properties', 'xml', 'env']);

/** Whether a path is documentation. */
export function isDocPath(path) {
  const name = String(path ?? '').split('/').pop() ?? '';
  if (DOC_NAMES.has(name)) return true;
  const dot = name.lastIndexOf('.');
  return dot > 0 && DOC_EXT.has(name.slice(dot + 1).toLowerCase());
}

/** Whether a path is configuration. */
export function isConfigPath(path) {
  const name = String(path ?? '').split('/').pop() ?? '';
  if (name.startsWith('.env')) return true;
  const dot = name.lastIndexOf('.');
  return dot > 0 && CONFIG_EXT.has(name.slice(dot + 1).toLowerCase());
}

const META_DOC_PATH = /(?:^|\/)(?:decisions|adrs?|plans|research|reviews|archive|backlog|roadmap)\//i;

export function isMetaDocPath(path, decision = null) {
  return Boolean(decision) || (isDocPath(path) && META_DOC_PATH.test(String(path ?? '')));
}

const KIND_PRIORS = Object.freeze({
  default: Object.freeze({ code: 1.18, config: 0.95, docs: 0.90, metaDocs: 0.35, test: 0.0 }),
  docs: Object.freeze({ docs: 1.25, metaDocs: 1.25, code: 0.88, config: 0.85, test: 0.0 }),
  config: Object.freeze({ config: 1.30, code: 1.00, docs: 0.75, metaDocs: 0.35, test: 0.0 }),
  tests: Object.freeze({ test: 1.30, code: 1.05, docs: 0.70, metaDocs: 0.35, config: 0.85 }),
});

export function inferRetrievalIntent(task, { includeTests = false } = {}) {
  const text = String(task ?? '');
  if (
    includeTests
    || /\b(?:add|write|create|update|fix|run)\s+(?:a\s+|the\s+)?(?:regression\s+|unit\s+|integration\s+|smoke\s+)?tests?\b|\btest\s+the\b|\bregression\s+tests?\b|\bunit\s+tests?\b|\btest\s+coverage\b/i.test(text)
  ) {
    return 'tests';
  }
  if (/\b(?:config|configuration|settings?|json|yaml|toml)\b/i.test(text)) {
    return 'config';
  }
  const { kind } = classifyTask(text);
  // Prose is read from the document side, so a writing task takes the docs priors with
  // it: it names text to produce, not source to change.
  if (kind === 'docs' || kind === 'writing' || /\b(?:guide|readme|changelog|adr|decision|ruling)\b|\bplan\s+\d+\b/i.test(text)) return 'docs';
  return 'default';
}

export function kindPriorFor(path, intent = 'default', isTest = false, decision = null) {
  const table = KIND_PRIORS[intent] ?? KIND_PRIORS.default;
  if (isTest) return table.test;
  if (isMetaDocPath(path, decision)) return table.metaDocs;
  if (isDocPath(path)) return table.docs;
  if (isConfigPath(path)) return table.config;
  return table.code;
}

/**
 * The card verbs a kind needs, in the card's own order.
 *
 * `test` is in every list. The command card drops `format`, `typecheck`, `lint` and
 * `build` before it drops `test`, for the reason written in `kernel/card.mjs`: a card
 * that dropped the test command would have dropped the one command it exists to carry. A
 * brief inherits that ruling rather than restating it.
 *
 * A docs change is the narrowest list — there is nothing to build and nothing to
 * type-check — and it still keeps `test`, because a documentation change is not exempt
 * from the command that says the repository still works.
 */
const VERBS_FOR_KIND = {
  bugfix: ['test', 'focused', 'lint', 'format'],
  feature: ['test', 'focused', 'lint', 'format', 'typecheck', 'build'],
  refactor: ['test', 'focused', 'lint', 'format', 'typecheck'],
  docs: ['format', 'lint', 'test'],
  // A research task changes no artifact, so it needs no formatter and no build: the
  // test and the lint say the tree it read is still sound.
  research: ['test', 'lint'],
  // A chore is run rather than written. `build` is the verb it needs that a bugfix does
  // not, and `focused` is not: a script does not have one test to run.
  chore: ['test', 'build', 'lint', 'format'],
  // Prose is checked the way a document is. Same list as `docs`, deliberately: the two
  // names may disagree about a sentence, and they must not disagree about its commands.
  writing: ['format', 'lint', 'test'],
};

/** The card verbs a kind needs. An unknown kind gets the widest list. */
export function cardVerbs(kind) {
  return VERBS_FOR_KIND[kind] ?? VERBS_FOR_KIND[DEFAULT_KIND];
}

/**
 * Classify a task.
 *
 * The evidence comes back with the kind, always. A caller that has to re-derive why a
 * task is a bugfix will disagree with this function eventually, and the disagreement
 * will be invisible — which is the failure mode a reasoning string prevents.
 */
export function classifyTask(task, { paths = [] } = {}) {
  const text = String(task ?? '');
  for (const [kind, patterns] of HINTS) {
    for (const pattern of patterns) {
      if (pattern.test(text)) return { kind, basis: `the task matches ${pattern}` };
    }
  }
  const named = paths.filter((path) => typeof path === 'string' && path.length > 0);
  if (named.length > 0 && named.every(isDocPath)) {
    return { kind: 'docs', basis: `every path named is documentation (${named.length})` };
  }
  return {
    kind: DEFAULT_KIND,
    basis: 'neither the task nor the paths chose a kind, so the widest one is the default',
  };
}

/** The v2 intent vector's schema version. A caller that knows v1 keeps reading `kind`. */
export const INTENT_VERSION = 2;

/** The intents a task can carry at once. Nothing here is a stack name. */
export const INTENTS = Object.freeze(['research', 'generate', 'validate', 'operate', 'change-code']);

/**
 * What a routed task obliges, in the order a report should read them.
 *
 * `effect:authorize` is a requirement to obtain a grant, never a grant. Nothing in this
 * module can produce a permission, which is why the list contains no field that says an
 * effect is allowed.
 */
export const OBLIGATIONS = Object.freeze([
  'intent:discover',
  'sources:read',
  'artifact:validate',
  'artifact:regenerate',
  'state:observe',
  'effect:authorize',
  'code:test',
]);

/** Executable extensions, for the path evidence a task carries with it. */
const CODE_EXT = new Set(['mjs', 'cjs', 'js', 'jsx', 'ts', 'tsx', 'py', 'kt', 'kts', 'java', 'rb', 'go', 'rs', 'sh']);

/** A generator produces an artifact, so its change invalidates that artifact too. */
const GENERATOR_NAME = /(^|[-_.])(?:generate|generator|render|build|export)([-_.]|$)/i;

/** Evidence is bounded so a long path list cannot flood a packet or a report. */
const MAX_EVIDENCE = 8;

/**
 * The task terms each intent listens for. Order is the table's order, not a priority: a
 * rule that matches adds its weight, and a rule that does not adds nothing.
 *
 * The two operation rules are the distinction the slice exists for. `operate-describe`
 * matches a task that talks about an operation and requires its state to be observed;
 * `operate-execute` matches a verb that would change it and adds the requirement to obtain
 * authorization. "Document the mutation" matches the first and not the second, because
 * `document` is not in the execute list.
 */
const RULES = [
  {
    id: 'research-terms',
    intent: 'research',
    weight: 1,
    pattern: /\b(?:research|investigate|compare|survey|gather|find out|look up)\b/i,
    obligations: ['sources:read'],
  },
  {
    id: 'research-explore',
    intent: 'research',
    weight: 1,
    // "Check" alone is an artifact check and stays `validate-terms`. "Check whether" is a
    // question with no artifact named, so it is an investigation.
    pattern: /\b(?:explore|explores|explored|exploring|probe|probes|probing|examine|examines|examining|understand|trace|traces|locate|discovers?|map out|dig into|look for|search for)\b|\bcheck(?:s|ed|ing)?\s+(?:whether|if|how|why|where|what|which)\b/i,
    obligations: ['sources:read'],
  },
  {
    id: 'generate-terms',
    intent: 'generate',
    weight: 1,
    pattern: /\b(?:regenerate|generate|draft|render|produce|publish|write up)\b/i,
    obligations: ['artifact:validate'],
  },
  {
    id: 'document-verb',
    intent: 'generate',
    weight: 1,
    pattern: /\b(?:document|documenting)\b/i,
    obligations: ['artifact:validate'],
  },
  {
    id: 'correct-document',
    intent: 'generate',
    weight: 1,
    pattern: /\b(?:fix|correct|revise|amend|update)\b[^.!?]*\b(?:docs?|documentation|readme|figures?|typos?|wording|prose|chapters?|reports?|rates?)\b/i,
    obligations: ['artifact:validate'],
  },
  {
    id: 'writing-terms',
    intent: 'generate',
    weight: 1,
    // "Write" with no text object is not a writing task: "write a parser" changes code,
    // and "write a test" adds one. The object has to be prose for this rule to fire.
    pattern: /\b(?:write|draft|author|compose|edit|revise|rewrite|proofread|polish|translate)\b[^.!?]*\b(?:docs?|documentation|readme|changelog|plans?|proposals?|specs?|guides?|posts?|articles?|blog|chapters?|announcements?|emails?|summ(?:ary|aries)|reports?|notes?|copy|prose|text|intro|introduction|description|paragraphs?|sections?|words?|wording)\b/i,
    obligations: ['artifact:validate'],
  },
  {
    id: 'writing-plan',
    intent: 'generate',
    weight: 1,
    // "Update" on its own is not an edit of prose: "update the parser" changes code. It
    // is a writing task only when the object is prose, and the list is the text objects
    // the legacy table names.
    pattern: /\b(?:update|updates|updated|updating|revise|revises|revised|revising|edit|edits|edited|editing)\b[^.!?]*\b(?:plans?|proposals?|drafts?|prose|copy|announcements?|articles?|posts?|emails?|chapters?|newsletters?)\b/i,
    obligations: ['artifact:validate'],
  },
  {
    id: 'validate-terms',
    intent: 'validate',
    weight: 1,
    pattern: /\b(?:validate|verify|check|audit|review)\b/i,
    obligations: ['artifact:validate'],
  },
  {
    id: 'operate-describe',
    intent: 'operate',
    weight: 1,
    pattern: /\b(?:document|documenting|describe|explain|inspect|show|read)\b[^.!?]*\b(?:mutations?|operations?|recipes?|endpoints?|objects?|targets?)\b/i,
    obligations: ['state:observe'],
  },
  {
    id: 'operate-execute',
    intent: 'operate',
    weight: 1,
    pattern: /\b(?:apply|create|delete|deploy|provision|execute|invoke|mutate|run)\b[^.!?]*\b(?:mutations?|operations?|recipes?|endpoints?|objects?|targets?|migrations?)\b/i,
    obligations: ['state:observe', 'effect:authorize'],
  },
  {
    id: 'chore-terms',
    intent: 'operate',
    weight: 1,
    // A run that executes what the repository declared changes state, so it obliges an
    // observation and an authorization. The rule says what the task requires; it never
    // says the requirement was granted.
    // The article guard keeps a noun phrase out, as in the legacy table: "the plan for
    // the release" writes about a release and does not cut one.
    pattern: /(?<!\bthe )(?<!\ba )(?<!\ban )\b(?:run|execute|rerun|re-run|build|rebuild|compile|deploy|release|publish|rollback|roll back|install|upgrade|downgrade|restart|stop|start|clean ?up|cleanup|prune|purge|call|invoke|curl|ping)\b(?![-_.])[^.!?]*\b(?:scripts?|commands?|makefile|target|jobs?|pipelines?|workflows?|migrations?|recipes?|benchmarks?|tests?|suite|linters?|formatters?|typechecks?|artifacts?|cache|dist|tmp|temp|logs?|dependencies|packages?|versions?|lockfile|api|rest|endpoints?|webhooks?|server|service|containers?|daemon|process|worker|database|instance|release|deployment)\b/i,
    obligations: ['state:observe', 'effect:authorize'],
  },
  {
    id: 'change-code-terms',
    intent: 'change-code',
    weight: 1,
    pattern: /\b(?:implement|refactor|rename|extract|deduplicate|add a test|unit test)\b/i,
    obligations: ['code:test'],
  },
];

const isText = (value) => typeof value === 'string' && value.length > 0;

/** A bounded, sorted copy of a caller's list: the same input gives the same evidence order. */
function bounded(list) {
  return (Array.isArray(list) ? list.filter(isText) : []).sort().slice(0, MAX_EVIDENCE);
}

function scoreboard() {
  const entries = new Map(INTENTS.map((intent) => [intent, { intent, score: 0, evidence: [] }]));
  const required = new Set();
  return {
    add(intent, weight, basis, obligations = []) {
      const entry = entries.get(intent);
      entry.score += weight;
      entry.evidence.push(basis);
      for (const obligation of obligations) required.add(obligation);
    },
    intents() {
      return [...entries.values()].filter((entry) => entry.score > 0);
    },
    obligations() {
      return OBLIGATIONS.filter((obligation) => required.has(obligation));
    },
  };
}

function extensionOf(path) {
  const name = path.split('/').pop() ?? path;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
}

/**
 * Route a task to the intents it carries, with the evidence for each and what it obliges.
 *
 * @param {string} task
 * @param {{paths?: string[], artifactIds?: string[], operationIds?: string[], override?: string|null}} [options]
 * @returns {{version: number, kind: string, basis: string, intents: {intent: string, score: number, evidence: string[]}[], leaders: string[], ambiguous: boolean, unknown: boolean, obligations: string[], reasons: string[]}}
 */
export function classifyIntent(task, { paths = [], artifactIds = [], operationIds = [], override = null } = {}) {
  if (override !== null && !INTENTS.includes(override)) {
    throw new Error(`override must be one of ${INTENTS.join(', ')}, not ${JSON.stringify(override)}`);
  }
  const text = String(task ?? '');
  const legacy = classifyTask(text, { paths });
  const board = scoreboard();

  for (const rule of RULES) {
    if (rule.pattern.test(text)) board.add(rule.intent, rule.weight, `the task matches ${rule.pattern}`, rule.obligations);
  }

  for (const path of bounded(paths)) {
    if (isDocPath(path)) {
      board.add('generate', 1, `path ${path} is documentation`, ['artifact:validate']);
    } else if (CODE_EXT.has(extensionOf(path))) {
      board.add('change-code', 1, `path ${path} is executable`, ['code:test']);
      // A generator is source that produces an artifact: changing it is a code change and
      // an invalidation of what it generated, which is a different pair of checks from
      // editing the artifact by hand.
      if (GENERATOR_NAME.test(path.split('/').pop() ?? path)) {
        board.add('generate', 1, `path ${path} generates an artifact`, ['artifact:regenerate']);
      }
    }
  }

  // A declared id outranks a guessed term, because the repository said it. Naming an
  // artifact does not say whether it is written or checked; naming an operation does not
  // say whether it is observed or performed. Only the verbs add those requirements.
  for (const id of bounded(artifactIds)) board.add('generate', 2, `artifact ${id} is declared`, ['artifact:validate']);
  for (const id of bounded(operationIds)) board.add('operate', 2, `operation ${id} is declared`, ['state:observe']);

  if (override !== null) board.add(override, 1, `the caller overrode the classification with ${override}`, []);

  const intents = board.intents().sort((a, b) => {
    if (a.intent === override) return -1;
    if (b.intent === override) return 1;
    return b.score - a.score || a.intent.localeCompare(b.intent);
  });

  const unknown = override === null && intents.length === 0;
  const leaders = unknown ? [] : override !== null ? [override] : intents.filter((entry) => entry.score === intents[0].score).map((entry) => entry.intent);
  const ambiguous = !unknown && leaders.length > 1;

  const required = new Set(board.obligations());
  if (unknown || ambiguous) required.add('intent:discover');

  const reasons = intents.flatMap((entry) => entry.evidence.map((basis) => `${entry.intent}: ${basis}`));
  if (override !== null) reasons.push(`routing: the caller's override chose ${override}, and the vector still reports the rest`);
  if (ambiguous) reasons.push(`routing: ${leaders.join(' and ')} are tied, so the task is routed to discovery rather than to one of them`);
  if (unknown) reasons.push('routing: nothing in the task or the paths chose an intent, so the task is routed to discovery');

  return {
    version: INTENT_VERSION,
    kind: legacy.kind,
    basis: legacy.basis,
    intents: intents.map((entry) => ({ ...entry })),
    leaders,
    ambiguous,
    unknown,
    obligations: OBLIGATIONS.filter((obligation) => required.has(obligation)),
    reasons,
  };
}

/**
 * Score a labelled corpus by intent.
 *
 * Precision and recall are reported per intent and then micro-averaged, and a denominator
 * of zero reports `null` rather than a perfect zero - a corpus with no `operate` example
 * proves nothing about `operate`, and a detector that never answers must not look accurate.
 * Ambiguous and unknown examples are listed by name, because a corpus that hides them reads
 * as a cleaner result than it is.
 *
 * @param {{task: string, expect: string|string[], options?: object}[]} corpus
 * @returns {{version: number, examples: number, perIntent: object[], precision: number|null, recall: number|null, ambiguous: object[], unknown: object[]}}
 */
export function evaluateIntent(corpus = []) {
  const rows = new Map(INTENTS.map((intent) => [intent, { intent, expected: 0, predicted: 0, correct: 0 }]));
  const ambiguous = [];
  const unknown = [];
  const entries = Array.isArray(corpus) ? corpus : [];

  // A label outside INTENTS is a broken corpus, not a zero. `rows.get(label)` is
  // undefined, so the old read threw halfway through the counts and the report was
  // lost. Name the task and the label instead, so the corpus can be fixed.
  const badLabels = [];
  for (const entry of entries) {
    const labels = Array.isArray(entry.expect) ? entry.expect : [entry.expect];
    for (const label of labels) {
      if (!rows.has(label)) badLabels.push({ task: String(entry.task ?? ''), expect: label });
    }
  }
  if (badLabels.length > 0) {
    return {
      version: INTENT_VERSION,
      examples: entries.length,
      perIntent: [],
      precision: null,
      recall: null,
      ambiguous: [],
      unknown: [],
      error: {
        code: 'UNKNOWN_INTENT',
        message: `corpus labels that are not intents: ${badLabels
          .map((row) => `${JSON.stringify(row.expect)} in ${JSON.stringify(row.task)}`)
          .join(', ')}`,
        labels: badLabels,
      },
    };
  }

  for (const entry of entries) {
    const expected = new Set(Array.isArray(entry.expect) ? entry.expect : [entry.expect]);
    const result = classifyIntent(entry.task, entry.options ?? {});
    const predicted = new Set(result.intents.map((row) => row.intent));
    if (result.ambiguous) ambiguous.push({ task: entry.task, between: [...result.leaders] });
    if (result.unknown) unknown.push({ task: entry.task });
    for (const intent of expected) rows.get(intent).expected += 1;
    for (const intent of predicted) rows.get(intent).predicted += 1;
    for (const intent of predicted) if (expected.has(intent)) rows.get(intent).correct += 1;
  }

  const ratio = (numerator, denominator) => (denominator === 0 ? null : numerator / denominator);
  const perIntent = [...rows.values()].map((row) => ({
    ...row,
    precision: ratio(row.correct, row.predicted),
    recall: ratio(row.correct, row.expected),
  }));

  return {
    version: INTENT_VERSION,
    examples: entries.length,
    perIntent,
    precision: ratio(perIntent.reduce((sum, row) => sum + row.correct, 0), perIntent.reduce((sum, row) => sum + row.predicted, 0)),
    recall: ratio(perIntent.reduce((sum, row) => sum + row.correct, 0), perIntent.reduce((sum, row) => sum + row.expected, 0)),
    ambiguous,
    unknown,
  };
}

// The widest kind a composite task carries, first. The header must not understate the
// work: a chore needs the build, so a chore beside a bugfix is reported as a chore.
// `writing` and `research` sit above `docs` because each carries a requirement that
// `docs` does not — an artifact to validate, a source to read.
const KIND_REQUIREMENTS = ['feature', 'refactor', 'chore', 'bugfix', 'writing', 'research', 'docs'];

/** Keep each task's legacy kind and intent vector alongside the composite kind. */
export function classifySubtaskIntents(subtasks) {
  const tasks = subtasks.map((task) => {
    const paths = [...new Set(task.anchors.map(({ path }) => path))];
    const intent = task.query.trim() ? classifyIntent(task.query, { paths }) : null;
    return { ...task, intent, commandVerbs: intent ? cardVerbs(intent.kind) : [] };
  });
  const present = new Set(tasks.flatMap(({ intent }) => intent ? [intent.kind] : []));
  const kind = KIND_REQUIREMENTS.find((candidate) => present.has(candidate)) ?? DEFAULT_KIND;
  const required = new Set(tasks.flatMap(({ intent }) => intent?.obligations ?? []));
  return { kind, tasks, obligations: OBLIGATIONS.filter((value) => required.has(value)) };
}

export function subtaskCommands(tasks, card) {
  const byVerb = new Map();
  for (const { id, commandVerbs } of tasks) {
    for (const verb of commandVerbs) {
      const subjects = byVerb.get(verb) ?? [];
      subjects.push(id);
      byVerb.set(verb, subjects);
    }
  }
  const commands = new Map();
  for (const line of card.lines) {
    const subjects = byVerb.get(line.verb);
    if (!subjects || !line.command) continue;
    const key = JSON.stringify([line.command, line.cwd ?? '']);
    const row = commands.get(key) ?? { ...line, verbs: [], subtasks: [] };
    if (!row.verbs.includes(line.verb)) row.verbs.push(line.verb);
    row.subtasks = [...new Set([...row.subtasks, ...subjects])].sort((a, b) => a - b);
    commands.set(key, row);
  }
  const declared = new Set([...commands.values()].flatMap((row) => row.verbs));
  const verbs = cardVerbs(DEFAULT_KIND).filter((verb) => declared.has(verb));
  return { verbs, commands: [...commands.values()] };
}
