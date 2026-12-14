import type { DebugSpan, DebugTrace } from '@hi-harness/observability';

/** Wall time outside the union of visible direct children, clipped to the parent. */
function uncoveredDuration(span: DebugSpan, children: DebugSpan[]) {
  let covered = 0;
  let cursor = span.startTime;
  const end = span.startTime + span.duration;
  for (const child of children) {
    const right = Math.min(end, child.startTime + child.duration);
    covered += Math.max(0, right - Math.max(cursor, child.startTime));
    cursor = Math.max(cursor, right);
  }
  return Math.max(0, span.duration - covered);
}

/** Missing parents are expected when the ring evicts an older span. */
export function traceRows(trace: DebugTrace) {
  const ids = new Set(trace.spans.map((span) => span.spanId));
  const children = new Map<string | undefined, DebugSpan[]>();
  for (const span of trace.spans) {
    const parent = span.parentId && ids.has(span.parentId) ? span.parentId : undefined;
    const siblings = children.get(parent) ?? [];
    if (!children.has(parent)) children.set(parent, siblings);
    siblings.push(span);
  }
  for (const siblings of children.values()) siblings.sort((a, b) => a.startTime - b.startTime);
  const rows: { span: DebugSpan; depth: number; uncovered: number; left: number; width: number }[] =
    [];
  const visit = (parent: string | undefined, depth: number) => {
    for (const span of children.get(parent) ?? []) {
      const left =
        trace.duration > 0
          ? Math.max(0, ((span.startTime - trace.startTime) / trace.duration) * 100)
          : 0;
      rows.push({
        span,
        depth,
        uncovered: uncoveredDuration(span, children.get(span.spanId) ?? []),
        left,
        width:
          trace.duration > 0 ? Math.min(100 - left, (span.duration / trace.duration) * 100) : 0,
      });
      visit(span.spanId, depth + 1);
    }
  };
  visit(undefined, 0);
  return rows;
}

/** Execution trees stay visible while periodic snapshots/reconciliation remain inspectable below. */
export function isExecutionTrace(trace: DebugTrace): boolean {
  return trace.spans.some(
    (span) =>
      span.name.startsWith('harness.native.codex.') ||
      ['conversation.context.compile', 'conversation.execution.submit', 'harness.run'].includes(
        span.name,
      ),
  );
}
