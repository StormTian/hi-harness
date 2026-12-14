import { z } from 'zod';
import {
  ApplicationError,
  type MemoryMaintenanceSummary,
  type RequestContext,
} from '@hi-harness/contracts';
import { createPromptService } from '@hi-harness/prompts';
import type { MemoryStore, StoredMemoryFactHit, StoredMemoryLinks } from './memory-api.js';
import { bridges, factWhen } from './graph-recall.js';
import { applyMemoryLinks, canonicalKeys, entityAliases, normalizeEntityName } from './links.js';
import type { GraphExtractor } from './ports.js';
import { distanceDays } from './time.js';

const MAX_FACTS = 5000;
const ENTITY_PAIRS = 30;
const CAUSAL_PAIRS = 30;
const BATCH = 10;
const CAUSAL_DAYS = 3;
const CAUSE_PREDICATES = new Set(['occurred', 'decides', 'has_property']);
const EFFECT_PREDICATES = new Set(['decides', 'occurred', 'commits_to', 'has_property']);
const decisionSchema = (verdicts: readonly [string, ...string[]]) =>
  z.object({
    decisions: z.array(z.object({ id: z.string(), verdict: z.enum(verdicts) })).max(BATCH),
  });

const digits = (name: string) => (normalizeEntityName(name).match(/\d+/g) ?? []).join(',');
const pairKey = (a: string, b: string) => (a < b ? [a, b] : [b, a]) as [string, string];

interface EntityProfile {
  key: string;
  name: string;
  type: string;
  subtype: string;
  strong: boolean;
  memories: Set<string>;
  neighbours: Set<string>;
  statements: string[];
}

/** Entities written alike in different sources; identifiers, versions and numbers never merge. */
function entityCandidates(hits: readonly StoredMemoryFactHit[], decided: Set<string>) {
  const entities = new Map<string, EntityProfile>();
  for (const { memoryId, fact } of hits) {
    const refs = [fact.subject, ...(fact.object ? [fact.object] : [])];
    for (const ref of refs) {
      const entity = entities.get(ref.key) ?? {
        key: ref.key,
        name: ref.name,
        type: ref.type,
        subtype: ref.subtype,
        strong: ref.identity === 'strong',
        memories: new Set<string>(),
        neighbours: new Set<string>(),
        statements: [],
      };
      entity.memories.add(memoryId);
      for (const other of refs) if (other.key !== ref.key) entity.neighbours.add(other.key);
      if (entity.statements.length < 2 && !entity.statements.includes(fact.statement))
        entity.statements.push(fact.statement);
      entities.set(ref.key, entity);
    }
  }
  const byType = new Map<string, EntityProfile[]>();
  for (const entity of entities.values())
    if (entity.name.trim().length >= 2)
      byType.set(entity.type, [...(byType.get(entity.type) ?? []), entity]);
  const pairs: { a: EntityProfile; b: EntityProfile; score: number }[] = [];
  for (const group of byType.values())
    for (let i = 0; i < group.length; i++)
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i]!,
          b = group[j]!;
        // Two bound identifiers that differ name different objects; nothing to review.
        if (a.strong && b.strong) continue;
        if ([...a.memories].every((id) => b.memories.has(id)) && !a.strong && !b.strong) continue;
        if (decided.has(pairKey(a.key, b.key).join('\u0000'))) continue;
        if (digits(a.name) !== digits(b.name)) continue;
        const na = normalizeEntityName(a.name),
          nb = normalizeEntityName(b.name);
        const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
        const aliases = new Set(entityAliases(a.name));
        const name =
          na === nb
            ? 3
            : entityAliases(b.name).some((alias) => aliases.has(alias))
              ? 2
              : long.includes(short) && short.length * 2 >= long.length
                ? 1
                : 0;
        if (!name) continue;
        const shared = [...a.neighbours].filter((key) => b.neighbours.has(key)).length;
        pairs.push({ a, b, score: name + Math.min(3, shared) });
      }
  // A pair whose entities a better pair already joins adds nothing this pass: one person seen in
  // many sources needs one review per extra source, not one per pair. A "different" verdict
  // leaves the rest of the group for the next pass.
  const joined = new Map<string, string>();
  const root = (key: string): string => {
    while (joined.has(key)) key = joined.get(key)!;
    return key;
  };
  const chosen: typeof pairs = [];
  for (const pair of pairs.sort((x, y) => y.score - x.score || x.a.key.localeCompare(y.a.key))) {
    const a = root(pair.a.key),
      b = root(pair.b.key);
    if (a === b) continue;
    joined.set(b, a);
    chosen.push(pair);
    if (chosen.length === ENTITY_PAIRS) break;
  }
  return chosen;
}

/** Earlier event or state, later decision or change, sharing an entity, within a few days. */
function causalCandidates(hits: readonly StoredMemoryFactHit[], decided: Set<string>) {
  const pairs: { cause: StoredMemoryFactHit; effect: StoredMemoryFactHit; days: number }[] = [];
  const dated = hits
    .map((hit) => ({ hit, when: factWhen(hit.fact) }))
    .filter((entry) => entry.when && entry.hit.fact.polarity === 'affirmed');
  for (const cause of dated)
    for (const effect of dated) {
      const a = cause.hit,
        b = effect.hit;
      if (
        a.memoryId === b.memoryId ||
        !CAUSE_PREDICATES.has(a.fact.predicate) ||
        !EFFECT_PREDICATES.has(b.fact.predicate) ||
        b.fact.causes.includes(a.fact.factId) ||
        decided.has(b.fact.factId + '\u0000' + a.fact.factId) ||
        cause.when!.from > effect.when!.from
      )
        continue;
      const keys = new Set(bridges(a.fact));
      if (!bridges(b.fact).some((key) => keys.has(key))) continue;
      const days = distanceDays(cause.when!, effect.when!);
      if (days <= CAUSAL_DAYS) pairs.push({ cause: a, effect: b, days });
    }
  return pairs
    .sort((x, y) => x.days - y.days || x.effect.fact.factId.localeCompare(y.effect.fact.factId))
    .slice(0, CAUSAL_PAIRS);
}

