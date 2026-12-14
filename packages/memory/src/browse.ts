import { createHash } from 'node:crypto';
import type { MemoryGraphResult, MemoryGraphNode, MemoryGraphEdge } from '@hi-harness/contracts';
import type { StoredMemoryFactHit, StoredMemoryEntityRef } from './memory-api.js';
import { publicFact } from './graph-recall.js';
import { entityAliases, groundedPersonNames } from './links.js';
import { readStoredDocument } from './validation.js';

const genericPeople = new Set(['用户', '当前用户', '本人', '同事', '某人', '对方', '助手']);
const nameBoundary = '[^\\p{L}\\p{N}_.@/-]';
const chinesePredicates =
  '(?:使用|反馈|表示|指出|提出|认为|发现|建议|确认|负责|说明|提到|讨论|回复|遇到|说)';
const shortChineseName = /^\p{Script=Han}{2,6}$/u;
const normalizeMentionText = (text: string) => text.normalize('NFKC').toLowerCase();

function mentionPattern(alias: string): RegExp {
  const literal = alias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const prefix = `(?:^|${nameBoundary})${literal}`;
  // The closing parenthesis already delimits an exact, explicitly annotated name.
  if (/^\p{Script=Han}{2,6}\(\p{Script=Han}{2,6}\)$/u.test(alias)) return new RegExp(prefix, 'gu');
  // A short name in Chinese prose can be immediately followed by a verb or a full name in brackets.
  const suffix = shortChineseName.test(alias)
    ? `(?:\\s*\\(\\s*(\\p{Script=Han}{2,6})\\s*\\)|(?=$|${nameBoundary}|${chinesePredicates}))`
    : `(?=$|${nameBoundary})`;
  return new RegExp(prefix + suffix, 'gu');
}

/** Overlapping chunks can emit the same scalar fact against the same original passage. */
function scalarFactKeys(hits: readonly StoredMemoryFactHit[]): Map<string, string> {
  const groups = new Map<string, string[]>();
  for (const { memoryId, revision, fact } of hits) {
    if (fact.object) continue;
    const signature = JSON.stringify([
      memoryId,
      revision,
      fact.subject.key,
      fact.predicate,
      fact.statement,
      fact.value,
      fact.polarity,
      fact.status,
      fact.condition,
      fact.time?.literal,
      fact.time?.range?.from,
      fact.time?.range?.to,
      fact.time?.range?.precision,
      fact.mentionedAt,
      [...fact.causes].sort(),
      fact.quotes
        .map(({ start, end }) => [start, end] as const)
        .sort(([a, b], [c, d]) => a - c || b - d),
    ]);
    const ids = groups.get(signature) ?? [];
    ids.push(fact.factId);
    groups.set(signature, ids);
  }

  const keys = new Map<string, string>();
  for (const ids of groups.values()) {
    if (ids.length < 2) continue;
    const [representative, ...duplicates] = ids.sort();
    for (const id of duplicates) keys.set(id, representative!);
  }
  return keys;
}

