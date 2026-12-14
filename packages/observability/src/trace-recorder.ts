import { createHash, randomBytes } from 'node:crypto';
import { context, trace, type Context, type Span } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { TracerProvider, type ReadableSpan, type SpanProcessor } from '@opentelemetry/sdk-trace';

export interface DebugSpan {
  traceId: string;
  spanId: string;
  parentId?: string;
  name: string;
  startTime: number;
  duration: number;
  status: number;
  attributes: Record<string, string | number | boolean>;
}
export interface DebugTrace {
  traceId: string;
  startTime: number;
  duration: number;
  roots: string[];
  spans: DebugSpan[];
}
export interface DebugTraceScope {
  tenantId: string;
  accountId: string;
  agentId: string;
  principalId: string;
}

// Only metadata emitted by the two runtime instrumentation scopes is eligible.
const attributes = new Set([
  'hh.tenant.id',
  'hh.account.id',
  'hh.agent.id',
  'hh.principal.id',
  'hh.conversation.id',
  'hh.turn.id',
  'hh.harness',
  'hh.origin',
  'hh.outcome',
  'hh.wait.for',
  'hh.text.source',
  'hh.control.status',
  'hh.session.id',
  'hh.run.id',
  'hh.native.run.id',
  'hh.native.session.id',
  'hh.tool.call.id',
  'hh.tool.name',
]);
const millis = ([seconds, nanos]: readonly [number, number]) => seconds * 1000 + nanos / 1e6;