async function review<T>(
  items: readonly T[],
  render: (batch: readonly T[]) => Promise<string>,
  request: (prompt: string) => Promise<unknown>,
  verdicts: readonly [string, ...string[]],
): Promise<Map<T, string>> {
  const result = new Map<T, string>();
  for (let start = 0; start < items.length; start += BATCH) {
    const batch = items.slice(start, start + BATCH);
    const parsed = decisionSchema(verdicts).safeParse(await request(await render(batch)));
    if (!parsed.success) throw new ApplicationError('unavailable', 'graph_invalid_response');
    for (const { id, verdict } of parsed.data.decisions) {
      const index = Number(id.slice(1)) - 1;
      if (/^[pc]\d+$/.test(id) && batch[index] !== undefined) result.set(batch[index]!, verdict);
    }
  }
  return result;
}

/**
 * One maintenance pass over this Agent's global graph: review entity merge candidates, then
 * cross-source causal candidates on the merged view. Decisions are recorded either way so the
 * model is not asked again; "uncertain" stays undecided.
 */
export async function maintainMemoryGraph(
  options: { storage: MemoryStore; graph: GraphExtractor; profile: string },
  context: RequestContext,
  signal: AbortSignal,
): Promise<MemoryMaintenanceSummary> {
  const { storage, graph, profile } = options;
  const prompts = createPromptService();
  const request = (prompt: string) => graph.request(context, prompt, signal);
  const hits = await storage.graphCandidates(context.scope, profile, {}, MAX_FACTS);
  let links: StoredMemoryLinks = await storage.memoryLinks(context.scope, profile);
  const decidedEntities = new Set(
    links.entities.map((link) => link.leftKey + '\u0000' + link.rightKey),
  );
  const canonical = canonicalKeys(links);
  const merged = applyMemoryLinks(hits, links);
  const entityPairs = entityCandidates(merged, decidedEntities).filter(
    ({ a, b }) => (canonical.get(a.key) ?? a.key) !== (canonical.get(b.key) ?? b.key),
  );
  const entityVerdicts = await review(
    entityPairs,
    async (batch) =>
      (
        await prompts.render({
          id: 'memory.entity-review',
          version: '1.0.0',
          variables: {
            pairs: JSON.stringify(
              batch.map(({ a, b }, index) => ({
                id: 'p' + (index + 1),
                a: { name: a.name, type: a.type, subtype: a.subtype, facts: a.statements },
                b: { name: b.name, type: b.type, subtype: b.subtype, facts: b.statements },
              })),
            ),
          },
        })
      ).text,
    request,
    ['same', 'different', 'uncertain'],
  );
  const entityLinks = [...entityVerdicts]
    .filter(([, verdict]) => verdict !== 'uncertain')
    .map(([{ a, b }, verdict]) => {
      const [leftKey, rightKey] = pairKey(a.key, b.key);
      return { leftKey, rightKey, verdict: verdict as 'same' | 'different' };
    });
  if (entityLinks.length) {
    await storage.recordMemoryLinks(context.scope, profile, { entities: entityLinks, facts: [] });
    links = await storage.memoryLinks(context.scope, profile);
  }
  const decidedFacts = new Set(
    links.facts.map((link) => link.effectFact + '\u0000' + link.causeFact),
  );
  const causalPairs = causalCandidates(applyMemoryLinks(hits, links), decidedFacts);
  const quote = (hit: StoredMemoryFactHit) =>
    hit.fact.quotes
      .map((q) => q.text)
      .join(' … ')
      .slice(0, 600);
  const causalVerdicts = await review(
    causalPairs,
    async (batch) =>
      (
        await prompts.render({
          id: 'memory.causal-review',
          version: '1.0.0',
          variables: {
            pairs: JSON.stringify(
              batch.map(({ cause, effect }, index) => ({
                id: 'c' + (index + 1),
                cause: { statement: cause.fact.statement, source: quote(cause) },
                effect: { statement: effect.fact.statement, source: quote(effect) },
              })),
            ),
          },
        })
      ).text,
    request,
    ['causal', 'not_causal', 'uncertain'],
  );
  const factLinks = [...causalVerdicts]
    .filter(([, verdict]) => verdict !== 'uncertain')
    .map(([{ cause, effect }, verdict]) => ({
      effectFact: effect.fact.factId,
      causeFact: cause.fact.factId,
      verdict: verdict as 'causal' | 'not_causal',
    }));
  if (factLinks.length)
    await storage.recordMemoryLinks(context.scope, profile, { entities: [], facts: factLinks });
  return {
    entityCandidates: entityPairs.length,
    entitiesMerged: entityLinks.filter((link) => link.verdict === 'same').length,
    entitiesKeptApart: entityLinks.filter((link) => link.verdict === 'different').length,
    causalCandidates: causalPairs.length,
    causalLinked: factLinks.filter((link) => link.verdict === 'causal').length,
  };
}
