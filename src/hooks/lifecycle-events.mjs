// The lifecycle event table, kept apart from the runner so profiles.mjs can derive
// EVENT_KEYS from it: lifecycle.mjs imports the dispatcher, the dispatcher imports
// profiles.mjs, so a table living in lifecycle.mjs would be a cycle.

const SLICE_FIELDS = [
  'session',
  'slice.id', 'slice.key', 'slice.title', 'slice.kind',
  'slice.doc', 'slice.lane', 'slice.tier', 'slice.wave',
  'slice.branch', 'slice.worktree', 'slice.base',
  'slice.from', 'slice.to',
];

const COMMON_FIELDS = ['event', 'phase', 'action', 'root', 'repo'];

// One row per action; `base` is where the hook runs by default, per phase. The caller
// decides the real directory, because only the command knows its worktree.
const ACTIONS = [
  {
    action: 'slice.start',
    base: { pre: 'root', post: 'worktree' },
    fields: SLICE_FIELDS,
  },
  {
    action: 'slice.finish',
    base: { pre: 'worktree', post: 'root' },
    fields: [...SLICE_FIELDS, 'slice.strategy', 'slice.type'],
    post: ['slice.sha', 'slice.merge'],
  },
  {
    action: 'slice.abandon',
    base: { pre: 'worktree', post: 'root' },
    fields: [...SLICE_FIELDS, 'slice.force'],
  },
  {
    action: 'plan.new',
    base: { pre: 'root', post: 'root' },
    fields: ['plan.title', 'plan.kind', 'plan.shape', 'plan.template', 'plan.path'],
  },
  {
    action: 'plan.add',
    base: { pre: 'root', post: 'root' },
    fields: [
      'plan.path',
      'slice.id', 'slice.title', 'slice.lane', 'slice.tier', 'slice.wave',
      'slice.depends', 'slice.reviewer', 'slice.doc', 'slice.from', 'slice.to',
    ],
  },
  {
    action: 'plan.done',
    base: { pre: 'root', post: 'root' },
    fields: ['plan.path', 'slice.id', 'slice.doc', 'slice.from', 'slice.to', 'slice.sha', 'slice.test', 'slice.note'],
  },
  {
    action: 'plan.archive',
    base: { pre: 'root', post: 'root' },
    fields: ['plan.path', 'plan.to', 'plan.rows', 'plan.unfinished', 'plan.forced'],
  },
];

const camel = (words) => words.map((w, i) => (i === 0 ? w : w[0].toUpperCase() + w.slice(1))).join('');

function buildRows() {
  const rows = [];
  for (const spec of ACTIONS) {
    const words = spec.action.split('.');
    for (const phase of ['pre', 'post']) {
      rows.push(
        Object.freeze({
          event: [phase, ...words].join('-'),
          key: camel([phase, ...words]),
          action: spec.action,
          phase,
          base: spec.base[phase],
          fields: Object.freeze([...COMMON_FIELDS, ...spec.fields, ...(phase === 'post' ? (spec.post ?? []) : [])]),
        }),
      );
    }
  }
  return Object.freeze(rows);
}

export const LIFECYCLE_EVENTS = buildRows();

const BY_EVENT = new Map(LIFECYCLE_EVENTS.map((row) => [row.event, row]));

/** The row for an event name, or null when it is not a lifecycle event. */
export function lifecycleEvent(name) {
  return BY_EVENT.get(name) ?? null;
}

/** The pre and post rows of an action; null for an action the table does not know. */
export function lifecycleEvents(action) {
  const pre = LIFECYCLE_EVENTS.find((row) => row.action === action && row.phase === 'pre');
  const post = LIFECYCLE_EVENTS.find((row) => row.action === action && row.phase === 'post');
  return pre === undefined ? null : { pre, post };
}
