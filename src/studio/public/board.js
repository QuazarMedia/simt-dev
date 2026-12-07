import { badge, card, emptyState, escapeHtml } from './components.js';
const TONES = { complete: 'ok', fixed: 'ok', done: 'ok', accepted: 'warn', 'in progress': 'accent', 'to review': 'accent', blocked: 'bad', prompt: 'accent', queued: 'neutral' };
const NONE = new Set(['—', '-', 'n/a']);
const laneOf = (s) => s.lane || 'unlaned';
const toneOf = (s) => TONES[String(s ?? '').toLowerCase()] ?? 'neutral';
const keyOf = (s) => s?.key ?? s?.id ?? '';
const esc = escapeHtml;

function cmpId(a, b) {
  const ma = /^([A-Za-z_-]*)(\d+)(.*)$/.exec(String(a?.id ?? ''));
  const mb = /^([A-Za-z_-]*)(\d+)(.*)$/.exec(String(b?.id ?? ''));
  if (ma && mb && ma[1].toLowerCase() === mb[1].toLowerCase()) {
    const d = Number(ma[2]) - Number(mb[2]);
    if (d !== 0) return d;
    if (ma[3] !== mb[3]) return ma[3].localeCompare(mb[3]);
  }
  return String(a?.id ?? '').localeCompare(String(b?.id ?? '')) || keyOf(a).localeCompare(keyOf(b));
}

export function dependenciesOf(s) {
  if (Array.isArray(s?.resolvedDeps)) return s.resolvedDeps.map((d) => d?.key ?? d?.id ?? '').filter(Boolean);
  const raw = s?.dependsOn;
  return (Array.isArray(raw) ? raw : String(raw ?? '').split(/[,;\s]+/))
    .map((v) => String(v).trim())
    .filter((v) => v && !NONE.has(v.toLowerCase()));
}

export function dependencyEdges(slices) {
  const known = new Set(slices.map(keyOf));
  const byId = new Map();
  for (const s of slices) {
    const l = byId.get(s.id) ?? [];
    l.push(keyOf(s));
    byId.set(s.id, l);
  }
  const out = [];
  for (const s of slices) {
    const from = keyOf(s);
    const deps = Array.isArray(s?.resolvedDeps)
      ? s.resolvedDeps.map((d) => [d?.key ?? d?.id, d?.id])
      : dependenciesOf(s).map((to) => [to, to]);
    for (const [k, id] of deps) {
      if (k && known.has(k)) out.push({ from, to: k });
      else if (id && byId.get(id)?.length === 1) out.push({ from, to: byId.get(id)[0] });
    }
  }
  return out;
}

const leaseFor = (s, ls) => ls.find((l) => (l.kind === 'slice' && ((l.key && s.key && l.key === s.key) || String(l.slice ?? '').toLowerCase() === s.id.toLowerCase())) || (typeof l.path === 'string' && l.path.endsWith(`/worktrees/${s.id.toLowerCase()}`))) ?? null;
const wtFor = (s, wts) => wts.find((w) => w.id.toLowerCase() === s.id.toLowerCase()) ?? null;
const ts = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : 'unknown expiry');
const chip = (l, t = 'neutral') => `<span class="board-chip">${badge(l, t)}</span>`;

function cardFor(s, { nextKey, leases, wts, brief }) {
  const sk = keyOf(s);
  const nxt = nextKey !== null && (sk === nextKey || (s.key === undefined && s.id === nextKey));
  const l = leaseFor(s, leases);
  const wt = wtFor(s, wts);
  const chips = (wt ? chip(`worktree ${wt.path}`, 'accent') : '') + (l ? chip(`lease ${l.session} until ${ts(l.expiresAt)}`, 'warn') : '');
  const deps = dependenciesOf(s);
  const depTxt = deps.length ? `depends on ${deps.map(esc).join(', ')}` : 'no dependencies';
  const briefHtml = brief ? `<pre class="board-brief">${esc(brief)}</pre>` : '<p class="empty-hint">No brief for this slice.</p>';
  const tone = toneOf(s.state);
  return `<details class="board-card board-state-${tone}${nxt ? ' board-next' : ''}${s.inCycle ? ' board-cycle' : ''}" data-slice="${esc(s.id)}" data-slice-key="${esc(sk)}"${nxt ? ' open' : ''}><summary><span class="board-id">${esc(s.id)}</span><span class="board-title">${esc(s.title || s.id)}</span>${badge(s.state ?? 'unknown', tone)}${s.kind === 'prompt' ? badge('prompt', 'accent') : ''}${s.inCycle ? badge('cycle', 'bad') : ''}${nxt ? badge('next', 'accent') : ''}</summary><div class="board-detail"><p class="board-meta">${esc(s.doc ?? '')}${s.tier ? ` · ${esc(s.tier)}` : ''} · ${esc(depTxt)}</p><div class="board-chips">${chips || '<span class="empty-hint">no worktree or lease</span>'}</div>${briefHtml}<p class="board-commands"><code>simt slice start ${esc(s.id)}</code> <code>simt slice finish ${esc(s.id)}</code></p></div></details>`;
}

