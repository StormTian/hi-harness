import {
  ApplicationError,
  DecisionProviderError,
  type MemoryEvidenceGroup,
  type MemoryQueryAnalysis,
  type MemoryRecallItem,
  type MemoryRecallResult,
  type MemorySource,
  type RecallChannelStatus,
  type RequestContext,
} from '@hi-harness/contracts';
import type {
  MemorySearchFilter,
  MemoryStore,
  StoredMemoryFactHit,
  StoredMemoryHit,
  StoredMemoryVectorHit,
} from './memory-api.js';
import type {
  EmbeddingProvider,
  MemoryConfiguration,
  MemoryReranker,
  MemoryRerankCandidate,
  MemoryRelevanceAssessment,
} from './ports.js';
import { tokenizeMemoryText } from './chunking.js';
import { bestQuerySimilarity, rankFacts, type FactPath } from './graph-recall.js';
import { applyGroundedGraphLinks } from './links.js';
import { classifyMemoryChunkNoise } from './noise.js';
import {
  analyzeQuery,
  contains,
  localDate,
  recallAgeWeight,
  today,
  usesRecallAgeWeight,
} from './time.js';
import { DEFAULT_RECALL_TOP_K, readStoredDocument, recallSchema, validate } from './validation.js';

type Channel = 'keyword' | 'vector' | 'graph' | 'temporal';
interface RankedHit {
  hit: StoredMemoryHit;
  score: number;
  ageWeight: number;
  confidence?: number;
  channels: Set<Channel>;
  contributions: Partial<Record<Channel, number>>;
}
export interface RetrievalOptions {
  storage: MemoryStore;
  config: MemoryConfiguration;
  embedding?: EmbeddingProvider;
  vectorUnavailableReason?: string;
  graphProfile?: string;
  graphUnavailableReason?: string;
  graphAvailability?: (context: RequestContext) => Promise<string | undefined>;
  reranker?: MemoryReranker;
  /** Effective selection switch: explicit configuration, including host-supplied rerankers. */
  rerankEnabled?: boolean;
  rerankUnavailableReason?: string;
  authorizeGoal?: (context: RequestContext, goalId: string) => Promise<void>;
}

/**
 * Rank fusion. A small k lets each channel's head decide more; the vector channel counts a
 * little less because the small local model is weaker than BM25 on identifiers and English.
 * Tuned on local recall evaluations (synthetic notes, real work queries, LoCoMo).
 */
const RRF_K = 10;
const VECTOR_SCAN_LIMIT = 30_000;
const CHANNEL_WEIGHT: Record<Channel, number> = {
  keyword: 1,
  vector: 0.75,
  graph: 0.75,
  temporal: 1,
};
/** Candidates re-ordered by query-term coverage, and the largest coverage lift. */
const COVERAGE_TOP = 10;
const COVERAGE_LIFT = 0.3;
/** Below this many search terms a query is a follow-up that needs its conversation context. */
const SHORT_QUERY_TERMS = 8;
const GTE_HYBRID_VECTOR_FLOOR = 0.75;
const GTE_HYBRID_KEYWORD_FLOOR = 0.03;

/** Latin words and codes as written, so case still tells an acronym from an ordinary word. */
const writtenWords =
  /(?:(?!\p{Script=Han})[\p{L}\p{N}_])+(?:[.:/-](?:(?!\p{Script=Han})[\p{L}\p{N}_])+)*/gu;

/** An acronym, code or identifier (two capitals, or letters joined with digits or _.:/-) the context never mentions. */
function introducesIdentifier(query: string, context: string): boolean {
  const known = new Set(tokenizeMemoryText(context));
  return Array.from(query.normalize('NFKC').matchAll(writtenWords), ([word]) => word).some(
    (word) =>
      /\p{L}/u.test(word) &&
      /\p{Lu}.*\p{Lu}|\d|[_.:/-]/u.test(word) &&
      !known.has(word.toLowerCase()),
  );
}

