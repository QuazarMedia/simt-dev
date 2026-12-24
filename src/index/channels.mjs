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

// Lexical-confidence back-off shared by the semantic channels: a confident lexical lead or an
// exact anchor leaves little for them to add.
const lexicallyConfident = (ctx) => Boolean(ctx.exactAnchor) || (ctx.top1Margin ?? 0) >= 0.30;

// c = clamp01(((cos1 - cos5) / sigma - A) / B), fitted on the internal panel (dev:ADR-304): at
// A = 1 dense moved 17 v4 rows, 13 of them down; at A = 2 it holds the sparse severe count.
export const DENSE_CONFIDENCE_A = 2.0;
export const DENSE_CONFIDENCE_B = 3.0;
// Dense alone may overturn the sparse top-1 only above this confidence (dev:ADR-304).
export const DENSE_TOP1_CONFIDENCE = 0.6;
// Added to the highest score so that a kept lead stays first when a consumer sorts by score.
const LEAD_MARGIN = 1e-9;
export const DENSE_BASE_WEIGHT = 1.5;
// The mean ratio of confident to unconfident weight over translation, code_lsa and commit_walk.
export const DENSE_LEXICAL_BACKOFF = 0.4;
// Ranks beyond this feed the stage-1 pool only: fusion scores treat a flat cosine tail as evidence.
export const DENSE_FUSED_LIMIT = 20;

/**
 * Confidence of a dense ranking from its cosine gap in units of the scan's own spread. `hits`
 * carries the `stats` of `rankByCosine`; without it, or with fewer than two hits, there is no gap
 * to read and the confidence is 0.
 */
export function denseConfidence(hits) {
  const sigma = hits?.stats?.sigma ?? 0;
  if (!Array.isArray(hits) || hits.length < 2 || !(sigma > 0)) return 0;
  const gap = hits[0].score - hits[Math.min(4, hits.length - 1)].score;
  return Math.min(1, Math.max(0, (gap / sigma - DENSE_CONFIDENCE_A) / DENSE_CONFIDENCE_B));
}

/**
 * Counterfactual guard: when the fused top-1 differs from the top-1 without dense and dense is not
 * confident, the sparse top-1 leads. The rest keeps the fused order.
 */
export function guardDenseTop1(ranked, sparseRanked, confidence) {
  return confidence >= DENSE_TOP1_CONFIDENCE ? ranked : keepTop1(ranked, sparseRanked);
}

function keepTop1(ranked, sparseRanked) {
  const lead = sparseRanked?.[0]?.path;
  if (!lead || ranked[0]?.path === lead) return ranked;
  const kept = ranked.find(({ path }) => path === lead);
  return kept ? [kept, ...ranked.filter((row) => row !== kept)] : ranked;
}

/**
 * The first result found without any vector keeps the lead (dev:ADR-318). There is no confidence
 * escape: on the development panel a commit ranking was confident on 4 of 804 prompts. The kept
 * row also gets the highest score, because `brief` and the learned rankers order by score again.
 */
export function guardCommitDenseTop1(ranked, sparseRanked) {
  const guarded = keepTop1(ranked, sparseRanked);
  if (guarded === ranked) return ranked;
  const [kept, ...rest] = guarded;
  return [{ ...kept, rank: ranked[0].rank + LEAD_MARGIN }, ...rest];
}

// A channel reads a per-query bound from the context; the dense bounds apply only to a caller that measured confidence.
const resolve = (value, context) => (typeof value === 'function' ? value(context) : value);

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
        const maxPhi = resolve(channel.maxPhi, context);
        const minPhi = resolve(channel.minPhi, context);
        const fusedLimit = resolve(channel.fusedLimit, context);
        const fused = fusedLimit ? items.slice(0, fusedLimit) : items;
        for (const item of items) {
          const path = typeof item === 'string' ? item : item?.path;
          if (path) stage1Pool.add(path);
        }
        lists.push({
          id: channel.id,
          ...(channel.qppId ? { qppId: channel.qppId } : {}),
          weight,
          ...(maxPhi !== undefined ? { maxPhi } : {}),
          ...(minPhi !== undefined ? { minPhi } : {}),
          items: fused,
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
    id: 'commit_dense',
    weight: 0.70,
    maxPhi: 1.25,
    produce: (ctx) => ctx.commitDenseHits ?? [],
  },
  {
    id: 'commit_walk',
    weight: (ctx) => (lexicallyConfident(ctx) ? 0.25 : 0.65),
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
    weight: (ctx) => (lexicallyConfident(ctx) ? 0.35 : 0.75),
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
    // No confidence in context means the caller never measured one (v3): keep the fixed weight.
    weight: (ctx) => (ctx.embeddingConfidence === undefined ? DENSE_BASE_WEIGHT
      : ctx.embeddingConfidence * DENSE_BASE_WEIGHT * (lexicallyConfident(ctx) ? DENSE_LEXICAL_BACKOFF : 1)),
    maxPhi: (ctx) => (ctx.embeddingConfidence === undefined ? undefined : 1.0),
    minPhi: (ctx) => (ctx.embeddingConfidence === undefined ? undefined : 0),
    fusedLimit: (ctx) => (ctx.embeddingConfidence === undefined ? undefined : DENSE_FUSED_LIMIT),
    produce: (ctx) => ctx.embeddingHits,
  },
]);

export function buildV4ChannelRegistry(extraChannels = []) {
  return createChannelRegistry([...CORE_V4_CHANNELS, ...extraChannels]);
}
