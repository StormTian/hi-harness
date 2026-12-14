import { createHash } from 'node:crypto';
import {
  ApplicationError,
  type MemoryDateRange,
  type MemoryEvidenceGroup,
  type MemoryFact,
  type MemoryLinkType,
  type MemoryQueryAnalysis,
} from '@hi-harness/contracts';
import type { StoredMemoryFact, StoredMemoryFactHit } from './memory-api.js';
import { tokenizeMemoryText } from './chunking.js';
import { entityAliases, groundedPersonNames, normalizeEntityName } from './links.js';
import { contains, distanceDays, localDate, overlaps } from './time.js';
import { readStoredDocument } from './validation.js';

export interface FactPath {
  hits: readonly StoredMemoryFactHit[];
  score: number;
  group: MemoryEvidenceGroup;
}

const SEEDS = 8;
const NEIGHBORS_PER_SEED = 5;
const MAX_PATHS = 12;
const MAX_TEMPORAL = 20;
const HOP_DECAY = 0.7;
const SEMANTIC_LINK = 0.8;
const TEMPORAL_LINK_DAYS = 3;
/** Generic concepts connect unrelated facts; they never bridge, as in the server evidence graph. */
const UNBRIDGEABLE = new Set(['CONCEPT:term', 'CONCEPT:topic']);

export function cosine(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0)
    throw new ApplicationError('unavailable', 'embedding_dimensions_mismatch');
  let dot = 0,
    an = 0,
    bn = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i]!,
      bv = b[i]!;
    if (!Number.isFinite(av) || !Number.isFinite(bv))
      throw new ApplicationError('unavailable', 'invalid_embedding_vector');
    dot += av * bv;
    an += av * av;
    bn += bv * bv;
  }
  if (!an || !bn) throw new ApplicationError('unavailable', 'invalid_embedding_vector');
  return dot / Math.sqrt(an * bn);
}

/** A candidate can answer one part of a long query without matching every other part. */
export function bestQuerySimilarity(
  queries: readonly (readonly number[])[],
  candidate: readonly number[],
): number {
  let best = -Infinity;
  for (const query of queries) best = Math.max(best, cosine(query, candidate));
  return best;
}

/** Public fact; quotes are re-checked against the current stored original. */
export function publicFact(hit: StoredMemoryFactHit): MemoryFact {
  const { fact } = hit;
  const content = readStoredDocument(hit.document).content;
  for (const quote of fact.quotes)
    if (
      quote.start < hit.chunk.sourceSpan.start ||
      quote.end > hit.chunk.sourceSpan.end ||
      quote.end <= quote.start ||
      content.slice(quote.start, quote.end) !== quote.text
    )
      throw new ApplicationError('unavailable', 'invalid_graph_evidence');
  const entity = (ref: StoredMemoryFact['subject']) => ({
    name: ref.name,
    type: ref.type,
    subtype: ref.subtype,
  });
  return {
    memoryId: hit.memoryId,
    revision: hit.revision,
    chunkId: hit.chunk.chunkId,
    factId: fact.factId,
    statement: fact.statement,
    predicate: fact.predicate,
    subject: entity(fact.subject),
    ...(fact.object ? { object: entity(fact.object) } : {}),
    ...(fact.value === undefined ? {} : { value: fact.value }),
    polarity: fact.polarity,
    status: fact.status,
    ...(fact.condition === undefined ? {} : { condition: fact.condition }),
    ...(fact.time ? { time: fact.time } : {}),
    ...(fact.mentionedAt === undefined ? {} : { mentionedAt: fact.mentionedAt }),
    quotes: fact.quotes,
  };
}

export function bridges(fact: StoredMemoryFact): string[] {
  return [fact.subject, ...(fact.object ? [fact.object] : [])]
    .filter((ref) => !UNBRIDGEABLE.has(`${ref.type}:${ref.subtype}`))
    .map((ref) => ref.key);
}
/** Local keys embed their memory ID, so sharing one is already same-source evidence. */
function connected(a: StoredMemoryFact, b: StoredMemoryFact): boolean {
  const keys = new Set(bridges(a));
  return bridges(b).some((key) => keys.has(key));
}
export function factWhen(fact: StoredMemoryFact): Pick<MemoryDateRange, 'from' | 'to'> | undefined {
  if (fact.time?.range) return fact.time.range;
  const day = localDate(fact.mentionedAt);
  if (!day) return undefined;
  const next = new Date(Date.parse(day + 'T00:00:00.000Z') + 86_400_000).toISOString();
  return { from: day, to: next.slice(0, 10) };
}
/** Affirmed, unconditional, still-valid facts may lead to neighbours; others are terminal. */
function canContinue(fact: StoredMemoryFact): boolean {
  return (
    fact.polarity === 'affirmed' &&
    !fact.condition &&
    fact.status !== 'proposed' &&
    fact.status !== 'superseded' &&
    fact.status !== 'cancelled'
  );
}

