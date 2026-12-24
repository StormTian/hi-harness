import {
  CHAT_ATTACHMENT_ID_PATTERN,
  petAssetsMaxBytes,
  petZipMaxBytes,
} from '@hi-harness/contracts';
import { isChatInlineImagePath } from '@hi-harness/contracts/chat-attachment';
import { isVisibleDirectoryName, sniffSafeImageMimeType } from '@hi-harness/fs';
import { windowsAttachment } from './windows-attachments.mjs';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';

const cookieName = 'hh_desktop_session';
const loginCookieName = 'hh_desktop_login';
const revision = (identity) => createHash('sha256').update(JSON.stringify(identity)).digest('hex');
const error = (code, status = 400) => Object.assign(new Error(code), { status });

// Keep the SDK's unread page and single optional cursor in sync with DesktopLocation.
function isPagedChatRoute(method, target) {
  if (
    method !== 'GET' ||
    !target.startsWith('/v1/chat/conversations/') ||
    target.length > 300 + 9 * 4096
  )
    return false;
  const [page, second, third, extra] = target.split('&', 4);
  if (
    extra !== undefined ||
    !/^\/v1\/chat\/conversations\/[A-Za-z0-9_-]{1,200}\?limit=200$/.test(page)
  )
    return false;
  if (third === undefined) return second === 'paged=1';
  const sequence = /^beforeSeq=([1-9][0-9]{0,15})$/.exec(second);
  if (sequence) return third === 'paged=1' && Number.isSafeInteger(Number(sequence[1]));
  const native = second === 'paged=1';
  if (!native && third !== 'paged=1') return false;
  const field = native ? third : second;
  const prefix = native ? 'nativeCursor=' : 'beforeMessageId=';
  if (!field.startsWith(prefix)) return false;
  const encoded = field.slice(prefix.length);
  if (!/^[A-Za-z0-9*_.+%-]+$/.test(encoded)) return false;
  try {
    return decodeURIComponent(encoded).length <= (native ? 4096 : 1024);
  } catch {
    return false;
  }
}

function chatImageRequest(method, path) {
  if (method !== 'GET') return false;
  const attachment = /^\/v1\/chat\/attachments\/([^/]+)\/content$/.exec(path);
  return attachment ? CHAT_ATTACHMENT_ID_PATTERN.test(attachment[1]) : isChatInlineImagePath(path);
}

// Node fetch caps header wait at 5 minutes; CLI download, extraction, and probing can take longer.
async function postCliInstall(url, options) {
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const incoming = await new Promise((resolve, reject) => {
    const outgoing = request(url, options, resolve);
    outgoing.on('error', reject);
    outgoing.end(options.body);
  });
  return new Response(Readable.toWeb(incoming), { status: incoming.statusCode });
}

