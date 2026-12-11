// Stage-1 recall caps and channel registry for retrieval v4 (ADR-274).
//
// Each channel is a declarative record `{ id, qppId?, weight, maxPhi?, produce(context) }`.
// Later v4 slices register additional channels (translation, commit_walk, dense) here
// instead of editing the fusion list in map-v2.mjs.

import { isDocPath } from '../brief/kind.mjs';

export const STAGE1_CAPS = Object.freeze({
  bm25f: 200,
  ccae: 80,
  commit_ir: 80,
  commit_walk: 80,
  translation: 80,
  code_lsa: 80,
  stem: 80,
  resolver: 80,
  pagerank: 80,
  directional: 80,
  coupling: 80,
  embedding: 80,
  output: 200,
});

export function createChannelRegistry(initial = []) {
  const entries = [];
  const registry = {
    register(channel) {
      if (!channel || typeof channel.id !== 'string' || typeof channel.produce !== 'function') {
        throw new Error('channel descriptor requires string id and produce(context)');
      }
      entries.push(channel);
      return registry;
    },
    list() {
      return [...entries];
    },
    async evaluate(context) {
      const lists = [];
      const stage1Pool = new Set();
      for (const channel of entries) {
        const items = (await channel.produce(context)) ?? [];
        if (!Array.isArray(items) || items.length === 0) continue;
        const weight = typeof channel.weight === 'function' ? channel.weight(context) : channel.weight;
        if (!(weight > 0)) continue;
        for (const item of items) {
          const path = typeof item === 'string' ? item : item?.path;
          if (path) stage1Pool.add(path);
        }
        lists.push({
          id: channel.id,
          ...(channel.qppId ? { qppId: channel.qppId } : {}),
          weight,
          ...(channel.maxPhi !== undefined ? { maxPhi: channel.maxPhi } : {}),
          items,
        });
      }
      return { lists, stage1Pool };
    },
  };
  for (const channel of initial) registry.register(channel);
  return registry;
}

export function guardHistoricalHits({ exactAnchor, top1Margin, tier1, lexical, commitHits, translationHits, intent }) {
  const confident = !exactAnchor && top1Margin >= 0.30;
  // Files of one commit tie exactly, and the path tie-break decides which is first; every
  // tied head is checked so a documentation head is not missed behind a code path.
  const tiedHeads = commitHits.filter(({ score }) => score === commitHits[0].score);
  const docHeads = intent !== 'docs' && lexical.length > 0 && !isDocPath(lexical[0].path)
    ? tiedHeads.filter(({ path, commits }) => commits?.length === 1 && isDocPath(path))
    : [];
  const docFromOneCommit = docHeads.length > 0;
  if (!confident && !docFromOneCommit) return { commitHits, translationHits: exactAnchor ? [] : translationHits, guardedDocPaths: new Set() };
  const corroborated = new Set((exactAnchor ? tier1 : lexical.slice(0, 5)).map(({ path }) => path));
  // One commit can seed both commit channels. Require current evidence when
  // that commit's documentation would otherwise displace a code result.
  const guardDocs = docHeads.some(({ path }) => !corroborated.has(path));
  const kept = commitHits.filter(({ path }) => corroborated.has(path) || (!confident && (!guardDocs || !isDocPath(path))));
  const keptPaths = new Set(kept.map(({ path }) => path));
  return {
    translationHits: exactAnchor ? []
      : confident ? translationHits.filter(({ path }) => corroborated.has(path)) : translationHits,
    commitHits: kept,
    // Hyper-walk starts before the guard can run, so it needs the removed documentation
    // paths named afterwards to keep the same commit's note from re-entering as walk evidence.
    guardedDocPaths: new Set(guardDocs ? commitHits.filter(({ path }) => isDocPath(path) && !keptPaths.has(path)).map(({ path }) => path) : []),
  };
}

export const CORE_V4_CHANNELS = Object.freeze([
  {
    id: 'entity',
    qppId: 'entity',
    weight: 3,
    produce: (ctx) => ctx.tier1,
  },
  {
    id: 'entity',
    qppId: 'entity_tier2',
    weight: 0.35,
    produce: (ctx) => ctx.tier2,
  },
  {
    id: 'bm25f',
    weight: 2.35,
    produce: (ctx) => ctx.effectiveLexical,
  },
  {
    id: 'ccae',
    weight: (ctx) => 0.70 * (ctx.ccaeWeight ?? 0),
    maxPhi: 1.0,
    produce: (ctx) => ctx.ccaeHits ?? [],
  },
  {
    id: 'stem',
    weight: (ctx) => (ctx.hasScope ? 1.6 : 0.70),
    maxPhi: 0.85,
    produce: (ctx) => ctx.stems,
  },
  {
    id: 'resolver',
    weight: 0.65,
    produce: (ctx) => ctx.fileGraph.resolver,
  },
  {
    id: 'pagerank',
    weight: 0.30,
    maxPhi: 1.0,
    produce: (ctx) => (ctx.directional ? ctx.fileGraph.pagerank : []),
  },
  {
    id: 'directional',
    weight: 0.9,
    maxPhi: 1.0,
    produce: (ctx) => ctx.directionalHits,
  },
  {
    id: 'commit_ir',
    weight: 0.70,
    produce: (ctx) => ctx.commitHits,
  },
  {
    id: 'commit_walk',
    weight: (ctx) => (ctx.exactAnchor || ((ctx.top1Margin ?? 0) >= 0.30) ? 0.25 : 0.65),
    maxPhi: 1.25,
    produce: (ctx) => ctx.commitWalkHits ?? [],
  },
  {
    id: 'translation',
    weight: (ctx) => (ctx.exactAnchor ? 0.0 : ((ctx.top1Margin ?? 0) >= 0.30 ? 0.15 : 0.40)),
    maxPhi: 0.90,
    produce: (ctx) => ctx.translationHits ?? [],
  },
  {
    id: 'code_lsa',
    weight: (ctx) => (ctx.exactAnchor || ((ctx.top1Margin ?? 0) >= 0.30) ? 0.35 : 0.75),
    maxPhi: 1.25,
    produce: (ctx) => ctx.codeLsaHits ?? [],
  },
  {
    id: 'coupling',
    weight: 0.15,
    maxPhi: 1.0,
    produce: (ctx) => ctx.couplingHits,
  },
  {
    id: 'embedding',
    weight: 1.5,
    produce: (ctx) => ctx.embeddingHits,
  },
]);

export function buildV4ChannelRegistry(extraChannels = []) {
  return createChannelRegistry([...CORE_V4_CHANNELS, ...extraChannels]);
}