function path(
  hits: readonly StoredMemoryFactHit[],
  score: number,
  links: MemoryEvidenceGroup['links'],
): FactPath {
  const id = hits.map((hit) => hit.fact.factId).join('\u0000');
  return {
    hits,
    score,
    group: {
      groupId: createHash('sha256').update(id).digest('hex').slice(0, 24),
      hops: hits.length as 1 | 2,
      links,
      requiredChunkIds: [...new Set(hits.map((hit) => hit.chunk.chunkId))],
      evidence: hits.map(publicFact),
    },
  };
}

/**
 * Seeds come from three ranked signals fused by RRF: entity names or identifiers written in the
 * query, lexical overlap with the statement, and statement-vector similarity. One bounded hop then
 * follows causal, shared-entity, temporal and semantic links (Hindsight-style spreading).
 */
export function rankFacts(input: {
  query: string;
  analysis: MemoryQueryAnalysis;
  facts: readonly StoredMemoryFactHit[];
  queryVectors?: readonly (readonly number[])[];
  minVectorScore: number;
  minKeywordCoverage: number;
  maxHops: 1 | 2;
}): { paths: FactPath[]; temporal: FactPath[] } {
  const { analysis } = input;
  const facts = input.facts.filter(
    (hit) =>
      !(analysis.current && (hit.fact.status === 'superseded' || hit.fact.status === 'cancelled')),
  );
  const text = normalizeEntityName(input.query);
  const terms = new Set(tokenizeMemoryText(input.query));
  const lexical: { hit: StoredMemoryFactHit; score: number }[] = [];
  const vector: { hit: StoredMemoryFactHit; score: number }[] = [];
  for (const hit of facts) {
    const { fact } = hit;
    let score = 0;
    for (const ref of [fact.subject, fact.object]) {
      if (!ref) continue;
      // The query may write only the nickname or the full name of 「昵称(本名)」, with any spacing.
      const names = [
        ...entityAliases(ref.name),
        ...[...groundedPersonNames(ref.name, fact.quotes)].flatMap(entityAliases),
      ];
      if (names.some((name) => name.length >= 2 && text.includes(name))) score += 3;
      if (
        ref.identity === 'strong' &&
        text.includes(normalizeEntityName(ref.key.split(':').slice(2).join(':')))
      )
        score += 3;
    }
    const tokens = new Set(
      tokenizeMemoryText(
        [fact.statement, fact.subject.name, fact.object?.name, fact.value].join(' '),
      ),
    );
    let matched = 0;
    for (const term of terms) if (tokens.has(term)) matched++;
    // An explicit entity match or sufficient lexical coverage can seed the graph.
    if (score > 0 || (matched > 0 && matched / terms.size >= input.minKeywordCoverage))
      lexical.push({ hit, score: score + matched });
    if (input.queryVectors && fact.vector) {
      const similarity = bestQuerySimilarity(input.queryVectors, fact.vector);
      if (similarity > input.minVectorScore) vector.push({ hit, score: similarity });
    }
  }
  const relevance = new Map<string, number>();
  for (const list of [lexical, vector]) {
    list.sort((a, b) => b.score - a.score || a.hit.fact.factId.localeCompare(b.hit.fact.factId));
    list.forEach(({ hit }, rank) =>
      relevance.set(hit.fact.factId, (relevance.get(hit.fact.factId) ?? 0) + 1 / (61 + rank)),
    );
  }
  const weight = (fact: StoredMemoryFact) =>
    (fact.status === 'superseded' || fact.status === 'cancelled') && !analysis.history ? 0.5 : 1;
  const byId = new Map(facts.map((hit) => [hit.fact.factId, hit]));
  const seeds = [...relevance]
    .map(([id, score]) => ({ hit: byId.get(id)!, score: score * weight(byId.get(id)!.fact) }))
    .sort((a, b) => b.score - a.score || a.hit.fact.factId.localeCompare(b.hit.fact.factId))
    .slice(0, SEEDS);

  // A→B and B→A carry the same evidence; keep only the better-scored direction.
  const paths = new Map<string, FactPath>();
  const add = (candidate: FactPath) => {
    const key = candidate.hits
      .map((hit) => hit.fact.factId)
      .sort()
      .join('\u0000');
    const previous = paths.get(key);
    if (!previous || previous.score < candidate.score) paths.set(key, candidate);
  };
  for (const seed of seeds) {
    add(path([seed.hit], seed.score, []));
    if (input.maxHops === 1 || !canContinue(seed.hit.fact)) continue;
    const neighbours: { hit: StoredMemoryFactHit; weight: number; type: MemoryLinkType }[] = [];
    for (const hit of facts) {
      const a = seed.hit.fact,
        b = hit.fact;
      if (b.factId === a.factId) continue;
      const links: { type: MemoryLinkType; weight: number }[] = [];
      const causal = analysis.causal ? 1.5 : 1;
      if (a.causes.includes(b.factId)) links.push({ type: 'causal', weight: 2 * causal });
      else if (b.causes.includes(a.factId)) links.push({ type: 'causal', weight: 1.5 * causal });
      const linked = connected(a, b);
      if (linked) links.push({ type: 'entity', weight: 1 });
      const [ta, tb] = [factWhen(a), factWhen(b)];
      if ((linked || hit.memoryId === seed.hit.memoryId) && ta && tb) {
        const days = distanceDays(ta, tb);
        if (days <= TEMPORAL_LINK_DAYS)
          links.push({
            type: 'temporal',
            weight: (1 - (days / TEMPORAL_LINK_DAYS) * 0.5) * (analysis.timeWindow ? 1.5 : 1),
          });
      }
      if (a.vector && b.vector) {
        const similarity = cosine(a.vector, b.vector);
        if (similarity >= SEMANTIC_LINK) links.push({ type: 'semantic', weight: similarity });
      }
      const best = links.sort((x, y) => y.weight - x.weight)[0];
      if (best) neighbours.push({ hit, ...best });
    }
    neighbours
      .sort((x, y) => y.weight - x.weight || x.hit.fact.factId.localeCompare(y.hit.fact.factId))
      .slice(0, NEIGHBORS_PER_SEED)
      .forEach((neighbour) =>
        add(
          path([seed.hit, neighbour.hit], seed.score * neighbour.weight * HOP_DECAY, [
            { from: seed.hit.fact.factId, to: neighbour.hit.fact.factId, type: neighbour.type },
          ]),
        ),
      );
  }

  const temporal: FactPath[] = [];
  const window = analysis.timeWindow;
  if (window) {
    const inWindow = facts
      .map((hit) => ({ hit, range: factWhen(hit.fact) }))
      .filter(
        ({ hit, range }) =>
          (range && overlaps(range, window)) ||
          (localDate(hit.fact.mentionedAt) !== undefined &&
            contains(window, localDate(hit.fact.mentionedAt)!)),
      )
      .map(({ hit, range }) => ({
        hit,
        relevance: relevance.get(hit.fact.factId) ?? 0,
        distance: range ? distanceDays(range, window) : Number.MAX_SAFE_INTEGER,
      }))
      .sort(
        (a, b) =>
          b.relevance - a.relevance ||
          a.distance - b.distance ||
          (b.hit.fact.mentionedAt ?? '').localeCompare(a.hit.fact.mentionedAt ?? '') ||
          a.hit.fact.factId.localeCompare(b.hit.fact.factId),
      )
      .slice(0, MAX_TEMPORAL);
    for (const entry of inWindow)
      temporal.push(
        path(
          [entry.hit],
          entry.relevance * weight(entry.hit.fact) || 1 / (61 + temporal.length),
          [],
        ),
      );
  }
  return {
    paths: [...paths.values()]
      .sort((a, b) => b.score - a.score || a.group.groupId.localeCompare(b.group.groupId))
      .slice(0, MAX_PATHS),
    temporal,
  };
}
