// The Board's view-model: tracker rows as cards, lanes as columns, dependencies as edges.
//
// All values arrive from the board payload, which is `plan status` plus `plan next` and the
// worktree/lease readers. This module only groups and renders them; it does not read a
// tracker or a state file itself.

import { badge, card, emptyState, escapeHtml } from './components.js';

const STATE_TONES = {
  complete: 'ok',
  done: 'ok',
  accepted: 'warn',
  'in progress': 'accent',
  'to review': 'accent',
  blocked: 'bad',
  prompt: 'accent',
  queued: 'neutral',
};

function laneOf(slice) {
  return slice.lane || 'unlaned';
}

function stateTone(state) {
  return STATE_TONES[String(state ?? '').toLowerCase()] ?? 'neutral';
}

function keyOf(slice) {
  return slice?.key ?? slice?.id ?? '';
}

function compareSliceId(a, b) {
  const ma = /^([A-Za-z_-]*)(\d+)(.*)$/.exec(String(a?.id ?? ''));
  const mb = /^([A-Za-z_-]*)(\d+)(.*)$/.exec(String(b?.id ?? ''));
  if (ma && mb && ma[1].toLowerCase() === mb[1].toLowerCase()) {
    const na = Number(ma[2]);
    const nb = Number(mb[2]);
    if (na !== nb) return na - nb;
    if (ma[3] !== mb[3]) return ma[3].localeCompare(mb[3]);
  }
  const byId = String(a?.id ?? '').localeCompare(String(b?.id ?? ''));
  if (byId !== 0) return byId;
  return keyOf(a).localeCompare(keyOf(b));
}

/**
 * Dependency keys for a slice.
 *
 * Uses canonical `resolvedDeps` when the board payload provides them (handling multi-separator,
 * wave, and cross-document dependencies without ambiguity), falling back to multi-separator
 * token splitting for plain row objects.
 */
export function dependenciesOf(slice) {
  if (Array.isArray(slice?.resolvedDeps)) {
    return slice.resolvedDeps.map((dep) => dep?.key ?? dep?.id ?? '').filter(Boolean);
  }
  const raw = slice?.dependsOn;
  if (Array.isArray(raw)) {
    return raw.map((id) => String(id).trim()).filter((id) => id && !['—', '-', 'n/a'].includes(id.toLowerCase()));
  }
  return String(raw ?? '')
    .split(/[,;\s]+/)
    .map((id) => id.trim())
    // The tracker writes "none" as an em dash (or one of its common spellings); it is
    // not a dependency named after punctuation.
    .filter((id) => id && !['—', '-', 'n/a'].includes(id.toLowerCase()));
}

/** Dependency edges that name a row the board actually carries, keyed canonically. */
export function dependencyEdges(slices) {
  const knownKeys = new Set(slices.map((slice) => keyOf(slice)));
  const byId = new Map();
  for (const slice of slices) {
    const list = byId.get(slice.id) ?? [];
    list.push(keyOf(slice));
    byId.set(slice.id, list);
  }
  const edges = [];
  for (const slice of slices) {
    const from = keyOf(slice);
    if (Array.isArray(slice?.resolvedDeps)) {
      for (const dep of slice.resolvedDeps) {
        const target = dep?.key ?? dep?.id;
        if (target && knownKeys.has(target)) {
          edges.push({ from, to: target });
        } else if (dep?.id && byId.get(dep.id)?.length === 1) {
          edges.push({ from, to: byId.get(dep.id)[0] });
        }
      }
      continue;
    }
    for (const to of dependenciesOf(slice)) {
      if (knownKeys.has(to)) {
        edges.push({ from, to });
      } else if (byId.get(to)?.length === 1) {
        edges.push({ from, to: byId.get(to)[0] });
      }
    }
  }
  return edges;
}

