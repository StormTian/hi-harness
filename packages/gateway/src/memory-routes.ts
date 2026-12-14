import { ApplicationError, type JsonValue, type RequestContext } from '@hi-harness/contracts';
import { generatedMemoryIdPrefix, generatedMemorySourceKind } from '@hi-harness/memory/generation';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { GatewayServices } from './ports.js';

/** Resource memory shares the authenticated product boundary, not native plugin credentials. */
export async function routeMemoryStore(
  services: GatewayServices,
  context: RequestContext,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  const service = services.memoryStore;
  const recent = services.recentMemory;
  const send = (status: number, value: unknown) => {
    response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    response.end(JSON.stringify(value));
  };
  try {
    const embedding = services.embeddingSettings;
    if (embedding && url.pathname === '/v1/memory-store/embedding/settings') {
      if (request.method === 'GET') {
        send(200, await embedding.status(context));
        return true;
      }
      if (request.method === 'POST') {
        send(200, await embedding.update(context, await readMemoryBody(request, 16 * 1024)));
        return true;
      }
    }
    if (recent && request.method === 'POST') {
      switch (url.pathname) {
        case '/v1/memory-store/recent/ingest':
          send(200, await recent.ingest(context, (await readMemoryBody(request)) as never));
          return true;
        case '/v1/memory-store/recent/jsonl/import':
          send(
            200,
            await recent.importJsonl(
              context,
              (await readMemoryBody(request, 32 * 1024 * 1024)) as never,
            ),
          );
          return true;
        case '/v1/memory-store/recent/jsonl/delete':
          send(200, await recent.deleteJsonl(context, (await readMemoryBody(request)) as never));
          return true;
        case '/v1/memory-store/recent/jsonl/recall':
          send(200, await recent.recallJsonl(context, (await readMemoryBody(request)) as never));
          return true;
        case '/v1/memory-store/recent/list':
          send(200, await recent.list(context, (await readMemoryBody(request)) as never));
          return true;
        case '/v1/memory-store/recent/recall':
          send(200, await recent.recall(context, (await readMemoryBody(request)) as never));
          return true;
        case '/v1/memory-store/recent/windows/claim':
          send(200, await recent.claimWindow(context, (await readMemoryBody(request)) as never));
          return true;
        case '/v1/memory-store/recent/windows/finish':
          await recent.finishWindow(context, (await readMemoryBody(request)) as never);
          send(200, { ok: true });
          return true;
      }
    }
    if (
      !service ||
      !/^\/v1\/(memories(?:\/|$)|memory-store\/(?:status|maintenance|graph\/(?:retry|settings))$)/.test(
        url.pathname,
      )
    )
      return false;
    if (url.pathname === '/v1/memory-store/status' && request.method === 'GET') {
      send(200, await service.status(context));
      return true;
    }
    if (url.pathname === '/v1/memory-store/graph/retry' && request.method === 'POST') {
      const result = await service.retryGraph(context);
      send(result.reason ? 200 : 202, result);
      return true;
    }
    if (url.pathname === '/v1/memory-store/graph/settings' && request.method === 'POST') {
      send(200, await service.setGraphEnabled(context, (await readMemoryBody(request)) as never));
      return true;
    }
    if (url.pathname === '/v1/memory-store/maintenance' && request.method === 'GET') {
      send(200, await service.maintenance(context));
      return true;
    }
    if (url.pathname === '/v1/memory-store/maintenance' && request.method === 'POST') {
      // The HTTP API only accepts manual maintenance requests.
      send(202, await service.maintain(context));
      return true;
    }
    if (url.pathname === '/v1/memories' && request.method === 'POST') {
      const input = await readMemoryBody(request);
      if (input && typeof input === 'object' && !Array.isArray(input)) {
        const source = 'source' in input ? input.source : undefined;
        if (
          ('memoryId' in input &&
            typeof input.memoryId === 'string' &&
            input.memoryId.startsWith(generatedMemoryIdPrefix)) ||
          (source &&
            typeof source === 'object' &&
            !Array.isArray(source) &&
            'kind' in source &&
            source.kind === generatedMemorySourceKind)
        )
          throw new ApplicationError('forbidden', 'generated_memory_use_wiki');
      }
      send(202, await service.upsert(context, input as never));
      return true;
    }
    if (url.pathname === '/v1/memories/recall' && request.method === 'POST') {
      const input = await readMemoryBody(request);
      if (
        input &&
        typeof input === 'object' &&
        !Array.isArray(input) &&
        'rerank' in input &&
        input.rerank === false
      )
        throw new ApplicationError('invalid_request', 'memory_pipeline_required');
      send(200, await service.recall(context, input as never));
      return true;
    }
    if (url.pathname === '/v1/memories/list' && request.method === 'POST') {
      send(200, await service.list(context, (await readMemoryBody(request)) as never));
      return true;
    }
    if (url.pathname === '/v1/memories/graph' && request.method === 'POST') {
      send(200, await service.graph(context, (await readMemoryBody(request)) as never));
      return true;
    }
    const match = /^\/v1\/memories\/([^/]+)(\/delete|\/conflicts)?$/.exec(url.pathname);
    if (!match) return false;
    let memoryId: string;
    try {
      memoryId = decodeURIComponent(match[1]!);
    } catch {
      throw new ApplicationError('invalid_request', 'invalid_memory_id');
    }
    if (!match[2] && request.method === 'GET') {
      const document = await service.get(context, memoryId);
      if (!document) throw new ApplicationError('not_found', 'memory_not_found');
      send(200, document);
      return true;
    }
    if (match[2] === '/conflicts' && request.method === 'GET') {
      send(200, await service.conflicts(context, memoryId));
      return true;
    }
    if (match[2] === '/delete' && request.method === 'POST') {
      if (memoryId.startsWith(generatedMemoryIdPrefix))
        throw new ApplicationError('forbidden', 'generated_memory_use_wiki');
      const input = await readMemoryBody(request);
      if (
        !input ||
        typeof input !== 'object' ||
        Array.isArray(input) ||
        Object.keys(input).some((key) => key !== 'operationId' && key !== 'expectedRevision')
      )
        throw new ApplicationError('invalid_request', 'invalid_memory_delete');
      send(200, await service.remove(context, { ...input, memoryId } as never));
      return true;
    }
    return false;
  } catch (error) {
    const known = error instanceof ApplicationError;
    const code = known ? error.code : 'unavailable';
    const statuses: Record<string, number> = {
      invalid_request: 400,
      unauthenticated: 401,
      forbidden: 403,
      not_found: 404,
      conflict: 409,
      too_large: 413,
      rate_limited: 429,
      unavailable: 503,
    };
    send(statuses[code] ?? 503, {
      error: {
        code,
        message: known ? error.message : 'memory_unavailable',
        requestId: context.requestId,
      },
    });
    return true;
  }
}

async function readMemoryBody(request: IncomingMessage, maxBytes = 128 * 1024): Promise<JsonValue> {
  if (!request.headers['content-type']?.startsWith('application/json'))
    throw new ApplicationError('invalid_request', 'expected_application_json');
  if (Number(request.headers['content-length']) > maxBytes)
    throw new ApplicationError('too_large', 'memory_request_too_large');
  const chunks: Buffer[] = [];
  let size = 0;
  // Preserve the socket when a chunked upload exceeds the limit so we can send 413.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = chunk as Buffer;
    size += bytes.length;
    if (size > maxBytes) throw new ApplicationError('too_large', 'memory_request_too_large');
    chunks.push(bytes);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as JsonValue;
  } catch {
    throw new ApplicationError('invalid_request', 'invalid_json');
  }
}
