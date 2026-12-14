import { z } from 'zod';
import {
  candidateSchema,
  type MemoryCandidate,
  type MemoryDocument,
  type MemoryRequest,
  type MemorySource,
} from './generation-api.js';
import { conflictDeletionThreshold, independentSources, initialConfidence } from './confidence.js';
import { memorySourceTimeInZone } from './generation-projection.js';
import { forgetSubject } from './generation-forget.js';
import { resolveTimeLiteral } from './time.js';

const date = z.string().nullable();
const target = z.strictObject({
  memory_path: z.string().min(1),
  type: z.enum(['conflict', 'merge']),
  global: z.boolean(),
});
const operation = z.strictObject({
  type: z.enum(['add', 'edit']),
  memory_type: candidateSchema.shape.type,
  check_scope: z.string().nullish(),
  description: z.string().trim().min(1).max(150),
  content: candidateSchema.shape.content,
  confidence: z.number().min(0.4).max(0.95),
  edit_target: z.string().min(1).nullish(),
  global: z.boolean().nullish(),
  target: z.array(target),
  occur_date: date,
  valid_to: date,
  update_time: z.string().regex(/^\d{4}-\d\d-\d\d (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/),
  title: z.string().trim().min(1).max(20),
  evidence: candidateSchema.shape.evidence,
});
const deletion = z.strictObject({
  type: z.literal('delete'),
  content: operation.shape.content,
  confidence: operation.shape.confidence,
  global: z.boolean(),
  target: z.array(target.extend({ type: z.literal('conflict') })).min(1),
  update_time: operation.shape.update_time,
});
// Read v1.18 replies without advertising the old action to new models.
const forget = z.strictObject({
  type: z.literal('forget'),
  sourceId: z.string().min(1),
  memory_path: z.string().min(1),
});
// Structured outputs require every field. Keep accepting omitted nullable
// fields from older adapters when reading add/edit operations.
export const operationsSchema = z
  .array(
    z.union([
      operation.extend({
        global: z.boolean(),
        edit_target: operation.shape.edit_target.unwrap(),
        check_scope: operation.shape.check_scope.unwrap(),
      }),
      deletion,
    ]),
  )
  .max(200);
const acceptedOperations = z.array(z.union([operation, deletion, forget])).max(200);
type Operation = z.infer<typeof operation>;
export function wikiFileName(memoryId: string): string {
  return `${memoryId.replaceAll(':', '-')}.md`;
}

export function operationContext(request: MemoryRequest) {
  const existing = request.existingContext;
  if (!existing) return [];
  return existing.memories
    .filter(
      (m) => !existing.superseded[m.memoryId] && m.origin !== 'user' && m.applicability === 'user',
    )
    .map((m) => ({
      memory_path: wikiFileName(m.memoryId),
      memory_type: m.type,
      check_scope: m.checkScope,
      title: m.title,
      description: m.description,
      content: m.content,
      confidence: m.confidence,
      global: existing.promotedIds.includes(m.memoryId),
      // Keep full provenance in storage, not obsolete instructions in the next extraction.
      evidence: (m.checkScope && m.changes?.length ? m.evidence.slice(-1) : m.evidence).map(
        ({ sourceId, quote }) => ({ sourceId, quote }),
      ),
      occur_date: m.occurDate ?? m.occurredAt,
      valid_to: m.validToDate ?? m.validTo,
      update_time: m.updatedAt ?? m.createdAt,
    }));
}

function calendarDate(raw: string | null, anchor: string) {
  if (raw === null) return null;
  const result = resolveTimeLiteral(raw.replaceAll('|', '-'), anchor.slice(0, 10));
  if (result?.precision !== 'day') throw Error('memory_invalid_calendar_date');
  return result.from;
}

// Preserve day precision separately. The store uses local day boundaries for time filtering.
function boundary(day: string | null, zone: string, end = false) {
  if (!day) return null;
  const clock = day + (end ? 'T23:59:59.999' : 'T00:00:00.000');
  let instant = clock + 'Z';
  for (let i = 0; i < 3; i++) {
    const local = memorySourceTimeInZone(instant, zone);
    if (local.slice(0, 23) === clock) return local;
    instant = new Date(Date.parse(clock + local.slice(23))).toISOString();
  }
  throw Error('memory_invalid_local_date');
}

export function parseOperations(output: unknown, request: MemoryRequest) {
  if (!Array.isArray(output) && !(output && typeof output === 'object' && 'operations' in output))
    return undefined;
  const list = Array.isArray(output)
    ? acceptedOperations.parse(output)
    : z.strictObject({ operations: acceptedOperations }).parse(output).operations;
  const allowed = new Set(operationContext(request).map((m) => m.memory_path));
  const docs = new Map(request.existingContext?.memories.map((m) => [wikiFileName(m.memoryId), m]));
  const byKey = new Map<string, Operation>();
  const suggested = new Map<string, Set<string>>();
  function suggest(sourceId: string, path: string) {
    const doc = docs.get(path);
    if (!doc || !allowed.has(path)) return;
    const targets = suggested.get(sourceId) ?? new Set<string>();
    targets.add(doc.memoryId);
    suggested.set(sourceId, targets);
  }
  const memories = list.flatMap((op, index) => {
    if (op.type === 'forget') {
      suggest(op.sourceId, op.memory_path);
      return [];
    }
    if (!z.iso.date().safeParse(op.update_time.slice(0, 10)).success)
      throw Error('memory_invalid_update_time');
    if (op.type === 'delete') {
      // A suggestion narrows matching only. planForgetting checks the original
      // request, subject, scope and chronology before removing any document.
      const source = request.sessions.find(
        (s) => s.text.trim() === op.content.trim() && forgetSubject(s),
      );
      if (source) {
        for (const t of op.target) {
          const doc = docs.get(t.memory_path);
          if (doc && t.global === request.existingContext!.promotedIds.includes(doc.memoryId))
            suggest(source.sourceId, t.memory_path);
        }
      }
      return [];
    }
    const key = String(index);
    const canBeGlobal =
      op.memory_type === 'user' ||
      op.memory_type === 'reflection' ||
      op.memory_type === 'observation';
    // Unpinned observations and experiences omit global so false and null match.
    if (
      (op.memory_type === 'observation' || op.memory_type === 'experience') &&
      op.global === false
    )
      op.global = null;
    if (
      (!canBeGlobal && op.global != null) ||
      ((op.memory_type === 'user' || op.memory_type === 'reflection') && op.global == null) ||
      (op.type === 'edit') !== !!op.edit_target
    )
      throw Error('memory_invalid_operation');
    byKey.set(key, op);
    const seen = new Set<string>();
    for (const t of op.target) {
      const prior = docs.get(t.memory_path);
      if (
        !prior ||
        !allowed.has(t.memory_path) ||
        seen.has(t.memory_path) ||
        t.global !== request.existingContext!.promotedIds.includes(prior.memoryId)
      )
        throw Error('memory_invalid_target');
      seen.add(t.memory_path);
    }
    const edit = op.edit_target && docs.get(op.edit_target);
    if (
      op.edit_target &&
      (!allowed.has(op.edit_target) ||
        !edit ||
        edit.type !== op.memory_type ||
        op.target.some((t) => t.memory_path === op.edit_target && t.type === 'conflict'))
    )
      throw Error('memory_invalid_edit');
    const sources = [...request.sessions, ...request.events].filter((s) =>
      op.evidence.some((e) => s.sourceId === e.sourceId),
    );
    const first = sources.find((s) => s.sourceId === op.evidence[0]?.sourceId);
    if (!first) throw Error('memory_invalid_evidence');
    if (
      op.memory_type === 'experience' &&
      sources.some((s) => !request.sessions.includes(s) || (s.origin && s.origin !== 'session'))
    )
      throw Error('memory_experience_requires_session_evidence');
    const zone = first.timezone ?? request.environment.timezone;
    const anchor = memorySourceTimeInZone(new Date(first.sourceTime).toISOString(), zone);
    const occurDate = calendarDate(op.occur_date, anchor),
      validToDate = calendarDate(op.valid_to, anchor);
    if (occurDate && validToDate && occurDate > validToDate)
      throw Error('memory_invalid_time_interval');
    const candidate: MemoryCandidate & { key: string } = {
      key,
      type: op.memory_type,
      title: op.title,
      content: op.content,
      evidence: op.evidence,
      confidence: op.confidence,
      certainty:
        op.memory_type === 'reflection'
          ? 'inferred'
          : op.confidence >= 0.8
            ? 'confirmed'
            : op.memory_type === 'user' && op.confidence < 0.8
              ? 'inferred'
              : 'reported',
      applicability: 'user',
      preferenceScope: op.memory_type === 'user' ? (op.global ? 'general' : 'situational') : null,
      originalTime: op.occur_date,
      occurredAt: boundary(occurDate, zone),
      validTo: boundary(validToDate, zone, true),
      validFrom: null,
      uncertainty: null,
    };
    return [candidate];
  });
  return { memories, byKey, docs, suggested };
}

export function planOperation(
  op: Operation,
  candidate: MemoryCandidate,
  sources: MemorySource[],
  docs: Map<string, MemoryDocument>,
  batchId: string,
  id: string,
  now: string,
  forgotten: Set<string>,
  promoted: Set<string>,
) {
  const changes: MemoryDocument[] = [];
  const removals: { memoryId: string; confidence: number }[] = [];
  const trusted = sources.some(
    (s) => s.role === 'user' && s.origin === 'session' && s.preferenceEligible,
  );
  if (op.global && !trusted) throw Error('memory_untrusted_global');

  const result: MemoryDocument = {
    ...candidate,
    memoryId: id,
    batchId,
    createdAt: now,
    origin: 'memory-compress',
    sources,
    description: op.description,
    initialConfidence: op.confidence,
    updateTime: op.update_time,
    occurDate: candidate.occurredAt?.slice(0, 10) ?? null,
    validToDate: candidate.validTo?.slice(0, 10) ?? null,
    ...(op.global == null ? {} : { global: op.global }),
  };
  // A bad or missing scope disables proactive reuse without losing the memory.
  const scope = op.check_scope?.trim();
  if (
    scope &&
    scope.length >= 2 &&
    scope.length <= 48 &&
    trusted &&
    op.memory_type === 'user' &&
    op.global === false &&
    candidate.evidence.some(({ quote }) => quote.includes(scope))
  )
    result.checkScope = scope;
  const targets = [...op.target];
  if (op.edit_target && !targets.some((t) => t.memory_path === op.edit_target))
    targets.push({
      memory_path: op.edit_target,
      type: 'merge',
      global: promoted.has(docs.get(op.edit_target)!.memoryId),
    });
  const hasMerge = targets.some((t) => t.type === 'merge');
  let obsolete = false;
  for (const t of targets) {
    const old = docs.get(t.memory_path)!;
    if (forgotten.has(old.memoryId)) continue;
    if ((promoted.has(old.memoryId) || old.type === 'user') && !trusted)
      throw Error('memory_untrusted_target');
    const fresh = independentSources(old, sources);
    const isNewer =
      Math.max(...fresh.map((s) => Date.parse(s.sourceTime))) >=
      Math.max(...old.sources.map((s) => Date.parse(s.sourceTime)));
    if (!fresh.length || !isNewer) {
      if (t.type === 'conflict') obsolete = true;
      continue;
    }
    const prior = old.confidence ?? old.initialConfidence ?? initialConfidence(old);
    const merge = t.type === 'merge';
    const confidence = merge ? prior + op.confidence * (1 - prior) : prior * (1 - op.confidence);
    if (!merge && confidence < conflictDeletionThreshold) {
      removals.push({ memoryId: old.memoryId, confidence });
      continue;
    }
    const edit = t.memory_path === op.edit_target;
    const change: MemoryDocument = {
      ...old,
      ...(edit
        ? {
            ...result,
            memoryId: old.memoryId,
            batchId: old.batchId,
            createdAt: old.createdAt,
            initialConfidence: old.initialConfidence ?? prior,
            changes: [
              ...(old.changes ?? []).slice(-4),
              { at: now, previousTitle: old.title, previousContent: old.content.slice(0, 1200) },
            ],
          }
        : {}),
      updatedAt: now,
      updateTime: op.update_time,
      confidence,
      sources: [...old.sources, ...fresh],
      evidence: [
        ...old.evidence,
        ...candidate.evidence.filter((e) => fresh.some((s) => s.sourceId === e.sourceId)),
      ],
    };
    if (!merge && promoted.has(old.memoryId)) {
      change.global = false;
      if (change.type === 'user') change.preferenceScope = 'situational';
    }
    if (edit || !merge) delete change.automaticPreference;
    if (!merge || (edit && !result.checkScope)) delete change.checkScope;
    changes.push(change);
  }
  if (obsolete) return { changes: [], removals: [], addition: undefined };
  return { changes, removals, addition: op.type === 'add' && !hasMerge ? result : undefined };
}