const hitKey = (hit: StoredMemoryHit) =>
  `${hit.memoryId}\u0000${hit.revision}\u0000${hit.chunk.chunkId}`;
const notRequested = (): RecallChannelStatus => ({ state: 'not_requested' });
function errorReason(error: unknown, fallback: string): string {
  if (error instanceof DecisionProviderError && error.http_status)
    return `rerank_http_${error.http_status}`;
  return error instanceof ApplicationError && /^[a-z][a-z0-9_]{0,80}$/.test(error.message)
    ? error.message
    : fallback;
}

function takeUnicodePrefix(value: string, maxUnits: number): string {
  let end = Math.min(maxUnits, value.length);
  if (end && end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]!)) end--;
  return value.slice(0, end);
}
function item(
  hit: StoredMemoryHit,
  rank: RankedHit,
  maxUnits: number,
  allowTruncate: boolean,
): MemoryRecallItem | null {
  const document = readStoredDocument(hit.document);
  const text = hit.chunk.content;
  if (text.length > maxUnits && !allowTruncate) return null;
  const content = takeUnicodePrefix(text, maxUnits);
  if (!content) return null;
  return {
    memoryId: hit.memoryId,
    type: document.type ?? null,
    revision: hit.revision,
    chunkId: hit.chunk.chunkId,
    ...(document.title === undefined ? {} : { title: document.title }),
    headingPath: hit.chunk.headingPath,
    content,
    source: document.source as MemorySource,
    sourceSpan: {
      start: hit.chunk.sourceSpan.start,
      end: hit.chunk.sourceSpan.start + content.length,
    },
    matchedBy: [...rank.channels],
    rankScore: rank.score,
    ...(rank.confidence === undefined ? {} : { confidence: rank.confidence }),
    truncated: content.length !== text.length,
  };
}