export function board(p) {
  if (!p?.ok) {
    return `<section class="refusal" role="alert"><h2>Refused</h2><p class="refusal-error">${esc(p?.error ?? 'the plan reader refused')}</p><p class="refusal-remedy"><span class="refusal-label">remedy</span> ${esc(p?.remedy ?? 'run: simt plan status')}</p></section>`;
  }
  const tracked = p.slices ?? [];
  const active = tracked.some((s) => !s.archived) ? tracked.filter((s) => !s.archived) : tracked;
  const arch = tracked.length - active.length;
  const slices = [...active, ...(p.promptSlices ?? [])];
  if (slices.length === 0) return emptyState({ title: 'No tracker rows', hint: 'Run simt plan status to see what the board would read.' });
  const byKey = new Map(slices.map((s) => [keyOf(s), s]));
  const lanes = [...new Set(slices.map(laneOf))].sort();
  const edges = dependencyEdges(slices);
  const next = p.next?.next ?? null;
  const nextKey = next ? (next.key ?? next.id ?? null) : null;
  const cycles = p.cycles ?? p.next?.cycles ?? [];
  const cols = lanes.map((lane) => {
    const rows = slices.filter((s) => laneOf(s) === lane).sort(cmpId);
    const cards = rows.map((s) => cardFor(s, { nextKey, leases: p.leases ?? [], wts: p.worktrees ?? [], brief: p.briefs?.[keyOf(s)] ?? p.briefs?.[s.id] ?? null })).join('');
    return `<section class="board-lane" aria-labelledby="board-lane-${esc(lane)}"><h2 id="board-lane-${esc(lane)}">${esc(lane)} <span class="board-count">${rows.length}</span></h2>${cards}</section>`;
  }).join('');
  const eList = edges.length
    ? `<ul class="board-edges" aria-label="dependency edges">${edges.map((e) => `<li data-from="${esc(byKey.get(e.from)?.id ?? e.from)}" data-to="${esc(byKey.get(e.to)?.id ?? e.to)}" data-from-key="${esc(e.from)}" data-to-key="${esc(e.to)}">${esc(e.from)} → ${esc(e.to)}</li>`).join('')}</ul>`
    : '<p class="empty-hint">No dependency edges between these rows.</p>';
  const cycCard = cycles.length > 0 ? card({ title: 'Dependency cycles', body: `<ul class="board-cycles" aria-label="dependency cycles">${cycles.map((c) => `<li>${esc(Array.isArray(c.chain) ? c.chain.join(' → ') : String(c))}</li>`).join('')}</ul>` }) : '';
  const lErr = p.leasesError ? `<p class="slot-error">Leases unreadable: ${esc(p.leasesError)}</p>` : '';
  const extra = (arch > 0 ? ` ${badge(`${arch} archived`, 'neutral')}` : '') + (cycles.length > 0 ? ` ${badge(`${cycles.length} cycles`, 'bad')}` : '');
  return card({ title: 'The Board', body: `<p class="board-intro">Every tracker row as a card: lanes are columns, tier is weight, and the next ready slice wears the accent. ${badge(`${edges.length} edges`, 'neutral')} ${badge(`${p.leases?.length ?? 0} leases`, 'neutral')} ${badge(`${p.worktrees?.length ?? 0} worktrees`, 'neutral')}${extra}</p>${lErr}<div class="board">${cols}</div>` })
    + cycCard
    + card({ title: 'Dependencies', body: eList })
    + card({ title: 'How this was computed', body: '<p class="computed">read <code>simt plan status --json</code>, <code>simt plan next --json</code>, <code>.simt/local/slices/</code>, <code>.simt/local/worktrees/</code> and <code>.simt/local/leases.json</code>; card details use the tracker row and a brief when one exists.</p>' });
}
