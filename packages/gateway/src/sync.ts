import { randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';
import {
  ApplicationError,
  dataScopeKey,
  type RequestContext,
  type SyncServerMessage,
} from '@hi-harness/contracts';
import { createLogger } from '@hi-harness/observability';
import type { GatewayDependencies, GatewayOptions } from './api.js';
import { authenticated, publicError } from './http.js';

export function createSyncHandler(options: GatewayOptions, deps: GatewayDependencies) {
  const log = createLogger('gateway', { prefix: 'ws' });
  const clients = new Set<WebSocket>();
  const tasks = new Set<Promise<void>>();
  let closing = false;
  function connect(ws: WebSocket) {
    const requestId = randomUUID();
    if (closing || clients.size >= 100) {
      log.warn('ws.rejected', {
        connectionId: requestId,
        reason: closing ? 'draining' : 'connection_limit',
      });
      ws.close(1013, 'Gateway unavailable');
      return;
    }
    clients.add(ws);
    const openedAt = performance.now();
    log.info('ws.connected', { connectionId: requestId, state: 'unauthenticated' });
    let context: RequestContext | undefined;
    let stopReadUpdates: (() => void) | undefined;
    let token = '';
    let cursor = '';
    let announcedCursor = '';
    let authenticating = false;
    let busy = false;
    let alive = true;
    let disconnectReason = 'peer_close';
    const fields = () => ({
      connectionId: requestId,
      requestId,
      ...(context
        ? {
            tenantId: context.scope.tenantId,
            accountId: context.scope.accountId,
            agentId: context.scope.agentId,
          }
        : {}),
    });
    const send = (message: SyncServerMessage) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (ws.bufferedAmount > 1_048_576) {
        disconnectReason = 'slow_consumer';
        log.warn('ws.closing', { ...fields(), reason: disconnectReason });
        ws.close(1013, 'Slow consumer; reconnect with cursor');
        return;
      }
      ws.send(JSON.stringify(message));
    };
    const fail = (error: unknown) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const value = publicError(error, requestId);
      disconnectReason = value.code;
      log.warn('ws.failed', { ...fields(), code: value.code });
      send({ type: 'error', code: value.code, message: value.message, requestId });
      ws.close(value.code === 'cursor_expired' ? 4409 : 4401, value.code);
    };
    async function pump() {
      if (busy || !context || ws.readyState !== WebSocket.OPEN || closing) return;
      busy = true;
      try {
        const current = await authenticated(deps, token, requestId, context.scope.agentId);
        if (
          current.principalId !== context.principalId ||
          dataScopeKey(current.scope) !== dataScopeKey(context.scope)
        )
          throw new ApplicationError('unauthenticated', 'Identity changed');
        const page = await deps.conversations.changes(current, cursor);
        if (invalidateOnly && page.changes.length) {
          const conversationIds = [
            ...new Set(
              page.changes.map((change) => {
                switch (change.type) {
                  case 'conversation.created':
                    return change.conversation.conversationId;
                  case 'message.created':
                  case 'message.updated':
                    return change.message.conversationId;
                  case 'turn.updated':
                    return change.turn.conversationId;
                  case 'run.updated':
                    return 'detail' in change
                      ? change.detail.run.conversationId
                      : change.conversationId;
                }
              }),
            ),
          ];
          send({ type: 'invalidate', cursor: page.cursor, conversationIds });
        } else if (!invalidateOnly) {
          for (const change of page.changes) send({ type: 'change', change });
        }
        cursor = page.cursor;
        if (!page.hasMore && cursor !== announcedCursor) {
          send({ type: 'caught_up', cursor });
          announcedCursor = cursor;
        }
      } catch (error) {
        fail(error);
      } finally {
        busy = false;
      }
    }
    function track(operation: Promise<void>) {
      tasks.add(operation);
      void operation.catch(fail).finally(() => tasks.delete(operation));
    }
    let invalidateOnly = false;
    const authTimeout = setTimeout(() => {
      disconnectReason = 'authentication_timeout';
      log.warn('ws.closing', { ...fields(), reason: disconnectReason });
      ws.close(4401, 'Authentication timeout');
    }, 5000);
    const polling = setInterval(() => track(pump()), options.syncIntervalMs ?? 250);
    const heartbeat = setInterval(() => {
      if (!alive) {
        disconnectReason = 'heartbeat_timeout';
        log.warn('ws.closing', { ...fields(), reason: disconnectReason });
        ws.terminate();
        return;
      }
      alive = false;
      ws.ping();
    }, options.heartbeatMs ?? 30_000);
    ws.on('pong', () => {
      alive = true;
    });
    ws.on('error', () => {
      disconnectReason = 'transport_error';
      log.error('ws.transport_error', fields());
    });
    ws.on('message', (data, binary) => {
      track(
        (async () => {
          if (binary) throw new ApplicationError('invalid_request', 'Expected JSON text');
          let input: Record<string, unknown>;
          try {
            const parsed: unknown = JSON.parse(data.toString());
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
            input = parsed as Record<string, unknown>;
          } catch {
            throw new ApplicationError('invalid_request', 'Invalid WS message');
          }
          if (!context) {
            if (authenticating || input['type'] !== 'auth' || typeof input['token'] !== 'string')
              throw new ApplicationError('unauthenticated', 'Authenticate first');
            authenticating = true;
            token = input['token'];
            if (input['agentId'] !== undefined && typeof input['agentId'] !== 'string')
              throw new ApplicationError('invalid_request', 'Invalid agentId');
            const authenticatedContext = await authenticated(
              deps,
              token,
              requestId,
              input['agentId'] as string | undefined,
            );
            if (ws.readyState !== WebSocket.OPEN) return;
            if (input['cursor'] !== undefined && typeof input['cursor'] !== 'string')
              throw new ApplicationError('invalid_request', 'Invalid cursor');
            if (input['mode'] !== undefined && input['mode'] !== 'invalidate')
              throw new ApplicationError('invalid_request', 'Invalid sync mode');
            invalidateOnly = input['mode'] === 'invalidate';
            log.info('ws.authenticated', {
              connectionId: requestId,
              requestId,
              accountId: authenticatedContext.scope.accountId,
              agentId: authenticatedContext.scope.agentId,
            });
            send({
              type: 'ready',
              protocolVersion: 1,
              accountId: authenticatedContext.scope.accountId,
              agentId: authenticatedContext.scope.agentId,
            });
            if (typeof input['cursor'] === 'string') cursor = input['cursor'];
            else if (invalidateOnly) {
              cursor = await deps.conversations.syncCursor(authenticatedContext);
              send({ type: 'invalidate', cursor });
            } else {
              const snapshot = await deps.conversations.snapshot(authenticatedContext);
              cursor = snapshot.cursor;
              send({ type: 'snapshot', snapshot });
            }
            context = authenticatedContext;
            if (invalidateOnly && ws.readyState === WebSocket.OPEN && deps.attentionReads) {
              stopReadUpdates = deps.attentionReads.subscribe(context, () =>
                send({ type: 'invalidate', cursor, conversationIds: [] }),
              );
              // Cover a receipt that arrived between the initial HTTP read and subscription.
              if (typeof input['cursor'] === 'string')
                send({ type: 'invalidate', cursor, conversationIds: [] });
            }
            clearTimeout(authTimeout);
            await deps.conversations.resume(context);
            await pump();
          } else if (input['type'] === 'ping') send({ type: 'pong' });
          else throw new ApplicationError('invalid_request', 'Unsupported WS message');
        })(),
      );
    });
    ws.once('close', (code) => {
      log.info('ws.closed', {
        ...fields(),
        code,
        reason: closing ? 'server_shutdown' : disconnectReason,
        durationMs: Math.round(performance.now() - openedAt),
      });
      clients.delete(ws);
      stopReadUpdates?.();
      clearTimeout(authTimeout);
      clearInterval(polling);
      clearInterval(heartbeat);
      token = '';
    });
  }
  return {
    connect,
    async close() {
      closing = true;
      log.info('ws.draining', { connections: clients.size });
      for (const client of clients) client.terminate();
      await Promise.allSettled([...tasks]);
    },
  };
}