export async function recallMemory(
  options: RetrievalOptions,
  context: RequestContext,
  value: unknown,
): Promise<MemoryRecallResult> {
  const input = validate(recallSchema, value);
  if (input.goalId) {
    if (!options.authorizeGoal) throw new ApplicationError('forbidden', 'goal_scope_unavailable');
    await options.authorizeGoal(context, input.goalId);
  }
  const filter: MemorySearchFilter = {
    ...(input.filter?.types === undefined ? {} : { types: input.filter.types }),
    ...(input.goalId === undefined ? {} : { goalId: input.goalId }),
    ...(input.filter?.sourceKinds === undefined ? {} : { sourceKinds: input.filter.sourceKinds }),
    ...(input.filter?.excludeSourceKinds === undefined
      ? {}
      : { excludeSourceKinds: input.filter.excludeSourceKinds }),
    ...(input.filter?.tags === undefined ? {} : { tags: input.filter.tags }),
  };
  const candidateLimit = Math.min(
    Math.max(DEFAULT_RECALL_TOP_K, input.topK) * options.config.retrieval.candidateMultiplier,
    options.config.retrieval.maxCandidatesPerChannel,
  );
  // A short follow-up ("发布") names too little to search on, so it borrows the conversation
  // context. A full question, or a short one that brings up a new acronym or code ("RSI 是什么口径"),
  // searches on its own words, where unrelated context only dilutes the ranking.
  // The relevance selector sees the context either way; dates are read from the query alone.
  const ownTerms = tokenizeMemoryText(input.query);
  const searchText =
    input.context &&
    ownTerms.length < SHORT_QUERY_TERMS &&
    !introducesIdentifier(input.query, input.context)
      ? `${input.context}\n${input.query}`
      : input.query;
  const queryTerms = searchText === input.query ? ownTerms : tokenizeMemoryText(searchText);
  const configuredVectorFloor = input.minVectorScore ?? options.config.retrieval.minVectorScore;
  const model = options.config.embedding;
  const useGteHybridDefaults =
    input.mode === 'hybrid' &&
    options.embedding?.model === 'towing/gte-small-zh' &&
    model?.provider === 'local-onnx' &&
    model.dtype === 'q8' &&
    model.dimensions === 512;
  const minVectorScore =
    configuredVectorFloor ?? (useGteHybridDefaults ? GTE_HYBRID_VECTOR_FLOOR : 0);
  const minKeywordCoverage =
    input.minKeywordCoverage ?? (useGteHybridDefaults ? GTE_HYBRID_KEYWORD_FLOOR : 0);
  const graphExpected =
    input.mode === 'graph' ||
    (input.mode === 'hybrid' &&
      input.includeGraph !== false &&
      (input.includeGraph === true || !!options.graphProfile));
  // Ranking stored facts needs no model; only fresh extraction does.
  const graphModelReason =
    graphExpected && input.includeGraph !== 'stored'
      ? await options.graphAvailability?.(context)
      : undefined;
  const graphProfile =
    graphModelReason || input.includeGraph === false ? undefined : options.graphProfile;
  const analysis: MemoryQueryAnalysis = analyzeQuery(input.query, {
    ...(input.now === undefined ? {} : { now: input.now }),
    ...(input.timeWindow === undefined ? {} : { timeWindow: input.timeWindow }),
  });
  const window = analysis.timeWindow;
  const expected: Channel[] =
    input.mode === 'hybrid'
      ? [
          'keyword',
          'vector',
          ...(graphExpected ? ['graph' as const] : []),
          ...(window ? ['temporal' as const] : []),
        ]
      : [input.mode];
  const channels = {
    keyword: notRequested(),
    vector: notRequested(),
    graph: notRequested(),
    temporal: notRequested(),
  };
  // Embed once per request and share the vectors across chunks and facts.
  const embedding = options.embedding;
  let queryVectors: Promise<readonly (readonly number[])[]> | undefined;
  const embedQuery = () =>
    (queryVectors ??=
      embedding!.embedQuerySegments?.(searchText, context) ??
      embedding!.embedQuery(searchText, context).then((vector) => [vector]));
  // The bounded fact set is read once for graph walking and the temporal channel.
  let factRead: Promise<readonly StoredMemoryFactHit[]> | undefined;
  const readFacts = () =>
    (factRead ??= graphProfile
      ? Promise.all([
          options.storage.graphCandidates(context.scope, graphProfile, filter, 5000),
          options.storage.memoryLinks(context.scope, graphProfile),
        ]).then(([hits, links]) => applyGroundedGraphLinks(hits, links))
      : Promise.resolve([]));
  let ranking: ReturnType<typeof rankFacts> | undefined;
  async function rankGraph() {
    if (ranking) return ranking;
    const facts = await readFacts();
    let vectors: readonly (readonly number[])[] | undefined;
    // A failed query embedding is reported by the vector channel; facts still rank lexically.
    if (options.embedding && facts.some((hit) => hit.fact.vector))
      vectors = await embedQuery().catch(() => undefined);
    ranking ??= rankFacts({
      query: searchText,
      analysis,
      facts,
      ...(vectors ? { queryVectors: vectors } : {}),
      minVectorScore: configuredVectorFloor ?? 0,
      minKeywordCoverage: input.minKeywordCoverage ?? 0,
      maxHops: options.config.graph.maxHops,
    });
    return ranking;
  }
  const ranked = new Map<string, RankedHit>();
  const filterNoise = options.config.retrieval.noiseFilter !== false;
  const wantsNavigation =
    /链接|地址|目录|索引|文档|参考资料|\b(?:links?|urls?|index|contents|documents?|references?)\b/iu.test(
      input.query,
    );
  const noise = new Map<string, ReturnType<typeof classifyMemoryChunkNoise>>();
  function classify(hit: StoredMemoryHit) {
    if (!filterNoise) return undefined;
    const key = hitKey(hit);
    if (!noise.has(key)) {
      const document = readStoredDocument(hit.document);
      if (noise.size >= 2 * options.config.retrieval.maxCandidatesPerChannel) noise.clear();
      noise.set(
        key,
        classifyMemoryChunkNoise({
          content: hit.chunk.content,
          headingPath: [...(document.title ? [document.title] : []), ...hit.chunk.headingPath],
        }),
      );
    }
    return noise.get(key);
  }
  // Read a bounded reserve before noise suppression, so discarded fragments do not consume topK.
  const readLimit = filterNoise ? options.config.retrieval.maxCandidatesPerChannel : candidateLimit;
  let paths: FactPath[] = [];
  let temporalPaths: FactPath[] = [];
  function fuse(channel: Channel, hits: readonly StoredMemoryHit[]) {
    const seen = new Set<string>();
    const eligible: { hit: StoredMemoryHit; score: number }[] = [];
    for (const hit of hits) {
      const key = hitKey(hit);
      if (seen.has(key)) continue;
      seen.add(key);
      const kind = classify(hit);
      if (kind === 'empty') continue;
      if (channel === 'keyword' && minKeywordCoverage > 0) {
        const indexedTerms = new Set(
          [hit.chunk.searchTitle, hit.chunk.searchText].filter(Boolean).join(' ').split(' '),
        );
        const matched = queryTerms.filter((term) => indexedTerms.has(term)).length;
        if (matched / queryTerms.length < minKeywordCoverage) continue;
      }
      const weight =
        (kind === 'navigation' && !wantsNavigation ? 0.25 : 1) * CHANNEL_WEIGHT[channel];
      eligible.push({ hit, score: weight / (RRF_K + eligible.length + 1) });
    }
    eligible.sort((a, b) => b.score - a.score || hitKey(a.hit).localeCompare(hitKey(b.hit)));
    const selected = eligible.slice(0, candidateLimit);
    for (const { hit, score } of selected) {
      const key = hitKey(hit);
      const old = ranked.get(key) ?? {
        hit,
        score: 0,
        ageWeight: 1,
        channels: new Set<Channel>(),
        contributions: {},
      };
      old.contributions[channel] = score;
      // Chunk vectors and graph facts describe the same source; repeated representations must
      // not create an extra semantic vote. Keep the stronger semantic lane, plus lexical/time.
      old.score =
        (old.contributions.keyword ?? 0) +
        (old.contributions.temporal ?? 0) +
        Math.max(old.contributions.vector ?? 0, old.contributions.graph ?? 0);
      old.channels.add(channel);
      ranked.set(key, old);
    }
    channels[channel] = { state: 'used', candidateCount: selected.length };
  }
  await Promise.all(
    expected.map(async (channel) => {
      if (channel === 'vector' && !options.embedding) {
        channels.vector = {
          state: 'unavailable',
          reason: options.vectorUnavailableReason ?? 'embedding_not_configured',
        };
        return;
      }
      if (channel === 'graph' && !graphProfile) {
        channels.graph = {
          state: graphModelReason ? 'unavailable' : 'disabled',
          reason: graphModelReason ?? options.graphUnavailableReason ?? 'graph_disabled',
        };
        return;
      }
      try {
        if (channel === 'keyword') {
          fuse(
            channel,
            await options.storage.keywordSearch(context.scope, queryTerms, filter, readLimit),
          );
        } else if (channel === 'vector') {
          const provider = options.embedding!;
          const vectors = await embedQuery();
          // Only fuse once the entire scan succeeds. Periodically discard the tail using the same ordering
          // as the final ranking. A later, better segment can re-enter for its chunk.
          const best = new Map<string, { hit: StoredMemoryHit; score: number }>();
          const top = () =>
            [...best.values()]
              .sort((a, b) => b.score - a.score || hitKey(a.hit).localeCompare(hitKey(b.hit)))
              .slice(0, readLimit);
          const visit = (hit: StoredMemoryVectorHit) => {
            const score = bestQuerySimilarity(vectors, hit.vector);
            if (!(score > minVectorScore)) return;
            const key = hitKey(hit);
            if ((best.get(key)?.score ?? -Infinity) >= score || classify(hit) === 'empty') return;
            best.set(key, { hit, score });
            if (best.size >= 2 * readLimit) {
              const keep = top();
              best.clear();
              for (const row of keep) best.set(hitKey(row.hit), row);
            }
          };
          // Legacy providers still return a bounded array. SQLite streams and returns [].
          const hits = await options.storage.vectorCandidates(
            context.scope,
            provider.profile,
            filter,
            VECTOR_SCAN_LIMIT,
            visit,
          );
          for (const hit of hits) visit(hit);
          fuse(
            channel,
            top().map((entry) => entry.hit),
          );
        } else if (channel === 'graph') {
          paths = (await rankGraph()).paths;
          fuse(
            channel,
            paths.flatMap((path) => [...path.hits]),
          );
        } else {
          // Hindsight-style time channel: facts dated or mentioned in the window, then chunks whose
          // fact or source date falls inside it. Relevance orders within the window; recency breaks ties.
          const factPaths = graphProfile ? (await rankGraph()).temporal : [];
          const terms = new Set(queryTerms);
          const chunks = (
            await options.storage.timeCandidates(context.scope, window!, filter, readLimit)
          )
            .map((hit, order) => ({
              hit,
              order,
              overlap: tokenizeMemoryText(hit.chunk.content).filter((term) => terms.has(term))
                .length,
            }))
            .sort((a, b) => b.overlap - a.overlap || a.order - b.order)
            .map((entry) => entry.hit);
          temporalPaths = factPaths;
          fuse(channel, [...factPaths.flatMap((path) => [...path.hits]), ...chunks]);
        }
      } catch (error) {
        if (
          input.mode === 'vector' &&
          error instanceof ApplicationError &&
          error.code === 'invalid_request'
        )
          throw error;
        channels[channel] = {
          state: error instanceof ApplicationError ? 'unavailable' : 'failed',
          reason: errorReason(error, `${channel}_retrieval_failed`),
        };
      }
    }),
  );
  if (
    !expected.some((channel) => channels[channel].state === 'used') &&
    !(input.mode === 'graph' && graphModelReason)
  )
    throw new ApplicationError(
      'unavailable',
      expected.map((channel) => channels[channel].reason).find(Boolean) ??
        'memory_retrieval_unavailable',
    );

  // Model calls yield between the initial read and packing. Recheck current authority after them.
  const now = input.now ? Date.parse(input.now) : Date.now();
  async function discardStale() {
    const weights = new Map<string, number | null>();
    for (const [key, rank] of ranked) {
      const revisionKey = `${rank.hit.memoryId}\u0000${rank.hit.revision}`;
      let weight = weights.get(revisionKey);
      if (weight === undefined) {
        const latest = await options.storage.get(context.scope, rank.hit.memoryId);
        weight = null;
        if (latest?.status === 'active' && latest.revision === rank.hit.revision) {
          const { type, source } = readStoredDocument(rank.hit.document);
          weight = usesRecallAgeWeight(type)
            ? recallAgeWeight(source.factOccurredAt ?? source.occurredAt ?? latest.createdAt, now)
            : 1;
        }
        weights.set(revisionKey, weight);
      }
      if (weight === null) ranked.delete(key);
      else rank.ageWeight = weight;
    }
  }
  await discardStale();
  for (const rank of ranked.values()) rank.score *= rank.ageWeight;
  // Vector-only callers skip hybrid window and term-coverage lifts.
  if (input.mode !== 'vector') {
    // Bounded time adjustments after fusion (Hindsight caps each at about ±10%): fresher sources
    // lean ahead, "current" questions lean harder, and sources inside the asked window get a lift.
    const anchor = localDate(input.now) ?? today();
    for (const rank of ranked.values()) {
      const { type, source } = readStoredDocument(rank.hit.document);
      const occurred = localDate(source.factOccurredAt ?? source.occurredAt);
      if (!occurred) continue;
      if (!usesRecallAgeWeight(type)) {
        const age = Math.max(0, (Date.parse(anchor) - Date.parse(occurred)) / 86_400_000);
        rank.score *= 1 + (analysis.current ? 0.2 : 0.1) * (Math.max(0, 1 - age / 30) - 0.5);
      }
      if (window && contains(window, occurred)) rank.score *= 1.1;
    }
    // Near-identical notes (1.8 vs 1.9, Mac vs Windows, prod vs pre) tie in both channels. Among the
    // head, lift candidates that contain more of the query's discriminating terms; a term every
    // head candidate shares carries no weight.
    const head = [...ranked.values()]
      .sort((a, b) => b.score - a.score || hitKey(a.hit).localeCompare(hitKey(b.hit)))
      .slice(0, COVERAGE_TOP);
    if (head.length > 1 && queryTerms.length) {
      const terms = head.map((rank) => {
        const document = readStoredDocument(rank.hit.document);
        return new Set(
          tokenizeMemoryText(
            [document.title, ...rank.hit.chunk.headingPath, rank.hit.chunk.content].join('\n'),
          ),
        );
      });
      const weight = new Map(
        queryTerms.map((term) => {
          const frequency = terms.filter((set) => set.has(term)).length;
          return [term, frequency ? Math.log(1 + head.length / frequency) : 0];
        }),
      );
      const total = [...weight.values()].reduce((sum, value) => sum + value, 0);
      if (total > 0)
        head.forEach((rank, index) => {
          const covered = queryTerms.reduce(
            (sum, term) => sum + (terms[index]!.has(term) ? weight.get(term)! : 0),
            0,
          );
          rank.score *= 1 + COVERAGE_LIFT * (covered / total);
        });
    }
  }
  const items: MemoryRecallItem[] = [];
  // Apply exactly once, after lane fusion and coverage, before graph packing and reranking.
  for (const rank of ranked.values()) {
    const document = readStoredDocument(rank.hit.document);
    if (
      document.type === 'user' ||
      document.type === 'observation' ||
      document.type === 'reflection'
    )
      rank.score *= document.evidenceConfidence ?? 1;
  }
  const chosen = new Map<string, MemoryRecallItem>();
  const perMemory = new Map<string, number>();
  const evidenceGroups: MemoryEvidenceGroup[] = [];
  let remaining = input.maxContentChars;
  function addItem(hit: StoredMemoryHit, truncate: boolean): boolean {
    const key = hitKey(hit);
    if (chosen.has(key)) return true;
    const rank = ranked.get(key);
    if (
      !rank ||
      items.length >= input.topK ||
      (perMemory.get(hit.memoryId) ?? 0) >= options.config.retrieval.maxChunksPerMemory
    )
      return false;
    const overlapping = items.some(
      (previous) =>
        previous.memoryId === hit.memoryId &&
        previous.revision === hit.revision &&
        Math.max(
          0,
          Math.min(previous.sourceSpan.end, hit.chunk.sourceSpan.end) -
            Math.max(previous.sourceSpan.start, hit.chunk.sourceSpan.start),
        ) >
          Math.min(previous.content.length, hit.chunk.content.length) * 0.75,
    );
    if (overlapping) return false;
    const result = item(hit, rank, remaining, truncate);
    if (!result) return false;
    chosen.set(key, result);
    items.push(result);
    remaining -= result.content.length;
    perMemory.set(hit.memoryId, (perMemory.get(hit.memoryId) ?? 0) + 1);
    return true;
  }
  function addGroup(path: FactPath) {
    const unique = [...new Map(path.hits.map((hit) => [hitKey(hit), hit])).values()];
    if (unique.some((hit) => !ranked.has(hitKey(hit)))) return;
    // A higher-ranked ordinary result may already have consumed a truncated source chunk.
    // Reuse it only when every quote needed by this complete group is still present.
    if (
      path.hits.some((hit) => {
        const existing = chosen.get(hitKey(hit));
        return (
          existing &&
          path.group.evidence
            .filter(
              (entry) =>
                entry.memoryId === hit.memoryId &&
                entry.revision === hit.revision &&
                entry.chunkId === hit.chunk.chunkId,
            )
            .some((entry) =>
              entry.quotes.some(
                (quote) =>
                  quote.start < existing.sourceSpan.start || quote.end > existing.sourceSpan.end,
              ),
            )
        );
      })
    )
      return;
    const missing = unique.filter((hit) => !chosen.has(hitKey(hit)));
    const required = missing.reduce((n, hit) => n + hit.chunk.content.length, 0);
    const counts = new Map(perMemory);
    missing.forEach((hit) => counts.set(hit.memoryId, (counts.get(hit.memoryId) ?? 0) + 1));
    if (
      required > remaining ||
      items.length + missing.length > input.topK ||
      [...counts.values()].some((n) => n > options.config.retrieval.maxChunksPerMemory)
    )
      return;
    // Do not call addItem here: dedup of overlapping but distinct evidence could break a group.
    for (const hit of missing) {
      const key = hitKey(hit);
      const result = item(hit, ranked.get(key)!, remaining, false)!;
      chosen.set(key, result);
      items.push(result);
      remaining -= result.content.length;
      perMemory.set(hit.memoryId, (perMemory.get(hit.memoryId) ?? 0) + 1);
    }
    evidenceGroups.push(path.group);
  }

  // Ordinary results and atomic graph groups compete in one RRF-ordered packing queue.
  // Expanded bundles retain the hop discount: an incidental neighbour must not inherit the
  // seed's full fused score and displace independently relevant original evidence.
  const candidates: (
    | { key: string; score: number; hit: StoredMemoryHit }
    | { key: string; score: number; path: FactPath }
  )[] = [...ranked.values()]
    .filter((rank) => !(rank.channels.size === 1 && rank.channels.has('graph')))
    .map((rank) => ({ key: 'item:' + hitKey(rank.hit), score: rank.score, hit: rank.hit }));
  const groups = new Map([...paths, ...temporalPaths].map((path) => [path.group.groupId, path]));
  for (const path of groups.values()) {
    if (path.hits.some((hit) => !ranked.has(hitKey(hit)))) continue;
    candidates.push({
      key: 'path:' + path.group.groupId,
      score:
        Math.max(...path.hits.map((hit) => ranked.get(hitKey(hit))!.score)) *
        (new Set(path.hits.map(hitKey)).size > 1 ? 0.7 : 1),
      path,
    });
  }
  candidates.sort((a, b) => b.score - a.score || a.key.localeCompare(b.key));
  let selectedCandidates = candidates;
  const rerankExpected = options.rerankEnabled === true && input.rerank !== false;
  let rerank: NonNullable<MemoryRecallResult['rerank']> = { state: 'not_requested' };
  if (input.rerank === true && !options.rerankEnabled)
    rerank = { state: 'disabled', reason: 'configured_off' };
  if (rerankExpected) {
    if (!options.reranker)
      rerank = {
        state: 'unavailable',
        reason: options.rerankUnavailableReason ?? 'rerank_provider_unavailable',
      };
    else {
      const pool: MemoryRerankCandidate[] = [];
      const byId = new Map<string, (typeof candidates)[number]>();
      let budget = options.config.rerank?.maxContentChars ?? 24000;
      const seenSources = new Set<string>();
      for (const candidate of candidates) {
        if (pool.length >= (options.config.rerank?.maxCandidates ?? 20)) break;
        const hits =
          'hit' in candidate
            ? [candidate.hit]
            : [...new Map(candidate.path.hits.map((hit) => [hitKey(hit), hit])).values()];
        const sourceKey = hits.map(hitKey).sort().join('\n');
        if (seenSources.has(sourceKey)) continue;
        const size = hits.reduce((n, hit) => n + hit.chunk.content.length, 0);
        if (size > budget) continue;
        const id = 'candidate_' + pool.length;
        pool.push({
          id,
          snippets: hits.map((hit) => {
            const document = readStoredDocument(hit.document);
            return {
              memoryId: hit.memoryId,
              type: document.type ?? null,
              ...(document.evidenceConfidence === undefined
                ? {}
                : { evidenceConfidence: document.evidenceConfidence }),
              ...(document.title ? { title: document.title } : {}),
              headingPath: hit.chunk.headingPath,
              content: hit.chunk.content,
            };
          }),
        });
        seenSources.add(sourceKey);
        byId.set(id, candidate);
        budget -= size;
      }
      try {
        if (!pool.length && candidates.length)
          throw new ApplicationError('unavailable', 'rerank_content_budget_exceeded');
        const request = {
          query: input.query,
          ...(input.context === undefined ? {} : { context: input.context }),
          candidates: pool,
        };
        const assessments: readonly MemoryRelevanceAssessment[] = !pool.length
          ? []
          : options.reranker.assess
            ? await options.reranker.assess(context, request)
            : (await options.reranker.select(context, request)).map((id) => ({ id }));
        const ids = assessments.map(({ id }) => id);
        for (const assessment of assessments) {
          if (
            assessment.confidence !== undefined &&
            (!Number.isFinite(assessment.confidence) ||
              assessment.confidence < 0 ||
              assessment.confidence > 1)
          )
            throw new ApplicationError('unavailable', 'rerank_invalid_confidence');
        }
        if (new Set(ids).size !== ids.length || ids.some((id) => !byId.has(id)))
          throw new ApplicationError('unavailable', 'rerank_invalid_selection');
        const selected = assessments.map(({ id, confidence }, index) => {
          const candidate = byId.get(id)!;
          const hits = 'hit' in candidate ? [candidate.hit] : candidate.path.hits;
          for (const hit of hits) {
            const rank = ranked.get(hitKey(hit));
            if (rank && confidence !== undefined)
              rank.confidence = Math.max(rank.confidence ?? 0, confidence);
          }
          // Keep the judge's selection and confidence. Apply age to its order as well as RRF.
          const ageWeight = Math.min(...hits.map((hit) => ranked.get(hitKey(hit))!.ageWeight));
          return { candidate, score: ageWeight / (RRF_K + index + 1) };
        });
        selectedCandidates = selected
          .sort((a, b) => b.score - a.score)
          .map(({ candidate }) => candidate);
        rerank = { state: 'used', candidateCount: pool.length, selectedCount: ids.length };
      } catch (error) {
        rerank = {
          state: 'failed',
          reason: errorReason(error, 'rerank_failed'),
          candidateCount: pool.length,
        };
      }
      // Selection is an external await: never publish a revision deleted/replaced during it.
      await discardStale();
    }
  }
  for (const candidate of selectedCandidates) {
    if ('hit' in candidate) addItem(candidate.hit, true);
    else addGroup(candidate.path);
  }
  if (rerank.state !== 'used')
    items.sort((a, b) => b.rankScore - a.rankScore || a.chunkId.localeCompare(b.chunkId));
  return {
    requestId: context.requestId,
    mode: input.mode,
    analysis,
    partial:
      expected.some((channel) => channels[channel].state !== 'used') ||
      ((rerankExpected || input.rerank === true) && rerank.state !== 'used'),
    channels,
    items,
    evidenceGroups,
    rerank,
  };
}
