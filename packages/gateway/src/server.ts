import { createServer } from 'node:http';
import { readLocalConfigText } from '@hi-harness/fs';
import { validateGatewayAddress } from './address.js';
import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { WsAdapter } from '@nestjs/platform-ws';
import { WebSocketGateway, type OnGatewayConnection } from '@nestjs/websockets';
import type { WebSocket } from 'ws';
import { ApplicationError } from '@hi-harness/contracts';
import { createLogger } from '@hi-harness/observability';
import type { GatewayDependencies, GatewayHandle, GatewayOptions } from './api.js';
import {
  ApiErrorFilter,
  AccountController,
  AuthGuard,
  ConversationController,
  DrainInterceptor,
  HealthController,
  PluginController,
  PetController,
  publicError,
  respond,
  observeHttp,
} from './http.js';
import { GATEWAY, type GatewayContext, type GatewayRequest } from './nest-context.js';
import { createHostStorageHandler, hostStoragePath } from './host-storage.js';
import { createSyncHandler } from './sync.js';
import { createApplicationHandler } from './routes.js';
import type { GatewayServices } from './ports.js';

export async function startGateway(
  options: GatewayOptions,
  input?: GatewayDependencies | GatewayServices,
): Promise<GatewayHandle> {
  const dependencies = input && 'status' in input ? (input as GatewayDependencies) : undefined;
  const services = dependencies
    ? dependencies.services && { ...dependencies.services, authenticate: dependencies.authenticate }
    : (input as GatewayServices | undefined);
  const hostStorageControl = dependencies?.hostStorage ?? services?.hostStorage;
  const hostStorage = hostStorageControl ? createHostStorageHandler(hostStorageControl) : undefined;
  let serviceOrigin = options.publicUrl ?? '';
  const nativeHandler = services && createApplicationHandler(services, () => serviceOrigin);
  const publicServices = services && { ...services };
  if (publicServices) delete publicServices.authenticateNative;
  const featureHandler =
    options.publicUrl && publicServices
      ? createApplicationHandler(publicServices, () => serviceOrigin)
      : nativeHandler;
  validateGatewayAddress(options);
  if (options.publicUrl && !dependencies?.authenticate && !services?.authenticate)
    throw new Error('Public Gateway requires service authentication');
  const httpsOptions = options.tls
    ? {
        cert: await readLocalConfigText(options.tls.certFile),
        key: await readLocalConfigText(options.tls.keyFile),
        minVersion: 'TLSv1.2' as const,
      }
    : undefined;
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535)
    throw new Error('Gateway port must be an integer between 0 and 65535');
  let localOrigin = '';
  const isLocalHost = (request: IncomingMessage) =>
    localOrigin !== '' &&
    request.headers.host === new URL(localOrigin).host &&
    (request.socket.localAddress === '127.0.0.1' ||
      request.socket.localAddress === '::1' ||
      request.socket.localAddress === '::ffff:127.0.0.1');
  const hostAllowed = (request: IncomingMessage) => {
    const host = request.headers.host;
    if (!host) return false;
    if (serviceOrigin && host === new URL(serviceOrigin).host) return true;
    return isLocalHost(request);
  };
  const log = createLogger('gateway');
  const originAllowed = (origin: string | undefined) =>
    !origin || origin === serviceOrigin || (options.allowedOrigins ?? []).includes(origin);
  const context: GatewayContext = {
    dependencies,
    active: new Set(),
    draining: false,
    allowRegistration: !options.publicUrl,
    health: {
      service: 'hi-harness',
      status: 'ok',
      stage: dependencies || services ? 'mvp' : 'scaffold',
      agentExecution:
        dependencies?.status.execution === 'debug_echo'
          ? 'debug_echo'
          : dependencies?.status.execution === 'external' || services?.conversations
            ? 'external'
            : 'not_configured',
    },
  };
  const sync = dependencies ? createSyncHandler(options, dependencies) : undefined;
  @WebSocketGateway({
    path: '/v1/sync',
    maxPayload: 16_384,
    perMessageDeflate: false,
    verifyClient: (info: { req: IncomingMessage }) => {
      const accepted =
        !context.draining && hostAllowed(info.req) && originAllowed(info.req.headers.origin);
      if (!accepted)
        log.warn('ws.upgrade_rejected', {
          reason: context.draining ? 'draining' : 'origin_not_allowed',
        });
      return accepted;
    },
  })
  class SyncGateway implements OnGatewayConnection {
    handleConnection(client: WebSocket) {
      sync?.connect(client);
    }
  }
  @Module({
    controllers: [
      HealthController,
      AccountController,
      ConversationController,
      PluginController,
      PetController,
    ],
    providers: [{ provide: GATEWAY, useValue: context }, AuthGuard, ...(sync ? [SyncGateway] : [])],
  })
  class GatewayModule {}
  const app = await NestFactory.create(GatewayModule, {
    ...(httpsOptions ? { httpsOptions } : {}),
    logger: false,
    abortOnError: false,
    bodyParser: false,
  });
  app.useWebSocketAdapter(new WsAdapter(app));
  app.useGlobalFilters(new ApiErrorFilter(context));
  app.useGlobalInterceptors(new DrainInterceptor(context));
  app.getHttpAdapter().getInstance().disable('x-powered-by');
  app.use((request: GatewayRequest, response: ServerResponse, next: () => void) => {
    request.requestId = randomUUID();
    observeHttp(request, response, dependencies?.onHttpError ?? services?.onHttpError);
    response.setHeader('X-Request-Id', request.requestId);
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    if (request.url?.split('?', 1)[0] === hostStoragePath) {
      if (!hostStorage || !isLocalHost(request) || context.draining) {
        respond(response, 404, { error: 'not_found' });
        return;
      }
      request.routeTemplate = hostStoragePath;
      const pending = hostStorage(request, response).catch(() => {
        if (!response.headersSent && !response.destroyed)
          respond(response, 503, { error: 'unavailable' });
      });
      context.active.add(pending);
      void pending.finally(() => context.active.delete(pending));
      return;
    }
    if (!hostAllowed(request)) {
      respond(response, 400, { error: 'invalid_host' });
      return;
    }
    if (!originAllowed(request.headers.origin)) {
      respond(response, services && !dependencies ? 401 : 403, {
        error: publicError(
          new ApplicationError('forbidden', 'Origin not allowed'),
          request.requestId,
        ),
      });
      return;
    }
    if (request.headers.origin) {
      response.setHeader('Access-Control-Allow-Origin', request.headers.origin);
      response.setHeader('Vary', 'Origin');
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Agent-Id',
        'Access-Control-Max-Age': '600',
      });
      response.end();
      return;
    }
    const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
    if (options.publicUrl && nativeCallbackPath(pathname)) {
      respond(response, 404, { error: 'not_found' });
      return;
    }
    if (
      featureHandler &&
      pathname.startsWith('/v1/') &&
      (!dependencies ||
        pathname === '/v1/debug/traces' ||
        pathname === '/v1/sidechat-title/settings' ||
        (!dependencies.outputs &&
          services?.outputReviewModels &&
          pathname === '/v1/outputs/review-models') ||
        /^\/v1\/(browser|memories|memory-store|diagnostics|goals-tasks\/version|goal-updates|chat|memory(?:-documents)?|decision-settings|model-usage|background-budget|model-configurations|model-providers|harness-installations|runtime-profiles|runtime-hook|runtime-extension|runtime-tools|computer-use|goals|tasks|schedules|events|channel-applications|connections|authorization|delivery)(\/|$)/.test(
          pathname,
        ))
    ) {
      if (context.draining) {
        response.writeHead(503);
        response.end();
        return;
      }
      const pending = featureHandler(request, response).catch((error: unknown) => {
        request.httpError = error;
        if (!response.headersSent) response.writeHead(503);
        response.end();
      });
      context.active.add(pending);
      void pending.finally(() => context.active.delete(pending));
      return;
    }
    next();
  });
  const server = app.getHttpServer() as Server;
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  try {
    await app.listen(options.port, options.host);
  } catch (error) {
    await sync?.close();
    await app.close().catch(() => undefined);
    throw error;
  }
  const address = server.address();
  if (!address || typeof address === 'string') {
    await app.close();
    throw new Error('Gateway did not expose a TCP address');
  }
  localOrigin =
    'http://' +
    (options.host.includes(':') ? '[' + options.host + ']' : options.host) +
    ':' +
    address.port;
  serviceOrigin = options.publicUrl ?? localOrigin;
  // Native Harness extensions use private, loopback-only bearer grants.
  // Keep their existing HTTP protocol off the public listener.
  let nativeUrl = localOrigin;
  let nativeServer: Server | undefined;
  if (options.publicUrl && nativeHandler) {
    nativeServer = createServer((request, response) => {
      const route = request.url?.split('?')[0] ?? '';
      if (route === hostStoragePath) {
        if (context.draining || !hostStorage || request.headers.host !== new URL(nativeUrl).host) {
          respond(response, 404, { error: 'not_found' });
          return;
        }
        const req = request as GatewayRequest;
        req.requestId = randomUUID();
        req.routeTemplate = hostStoragePath;
        const task = hostStorage(req, response).catch(() => {
          if (!response.headersSent && !response.destroyed)
            respond(response, 503, { error: 'unavailable' });
        });
        context.active.add(task);
        void task.finally(() => context.active.delete(task));
        return;
      }
      if (
        context.draining ||
        request.headers.origin ||
        !nativeCallbackPath(route) ||
        request.headers.host !== new URL(nativeUrl).host
      ) {
        response.writeHead(404);
        response.end();
        return;
      }
      const req = request as GatewayRequest;
      req.requestId = randomUUID();
      const task = nativeHandler(req, response).catch(() => {
        if (!response.headersSent) response.writeHead(503);
        response.end();
      });
      context.active.add(task);
      void task.finally(() => context.active.delete(task));
    });
    nativeServer.requestTimeout = 10_000;
    nativeServer.headersTimeout = 10_000;
    try {
      await new Promise<void>((done, reject) =>
        nativeServer!.once('error', reject).listen(0, '127.0.0.1', done),
      );
      const nativeAddress = nativeServer.address();
      if (!nativeAddress || typeof nativeAddress === 'string')
        throw new Error('Native Gateway has no address');
      nativeUrl = 'http://127.0.0.1:' + nativeAddress.port;
    } catch (error) {
      nativeServer.close();
      await app.close();
      throw error;
    }
  }
  log.info('gateway.listening', { url: serviceOrigin });
  let closing: Promise<void> | undefined;
  return {
    url: serviceOrigin,
    nativeUrl,
    close() {
      closing ??= (async () => {
        context.draining = true;
        log.info('gateway.draining');
        const nativeClosed =
          nativeServer && new Promise<void>((done) => nativeServer!.close(() => done()));
        const force = setTimeout(() => {
          server.closeAllConnections();
          nativeServer?.closeAllConnections();
        }, 10_000);
        force.unref();
        try {
          await sync?.close();
          await Promise.allSettled([...context.active]);
          await app.close();
          await nativeClosed;
          log.info('gateway.closed');
        } finally {
          clearTimeout(force);
        }
      })();
      return closing;
    },
  };
}

function nativeCallbackPath(path: string) {
  return /^\/v1\/(runtime-extension|runtime-tools\/invoke|runtime-hook)$/.test(path);
}
