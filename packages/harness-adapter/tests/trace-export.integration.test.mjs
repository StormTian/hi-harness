import { fixtureCapabilities } from './driver-capabilities.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { trace } from '@opentelemetry/api';
import { TracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { Harness } from '@hi-harness/harness-adapter';

function driver(overrides = {}) {
  let sequence = 0;
  return {
    name: 'synthetic',
    describeCapabilities: async () => fixtureCapabilities(),
    capabilities: { tools: true, systemPrompt: true, resume: true },
    create: async () => 'native-' + ++sequence,
    resume: async () => {},
    close: async () => {},
    dispose: async () => {},
    run: async () => ({ nativeId: 'run', status: 'completed', text: 'PRIVATE_RESULT' }),
    ...overrides,
  };
}
test('host global tracer exports actual OTLP/HTTP to a receiver with no payload leakage', async () => {
  const received = [];
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(req.url, '/v1/traces');
    received.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => receiver.listen(0, '127.0.0.1', r));
  const exporter = new OTLPTraceExporter({
    url: `http://127.0.0.1:${receiver.address().port}/v1/traces`,
    headers: {},
    timeoutMillis: 1000,
  });
  const provider = new TracerProvider({
    spanProcessors: [
      new BatchSpanProcessor({ exporter, maxQueueSize: 64, maxExportBatchSize: 32 }),
    ],
  });
  try {
    assert.equal(trace.setGlobalTracerProvider(provider), true);
    const h = new Harness(driver());
    const s = await h.createConversation();
    await h.run(s.id, 'PRIVATE_PROMPT');
    await h.dispose();
    assert.equal(received.length, 0, 'SDK never forces a host export');
    await provider.forceFlush();
    const spans = received.flatMap((batch) =>
      batch.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((scope) => scope.spans)),
    );
    const api = spans.find((s) => s.name === 'harness.api.run');
    const native = spans.find((s) => s.name === 'harness.native.run');
    assert.equal(native.traceId, api.traceId);
    assert.equal(native.parentSpanId, api.spanId);
    assert.doesNotMatch(JSON.stringify(received), /PRIVATE_/);
  } finally {
    trace.disable();
    await provider.shutdown();
    receiver.closeAllConnections();
    await new Promise((r) => receiver.close(r));
  }
});