/** The active claim covering a slice, by its canonical key, explicit slice id, or worktree path. */
function leaseFor(slice, leases) {
  const worktree = `/worktrees/${slice.id.toLowerCase()}`;
  return leases.find(
    (lease) =>
      (lease.kind === 'slice' &&
        ((lease.key && slice.key && lease.key === slice.key) ||
          String(lease.slice ?? '').toLowerCase() === slice.id.toLowerCase())) ||
      (typeof lease.path === 'string' && lease.path.endsWith(worktree)),
  ) ?? null;
}

function worktreeFor(slice, worktrees) {
  const id = slice.id.toLowerCase();
  return worktrees.find((worktree) => worktree.id.toLowerCase() === id) ?? null;
}

function timeLabel(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : 'unknown expiry';
}

function chip(label, tone = 'neutral') {
  return `<span class="board-chip">${badge(label, tone)}</span>`;
}

function cardFor(slice, { nextKey, leases, worktrees, brief }) {
  const sliceKey = keyOf(slice);
  const isNext = nextKey !== null && (sliceKey === nextKey || (slice.key === undefined && slice.id === nextKey));
  const lease = leaseFor(slice, leases);
  const worktree = worktreeFor(slice, worktrees);
  const chips = [
    worktree ? chip(`worktree ${worktree.path}`, 'accent') : '',
    lease ? chip(`lease ${lease.session} until ${timeLabel(lease.expiresAt)}`, 'warn') : '',
  ].join('');
  const dependsOn = dependenciesOf(slice);
  const depends = dependsOn.length
    ? `depends on ${dependsOn.map((id) => escapeHtml(id)).join(', ')}`
    : 'no dependencies';
  const briefBody = brief
    ? `<pre class="board-brief">${escapeHtml(brief)}</pre>`
    : '<p class="empty-hint">No brief for this slice.</p>';
  const cycleClass = slice.inCycle ? ' board-cycle' : '';
  return `<details class="board-card board-state-${stateTone(slice.state)}${isNext ? ' board-next' : ''}${cycleClass}" data-slice="${escapeHtml(slice.id)}" data-slice-key="${escapeHtml(sliceKey)}"${isNext ? ' open' : ''}>
    <summary>
      <span class="board-id">${escapeHtml(slice.id)}</span>
      <span class="board-title">${escapeHtml(slice.title || slice.id)}</span>
      ${badge(slice.state ?? 'unknown', stateTone(slice.state))}
      ${slice.kind === 'prompt' ? badge('prompt', 'accent') : ''}
      ${slice.inCycle ? badge('cycle', 'bad') : ''}
      ${isNext ? badge('next', 'accent') : ''}
    </summary>
    <div class="board-detail">
      <p class="board-meta">${escapeHtml(slice.doc ?? '')}${slice.tier ? ` · ${escapeHtml(slice.tier)}` : ''} · ${escapeHtml(depends)}</p>
      <div class="board-chips">${chips || '<span class="empty-hint">no worktree or lease</span>'}</div>
      ${briefBody}
      <p class="board-commands"><code>simt slice start ${escapeHtml(slice.id)}</code> <code>simt slice finish ${escapeHtml(slice.id)}</code></p>
    </div>
  </details>`;
}

