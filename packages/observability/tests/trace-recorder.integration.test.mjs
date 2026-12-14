import assert from 'node:assert/strict';
import { test } from 'node:test';
import { context, trace } from '@opentelemetry/api';
import { registerDebugTracing } from '@hi-harness/observability';

const debug = registerDebugTracing(2);
const tracer = trace.getTracer('@hi-harness/conversations');

test('async child spans keep their parent and expose only scoped metadata', async () => {
  const scope = { tenantId: 't', accountId: 'a', agentId: 'g', principalId: 'p' };
  const parent = tracer.startSpan('conversation.turn', {
    attributes: {
      'hh.tenant.id': scope.tenantId,
      'hh.account.id': scope.accountId,
      'hh.agent.id': scope.agentId,
      'hh.principal.id': scope.principalId,
    },
  });
  const child = await context.with(trace.setSpan(context.active(), parent), async () => {
    await Promise.resolve();
    const span = tracer.startSpan('conversation.submit', {
      attributes: { 'hh.run.id': 'run', prompt: 'PRIVATE_PROMPT', authorization: 'PRIVATE_TOKEN' },
    });
    span.addEvent('exception', { message: 'PRIVATE_BODY' });
    span.end();
    return span;
  });
  parent.end();

  const { traceId, spanId } = parent.spanContext();
  const group = debug.list(scope).find((item) => item.traceId === traceId);
  assert.deepEqual(group.roots, [spanId]);
  const recorded = group.spans.find((item) => item.spanId === child.spanContext().spanId);
  assert.equal(recorded.parentId, spanId);
  assert.deepEqual(recorded.attributes, { 'hh.run.id': 'run' });
  assert.doesNotMatch(JSON.stringify(group), /PRIVATE_/);
  assert.ok(
    !debug.list({ ...scope, principalId: 'other' }).some((item) => item.traceId === traceId),
  );
});

test('children become roots when the oldest completed span is evicted', () => {
  const parent = tracer.startSpan('parent');
  const parentContext = trace.setSpan(context.active(), parent);
  const first = tracer.startSpan('first', {}, parentContext);
  const second = tracer.startSpan('second', {}, parentContext);
  parent.end();
  first.end();
  second.end();

  const group = debug.list().find((item) => item.traceId === parent.spanContext().traceId);
  const children = new Set([first.spanContext().spanId, second.spanContext().spanId]);
  assert.deepEqual(new Set(group.spans.map((span) => span.spanId)), children);
  assert.deepEqual(new Set(group.roots), children);
});