/** Render only published, source-grounded facts; shared names alone never merge entities. */
export function graphView(
  hits: readonly StoredMemoryFactHit[],
  hasMore: boolean,
): MemoryGraphResult {
  const nodes = new Map<string, MemoryGraphNode>();
  const edges: MemoryGraphEdge[] = [];
  const facts: MemoryGraphResult['facts'][number][] = [];
  const personAliases = new Map<string, Set<string>>();
  const qualifiedPersonLabels = new Map<string, string>();
  const scalarKeys = scalarFactKeys(hits);
  const scalarFacts: { fact: StoredMemoryFactHit['fact']; nodeId: string }[] = [];
  const add = (
    key: string,
    name: string,
    type: MemoryGraphNode['type'],
    subtype: string,
    factId: string,
  ) => {
    const id = createHash('sha256').update(key).digest('hex').slice(0, 32);
    const previous = nodes.get(id);
    nodes.set(id, {
      id,
      name,
      type,
      subtype,
      factIds: [...new Set([...(previous?.factIds ?? []), factId])],
    });
    return id;
  };
  function addEntity(ref: StoredMemoryEntityRef, fact: StoredMemoryFactHit['fact']) {
    const person = ref.type === 'ACTOR' && ref.subtype === 'person';
    const strongPrefix = `strong:${ref.type}:`;
    const identity =
      ref.identity === 'strong' || (person && ref.key.startsWith(strongPrefix))
        ? ref.key.slice(strongPrefix.length)
        : '';
    const labelFor = (name: string) =>
      identity && !name.includes(identity) ? `${name} [${identity}]` : name;
    const label = labelFor(ref.name);
    if (!person) return add(ref.key, label, ref.type, ref.subtype, fact.factId);

    const names = new Set(entityAliases(ref.name));
    for (const qualified of groundedPersonNames(ref.name, fact.quotes)) {
      const preferred = labelFor(qualified.replace('(', '（').replace(')', '）'));
      const previous = qualifiedPersonLabels.get(ref.key);
      if (!previous || preferred < previous) qualifiedPersonLabels.set(ref.key, preferred);
      for (const alias of entityAliases(qualified)) names.add(alias);
    }
    const nodeId = add(
      ref.key,
      qualifiedPersonLabels.get(ref.key) ?? label,
      ref.type,
      ref.subtype,
      fact.factId,
    );
    const aliases = personAliases.get(nodeId) ?? new Set<string>();
    for (const alias of names)
      if (alias.length >= 2 && !genericPeople.has(alias)) aliases.add(alias);
    personAliases.set(nodeId, aliases);
    return nodeId;
  }
  for (const hit of hits) {
    const fact = publicFact(hit);
    const document = readStoredDocument(hit.document);
    facts.push({
      ...fact,
      type: document.type ?? null,
      source: document.source as import('@hi-harness/contracts').MemorySource,
      ...(document.title === undefined ? {} : { title: document.title }),
      ...(hit.fact.causes.length ? { causes: hit.fact.causes } : {}),
    });
    const a = hit.fact.subject,
      b = hit.fact.object;
    const from = addEntity(a, hit.fact);
    const to = b
      ? addEntity(b, hit.fact)
      : add(
          'fact:' + (scalarKeys.get(fact.factId) ?? fact.factId),
          fact.value ?? fact.statement,
          'FACT',
          fact.predicate,
          fact.factId,
        );
    edges.push({ id: fact.factId, from, to, predicate: fact.predicate, factId: fact.factId });
    if (!b && a.type !== 'ACTOR') scalarFacts.push({ fact: hit.fact, nodeId: to });
  }

  const owners = new Map<string, string | null>();
  for (const [nodeId, aliases] of personAliases)
    for (const alias of aliases) owners.set(alias, owners.has(alias) ? null : nodeId);
  const mentionTexts = scalarFacts.map(({ fact, nodeId }) => ({
    factId: fact.factId,
    nodeId,
    summaries: [fact.statement, fact.value ?? ''].map(normalizeMentionText),
    quotes: fact.quotes.map(({ text }) => normalizeMentionText(text)),
  }));
  const groundedQuotes = hits.flatMap(({ fact }) =>
    fact.quotes.map(({ text }) => normalizeMentionText(text)),
  );
  const matchers = [...owners].flatMap(([alias, actorId]) => {
    if (!actorId) return [];
    const aliases = personAliases.get(actorId)!;
    const hasFullName = [...aliases].some((name) => name.includes('('));
    const pattern = mentionPattern(alias);
    let inferredAnnotation: string | undefined;
    if (shortChineseName.test(alias)) {
      // A second, incompatible full spelling can reveal a collision even without a second node.
      for (const quote of groundedQuotes) {
        if (!quote.includes(alias)) continue;
        for (const [, annotation] of quote.matchAll(pattern)) {
          if (!annotation || aliases.has(`${alias}(${annotation})`)) continue;
          if (hasFullName || (inferredAnnotation && inferredAnnotation !== annotation)) return [];
          inferredAnnotation = annotation;
        }
      }
    }
    return [
      {
        actorId,
        matches: (text: string) =>
          text.includes(alias) &&
          [...text.matchAll(pattern)].some(
            ([, annotation]) =>
              !annotation ||
              (hasFullName
                ? aliases.has(`${alias}(${annotation})`)
                : !inferredAnnotation || inferredAnnotation === annotation),
          ),
      },
    ];
  });
  for (const { factId, nodeId, summaries, quotes } of mentionTexts) {
    const linked = new Set<string>();
    for (const { actorId, matches } of matchers) {
      if (linked.has(actorId) || !summaries.some(matches) || !quotes.some(matches)) continue;
      linked.add(actorId);
      const actor = nodes.get(actorId)!;
      nodes.set(actorId, { ...actor, factIds: [...new Set([...actor.factIds, factId])] });
      edges.push({
        id: `mentions:${actorId}:${factId}`,
        from: actorId,
        to: nodeId,
        predicate: 'mentions',
        factId,
      });
    }
  }
  return { enabled: true, nodes: [...nodes.values()], edges, facts, hasMore };
}