/** Render the board. A plan-reader refusal is the room's refusal; it is never an empty board. */
export function board(payload) {
  if (!payload?.ok) {
    return `<section class="refusal" role="alert"><h2>Refused</h2><p class="refusal-error">${escapeHtml(payload?.error ?? 'the plan reader refused')}</p><p class="refusal-remedy"><span class="refusal-label">remedy</span> ${escapeHtml(payload?.remedy ?? 'run: simt plan status')}</p></section>`;
  }
  const trackedSlices = payload.slices ?? [];
  const promptSlices = payload.promptSlices ?? [];
  const activeTracked = trackedSlices.some((slice) => !slice.archived)
    ? trackedSlices.filter((slice) => !slice.archived)
    : trackedSlices;
  const archivedCount = trackedSlices.length - activeTracked.length;
  const slices = [...activeTracked, ...promptSlices];
  if (slices.length === 0) {
    return emptyState({ title: 'No tracker rows', hint: 'Run simt plan status to see what the board would read.' });
  }
  const byKey = new Map(slices.map((slice) => [keyOf(slice), slice]));
  const lanes = [...new Set(slices.map(laneOf))].sort();
  const edges = dependencyEdges(slices);
  const nextSlice = payload.next?.next ?? null;
  const nextKey = nextSlice ? (nextSlice.key ?? nextSlice.id ?? null) : null;
  const cycles = payload.cycles ?? payload.next?.cycles ?? [];
  const columns = lanes
    .map((lane) => {
      const rows = slices
        .filter((slice) => laneOf(slice) === lane)
        .sort(compareSliceId);
      return `<section class="board-lane" aria-labelledby="board-lane-${escapeHtml(lane)}">
        <h2 id="board-lane-${escapeHtml(lane)}">${escapeHtml(lane)} <span class="board-count">${rows.length}</span></h2>
        ${rows.map((slice) => {
          const sliceKey = keyOf(slice);
          const brief = payload.briefs?.[sliceKey] ?? payload.briefs?.[slice.id] ?? null;
          return cardFor(slice, { nextKey, leases: payload.leases ?? [], worktrees: payload.worktrees ?? [], brief });
        }).join('')}
      </section>`;
    })
    .join('');
  const edgeList = edges.length
    ? `<ul class="board-edges" aria-label="dependency edges">${edges.map((edge) => {
        const fromId = byKey.get(edge.from)?.id ?? edge.from;
        const toId = byKey.get(edge.to)?.id ?? edge.to;
        return `<li data-from="${escapeHtml(fromId)}" data-to="${escapeHtml(toId)}" data-from-key="${escapeHtml(edge.from)}" data-to-key="${escapeHtml(edge.to)}">${escapeHtml(edge.from)} → ${escapeHtml(edge.to)}</li>`;
      }).join('')}</ul>`
    : '<p class="empty-hint">No dependency edges between these rows.</p>';
  const cycleCard = cycles.length > 0
    ? card({
        title: 'Dependency cycles',
        body: `<ul class="board-cycles" aria-label="dependency cycles">${cycles.map((entry) => {
          const chain = Array.isArray(entry.chain) ? entry.chain.join(' → ') : String(entry);
          return `<li>${escapeHtml(chain)}</li>`;
        }).join('')}</ul>`,
      })
    : '';
  const leaseError = payload.leasesError
    ? `<p class="slot-error">Leases unreadable: ${escapeHtml(payload.leasesError)}</p>`
    : '';
  const archivedChip = archivedCount > 0 ? ` ${badge(`${archivedCount} archived`, 'neutral')}` : '';
  const cycleChip = cycles.length > 0 ? ` ${badge(`${cycles.length} cycles`, 'bad')}` : '';
  return `${card({
    title: 'The Board',
    body: `<p class="board-intro">Every tracker row as a card: lanes are columns, tier is weight, and the next ready slice wears the accent. ${badge(`${edges.length} edges`, 'neutral')} ${badge(`${payload.leases?.length ?? 0} leases`, 'neutral')} ${badge(`${payload.worktrees?.length ?? 0} worktrees`, 'neutral')}${archivedChip}${cycleChip}</p>${leaseError}<div class="board">${columns}</div>`,
  })}${cycleCard}${card({ title: 'Dependencies', body: edgeList })}${card({
    title: 'How this was computed',
    body: '<p class="computed">read <code>simt plan status --json</code>, <code>simt plan next --json</code>, <code>.simt/local/slices/</code>, <code>.simt/local/worktrees/</code> and <code>.simt/local/leases.json</code>; card details use the tracker row and a brief when one exists.</p>',
  })}`;
}
