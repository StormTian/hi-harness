import type { MemoryConflict, MemoryFact } from '@hi-harness/contracts';
import type { StoredMemoryFactHit } from './memory-api.js';
import { publicFact } from './graph-recall.js';

const normalize = (value: string | undefined) =>
  value?.normalize('NFKC').trim().toLowerCase() ?? '';

/** Evidence-backed candidates only. Different values alone need not contradict each other. */
export function findMemoryConflicts(
  hits: readonly StoredMemoryFactHit[],
  memoryId: string,
): MemoryConflict[] {
  const result: MemoryConflict[] = [];
  const seen = new Set<string>();
  const eligible = hits.filter(
    ({ fact }) =>
      fact.polarity !== 'uncertain' && (fact.status === 'current' || fact.status === 'unknown'),
  );
  const publicFacts = new Map<string, MemoryFact>();
  const evidence = (hit: StoredMemoryFactHit) => {
    if (!publicFacts.has(hit.fact.factId)) publicFacts.set(hit.fact.factId, publicFact(hit));
    return publicFacts.get(hit.fact.factId)!;
  };
  for (const left of eligible.filter((hit) => hit.memoryId === memoryId)) {
    for (const right of eligible) {
      const a = left.fact,
        b = right.fact;
      if (
        a.factId === b.factId ||
        a.subject.key !== b.subject.key ||
        a.predicate !== b.predicate ||
        a.object?.key !== b.object?.key ||
        normalize(a.value) !== normalize(b.value) ||
        normalize(a.condition) !== normalize(b.condition) ||
        a.polarity === b.polarity
      )
        continue;
      if (
        a.time?.range &&
        b.time?.range &&
        (a.time.range.to <= b.time.range.from || b.time.range.to <= a.time.range.from)
      )
        continue;
      // Different unparsed time expressions cannot safely be treated as the same period.
      if (
        (!a.time?.range || !b.time?.range) &&
        normalize(a.time?.literal) !== normalize(b.time?.literal)
      )
        continue;
      const key = [a.factId, b.factId].sort().join(':');
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({ reason: 'opposite_polarity', left: evidence(left), right: evidence(right) });
    }
  }
  return result;
}