/** Shared route and account checks for browser development and the Windows private pipe. */
// Synced skill directories may use any visible directory name, not only lowercase kebab-case.
function validEncodedSkillName(segment) {
  if (!/^(?:[A-Za-z0-9._~!*'()-]|%[0-9A-Fa-f]{2})+$/.test(segment)) return false;
  try {
    return isVisibleDirectoryName(decodeURIComponent(segment));
  } catch {
    return false;
  }
}

function isSkillRoute(method, target) {
  if (target.length > 1024) return false;
  if (target === '/v1/chat/skills') return method === 'GET' || method === 'POST';
  if (!target.startsWith('/v1/chat/skills/')) return false;
  const remainder = target.slice('/v1/chat/skills/'.length);
  const queryIndex = remainder.indexOf('?');
  const subpath = queryIndex === -1 ? remainder : remainder.slice(0, queryIndex);
  const query = queryIndex === -1 ? undefined : remainder.slice(queryIndex + 1);
  if (method === 'GET') {
    if (query !== undefined && !/^source=[a-z0-9][a-z0-9-]{0,63}$/.test(query)) return false;
    return validEncodedSkillName(subpath);
  }
  if (method !== 'POST' || query !== undefined) return false;
  if (subpath.endsWith('-sync')) {
    return /^[a-z0-9][a-z0-9-]{0,63}$/.test(subpath.slice(0, -'-sync'.length));
  }
  const segments = subpath.split('/');
  return (
    segments.length === 2 &&
    (segments[1] === 'enabled' || segments[1] === 'delete') &&
    validEncodedSkillName(segments[0])
  );
}

function isGoalUpdatesV2Route(method, target) {
  if (method !== 'GET' || target.length > 1024 || target.includes('#')) return false;
  const queryIndex = target.indexOf('?');
  const pathname = queryIndex === -1 ? target : target.slice(0, queryIndex);
  const query = queryIndex === -1 ? undefined : target.slice(queryIndex + 1);
  if (pathname === '/v1/goal-updates/v2/feed') {
    if (query === undefined) return true;
    const pairs = query.split('&');
    if (pairs.length > 6) return false;
    return pairs.every((pair) =>
      /^(?:cursor=[a-zA-Z0-9_-]{1,512}|tz=[a-zA-Z0-9%_.+-]{1,128}|days=(?:[1-9]|1[0-4])|limit=(?:[1-9][0-9]?|100)|afterSeq=\d{1,18}|goalId=[a-zA-Z0-9_-]{1,128})$/.test(
        pair,
      ),
    );
  }
  if (/^\/v1\/goal-updates\/v2\/items\/[a-zA-Z0-9_-]{1,128}$/.test(pathname)) {
    return query === undefined;
  }
  if (
    /^\/v1\/goal-updates\/v2\/items\/[a-zA-Z0-9_-]{1,128}\/attachments\/[a-zA-Z0-9_-]{1,64}\/preview$/.test(
      pathname,
    )
  ) {
    return query === undefined;
  }
  if (
    /^\/v1\/goal-updates\/v2\/items\/[a-zA-Z0-9_-]{1,128}\/(?:cover|inline-images\/(?:0|[1-9]\d{0,4}))$/.test(
      pathname,
    )
  ) {
    return query === undefined;
  }
  if (/^\/v1\/tasks\/[a-zA-Z0-9_-]{1,128}\/progress$/.test(pathname)) {
    if (query === undefined) return true;
    const pairs = query.split('&');
    if (pairs.length > 3) return false;
    return pairs.every((pair) =>
      /^(?:limit=(?:[1-9][0-9]?|100)|cursor=[a-zA-Z0-9_-]{1,512}|goalId=[a-zA-Z0-9_-]{1,128})$/.test(
        pair,
      ),
    );
  }
  if (/^\/v1\/goals\/[a-zA-Z0-9_-]{1,128}\/tasks\/counts$/.test(pathname)) {
    return query === undefined;
  }
  if (/^\/v1\/goals\/[a-zA-Z0-9_-]{1,128}\/progress$/.test(pathname)) {
    if (query === undefined) return true;
    const pairs = query.split('&');
    if (pairs.length > 3) return false;
    return pairs.every((pair) =>
      /^(?:limit=(?:[1-9][0-9]?|100)|cursor=[a-zA-Z0-9%_.~-]{1,512}|scope=(?:all|goal_only|legacy_only))$/.test(
        pair,
      ),
    );
  }
  return false;
}

export function desktopAccounts(
  connection,
  connectionFile,
  {
    requiresLogin = false,
    allowLocal = !requiresLogin,
    persistentGateway = requiresLogin,
    ownsManagementTarget = false,
    storageControl = undefined,
  } = {},
) {
  // A native managed Gateway binds an ephemeral port on every boot. Scope its saved session
  // and notification ledger to the installed workspace and its persistent service key.
  const serviceId = revision([
    connectionFile,
    persistentGateway ? connection.token : connection.url,
  ]);
  let active = true;
  let generation = 0;
  let storageMutationInFlight = false;
  const retired = new Set();
  const initial = {
    token: connection.token,
    agentId: connection.agentId ?? 'default',
    local: true,
  };
  function selected(request) {
    const cookie = request.headers.cookie
      ?.split(';')
      .map((part) => part.trim())
      .find((part) => part.startsWith(cookieName + '='));
    if (!cookie) return requiresLogin ? null : initial;
    try {
      const value = JSON.parse(
        Buffer.from(cookie.slice(cookieName.length + 1), 'base64url').toString(),
      );
      if (value === null) return null;
      if (
        allowLocal &&
        value.local === true &&
        typeof value.agentId === 'string' &&
        /^[A-Za-z0-9_.:-]{1,160}$/.test(value.agentId)
      )
        return { ...initial, agentId: value.agentId };
      if (
        typeof value.token !== 'string' ||
        !/^[A-Za-z0-9_-]{43}$/.test(value.token) ||
        typeof value.agentId !== 'string' ||
        !/^[A-Za-z0-9_.:-]{1,160}$/.test(value.agentId)
      )
        return null;
      return { token: value.token, agentId: value.agentId, local: false };
    } catch {
      return null;
    }
  }
  async function upstream(
    identity,
    path,
    method = 'GET',
    body,
    signal,
    authorizeInstall = false,
    authorizeHost = false,
  ) {
    const pluginPackageRequest =
      method === 'POST' &&
      (path === '/v1/plugins/install' ||
        path === '/v1/plugins/update' ||
        path === '/v1/plugins/uninstall');
    const dshInstall = method === 'POST' && path === '/v1/harness-installations/dsh/install';
    const antigravityInstall =
      method === 'POST' && path === '/v1/harness-installations/antigravity/install';
    const geminiInstall = method === 'POST' && path === '/v1/harness-installations/gemini/install';
    const claudeInstall =
      method === 'POST' && path === '/v1/harness-installations/claude-code/install';
    const send =
      pluginPackageRequest || dshInstall || antigravityInstall || geminiInstall || claudeInstall
        ? postCliInstall
        : fetch;
    const response = await send(new URL(path, connection.url), {
      method,
      headers: {
        'content-type': 'application/json',
        ...(authorizeInstall ? { 'x-hh-install-credential': initial.token } : {}),
        ...(authorizeHost ? { 'x-hh-host-credential': initial.token } : {}),
        ...(identity
          ? { authorization: 'Bearer ' + identity.token, 'x-agent-id': identity.agentId }
          : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error',
      signal:
        signal ??
        AbortSignal.timeout(
          pluginPackageRequest
            ? 1_900_000
            : dshInstall
              ? 50 * 60_000
              : method === 'POST' && path.startsWith('/v1/harness-installations/')
                ? 1_200_000
                : method === 'POST' && path.endsWith('/reconnect')
                  ? 600_000
                  : 120_000,
        ),
    });
    if (response.ok && chatImageRequest(method, path)) {
      const bytes = Buffer.from(await response.arrayBuffer());
      const mime = sniffSafeImageMimeType(bytes);
      if (!mime || response.headers.get('content-type') !== mime) throw error('image_unavailable');
      return 'data:' + mime + ';base64,' + bytes.toString('base64');
    }
    const value = await response.json();
    if (!response.ok)
      throw error(
        typeof value.error === 'string'
          ? value.error
          : (value.error?.code ?? 'service_unavailable'),
        response.status,
      );
    return value;
  }
  return {
    serviceId,
    resolve(request) {
      if (!active) throw error('unavailable', 503);
      const identity = selected(request);
      const expected =
        new URL(request.url, 'http://localhost').searchParams.get('identity') ??
        request.headers['x-hh-identity'];
      if (!identity) throw error('unauthenticated', 401);
      if (expected !== revision(identity) || retired.has(expected))
        throw error('identity_changed', 409);
      return { ...connection, token: identity.token, agentId: identity.agentId };
    },
    deactivate() {
      active = false;
    },
    handler,
    plugin(onChange) {
      return {
        name: 'hh-desktop-accounts',
        configureServer(server) {
          server.middlewares.use(
            handler(() => 'http://127.0.0.1:' + server.httpServer.address().port, onChange),
          );
        },
      };
    },
  };
  function handler(getOrigin, onChange, installedHost = false) {
    return async (request, response, next) => {
      const origin = getOrigin();
      const path = new URL(request.url, origin).pathname;
      const attachment =
        (installedHost || process.platform === 'win32') &&
        ((request.method === 'POST' &&
          ['/hh-attachments/import', '/hh-attachments/add'].includes(path)) ||
          (installedHost && request.method === 'GET' && path === '/windows-host/file'));
      const nativeIngest =
        installedHost && request.url === '/windows-host/notifications' && request.method === 'POST';
      const nativeAttention =
        (installedHost || process.platform === 'win32') &&
        request.url === '/windows-host/attention' &&
        request.method === 'GET';
      const output =
        (installedHost || process.platform === 'win32') &&
        request.method === 'POST' &&
        /^\/windows-host\/outputs\/(presence|[a-f0-9]{64}\/(?:claim|receipt))$/.exec(request.url);
      const storageInstances = installedHost && path === '/windows-host/storage-instances';
      if (
        !attachment &&
        !output &&
        !nativeIngest &&
        !nativeAttention &&
        !storageInstances &&
        !path.startsWith('/hh-account/') &&
        !path.startsWith('/hh-api/') &&
        !path.startsWith('/hh-plugins/') &&
        !path.startsWith('/hh-pets/') &&
        !path.startsWith('/hh-pet-archive/') &&
        !path.startsWith('/hh-theme-archive/')
      )
        return next();
      const send = (status, value) => {
        response.writeHead(status, {
          'content-type': 'application/json',
          'cache-control': 'no-store',
        });
        response.end(JSON.stringify(value));
      };
      try {
        if (!active) throw error('unavailable', 503);
        if (
          (request.headers.origin && request.headers.origin !== origin) ||
          request.headers.host !== new URL(origin).host
        )
          throw error('forbidden', 403);
        if (storageInstances) {
          if (request.headers.origin !== undefined) throw error('forbidden', 403);
          if (request.method !== 'POST' || request.url !== '/windows-host/storage-instances')
            throw error('invalid_request', 400);
          if (
            !ownsManagementTarget ||
            !storageControl ||
            typeof storageControl.token !== 'string' ||
            !/^[a-f0-9]{64}$/.test(storageControl.token)
          )
            throw error('storage_not_managed', 404);
          let storageUrl;
          try {
            const base = new URL(connection.url);
            if (
              base.protocol !== 'http:' ||
              base.hostname !== '127.0.0.1' ||
              base.username ||
              base.password ||
              !base.port ||
              base.pathname !== '/' ||
              base.search ||
              base.hash
            )
              throw new Error('not_loopback');
            storageUrl = new URL('/_hh/runtime/storage-instances', base);
          } catch {
            throw error('storage_not_managed', 404);
          }
          const mediaType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
          if (mediaType !== 'application/json') throw error('invalid_request', 400);
          const maxStorageBodyBytes = 64 * 1024;
          const declaredLength = Number(request.headers['content-length']);
          if (Number.isFinite(declaredLength) && declaredLength > maxStorageBodyBytes) {
            response.setHeader('connection', 'close');
            throw error('too_large', 413);
          }
          const chunks = [];
          let size = 0;
          for await (const chunk of request.iterator({ destroyOnReturn: false })) {
            size += chunk.length;
            if (size > maxStorageBodyBytes) {
              response.setHeader('connection', 'close');
              throw error('too_large', 413);
            }
            chunks.push(chunk);
          }
          let command;
          try {
            command = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
          } catch {
            throw error('invalid_request', 400);
          }
          if (!command || typeof command !== 'object' || Array.isArray(command))
            throw error('invalid_request', 400);
          const requestedGeneration = generation;
          const identity = selected(request);
          const previous = identity && revision(identity);
          if (!identity) throw error('unauthenticated', 401);
          if (request.headers['x-hh-identity'] !== previous || retired.has(previous))
            throw error('identity_changed', 409);
          if (!identity.local) {
            await upstream(identity, '/v1/auth/session');
            if (
              !active ||
              retired.has(previous) ||
              generation !== requestedGeneration ||
              request.headers['x-hh-identity'] !== previous
            )
              throw error('identity_changed', 409);
          }
          const mutation = command.action !== 'list';
          if (mutation && (storageMutationInFlight || storageControl.restartPending?.()))
            throw error('conflict', 409);
          if (mutation) storageMutationInFlight = true;
          try {
            let upstreamResponse;
            try {
              upstreamResponse = await fetch(storageUrl, {
                method: 'POST',
                headers: {
                  authorization: 'Bearer ' + storageControl.token,
                  'content-type': 'application/json',
                },
                body: JSON.stringify(command),
                redirect: 'error',
                signal: AbortSignal.timeout(60_000),
              });
            } catch {
              throw error('runtime_unavailable', 503);
            }
            const maxResponseBytes = 4 * 1024 * 1024;
            const responseChunks = [];
            let responseSize = 0;
            try {
              if (upstreamResponse.body) {
                for await (const chunk of upstreamResponse.body) {
                  const bytes = Buffer.from(chunk);
                  responseSize += bytes.length;
                  if (responseSize > maxResponseBytes) {
                    await upstreamResponse.body.cancel().catch(() => {});
                    throw error('invalid_response', 502);
                  }
                  responseChunks.push(bytes);
                }
              }
            } catch (readFailure) {
              if (readFailure?.status) throw readFailure;
              throw error('runtime_unavailable', 503);
            }
            if (upstreamResponse.status === 200) {
              let result;
              try {
                result = JSON.parse(Buffer.concat(responseChunks, responseSize).toString('utf8'));
              } catch {
                throw error('invalid_response', 502);
              }
              if (!result || typeof result !== 'object' || Array.isArray(result))
                throw error('invalid_response', 502);
              if (result.restartRequired === true) {
                if (typeof storageControl.scheduleRestart !== 'function')
                  throw error('runtime_unavailable', 503);
                await storageControl.scheduleRestart({
                  action: typeof command.action === 'string' ? command.action : undefined,
                  operationId: result.storageStartupOperationId,
                });
              }
              // The controller may already have persisted a restart-dependent mutation.
              // Complete its restart even if the caller's identity changed meanwhile.
              if (!active || retired.has(previous) || generation !== requestedGeneration)
                throw error('identity_changed', 409);
              send(200, result);
              return;
            }
            if (!active || retired.has(previous) || generation !== requestedGeneration)
              throw error('identity_changed', 409);
            switch (upstreamResponse.status) {
              case 400:
                throw error('invalid_request', 400);
              case 403:
                throw error('forbidden', 403);
              case 404:
                throw error('storage_not_managed', 404);
              case 409:
                throw error('conflict', 409);
              case 413:
                throw error('too_large', 413);
              default:
                throw error('runtime_unavailable', 503);
            }
          } finally {
            if (mutation) storageMutationInFlight = false;
          }
        }
        if (!['GET', 'POST'].includes(request.method)) throw error('invalid_request');
        if (attachment) {
          const identity = selected(request);
          if (!identity) throw error('unauthenticated', 401);
          const expected = revision(identity);
          const initialGeneration = generation;
          function checkIdentity() {
            if (
              !active ||
              generation !== initialGeneration ||
              retired.has(expected) ||
              request.headers['x-hh-identity'] !== expected
            )
              throw error('identity_changed', 409);
          }
          checkIdentity();
          const { workspace } = await upstream(identity, '/v1/me/workspace');
          const url = new URL(request.url, origin);
          const conversation = url.searchParams.get('conversationId');
          let roots = [workspace];
          if (conversation !== null) {
            if (!/^[A-Za-z0-9_-]{1,200}$/.test(conversation)) throw error('invalid_request');
            const source = new URLSearchParams();
            for (const key of ['messageId', 'artifactId', 'runId']) {
              const id = url.searchParams.get(key);
              if (id) source.set(key, id);
            }
            if (source.size !== 1 || url.searchParams.has('attachmentId'))
              throw error('invalid_request');
            const scoped = await upstream(
              identity,
              '/v1/chat/conversations/' + conversation + '/file-roots?' + source,
            );
            roots = scoped.roots;
          } else if (
            url.pathname === '/hh-attachments/add' &&
            !url.searchParams.has('attachmentId')
          ) {
            throw error('invalid_request');
          }
          checkIdentity();
          const value = await windowsAttachment(request, url, workspace, checkIdentity, roots);
          checkIdentity();
          send(200, value);
          return;
        }
        const themeArchive = path.startsWith('/hh-theme-archive/');
        if (themeArchive || path.startsWith('/hh-pet-archive/')) {
          const action = path.slice(
            themeArchive ? '/hh-theme-archive/'.length : '/hh-pet-archive/'.length,
          );
          const resolving = !themeArchive && installedHost && action === 'resolve';
          const exporting =
            /^[a-z][a-z0-9-]{0,63}\/export$/.test(action) ||
            (themeArchive && /^[a-z][a-z0-9-]{0,63}\/preferences$/.test(action));
          if (
            request.method !== 'POST' ||
            ((themeArchive || action !== 'inspect') &&
              action !== 'import' &&
              !(themeArchive && action === 'preferences') &&
              !exporting &&
              !resolving)
          )
            throw error('invalid_request');
          const archiveGeneration = generation;
          const identity = selected(request);
          if (!identity) throw error('unauthenticated', 401);
          const previous = revision(identity);
          if (request.headers['x-hh-identity'] !== previous || retired.has(previous))
            throw error('identity_changed', 409);
          const type = exporting || resolving ? 'application/json' : 'application/zip';
          if (request.headers['content-type'] !== type) throw error('invalid_request');
          const maxBytes = exporting || resolving ? 128 * 1024 : petZipMaxBytes;
          const chunks = [];
          let size = 0;
          for await (const chunk of request.iterator({ destroyOnReturn: false })) {
            size += chunk.length;
            if (size > maxBytes) throw error('too_large', 413);
            chunks.push(chunk);
          }
          const digestHeader = themeArchive
            ? 'x-hh-asset-expected-digest'
            : 'x-hh-pet-expected-digest';
          const digest = request.headers[digestHeader];
          if (retired.has(previous) || !active || archiveGeneration !== generation)
            throw error('identity_changed', 409);
          const route = resolving
            ? '/v1/pets/resolve'
            : (themeArchive ? '/v1/themes/archive/' : '/v1/pets/archive/') + action;
          const result = await fetch(new URL(route, connection.url), {
            method: 'POST',
            headers: {
              'content-type': type,
              authorization: 'Bearer ' + identity.token,
              'x-agent-id': identity.agentId,
              ...(typeof digest === 'string' ? { [digestHeader]: digest } : {}),
            },
            body: Buffer.concat(chunks, size),
            redirect: 'error',
            signal: AbortSignal.timeout(120_000),
          });
          const bytes = Buffer.from(await result.arrayBuffer());
          if (retired.has(previous) || !active || archiveGeneration !== generation)
            throw error('identity_changed', 409);
          response.writeHead(result.status, {
            'content-type': result.headers.get('content-type') ?? 'application/octet-stream',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
          response.end(bytes);
          return;
        }
        let body;
        if (request.method === 'POST') {
          if (!request.headers['content-type']?.startsWith('application/json'))
            throw error('invalid_request');
          const chunks = [];
          const limit =
            path === '/hh-api/v1/plugins/install'
              ? 12 * 1024 * 1024
              : path === '/hh-api/v1/chat/skills'
                ? 1024 * 1024
                : 128 * 1024;
          let length = 0;
          for await (const chunk of request) {
            length += chunk.length;
            if (length > limit) throw error('too_large', 413);
            chunks.push(chunk);
          }
          try {
            body = JSON.parse(Buffer.concat(chunks).toString());
          } catch {
            throw error('invalid_request');
          }
          if (path === '/hh-api/v1/plugins/install' && length > 128 * 1024 && !body?.trial)
            throw error('too_large', 413);
        }
        const requestedGeneration = generation;
        const identity = selected(request);
        const previous = identity && revision(identity);
        if (path.startsWith('/hh-plugins/') || path.startsWith('/hh-pets/')) {
          const pet = path.startsWith('/hh-pets/');
          if (request.method !== 'GET' || !identity) throw error('unauthenticated', 401);
          const match = pet
            ? /^\/hh-pets\/([a-f0-9]{64})\/([a-z][a-z0-9-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._-]{0,79})\/([a-f0-9]{64})\/([A-Za-z0-9_/-]+\.(?:png|svg|gif))$/.exec(
                request.url,
              )
            : /^\/hh-plugins\/([a-f0-9]{64})\/([a-z][a-z0-9-]{0,63})\/([A-Za-z0-9][A-Za-z0-9._-]{0,79})\/([a-f0-9-]{36})\/([A-Za-z0-9_./-]+)$/.exec(
                request.url,
              );
          if (!match || match[5].split('/').some((part) => !part || part === '.' || part === '..'))
            throw error('invalid_request');
          if (match[1] !== previous || retired.has(previous) || generation !== requestedGeneration)
            throw error('identity_changed', 409);
          const target =
            (pet ? '/v1/pets/' : '/v1/plugins/') +
            match[2] +
            '/assets/' +
            match[3] +
            '/' +
            match[4] +
            '/' +
            match[5];
          const asset = await fetch(new URL(target, connection.url), {
            headers: {
              authorization: 'Bearer ' + identity.token,
              'x-agent-id': identity.agentId,
            },
            redirect: 'error',
            signal: AbortSignal.timeout(30_000),
          });
          if (!asset.ok) {
            await asset.body?.cancel();
            throw error('plugin_asset_unavailable', asset.status);
          }
          const bytes = Buffer.from(await asset.arrayBuffer());
          if (retired.has(previous) || generation !== requestedGeneration)
            throw error('identity_changed', 409);
          if (bytes.length > (pet ? petAssetsMaxBytes : 8 * 1024 * 1024))
            throw error('too_large', 413);
          response.writeHead(200, {
            'content-type': asset.headers.get('content-type'),
            ...(pet ? { 'content-security-policy': "sandbox; default-src 'none'" } : {}),
            'content-length': bytes.length,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
          });
          response.end(bytes);
          return;
        }
        if (nativeIngest || nativeAttention || output) {
          thisIdentity();
          // Only native pet delivery is needed on the development server. Browser requests
          // and installed-only capabilities such as device presence stay outside this bridge.
          if (output && !installedHost) {
            if (
              request.headers.origin !== undefined ||
              request.headers['sec-fetch-site'] !== undefined ||
              output[1] === 'presence' ||
              (output[1].endsWith('/claim') && body?.channelId !== 'companion_bubble')
            )
              throw error('forbidden', 403);
          }
          const route = output
            ? '/v1/outputs/' + output[1]
            : nativeIngest
              ? '/v1/connections/' +
                encodeURIComponent(connection.connectionId ?? 'windows-local') +
                '/ingest'
              : '/v1/notifications';
          const result = await upstream(identity, route, request.method, body);
          if (generation !== requestedGeneration) throw error('identity_changed', 409);
          send(200, result);
          return;
        }
        if (path.startsWith('/hh-api/')) {
          const target = request.url.slice('/hh-api'.length);
          const browserRoute =
            (target === '/v1/browser/pairing' && ['GET', 'POST'].includes(request.method)) ||
            (request.method === 'POST' && target === '/v1/browser/revoke');
          const approvalLookup =
            request.method === 'GET' &&
            /^\/v1\/chat\/conversations\/[a-zA-Z0-9_-]+\/approvals\?runId=[a-zA-Z0-9_-]+$/.test(
              target,
            );
          const receiptRoute =
            (request.method === 'POST' &&
              (target === '/v1/notifications/read' || target === '/v1/notifications/items/read')) ||
            (request.method === 'POST' &&
              /^\/v1\/chat\/conversations\/[a-zA-Z0-9_-]+\/messages\?response=receipt$/.test(
                target,
              ));
          const activityRoute =
            (request.method === 'GET' &&
              /^\/v1\/(?:delivery|events\?limit=50(?:&cursor=[A-Za-z0-9_-]+)?|events\/[a-f0-9]{64}(?:\/request(?:\?batchId=[A-Za-z0-9_-]{1,200})?)?)$/.test(
                target,
              )) ||
            (request.method === 'POST' &&
              /^\/v1\/events\/[a-f0-9]{64}\/(?:retry|deliver)$/.test(target));
          const skillsRoute = isSkillRoute(request.method, target);
          const goalUpdatesV2Route = isGoalUpdatesV2Route(request.method, target);
          const goalActionRoute =
            request.method === 'GET'
              ? /^\/v1\/goals\/[a-zA-Z0-9_-]+\/edit-draft$/.test(target)
              : /^\/v1\/goals\/[a-zA-Z0-9_-]+\/(?:attention|edit)$/.test(target);
          const tasksRoute =
            request.method === 'GET'
              ? /^\/v1\/tasks(?:\/[a-zA-Z0-9_-]+|\?limit=(?:[1-9][0-9]?|100)(?:&view=needs_me|&worker=(?:human|agent))?(?:&section=(?:unfinished|done|closed))?(?:&state=(?:open|in_progress|done|closed|awaiting_confirmation))?(?:&cursor=[a-zA-Z0-9%_.~-]+)?)$/.test(
                  target,
                )
              : /^\/v1\/tasks\/[a-zA-Z0-9_-]+\/(?:complete|confirm|state)$/.test(target);
          const memoryRoute =
            /^\/v1\/(?:memory-store\/(?:status|embedding\/settings|graph\/(?:retry|settings))|memories(?:\/(?:graph|list)|\/[A-Za-z0-9][A-Za-z0-9._:%-]{0,383}(?:\/(?:delete|conflicts))?)?|chat\/memory-documents(?:\/generation-config|\/similar\?[^#]+|\?[^#]+|\/[A-Za-z0-9._:%-]+(?:\/(?:update|delete))?)?)$/.test(
              target,
            );
          const runtimeProfileRoute =
            (request.method === 'POST' &&
              [
                '/v1/plugins/install',
                '/v1/plugins/update',
                '/v1/plugins/uninstall',
                '/v1/harness-installations/codex/select',
                '/v1/harness-installations/codex/update',
              ].includes(target)) ||
            (request.method === 'GET' &&
              [
                '/v1/harness-installations',
                '/v1/harness-installations/progress',
                '/v1/harness-installations/codex',
                '/v1/harness-installations/codex?view=selected',
              ].includes(target)) ||
            (request.method === 'GET' &&
              /^\/v1\/harness-installations\/(?:(?:pi|codex|openclaw|opencode|antigravity|gemini|claude-code|dsh)\/status|(?:dsh|gemini|antigravity|opencode)\/setup)$/.test(
                target,
              )) ||
            (request.method === 'POST' &&
              /^\/v1\/harness-installations\/(?:(?:pi|codex|openclaw|opencode|antigravity|gemini|claude-code|dsh)\/install(?:\/cancel)?|(?:dsh|gemini|antigravity)\/configure|dsh\/configure\/cancel|(?:openclaw|opencode)\/connect)$/.test(
                target,
              )) ||
            (request.method === 'GET' &&
              /^\/v1\/runtime-profiles(?:\?(?:kind=(?:pi|codex|openclaw|opencode|antigravity|gemini|dsh|claude-code)(?:&view=(?:main|selection)(?:&profileId=[a-zA-Z0-9_-]{1,100})?)?|view=(?:main|selection)(?:&profileId=[a-zA-Z0-9_-]{1,100})?)|\/[a-zA-Z0-9_-]+\/(?:models|sidechat-permission))?$/.test(
                target,
              )) ||
            (request.method === 'POST' &&
              target === '/v1/runtime-profiles/codex/default-connection');
          const cancelTurnRoute =
            request.method === 'POST' &&
            /^\/v1\/conversations\/[a-zA-Z0-9_-]+\/turns\/[a-f0-9-]{36}\/cancel$/.test(target);
          const modelUsageRoute =
            (request.method === 'POST' &&
              ['/v1/model-usage/operations', '/v1/model-usage/prompt-settings'].includes(target)) ||
            (request.method === 'GET' &&
              /^\/v1\/model-usage\/(?:prompt-settings|prompts\/[a-f0-9-]{36})$/.test(target));
          const applicationLogoRoute =
            request.method === 'GET' &&
            /^\/v1\/channel-applications(?:\?logos=deferred(?:&(?:search|category|cursor)=[^&#\s]{0,8192}){0,3}|\/[a-z][a-z0-9-]{0,63}\/logos\/[a-f0-9]{64})$/.test(
              target,
            );
          const deviceManagementRoute =
            (request.method === 'POST' && target === '/v1/devices/push/settings/test') ||
            (['GET', 'POST'].includes(request.method) && target === '/v1/devices/push/settings') ||
            (request.method === 'GET' &&
              (target === '/v1/direct-access/status' || target === '/v1/devices')) ||
            (request.method === 'POST' &&
              (target === '/v1/direct-access/settings' ||
                target === '/v1/devices/pairing' ||
                target === '/v1/devices/pairing/clear' ||
                /^\/v1\/devices\/[a-zA-Z0-9_-]{1,128}\/(?:revoke|rename)$/.test(target)));
          if (
            target !== '/v1/sidechat-title/settings' &&
            !chatImageRequest(request.method, target) &&
            !browserRoute &&
            !(request.method === 'POST' && target === '/v1/chat/references/projects') &&
            !(
              request.method === 'POST' &&
              /^\/v1\/chat\/conversations\/[a-zA-Z0-9_-]+\/preview-file$/.test(target)
            ) &&
            !receiptRoute &&
            !approvalLookup &&
            !isPagedChatRoute(request.method, target) &&
            !goalActionRoute &&
            !tasksRoute &&
            !skillsRoute &&
            !goalUpdatesV2Route &&
            !memoryRoute &&
            !activityRoute &&
            !cancelTurnRoute &&
            !modelUsageRoute &&
            !runtimeProfileRoute &&
            !applicationLogoRoute &&
            !deviceManagementRoute &&
            !/^\/v1\/(outputs\/(?:settings|review-models)|notifications\/voice-call\/(?:providers|settings|verify\/(?:start|confirm)|test|records(?:\/[a-zA-Z0-9_-]+(?:\/cancel)?|\?(?:state=[a-z_]+|conversationId=[a-zA-Z0-9_-]+|limit=(?:[1-9][0-9]?|100)|cursor=[a-zA-Z0-9%_.~-]+)(?:&(?:state=[a-z_]+|conversationId=[a-zA-Z0-9_-]+|limit=(?:[1-9][0-9]?|100)|cursor=[a-zA-Z0-9%_.~-]+)){0,3})?|watches(?:\/[a-zA-Z0-9_-]+\/cancel)?)|debug\/traces|themes(?:\/current|\/apply|\/[a-z][a-z0-9-]{0,63}\/delete)?|pets(?:\?petApiVersion=1|\/[a-z][a-z0-9-]{0,63}\/delete)|diagnostics\/(?:export|upload)|plugins(?:\/catalog|\/ui\?platform=desktop&uiApiVersion=1|\/[a-z][a-z0-9-]{0,63}\/(?:config|enable|disable|ideas\/[a-z][a-z0-9-]{0,63}\/(?:start|status)|http(?:\/[a-zA-Z0-9_-]+)+))?|agents(?:\/[a-zA-Z0-9_-]+\/name)?|me(?:\/reply-style)?|channel-applications(?:\?(?:search|category|cursor)=[^&#\s]{0,8192}(?:&(?:search|category|cursor)=[^&#\s]{0,8192}){0,2})?|connections(?:\/catalog|\/[a-zA-Z0-9_-]+\/(start|disconnect|revoke|settings|capabilities|ingest-url))?|authorization\/[a-zA-Z0-9_-]+|tasks\/counts|goals-tasks\/version|goal-updates(?:\?cursor=[a-zA-Z0-9_-]+)?|decision-settings(?:\/(providers|test|ollama-models))?|background-budget|model-usage\?startDate=\d{4}-\d{2}-\d{2}&endDate=\d{4}-\d{2}-\d{2}&utcOffsetMinutes=-?\d{1,3}(?:&source=(?:user|background|unknown))?|model-configurations(?:\/(?:discover-gpt|import-gpt|[a-f0-9-]{36}\/delete))?|model-providers(?:\/[a-z][a-z0-9-]{0,63}\/models)?|computer-use\/apps(?:\/[a-f0-9]{64}\/revoke)?|conversations\/[a-zA-Z0-9_-]+\/artifacts(?:\/[a-f0-9-]{36}\/preview)?|chat\/(?:sidechats)|chat\/history-sources|chat\/history-sessions(?:\/(?:create|resume)|\?profileId=[a-zA-Z0-9_-]{1,100}(?:&(?:cursor|query|limit)=[^&#\s]{0,512}){0,3})|chat\/references(?:\/(list|prepare|[a-f0-9]{64}))?|chat\/memory\/(agent|user)|schedules\/[a-zA-Z0-9_-]+\/runs(?:\?cursor=[a-zA-Z0-9%_.~-]+)?|schedules\/[a-zA-Z0-9_-]+\/edit|schedules(?:\?limit=100(?:&cursor=[a-zA-Z0-9%_.~-]+)?(?:&goalId=[a-zA-Z0-9_-]+)?)?|goals(?:\/[a-zA-Z0-9_-]+(?:\/(tasks|progress|conversation|state|rules))?)?(?:\?limit=(?:[1-9][0-9]?|100)(?:&cursor=[a-zA-Z0-9%_.~-]+)?)?|events\/batches\/[a-zA-Z0-9_-]+|chat\/conversations(?:\/[a-zA-Z0-9_-]+(?:\/(messages|steer|card-response|interrupt|reconcile|runtime|approvals|runs\/[a-zA-Z0-9_-]+)|\?limit=[1-9][0-9]{0,5})?)?)$/.test(
              target,
            )
          )
            throw error('forbidden', 403);
          thisIdentity();
          let credential = identity;
          const pluginPackageRequest =
            request.method === 'POST' &&
            (target === '/v1/plugins/install' ||
              target === '/v1/plugins/update' ||
              target === '/v1/plugins/uninstall');
          let authorizeInstall = false;
          let authorizeHost = false;
          const progressSignal =
            target === '/v1/harness-installations/progress'
              ? AbortSignal.timeout(2_500)
              : undefined;
          if (
            ownsManagementTarget &&
            installedHost &&
            !identity.local &&
            (pluginPackageRequest ||
              target === '/v1/harness-installations' ||
              target.startsWith('/v1/harness-installations/')) &&
            target !== '/v1/harness-installations/opencode/setup' &&
            !target.endsWith('/connect')
          ) {
            await upstream(identity, '/v1/auth/session', 'GET', undefined, progressSignal);
            thisIdentity();
            if (!active || generation !== requestedGeneration) throw error('identity_changed', 409);
            if (pluginPackageRequest) authorizeInstall = true;
            else credential = initial;
          }
          if (deviceManagementRoute && (ownsManagementTarget || !installedHost)) {
            if (!identity.local) {
              await upstream(identity, '/v1/auth/session');
              thisIdentity();
              if (!active || generation !== requestedGeneration)
                throw error('identity_changed', 409);
            }
            authorizeHost = true;
          }
          const value = await upstream(
            credential,
            target,
            request.method,
            body,
            progressSignal,
            authorizeInstall,
            authorizeHost,
          );
          if (retired.has(previous) || generation !== requestedGeneration)
            throw error('identity_changed', 409);
          send(200, value);
          return;
        }
        function thisIdentity() {
          if (!identity) throw error('unauthenticated', 401);
          if (request.headers['x-hh-identity'] !== previous || retired.has(previous))
            throw error('identity_changed', 409);
        }
        const action = path.slice('/hh-account/'.length);
        if (action === 'providers' && request.method === 'GET') {
          send(200, await upstream(initial, '/v1/auth/providers'));
          return;
        }
        if (action === 'session' && request.method === 'GET') {
          if (!identity) {
            send(200, { session: null, revision: null });
            return;
          }
          const verifyProvider =
            new URL(request.url, origin).searchParams.get('verifyProvider') !== '0';
          try {
            const session = await upstream(
              identity,
              verifyProvider ? '/v1/auth/session?verifyProvider=1' : '/v1/auth/session',
            );
            send(200, {
              session,
              revision: previous,
              serviceId,
            });
          } catch (failure) {
            if (failure.status !== 401) throw failure;
            if (retired.has(previous) || generation !== requestedGeneration)
              throw error('identity_changed', 409);
            generation++;
            retired.add(previous);
            onChange();
            response.setHeader('Set-Cookie', cookie(null));
            send(200, { session: null, revision: null });
          }
          return;
        }
        if (request.method !== 'POST') throw error('invalid_request');
        if (action === 'updateProfile') {
          thisIdentity();
          const profile = await upstream(identity, '/v1/auth/profile', 'POST', body);
          if (retired.has(previous) || generation !== requestedGeneration)
            throw error('identity_changed', 409);
          send(200, profile);
          return;
        }
        let nextIdentity;
        let replyStyleUnconfirmed = false;
        if (action === 'externalStart') {
          const flow = await upstream(null, '/v1/auth/external/start', 'POST', body);
          response.setHeader(
            'Set-Cookie',
            loginCookie({ flowId: flow.flowId, secret: flow.secret }),
          );
          send(200, { authorizationUrl: flow.authorizationUrl });
          return;
        } else if (action === 'externalComplete') {
          const saved = request.headers.cookie
            ?.split(';')
            .map((part) => part.trim())
            .find((part) => part.startsWith(loginCookieName + '='));
          if (!saved) throw error('unauthenticated', 401);
          let proof;
          try {
            proof = JSON.parse(
              Buffer.from(saved.slice(loginCookieName.length + 1), 'base64url').toString(),
            );
          } catch {
            throw error('invalid_request');
          }
          const login = await upstream(null, '/v1/auth/external/complete', 'POST', proof);
          if (login.status === 'pending') {
            send(200, login);
            return;
          }
          nextIdentity = { token: login.token, agentId: login.agent.agentId, local: false };
        } else if (action === 'login' || action === 'register') {
          const login = await upstream(
            typeof body?.transferGuest === 'string' ? initial : null,
            '/v1/auth/' + action,
            'POST',
            body,
          );
          nextIdentity = { token: login.token, agentId: login.agent.agentId, local: false };
        } else if (action === 'changePassword') {
          thisIdentity();
          const login = await upstream(identity, '/v1/auth/password', 'POST', body);
          if (retired.has(previous) || generation !== requestedGeneration)
            throw error('identity_changed', 409);
          nextIdentity = { token: login.token, agentId: identity.agentId, local: false };
        } else if (action === 'logout') {
          thisIdentity();
          if (!identity.local) await upstream(identity, '/v1/auth/logout', 'POST', {});
          nextIdentity = null;
        } else if (action === 'local' && allowLocal) {
          if (typeof body?.displayName === 'string') {
            await upstream(initial, '/v1/auth/profile', 'POST', { displayName: body.displayName });
            if (!active || generation !== requestedGeneration) throw error('identity_changed', 409);
          }
          nextIdentity = initial;
          if (body?.voice !== undefined) {
            try {
              await upstream(
                initial,
                '/v1/me/reply-style',
                'POST',
                { key: 'voice', value: body.voice },
                AbortSignal.timeout(2000),
              );
            } catch {
              replyStyleUnconfirmed = true;
            }
            if (!active || generation !== requestedGeneration) throw error('identity_changed', 409);
          }
        } else if (action === 'selectAgent') {
          thisIdentity();
          if (typeof body?.agentId !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/.test(body.agentId))
            throw error('invalid_request');
          nextIdentity = { ...identity, agentId: body.agentId };
          await upstream(nextIdentity, '/v1/auth/session');
        } else throw error('invalid_request');
        generation++;
        if (previous) retired.add(previous);
        if (nextIdentity) retired.delete(revision(nextIdentity));
        response.setHeader(
          'Set-Cookie',
          action === 'externalComplete'
            ? [cookie(nextIdentity), loginCookie(null)]
            : cookie(nextIdentity),
        );
        onChange();
        send(
          200,
          action === 'externalComplete'
            ? { status: 'ready' }
            : { ok: true, ...(replyStyleUnconfirmed ? { replyStyleUnconfirmed: true } : {}) },
        );
      } catch (failure) {
        if (response.headersSent) {
          response.destroy();
          return;
        }
        send(failure.status ?? 503, {
          error: failure.status ? failure.message : 'service_unavailable',
        });
      }
    };
  }
}
function loginCookie(value) {
  return `${loginCookieName}=${Buffer.from(JSON.stringify(value)).toString('base64url')}; HttpOnly; SameSite=Strict; Path=/hh-account/; Max-Age=${value ? 300 : 0}`;
}
function cookie(identity) {
  // Configured credentials remain on the server; only an explicit selection marker is needed.
  const value = identity?.local ? { local: true, agentId: identity.agentId } : identity;
  return `${cookieName}=${Buffer.from(JSON.stringify(value)).toString('base64url')}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`;
}