class RingSpanProcessor implements SpanProcessor {
  private readonly buffer: DebugSpan[] = [];
  private next = 0;
  constructor(private readonly maxSpans: number) {}
  onStart(_span: Span, _parentContext: Context): void {}
  onEnd(span: ReadableSpan): void {
    try {
      if (
        ![
          '@hi-harness/conversations',
          '@hi-harness/harness-adapter',
          '@hi-harness/context',
        ].includes(span.instrumentationScope.name)
      )
        return;
      const metadata: DebugSpan['attributes'] = {};
      for (const [key, value] of Object.entries(span.attributes)) {
        if (Object.keys(metadata).length === 32) break;
        if (!attributes.has(key)) continue;
        if (typeof value === 'string') metadata[key] = value.slice(0, 200);
        else if (typeof value === 'number' || typeof value === 'boolean') metadata[key] = value;
      }
      const recorded: DebugSpan = {
        traceId: span.spanContext().traceId,
        spanId: span.spanContext().spanId,
        ...(span.parentSpanContext ? { parentId: span.parentSpanContext.spanId } : {}),
        name: span.name.slice(0, 200),
        startTime: millis(span.startTime),
        duration: millis(span.duration),
        status: span.status.code,
        attributes: metadata,
      };
      this.add(recorded);
    } catch {
      // Collection failures do not escape into the instrumented operation.
    }
  }
  private add(recorded: DebugSpan) {
    this.buffer[this.next] = recorded;
    this.next = (this.next + 1) % this.maxSpans;
  }
  recordNative(scope: DebugTraceScope, record: Record<string, string | number | boolean>) {
    const end = Date.parse(String(record['event.timestamp']));
    const duration = Number(record.duration_ms ?? 0);
    const session = record['conversation.id'];
    const name = record['event.name'];
    if (
      !Number.isFinite(end) ||
      !Number.isFinite(duration) ||
      duration < 0 ||
      typeof session !== 'string' ||
      typeof name !== 'string'
    )
      return;
    const metadata: DebugSpan['attributes'] = {
      'hh.tenant.id': scope.tenantId,
      'hh.account.id': scope.accountId,
      'hh.agent.id': scope.agentId,
      'hh.principal.id': scope.principalId,
      'hh.native.session.id': session,
    };
    for (const [key, value] of Object.entries(record)) metadata['native.' + key] = value;
    this.add({
      traceId: createHash('sha256')
        .update(JSON.stringify([scope, session]))
        .digest('hex')
        .slice(0, 32),
      spanId: randomBytes(8).toString('hex'),
      name: 'harness.native.' + name,
      startTime: end - duration,
      duration,
      status: 0,
      attributes: metadata,
    });
  }
  async forceFlush(): Promise<void> {}
  async shutdown(): Promise<void> {}
  list(scope?: DebugTraceScope): DebugTrace[] {
    const groups = new Map<string, DebugSpan[]>();
    const snapshot = structuredClone(this.buffer);
    const scopeKey = (span: DebugSpan) =>
      JSON.stringify(
        ['hh.tenant.id', 'hh.account.id', 'hh.agent.id', 'hh.principal.id'].map(
          (key) => span.attributes[key],
        ),
      );
    const owners = new Map<string, Set<string>>();
    const waits = new Map<string, DebugSpan[]>();
    for (const span of snapshot) {
      if (span.attributes['hh.tenant.id'] !== undefined) {
        const scopes = owners.get(span.traceId) ?? new Set<string>();
        scopes.add(scopeKey(span));
        owners.set(span.traceId, scopes);
      }
    }
    for (const span of snapshot) {
      if (span.name !== 'harness.dispatch.first_text') continue;
      for (const owner of owners.get(span.traceId) ?? []) {
        const key = JSON.stringify([owner, span.attributes['hh.native.session.id']]);
        const values = waits.get(key) ?? [];
        values.push(span);
        waits.set(key, values);
      }
    }
    for (const span of snapshot) {
      if (span.name.startsWith('harness.native.codex.')) {
        const candidates = (
          waits.get(JSON.stringify([scopeKey(span), span.attributes['hh.native.session.id']])) ?? []
        ).filter(
          (parent) =>
            span.startTime + span.duration >= parent.startTime &&
            span.startTime + span.duration <= parent.startTime + parent.duration,
        );
        if (candidates.length === 1) {
          span.traceId = candidates[0]!.traceId;
          span.parentId = candidates[0]!.spanId;
        }
      }

      const spans = groups.get(span.traceId) ?? [];
      if (!groups.has(span.traceId)) groups.set(span.traceId, spans);
      spans.push(structuredClone(span));
    }
    return [...groups.entries()]
      .flatMap(([traceId, spans]) => {
        if (
          scope &&
          !spans.some(
            (s) =>
              s.attributes['hh.tenant.id'] === scope.tenantId &&
              s.attributes['hh.account.id'] === scope.accountId &&
              s.attributes['hh.agent.id'] === scope.agentId &&
              s.attributes['hh.principal.id'] === scope.principalId,
          )
        )
          return [];
        spans.sort((a, b) => a.startTime - b.startTime);
        const ids = new Set(spans.map((s) => s.spanId));
        const startTime = spans[0]!.startTime;
        return [
          {
            traceId,
            startTime,
            duration: Math.max(...spans.map((s) => s.startTime + s.duration)) - startTime,
            roots: spans.filter((s) => !s.parentId || !ids.has(s.parentId)).map((s) => s.spanId),
            spans,
          },
        ];
      })
      .sort((a, b) => b.startTime - a.startTime);
  }
}

let active:
  | {
      list(scope?: DebugTraceScope): DebugTrace[];
      recordNative(scope: DebugTraceScope, record: Record<string, string | number | boolean>): void;
    }
  | undefined;

/** Process-global, bounded, memory-only debug collection. No exporters or disk IO. */
export function registerDebugTracing(maxSpans = 10_000) {
  if (active) return active;
  if (!Number.isInteger(maxSpans) || maxSpans < 1) throw new Error('Invalid debug span capacity');
  const processor = new RingSpanProcessor(maxSpans);
  const manager = new AsyncLocalStorageContextManager().enable();
  try {
    if (!context.setGlobalContextManager(manager)) manager.disable();
  } catch {
    manager.disable();
  }
  try {
    trace.setGlobalTracerProvider(new TracerProvider({ spanProcessors: [processor] }));
  } catch {
    // The embedding host can already own the global provider.
  }
  active = {
    list: (scope?: DebugTraceScope) => processor.list(scope),
    recordNative: (scope, record) => processor.recordNative(scope, record),
  };
  return active;
}
