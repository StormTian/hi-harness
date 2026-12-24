import {
  cardResponseSchema,
  TaskConfirmationReplySchema,
  MessageReferencesSchema,
  SessionReferenceListSchema,
  SessionReferenceProjectsSchema,
  SessionReferencePrepareSchema,
} from '@hi-harness/contracts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  isRuntimeKind,
  isInstallableHarnessKind,
  ChannelError,
  ApplicationError,
  CHAT_ATTACHMENT_MAX_BYTES,
  CHAT_ATTACHMENT_MAX_PER_MESSAGE,
  SidechatCommandSchema,
  ForkSidechatSchema,
  SidechatTitleSettingsSchema,
  MessageQuoteInputSchema,
  MessageEventReferenceSchema,
  type ChatSnapshot,
  type JsonValue,
  type RequestContext,
  type Task,
} from '@hi-harness/contracts';
import { projectChatInlineImages, scanChatInlineImages } from '@hi-harness/notifications';
import { extractAttachmentViews } from '@hi-harness/contracts/chat-attachment';
import type { GatewayServices } from './ports.js';
import type { GatewayRequest } from './nest-context.js';
import { redactDevicePayload } from './device-redaction.js';

// Keep copy, quotes and ordinary desktop file references intact. The same scan is
// repeated against the stored reply when the client asks for a particular image.
function projectDesktopImages(snapshot: ChatSnapshot): ChatSnapshot {
  let messages: ChatSnapshot['messages'] | undefined;
  snapshot.messages.forEach((message, i) => {
    if (message.role !== 'assistant' || !message.text.includes('![')) return;
    const inlineFileImages = scanChatInlineImages(message.text).localImages.flatMap(
      ({ rawTarget, candidates, index }) => {
        // Only project local Markdown targets, never a resource path from message text.
        if (!candidates.length || rawTarget.startsWith('/v1/chat/')) return [];
        if (/^file:/i.test(rawTarget)) {
          if (
            !/^file:\/\/(?:localhost)?\/(?!\/)/i.test(rawTarget) ||
            !/\.(?:png|jpe?g|gif|webp)$/i.test(candidates[0]!)
          )
            return [];
          return [{ url: new URL(rawTarget).href, index }];
        }
        return /^(?:\/(?!\/)|[a-z]:\/)/i.test(rawTarget) ? [{ url: rawTarget, index }] : [];
      },
    );
    if (!inlineFileImages.length) return;
    messages ??= snapshot.messages.slice();
    messages[i] = { ...message, inlineFileImages };
  });
  return messages ? { ...snapshot, messages } : snapshot;
}

export function projectDeviceMessage(
  message: Record<string, unknown>,
  conversationId?: string,
): Record<string, unknown> {
  const text = message['text'];
  if (typeof text !== 'string') return message;
  const id = conversationId ?? message.conversationId;
  const messageId = message.id ?? message.messageId;
  const extracted = text.includes('/.hh-attachments/') ? extractAttachmentViews(text) : undefined;
  const body = extracted?.text ?? text;
  const projected =
    message.role === 'assistant' && typeof id === 'string' && typeof messageId === 'string'
      ? projectChatInlineImages(body, id, messageId)
      : body;
  if (!extracted && projected === text) return message;
  const attachments =
    Array.isArray(message.attachments) && message.attachments.length
      ? message.attachments
      : extracted?.attachments;
  return {
    ...message,
    text: projected,
    ...(attachments?.length ? { attachments } : {}),
  };
}

async function readBinaryBody(request: IncomingMessage, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(request.headers['content-length']);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ApplicationError('too_large', 'Attachment exceeds 20 MiB limit');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: true })) {
    const bytes = Buffer.from(chunk as Uint8Array);
    total += bytes.length;
    if (total > maxBytes) {
      throw new ApplicationError('too_large', 'Attachment exceeds 20 MiB limit');
    }
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

function attachmentDispositionHeader(filename: string): string {
  const asciiFallback = filename.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const encoded = encodeURIComponent(filename).replace(
    /[!'()*]/g,
    (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase(),
  );
  return `attachment; filename="${asciiFallback || 'attachment'}"; filename*=UTF-8''${encoded}`;
}
export async function routeRuntime(
  services: GatewayServices,
  context: RequestContext,
  url: URL,
  request: GatewayRequest,
  response: ServerResponse,
  body: (r: IncomingMessage) => Promise<JsonValue>,
  options?: { directAccess?: boolean },
): Promise<boolean> {
  const directAccess = options?.directAccess === true;
  const workspaceRoot =
    directAccess && services.workspaceRoot
      ? await services.workspaceRoot(context).catch(() => undefined)
      : undefined;
  const redactionOptions = {
    ...(workspaceRoot ? { workspaceRoots: [workspaceRoot] } : {}),
    transformMessage: projectDeviceMessage,
  };
  const sanitize = (value: unknown): unknown => {
    if (directAccess) return redactDevicePayload(value, redactionOptions);
    if (
      services.chatInlineImages &&
      value &&
      typeof value === 'object' &&
      'conversationId' in value &&
      'nativeSessionId' in value &&
      'messages' in value &&
      Array.isArray(value.messages)
    )
      return projectDesktopImages(value as ChatSnapshot);
    return value;
  };
  const send = (value: unknown, status = 200) => {
    response.writeHead(status);
    response.end(JSON.stringify(sanitize(value)));
  };
  const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const input = async () => {
    const v = await body(request);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ChannelError('invalid_input');
    return v as Record<string, JsonValue>;
  };

  if (parts[0] === 'v1' && parts[1] === 'harness-installations' && services.harnessInstallations) {
    const service = services.harnessInstallations;
    const kind = parts[2];
    const bearer = request.headers.authorization?.slice(7) ?? '';
    const statusKind = isInstallableHarnessKind(kind) ? kind : undefined;
    if (
      request.method === 'GET' &&
      (parts.length === 2 || (parts.length === 4 && parts[3] === 'status' && statusKind))
    ) {
      const canManage = await service.canManage(context, bearer);
      const status = await service.status(statusKind, canManage);
      send({ ...status, canManage });
      return true;
    }
    if (
      parts.length === 4 &&
      parts[3] === 'setup' &&
      request.method === 'GET' &&
      kind === 'dsh' &&
      service.setupStatus
    ) {
      send(await service.setupStatus(kind, await service.canManage(context, bearer)));
      return true;
    }
    if (
      parts.length === 4 &&
      request.method === 'POST' &&
      parts[3] === 'connect' &&
      (kind === 'opencode' || kind === 'openclaw')
    ) {
      send(await service.connect(context, kind));
      return true;
    }
    // Everything below acts on the machine or returns its local paths and login metadata.
    if (!(await service.canManage(context, bearer)))
      throw new ApplicationError(
        'forbidden',
        'Runtime installation management requires an administrator credential',
      );
    if (parts.length === 3 && kind === 'progress' && request.method === 'GET' && service.progress) {
      send(service.progress());
      return true;
    }
    if (
      parts.length === 4 &&
      kind === 'opencode' &&
      parts[3] === 'setup' &&
      request.method === 'GET' &&
      service.openCodeSetup
    ) {
      send(await service.openCodeSetup(context));
      return true;
    }
    const supportsGeminiKey = kind === 'gemini' || kind === 'antigravity';
    if (
      parts.length === 4 &&
      request.method === 'GET' &&
      supportsGeminiKey &&
      parts[3] === 'setup' &&
      service.setupStatus
    ) {
      send(await service.setupStatus(kind, true));
      return true;
    }
    if (parts.length === 3 && kind === 'codex' && request.method === 'GET') {
      send(await service.codexStatus(context, url.searchParams.get('view') === 'selected'));
      return true;
    }
    if (parts.length === 5 && request.method === 'POST' && parts[4] === 'cancel') {
      if (statusKind && parts[3] === 'install' && service.cancelInstall) {
        const { attemptId } = await input();
        if (
          typeof attemptId !== 'string' ||
          !attemptId ||
          attemptId.length > 64 ||
          !(await service.cancelInstall(statusKind, attemptId))
        )
          throw new ChannelError('invalid_input');
        send({});
        return true;
      }
      if (kind === 'dsh' && parts[3] === 'configure' && service.cancelConfigure) {
        send(await service.cancelConfigure('dsh'));
        return true;
      }
    }
    if (parts.length === 4 && request.method === 'POST') {
      if (kind === 'dsh' && parts[3] === 'configure' && service.startConfigure) {
        send(await service.startConfigure('dsh'));
        return true;
      }
      if (supportsGeminiKey && parts[3] === 'configure' && service.configureGemini) {
        const value = await input();
        const apiKey = typeof value.apiKey === 'string' ? value.apiKey : undefined;
        const clear = value.clear === true;
        if (
          (clear
            ? value.apiKey !== undefined
            : !apiKey?.trim() || apiKey.length > 4096 || /[\r\n\0]/.test(apiKey)) ||
          (value.apiKey !== undefined && typeof value.apiKey !== 'string') ||
          (value.clear !== undefined && typeof value.clear !== 'boolean')
        ) {
          throw new ChannelError('invalid_input');
        }
        send(
          await service.configureGemini(
            {
              ...(apiKey ? { apiKey } : {}),
              ...(clear ? { clear } : {}),
            },
            kind,
          ),
        );
        return true;
      }
      if (kind === 'codex' && (parts[3] === 'select' || parts[3] === 'update')) {
        const value = await input();
        if (typeof value.value !== 'string' || value.value.length > 4096)
          throw new ChannelError('invalid_input');
        await service.configureCodex(parts[3], value.value);
        send({});
        return true;
      }
      if (parts[3] === 'install' && isInstallableHarnessKind(kind)) {
        send(await service.install(kind));
        return true;
      }
    }
    throw new ChannelError('invalid_input');
  }
  if (url.pathname === '/v1/goal-updates' && request.method === 'GET' && services.updates) {
    send(await services.updates.list(context, url.searchParams.get('cursor') ?? undefined));
    return true;
  }
  if (
    services.updates &&
    request.method === 'GET' &&
    parts[0] === 'v1' &&
    parts[1] === 'goal-updates' &&
    parts[2] === 'v2'
  ) {
    if (parts.length === 4 && parts[3] === 'feed') {
      const cursor = url.searchParams.get('cursor') ?? undefined;
      const timezone = url.searchParams.get('tz') ?? undefined;
      const rawDays = url.searchParams.get('days');
      const rawLimit = url.searchParams.get('limit');
      const goalId = url.searchParams.get('goalId');
      if (
        goalId !== null &&
        (!/^[a-zA-Z0-9_-]{1,128}$/.test(goalId) || url.searchParams.getAll('goalId').length !== 1)
      )
        throw new ChannelError('invalid_input');
      const rawAfterSeq = url.searchParams.get('afterSeq');
      const days = rawDays === null ? undefined : Number(rawDays);
      const limit = rawLimit === null ? undefined : Number(rawLimit);
      const afterSeq = rawAfterSeq === null ? undefined : Number(rawAfterSeq);
      if (
        (days !== undefined && (!Number.isSafeInteger(days) || days < 1 || days > 14)) ||
        (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) ||
        (afterSeq !== undefined && (!Number.isSafeInteger(afterSeq) || afterSeq < 0))
      ) {
        throw new ChannelError('invalid_input');
      }
      send(
        await services.updates.feedV2(context, {
          ...(goalId ? { goalId } : {}),
          ...(cursor ? { cursor } : {}),
          ...(timezone ? { timezone } : {}),
          ...(days !== undefined ? { days } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(afterSeq !== undefined ? { afterSeq } : {}),
        }),
      );
      return true;
    }
    if (parts[3] === 'items' && parts[4]) {
      const progressId = parts[4];
      if (parts.length === 5) {
        send(await services.updates.getDetail(context, progressId));
        return true;
      }
      if (parts.length === 8 && parts[5] === 'attachments' && parts[6] && parts[7] === 'preview') {
        if (url.search) throw new ChannelError('invalid_input');
        send(await services.updates.previewAttachment(context, progressId, parts[6]));
        return true;
      }
      if (parts.length === 6 && parts[5] === 'cover') {
        if (url.search) throw new ChannelError('invalid_input');
        const image = await services.updates.readCover(context, progressId);
        send({
          kind: 'image',
          mimeType: image.mimeType,
          base64: Buffer.from(image.bytes).toString('base64'),
        });
        return true;
      }
      if (parts.length === 7 && parts[5] === 'inline-images' && parts[6] !== undefined) {
        if (url.search || !/^(?:0|[1-9]\d*)$/.test(parts[6]))
          throw new ChannelError('invalid_input');
        const index = Number(parts[6]);
        const image = await services.updates.readInlineImage(context, progressId, index);
        send({
          kind: 'image',
          mimeType: image.mimeType,
          base64: Buffer.from(image.bytes).toString('base64'),
        });
        return true;
      }
    }
  }
  if (
    services.updates &&
    request.method === 'GET' &&
    parts.length === 4 &&
    parts[0] === 'v1' &&
    parts[1] === 'tasks' &&
    parts[2] &&
    parts[3] === 'progress'
  ) {
    const cursor = url.searchParams.get('cursor') ?? undefined;
    const rawLimit = url.searchParams.get('limit');
    const limit = rawLimit === null ? undefined : Number(rawLimit);
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)) {
      throw new ChannelError('invalid_input');
    }
    const goalId = url.searchParams.get('goalId') ?? undefined;
    if (goalId !== undefined && !/^[a-zA-Z0-9_-]{1,128}$/.test(goalId)) {
      throw new ChannelError('invalid_input');
    }
    send(
      await services.updates.listByTask(context, parts[2], {
        ...(cursor ? { cursor } : {}),
        ...(limit !== undefined ? { limit } : {}),
        ...(goalId ? { goalId } : {}),
      }),
    );
    return true;
  }
  const text = (v: JsonValue | undefined) => {
    if (typeof v !== 'string' || !v.trim()) throw new ChannelError('invalid_input');
    return v;
  };
  if (
    services.chatInlineImages &&
    request.method === 'GET' &&
    parts.length === 7 &&
    parts[0] === 'v1' &&
    parts[1] === 'conversations' &&
    parts[3] === 'messages' &&
    parts[5] === 'inline-images'
  ) {
    const index = Number(parts[6]);
    if (!Number.isSafeInteger(index) || index < 0 || String(index) !== parts[6] || url.search) {
      throw new ApplicationError('invalid_request', 'Invalid chat image reference');
    }
    const image = await services.chatInlineImages.read(context, parts[2]!, parts[4]!, index);
    response.writeHead(200, {
      'Content-Type': image.mimeType,
      'Content-Length': String(image.bytes.byteLength),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store',
    });
    response.end(image.bytes);
    return true;
  }
  if (services.chatAttachments && parts[0] === 'v1' && parts[1] === 'attachments') {
    if (parts.length === 2 && request.method === 'POST') {
      const headerName = request.headers['x-attachment-name'];
      const rawName =
        url.searchParams.get('name') ??
        (typeof headerName === 'string' ? decodeURIComponent(headerName) : undefined) ??
        'attachment';
      const bytes = await readBinaryBody(request, CHAT_ATTACHMENT_MAX_BYTES);
      send(await services.chatAttachments.upload(context, { name: rawName, bytes }), 201);
      return true;
    }
    if (parts.length === 4 && parts[3] === 'content' && request.method === 'GET') {
      const attachment = await services.chatAttachments.read(context, parts[2]!);
      response.writeHead(200, {
        'Content-Type': attachment.mimeType,
        'Content-Length': String(attachment.sizeBytes),
        'Content-Disposition': attachmentDispositionHeader(attachment.name),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=3600',
      });
      response.end(Buffer.from(attachment.bytes));
      return true;
    }
    return false;
  }
  if (services.sessionReferences && parts[0] === 'v1' && parts[1] === 'references') {
    if (parts.length === 3 && request.method === 'GET') {
      send(await services.sessionReferences.preview(context, parts[2]!));
      return true;
    }
    if (parts.length === 2 && request.method === 'GET') {
      send(await services.sessionReferences.sources(context));
      return true;
    }
    if (
      parts.length === 3 &&
      request.method === 'POST' &&
      ['list', 'prepare', 'projects'].includes(parts[2]!)
    ) {
      if (parts[2] === 'list') {
        const value = SessionReferenceListSchema.safeParse(await input());
        if (!value.success) throw new ChannelError('invalid_input');
        send(
          await services.sessionReferences.list(context, {
            sourceId: value.data.sourceId,
            ...(value.data.query === undefined ? {} : { query: value.data.query }),
            ...(value.data.cursor === undefined ? {} : { cursor: value.data.cursor }),
          }),
        );
      } else if (parts[2] === 'projects') {
        const value = SessionReferenceProjectsSchema.safeParse(await input());
        if (!value.success) throw new ChannelError('invalid_input');
        send(await services.sessionReferences.projects(context, value.data));
      } else {
        const value = SessionReferencePrepareSchema.safeParse(await input());
        if (!value.success) throw new ChannelError('invalid_input');
        send(
          await services.sessionReferences.prepare(context, {
            sourceId: value.data.sourceId,
            ...(value.data.id === undefined ? {} : { id: value.data.id }),
            ...(value.data.url === undefined ? {} : { url: value.data.url }),
          }),
        );
      }
      return true;
    }
  }
  if (services.decisions && parts[0] === 'v1' && parts[1] === 'decision-settings') {
    if (parts.length === 2 && request.method === 'GET') {
      send(await services.decisions.get(context));
      return true;
    }
    if (parts.length === 3 && parts[2] === 'providers' && request.method === 'GET') {
      send(await services.decisions.providers(context));
      return true;
    }
    if (parts.length === 3 && parts[2] === 'ollama-models' && request.method === 'POST') {
      const value = await input();
      send(await services.decisions.ollamaModels(context, text(value.endpoint)));
      return true;
    }
    if (
      request.method === 'POST' &&
      (parts.length === 2 || (parts.length === 3 && parts[2] === 'test'))
    ) {
      const value =
        (await input()) as unknown as import('@hi-harness/contracts').SaveDecisionModelConfiguration;
      if (parts.length === 2 && 'mode' in value && services.decisions.saveProcessing) {
        send(
          await services.decisions.saveProcessing(
            context,
            value as unknown as import('@hi-harness/contracts').SaveEventProcessingSettings,
          ),
        );
        return true;
      }
      send(
        await (parts.length === 2
          ? services.decisions.save(context, value)
          : services.decisions.test(context, value)),
      );
      return true;
    }
  }
  if (
    services.outputReviewModels &&
    url.pathname === '/v1/outputs/review-models' &&
    request.method === 'GET'
  ) {
    send(await services.outputReviewModels(context));
    return true;
  }
  if (services.sidechatTitleSettings && url.pathname === '/v1/sidechat-title/settings') {
    if (request.method === 'GET') {
      send(await services.sidechatTitleSettings(context));
      return true;
    }
    if (request.method === 'POST') {
      const parsed = SidechatTitleSettingsSchema.safeParse(await input());
      if (!parsed.success) throw new ChannelError('invalid_input');
      send(await services.sidechatTitleSettings(context, parsed.data));
      return true;
    }
  }
  if (services.models && parts[0] === 'v1' && parts[1] === 'model-configurations') {
    if (parts.length === 3 && request.method === 'POST') {
      if (parts[2] === 'discover-gpt') {
        send(
          await services.models.discoverGptModels(
            context,
            (await input()) as unknown as import('@hi-harness/contracts').ModelCatalogCredential,
          ),
        );
        return true;
      }
      if (parts[2] === 'import-gpt') {
        send(
          await services.models.importGptModels(
            context,
            (await input()) as unknown as Parameters<typeof services.models.importGptModels>[1],
          ),
        );
        return true;
      }
    }
    if (parts.length === 2 && request.method === 'GET') {
      send(await services.models.list(context));
      return true;
    }
    if (parts.length === 2 && request.method === 'POST') {
      send(
        await services.models.save(
          context,
          (await input()) as unknown as import('@hi-harness/contracts').SaveRuntimeModelConfiguration,
        ),
      );
      return true;
    }
    if (parts.length === 4 && parts[3] === 'delete' && request.method === 'POST') {
      const value = await input();
      if (
        Object.keys(value).some((k) => k !== 'expectedRevision') ||
        typeof value.expectedRevision !== 'number' ||
        !Number.isSafeInteger(value.expectedRevision) ||
        value.expectedRevision < 1
      )
        throw new ChannelError('invalid_input');
      await services.models.remove(context, text(parts[2]), value.expectedRevision);
      send({ status: 'deleted' });
      return true;
    }
  }
  if (
    services.models &&
    parts[0] === 'v1' &&
    parts[1] === 'model-providers' &&
    request.method === 'GET'
  ) {
    if (parts.length === 2) {
      send(await services.models.providers(context));
      return true;
    }
    if (parts.length === 4 && parts[3] === 'models') {
      send(await services.models.providerModels(context, text(parts[2])));
      return true;
    }
  }
  if (
    services.runtimes &&
    parts[0] === 'v1' &&
    parts[1] === 'computer-use' &&
    parts[2] === 'apps'
  ) {
    if (parts.length === 3 && request.method === 'GET') {
      send(await services.runtimes.computerUseApps(context));
      return true;
    }
    if (parts.length === 5 && parts[4] === 'revoke' && request.method === 'POST') {
      await services.runtimes.revokeComputerUseApp(context, text(parts[3]));
      send({ status: 'revoked' });
      return true;
    }
  }
  if (services.runtimes && url.pathname === '/v1/runtime-hook' && request.method === 'POST') {
    const v = await input();
    const names = ['session.after', 'run.before', 'run.after', 'tool.before', 'tool.after'];
    if (
      v.origin !== 'native-plugin' ||
      !names.includes(text(v.name)) ||
      text(v.sessionId).length > 200 ||
      (v.tool !== undefined && typeof v.tool !== 'string')
    )
      throw new ChannelError('invalid_input');
    await services.runtimes.recordNativeHook(context, {
      origin: 'native-plugin',
      name: v.name as 'run.before',
      sessionId: text(v.sessionId),
      ...(typeof v.tool === 'string' ? { tool: v.tool } : {}),
    });
    send({ status: 'recorded' });
    return true;
  }
  if (services.memory && parts[0] === 'v1' && parts[1] === 'memory' && parts.length === 3) {
    const file = parts[2];
    if (file !== 'agent' && file !== 'user') throw new ChannelError('invalid_input');
    if (request.method === 'GET') {
      send({ file, ...(await services.memory.read(context, file)) });
      return true;
    }
    if (request.method === 'POST') {
      const v = await input();
      if (
        typeof v.text !== 'string' ||
        v.text.length > 8000 ||
        (v.expectedText !== undefined &&
          (typeof v.expectedText !== 'string' || v.expectedText.length > 8000))
      )
        throw new ChannelError('invalid_input');
      await services.memory.write(context, file, v.text, v.expectedText);
      send({ file, ...(await services.memory.read(context, file)) });
      return true;
    }
  }
  if (services.memoryWiki && parts[0] === 'v1' && parts[1] === 'memory-documents') {
    const wiki = services.memoryWiki;
    const types = ['observation', 'experience', 'reflection', 'user'] as const;
    const certainties = ['reported', 'confirmed', 'inferred'] as const;
    const scopes = ['user', 'workspace', 'session'] as const;
    const oneOf = <T extends string>(value: JsonValue | undefined, allowed: readonly T[]): T => {
      if (typeof value !== 'string' || !allowed.includes(value as T))
        throw new ChannelError('invalid_input');
      return value as T;
    };
    const bounded = (value: JsonValue | undefined, max: number) => {
      const result = text(value);
      if (result.length > max) throw new ChannelError('invalid_input');
      return result;
    };
    const limit = (value: string | null, fallback: number) => {
      const result = Number(value ?? fallback);
      if (!Number.isSafeInteger(result) || result < 1 || result > 200)
        throw new ChannelError('invalid_input');
      return result;
    };
    const revision = (value: Record<string, JsonValue>) => {
      if (value.expectedRevision === null) return null;
      if (
        typeof value.expectedRevision !== 'number' ||
        !Number.isSafeInteger(value.expectedRevision) ||
        value.expectedRevision < 1
      )
        throw new ChannelError('invalid_input');
      return value.expectedRevision;
    };
    const manual = (value: Record<string, JsonValue>) => {
      if (
        Object.keys(value).some(
          (k) =>
            !['type', 'title', 'content', 'certainty', 'applicability', 'uncertainty'].includes(k),
        )
      )
        throw new ChannelError('invalid_input');
      return {
        type: oneOf(value.type, types),
        title: bounded(value.title, 300),
        content: bounded(value.content, 12000),
        ...(value.certainty !== undefined
          ? { certainty: oneOf(value.certainty, certainties) }
          : {}),
        ...(value.applicability !== undefined
          ? { applicability: oneOf(value.applicability, scopes) }
          : {}),
        ...(value.uncertainty !== undefined
          ? {
              uncertainty: value.uncertainty === null ? null : bounded(value.uncertainty, 2000),
            }
          : {}),
      };
    };
    if (parts.length === 2 && request.method === 'GET') {
      const cursor = url.searchParams.get('cursor');
      const query = url.searchParams.get('text') ?? undefined;
      const type = url.searchParams.get('type');
      const page = await wiki.list(context, {
        limit: limit(url.searchParams.get('limit'), 50),
        ...(cursor ? { cursor } : {}),
        ...(query ? { text: query } : {}),
        ...(type ? { type: oneOf(type, types) } : {}),
      });
      if (url.searchParams.get('view') === 'cards') {
        send({
          ...page,
          items: page.items.map(
            ({
              memoryId,
              title,
              type,
              certainty,
              applicability,
              review,
              createdAt,
              content,
              importance,
            }) => ({
              memoryId,
              title,
              type,
              certainty,
              applicability,
              ...(review ? { review } : {}),
              createdAt,
              content: [...content].slice(0, 240).join(''),
              ...(importance ? { importance: { value: importance.value } } : {}),
            }),
          ),
        });
      } else send(page);
      return true;
    }
    if (parts.length === 2 && request.method === 'POST') {
      const value = await input();
      send(await wiki.create(context, manual(value)));
      return true;
    }
    if (parts.length === 3 && parts[2] === 'similar' && request.method === 'GET') {
      const query = url.searchParams.get('text');
      if (!query) throw new ChannelError('invalid_input');
      const type = url.searchParams.get('type');
      send({
        items: await wiki.similar(
          context,
          query,
          limit(url.searchParams.get('limit'), 20),
          type ? oneOf(type, types) : undefined,
        ),
      });
      return true;
    }
    if (parts.length === 3 && parts[2] === 'generation-config') {
      if (request.method === 'GET') {
        send(await wiki.generationConfig(context));
        return true;
      }
      if (request.method === 'POST') {
        send(await wiki.setGenerationConfig(context, await input()));
        return true;
      }
    }
    if (parts.length === 3 && request.method === 'GET') {
      send(await wiki.get(context, text(parts[2])));
      return true;
    }
    if (parts.length === 4 && request.method === 'POST') {
      const id = text(parts[2]);
      const value = await input();
      const expectedRevision = revision(value);
      if (parts[3] === 'update') {
        if (
          Object.keys(value).some(
            (k) =>
              ![
                'expectedRevision',
                'title',
                'content',
                'certainty',
                'applicability',
                'uncertainty',
              ].includes(k),
          )
        )
          throw new ChannelError('invalid_input');
        send(
          await wiki.update(context, id, expectedRevision, {
            ...(value.title !== undefined ? { title: bounded(value.title, 300) } : {}),
            ...(value.content !== undefined ? { content: bounded(value.content, 12000) } : {}),
            ...(value.certainty !== undefined
              ? { certainty: oneOf(value.certainty, certainties) }
              : {}),
            ...(value.applicability !== undefined
              ? { applicability: oneOf(value.applicability, scopes) }
              : {}),
            ...(value.uncertainty !== undefined
              ? {
                  uncertainty: value.uncertainty === null ? null : bounded(value.uncertainty, 2000),
                }
              : {}),
          }),
        );
        return true;
      }
      if (parts[3] === 'delete') {
        if (Object.keys(value).some((k) => k !== 'expectedRevision'))
          throw new ChannelError('invalid_input');
        await wiki.remove(context, id, expectedRevision);
        send({ status: 'deleted' });
        return true;
      }
    }
  }
  if (services.skills && parts[0] === 'v1' && parts[1] === 'skills') {
    const skills = services.skills;
    if (parts.length === 2 && request.method === 'GET') {
      send({ items: await skills.list(context) });
      return true;
    }
    if (
      parts.length === 3 &&
      request.method === 'POST' &&
      skills.syncedSource &&
      parts[2] === skills.syncedSource.id + '-sync'
    ) {
      send(await skills.syncedSource.sync(context));
      return true;
    }
    if (parts.length === 2 && request.method === 'POST') {
      const files = (await input()).files;
      if (
        !Array.isArray(files) ||
        files.length === 0 ||
        files.length > 200 ||
        files.some(
          (file) =>
            !file ||
            typeof file !== 'object' ||
            Array.isArray(file) ||
            typeof file.path !== 'string' ||
            typeof file.text !== 'string',
        )
      )
        throw new ChannelError('invalid_input');
      send(await skills.install(context, files as { path: string; text: string }[]));
      return true;
    }
    if (parts.length === 3 && request.method === 'GET') {
      const source = url.searchParams.get('source');
      if (
        source !== null &&
        source !== 'builtin' &&
        source !== 'workspace' &&
        source !== skills.syncedSource?.id
      )
        throw new ChannelError('invalid_input');
      send({ name: parts[2], text: await skills.read(context, parts[2]!, source ?? undefined) });
      return true;
    }
    if (parts.length === 4 && request.method === 'POST' && parts[3] === 'enabled') {
      const enabled = (await input()).enabled;
      if (typeof enabled !== 'boolean') throw new ChannelError('invalid_input');
      await skills.setEnabled(context, parts[2]!, enabled);
      send({ status: 'ok' });
      return true;
    }
    if (parts.length === 4 && request.method === 'POST' && parts[3] === 'delete') {
      const source = (await input()).source;
      if (
        source !== undefined &&
        (typeof source !== 'string' ||
          (source !== skills.syncedSource?.id && source !== 'workspace'))
      )
        throw new ChannelError('invalid_input');
      await skills.delete(context, parts[2]!, source);
      send({ status: 'ok' });
      return true;
    }
  }
  if (services.runtimes && request.method === 'GET' && url.pathname === '/v1/runtime-extension') {
    send(await services.runtimes.definition(context));
    return true;
  }
  if (
    services.scheduleRuns &&
    request.method === 'GET' &&
    parts.length === 4 &&
    parts[0] === 'v1' &&
    parts[1] === 'schedules' &&
    parts[3] === 'runs'
  ) {
    send(
      await services.scheduleRuns(context, parts[2]!, url.searchParams.get('cursor') ?? undefined),
    );
    return true;
  }
  if (
    services.editGoalSchedule &&
    request.method === 'POST' &&
    parts.length === 4 &&
    parts[0] === 'v1' &&
    parts[1] === 'schedules' &&
    parts[3] === 'edit'
  ) {
    send(await services.editGoalSchedule(context, parts[2]!, await input()));
    return true;
  }
  if (services.scheduler && url.pathname === '/v1/schedules' && request.method === 'GET') {
    const cursor = url.searchParams.get('cursor');
    const goalId = url.searchParams.get('goalId');
    if (cursor === '' || goalId === '') throw new ChannelError('invalid_input');
    send(
      await services.scheduler.list(context, {
        ...(goalId ? { goalId } : {}),
        state: 'all',
        groupForDisplay: true,
        limit: Number(url.searchParams.get('limit') ?? 20),
        ...(cursor ? { cursor } : {}),
      }),
    );
    return true;
  }
  if (
    request.method === 'POST' &&
    parts.length === 4 &&
    parts[0] === 'v1' &&
    parts[1] === 'tasks' &&
    parts[3] === 'confirm' &&
    services.taskConfirmations
  ) {
    const parsed = TaskConfirmationReplySchema.safeParse(await input());
    if (!parsed.success) throw new ChannelError('invalid_input');
    send(await services.taskConfirmations.respond(context, parts[2]!, parsed.data));
    return true;
  }
  if (services.tools && url.pathname === '/v1/runtime-tools/invoke' && request.method === 'POST') {
    const v = await input();
    if (v.input === undefined) throw new ChannelError('invalid_input');
    if (
      services.runtimes &&
      !(await services.runtimes.definition(context)).tools.some((tool) => tool.name === v.name)
    ) {
      send({ callId: text(v.callId), isError: true, output: { error: 'unknown_tool' } });
      return true;
    }
    send(
      await services.tools!.invoke(context, {
        name: text(v.name),
        callId: text(v.callId),
        runId: text(v.runId),
        input: v.input,
      }),
    );
    return true;
  }
  const goalPath =
    parts[0] === 'v1' &&
    (parts[1] === 'goals' || parts[1] === 'tasks' || parts[1] === 'goals-tasks');
  const goals = goalPath
    ? (services.desktopGoals?.(context) ?? legacyDesktopGoals(services, context))
    : undefined;
  if (parts.length === 4 && parts[0] === 'v1' && parts[1] === 'goals') {
    const goalId = parts[2]!;
    if (parts[3] === 'edit-draft' && request.method === 'GET' && services.goalDraft) {
      send(await services.goalDraft(context, goalId));
      return true;
    }
    if (parts[3] === 'attention' && request.method === 'POST' && services.goalAttentionDraft) {
      const v = await input();
      const event = MessageEventReferenceSchema.safeParse(v.eventReference);
      if (
        !event.success ||
        !event.data.decisionBatchId ||
        typeof v.note !== 'string' ||
        v.note.length > 16000
      )
        throw new ChannelError('invalid_input');
      send(
        await services.goalAttentionDraft(context, goalId, {
          note: v.note,
          eventReference: event.data,
        }),
      );
      return true;
    }
  }
  const goalCountPath =
    parts.length === 5 && parts[1] === 'goals' && parts[3] === 'tasks' && parts[4] === 'counts';
  if (
    goals?.taskCounts &&
    request.method === 'GET' &&
    (url.pathname === '/v1/tasks/counts' || goalCountPath)
  ) {
    send({ items: await goals.taskCounts(goalCountPath ? parts[2] : undefined) });
    return true;
  }
  if (goals?.versions && request.method === 'GET' && url.pathname === '/v1/goals-tasks/version') {
    send(goals.versions());
    return true;
  }
  if (goals) {
    if (
      request.method === 'GET' &&
      parts.length === 3 &&
      parts[0] === 'v1' &&
      parts[1] === 'tasks' &&
      parts[2] !== 'counts'
    ) {
      const result = await goals.getTask({ taskId: parts[2]! });
      if (result.isError) {
        const { error } = result.output as { error?: string };
        response.writeHead(error === 'not_found' ? 404 : 400);
        response.end(JSON.stringify(result.output));
      } else send(result.output);
      return true;
    }
    if (request.method === 'GET' && url.pathname === '/v1/tasks') {
      const page = {
        limit: Number(url.searchParams.get('limit') ?? 20),
        ...(url.searchParams.has('cursor') ? { cursor: url.searchParams.get('cursor')! } : {}),
      };
      const view = url.searchParams.get('view');
      const section = url.searchParams.get('section');
      if (
        (view !== null && view !== 'needs_me') ||
        (section !== null && !['unfinished', 'done', 'closed'].includes(section))
      )
        throw new ChannelError('invalid_input');
      const worker = url.searchParams.get('worker');
      const state =
        section === 'done' || section === 'closed' ? section : url.searchParams.get('state');
      if (worker !== null && worker !== 'human' && worker !== 'agent')
        throw new ChannelError('invalid_input');
      if (
        state !== null &&
        state !== 'open' &&
        state !== 'in_progress' &&
        state !== 'closed' &&
        state !== 'awaiting_confirmation' &&
        state !== 'done'
      )
        throw new ChannelError('invalid_input');
      const result = await goals.listTasks(
        { scope: 'all', ...page, ...(worker ? { worker } : {}), ...(state ? { state } : {}) },
        null,
        {
          needsMe: view === 'needs_me',
          unfinished: section === 'unfinished',
          groupTotals: section !== null,
        },
      );
      if (result.isError) throw new ChannelError('invalid_input');
      send(result.output);
      return true;
    }
    if (
      request.method === 'POST' &&
      parts.length === 4 &&
      parts[0] === 'v1' &&
      parts[1] === 'tasks' &&
      (parts[3] === 'complete' || parts[3] === 'state')
    ) {
      const value = await input();
      const expectedRevision = value.expectedRevision;
      if (
        Object.keys(value).some(
          (key) => !['expectedRevision', ...(parts[3] === 'state' ? ['state'] : [])].includes(key),
        ) ||
        typeof expectedRevision !== 'number' ||
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 1
      )
        throw new ChannelError('invalid_input');
      const state = parts[3] === 'complete' ? 'done' : value.state;
      if (typeof state !== 'string' || !['open', 'in_progress', 'done', 'closed'].includes(state))
        throw new ChannelError('invalid_input');
      const taskId = parts[2]!;
      const found = await goals.getTask({ taskId });
      const task = found.output as unknown as Task;
      if (
        found.isError ||
        (parts[3] === 'complete' && (task.conversationId === null || task.worker !== 'human'))
      ) {
        response.writeHead(404);
        response.end(JSON.stringify({ error: 'not_found' }));
        return true;
      }
      const result = await goals.editTask(
        'update',
        task.goalId ? { goalId: task.goalId } : { conversationId: task.conversationId! },
        { taskId, expectedRevision, patch: { state: state } },
      );
      if (result.isError) {
        const { error } = result.output as { error?: string };
        response.writeHead(error === 'conflict' ? 409 : error === 'not_found' ? 404 : 400);
        response.end(JSON.stringify(result.output));
      } else send(result.output);
      return true;
    }
    if (url.pathname === '/v1/goals' && request.method === 'POST') {
      const v = await input();
      if (Object.keys(v).some((key) => !['title', 'description', 'rules'].includes(key)))
        throw new ChannelError('invalid_input');
      const result = await goals.createGoal({
        title: text(v.title),
        description: text(v.description),
        kind: 'ongoing',
        rules: v.rules === undefined ? [] : v.rules,
      });
      if (result.isError) {
        response.writeHead(400);
        response.end(JSON.stringify(result.output));
      } else send(result.output);
      return true;
    }
    if (
      request.method === 'POST' &&
      parts.length === 4 &&
      parts[0] === 'v1' &&
      parts[1] === 'goals' &&
      (parts[3] === 'state' || parts[3] === 'rules' || parts[3] === 'edit')
    ) {
      const v = await input();
      if (parts[3] === 'edit' && !services.desktopGoals) throw new ChannelError('unavailable');
      const { expectedRevision, ...fields } = v;
      if (
        typeof expectedRevision !== 'number' ||
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 1
      )
        throw new ChannelError('invalid_input');
      const result = await goals.updateGoal({
        goalId: parts[2]!,
        expectedRevision,
        patch: desktopGoalPatch(parts[3], fields),
      });
      if (result.isError) {
        const error = result.output as { error?: string };
        response.writeHead(
          error.error === 'not_found'
            ? 404
            : error.error === 'conflict' || error.error === 'invalid_transition'
              ? 409
              : 400,
        );
        response.end(JSON.stringify(result.output));
      } else send(result.output);
      return true;
    }
    if (
      request.method === 'POST' &&
      parts.length === 4 &&
      parts[0] === 'v1' &&
      parts[1] === 'goals' &&
      parts[3] === 'tasks'
    ) {
      const v = await input();
      const { action, ...fields } = v;
      if (action !== 'create' && action !== 'update' && action !== 'delete')
        throw new ChannelError('invalid_input');
      if ('goalId' in fields) throw new ChannelError('invalid_input');
      const result = await goals.editTask(action, { goalId: parts[2]! }, fields);
      if (result.isError) {
        const error = result.output as { error?: string };
        response.writeHead(
          error.error === 'not_found' ? 404 : error.error === 'conflict' ? 409 : 400,
        );
        response.end(JSON.stringify(result.output));
      } else send(result.output);
      return true;
    }

    if (
      request.method === 'GET' &&
      parts.length === 4 &&
      parts[0] === 'v1' &&
      parts[1] === 'goals' &&
      (parts[3] === 'tasks' || parts[3] === 'progress')
    ) {
      const page = {
        limit: Number(url.searchParams.get('limit') ?? 20),
        ...(url.searchParams.has('cursor') ? { cursor: url.searchParams.get('cursor')! } : {}),
      };
      const rawScope = parts[3] === 'progress' ? url.searchParams.get('scope') : null;
      if (
        rawScope !== null &&
        rawScope !== 'all' &&
        rawScope !== 'goal_only' &&
        rawScope !== 'legacy_only'
      ) {
        throw new ChannelError('invalid_input');
      }
      const result =
        parts[3] === 'tasks'
          ? await goals.listTasks(page, { goalId: parts[2]! })
          : await goals.listProgress({
              goalId: parts[2]!,
              ...page,
              ...(rawScope ? { scope: rawScope } : {}),
            });
      if (result.isError) {
        const error = result.output as { error?: string };
        if (error.error !== 'not_found') throw new ChannelError('invalid_input');
        response.writeHead(404);
        response.end(JSON.stringify(result.output));
      } else if (parts[3] === 'progress' && services.updates) {
        const pageOut = result.output as {
          items?: Array<{ progressId: string; content: string; legacy?: boolean }>;
          nextCursor?: string;
          scopeApplied?: string;
          hasLegacy?: boolean;
        };
        const safeItems = Array.isArray(pageOut.items)
          ? await services.updates.projectTimeline(pageOut.items)
          : [];
        send({ ...pageOut, items: safeItems });
      } else send(result.output);
      return true;
    }
    if (
      services.conversations &&
      (request.method === 'GET' || request.method === 'POST') &&
      parts.length === 4 &&
      parts[0] === 'v1' &&
      parts[1] === 'goals' &&
      parts[3] === 'conversation'
    ) {
      // Ownership and title come from the Goal service, never from the client.
      const result = await goals.getGoal({ goalId: parts[2]! });
      if (result.isError) {
        response.writeHead(404);
        response.end(JSON.stringify({ error: 'not_found' }));
        return true;
      }
      const goal = result.output as { goalId: string; title: string };
      if (request.method === 'GET') {
        send(
          await services.conversations.goalConversation(context, {
            goalId: goal.goalId,
            title: goal.title,
          }),
        );
      } else {
        const v = await input();
        send(
          await services.conversations.goal(context, {
            goalId: goal.goalId,
            title: goal.title,
            profileId: text(v.profileId),
          }),
        );
      }
      return true;
    }
    if (
      request.method === 'GET' &&
      (url.pathname === '/v1/goals' ||
        (parts.length === 3 && parts[0] === 'v1' && parts[1] === 'goals'))
    ) {
      const result = parts[2]
        ? await goals.getGoal({ goalId: parts[2] })
        : await goals.listGoals({
            limit: Number(url.searchParams.get('limit') ?? 20),
            filter: { states: 'all' },
            ...(url.searchParams.has('cursor') ? { cursor: url.searchParams.get('cursor')! } : {}),
          });
      if (result.isError) {
        const error = result.output as { error?: string };
        if (error.error !== 'not_found') throw new ChannelError('invalid_input');
        response.writeHead(404);
        response.end(JSON.stringify(result.output));
      } else send(result.output);
      return true;
    }
  }
  const conversations = services.conversations;
  if (!conversations) return false;
  if (url.pathname === '/v1/sidechats' && request.method === 'GET') {
    const count = url.searchParams.get('limit');
    const before = url.searchParams.get('before'),
      onlyId = url.searchParams.get('id'),
      archived = url.searchParams.get('archived');
    if (
      (count !== null && (!/^\d{1,3}$/.test(count) || Number(count) < 1 || Number(count) > 100)) ||
      (before !== null && (before.length > 160 || !before)) ||
      (onlyId !== null && (onlyId.length > 160 || !onlyId)) ||
      (archived !== null && archived !== '1') ||
      (count === null && archived !== null)
    )
      throw new ChannelError('invalid_input');
    send(
      await conversations.sidechats(
        context,
        count === null
          ? undefined
          : {
              limit: Number(count),
              ...(before ? { before } : {}),
              ...(onlyId ? { onlyId } : {}),
              ...(archived === '1' ? { archived: true } : {}),
            },
      ),
    );
    return true;
  }
  if (url.pathname === '/v1/sidechats' && request.method === 'POST') {
    const body = await input();
    if (body.action === 'fork') {
      const fork = ForkSidechatSchema.safeParse(body);
      if (!fork.success) throw new ChannelError('invalid_input');
      send(await conversations.forkSidechat(context, fork.data));
      return true;
    }
    const parsed = SidechatCommandSchema.safeParse(body);
    if (!parsed.success) throw new ChannelError('invalid_input');
    await conversations.manageSidechats(context, parsed.data);
    send({});
    return true;
  }
  if (url.pathname === '/v1/history-sources' && request.method === 'GET') {
    send(await conversations.historySources(context));
    return true;
  }
  if (request.method === 'GET' && url.pathname === '/v1/history-sessions') {
    const profileId = text(url.searchParams.get('profileId') ?? undefined);
    const cursor = url.searchParams.get('cursor');
    const query = url.searchParams.get('query');
    const limitParam = url.searchParams.get('limit');
    if (
      (cursor !== null && (!cursor || cursor.length > 512)) ||
      (query !== null && query.length > 200) ||
      (limitParam !== null &&
        (!/^\d{1,3}$/.test(limitParam) || Number(limitParam) < 1 || Number(limitParam) > 100))
    )
      throw new ChannelError('invalid_input');
    send(
      await conversations.historySessions(context, profileId, {
        ...(cursor ? { cursor } : {}),
        ...(query ? { query } : {}),
        ...(limitParam ? { limit: Number(limitParam) } : {}),
      }),
    );
    return true;
  }
  if (request.method === 'POST' && url.pathname === '/v1/history-sessions/resume') {
    const value = await input();
    if (
      Object.keys(value).some(
        (key) =>
          !['profileId', 'nativeSessionId', 'nativeSessionVersion', 'title', 'cwd'].includes(key),
      )
    )
      throw new ChannelError('invalid_input');
    const optionalString = (field: JsonValue | undefined, max: number) => {
      if (field === undefined) return undefined;
      if (typeof field !== 'string' || !field.trim() || field.length > max)
        throw new ChannelError('invalid_input');
      return field;
    };
    send(
      await conversations.resumeHistorySession(context, text(value.profileId), {
        nativeSessionId: text(value.nativeSessionId),
        ...(optionalString(value.nativeSessionVersion, 512)
          ? { nativeSessionVersion: optionalString(value.nativeSessionVersion, 512)! }
          : {}),
        ...(optionalString(value.title, 200) ? { title: optionalString(value.title, 200)! } : {}),
        ...(optionalString(value.cwd, 4096) ? { cwd: optionalString(value.cwd, 4096)! } : {}),
      }),
    );
    return true;
  }
  if (request.method === 'POST' && url.pathname === '/v1/history-sessions/create') {
    const value = await input();
    if (Object.keys(value).some((key) => !['profileId', 'clientConversationId'].includes(key)))
      throw new ChannelError('invalid_input');
    send(
      await conversations.createHistoryDraft(
        context,
        text(value.profileId),
        text(value.clientConversationId),
      ),
    );
    return true;
  }
  if (
    request.method === 'GET' &&
    parts.length === 4 &&
    parts[0] === 'v1' &&
    parts[1] === 'runtime-profiles' &&
    parts[3] === 'sidechat-permission'
  ) {
    const permission = await conversations.sidechatPermission(context, text(parts[2]));
    send(permission ? { permission } : {});
    return true;
  }
  if (
    parts.length === 4 &&
    parts[0] === 'v1' &&
    parts[1] === 'runtime-profiles' &&
    parts[3] === 'models' &&
    request.method === 'GET'
  ) {
    send(await conversations.models(context, text(parts[2])));
    return true;
  }
  if (
    url.pathname === '/v1/runtime-profiles/quotas' &&
    request.method === 'GET' &&
    services.runtimes
  ) {
    send(await services.runtimes.quotas(context));
    return true;
  }
  if (url.pathname === '/v1/runtime-profiles' && request.method === 'GET') {
    const kinds = url.searchParams.getAll('kind');
    const [kind] = kinds;
    if (kinds.length && (kinds.length !== 1 || !kind || !isRuntimeKind(kind)))
      throw new ChannelError('invalid_input');
    const view = url.searchParams.getAll('view');
    if (view.length && (view.length !== 1 || (view[0] !== 'main' && view[0] !== 'selection')))
      throw new ChannelError('invalid_input');
    const profileIds = url.searchParams.getAll('profileId');
    const [profileId] = profileIds;
    if (
      profileIds.length &&
      (profileIds.length !== 1 ||
        view.length === 0 ||
        !profileId ||
        !/^[a-zA-Z0-9_-]{1,100}$/.test(profileId))
    )
      throw new ChannelError('invalid_input');
    send(
      await conversations.profiles(
        context,
        kind,
        view[0] === 'selection' ? 'selection' : view.length !== 0,
        profileId,
      ),
    );
    return true;
  }
  if (
    url.pathname === '/v1/runtime-profiles/codex/default-connection' &&
    request.method === 'POST' &&
    services.runtimes?.startDesktopDefault
  ) {
    const value = await input();
    if (Object.keys(value).length !== 1 || typeof value.retry !== 'boolean')
      throw new ChannelError('invalid_input');
    const profile = await services.runtimes.startDesktopDefault(context, 'codex', value.retry);
    request.runtimeConnection = {
      trigger: value.retry ? 'retry' : 'activation',
      outcome: profile.recovering ? 'recovering' : profile.availability,
      ...(profile.connectionFailure ? { failureCode: profile.connectionFailure } : {}),
    };
    send(profile);
    return true;
  }
  if (url.pathname === '/v1/conversations/main' && request.method === 'GET') {
    send(await conversations.mainConversation(context));
    return true;
  }
  if (url.pathname === '/v1/conversations/main' && request.method === 'POST') {
    const v = await input();
    send(await conversations.main(context, text(v.profileId)));
    return true;
  }
  if (url.pathname === '/v1/conversations' && request.method === 'POST') {
    const v = await input();
    send(await conversations.create(context, text(v.profileId)));
    return true;
  }
  if (parts[0] !== 'v1' || parts[1] !== 'conversations' || !parts[2]) return false;
  const id = parts[2];
  if (parts.length === 4 && parts[3] === 'preview-file' && request.method === 'POST') {
    if (directAccess || !services.previewMessageFile) return false;
    const v = await input();
    if (
      Object.keys(v).length !== 2 ||
      typeof v.offset !== 'number' ||
      !Number.isSafeInteger(v.offset) ||
      v.offset < 0 ||
      url.search
    )
      throw new ChannelError('invalid_input');
    const messageId = text(v.messageId);
    if (messageId.length > 4096) throw new ChannelError('invalid_input');
    response.setHeader('Cache-Control', 'private, no-store');
    send(await services.previewMessageFile(context, id, messageId, v.offset));
    return true;
  }
  if (parts.length === 4 && parts[3] === 'runtime' && request.method === 'POST') {
    const v = await input();
    if (Object.keys(v).some((k) => !['profileId', 'model', 'permission'].includes(k)))
      throw new ChannelError('invalid_input');
    if (
      v.permission !== undefined &&
      v.permission !== null &&
      !['ask', 'auto', 'full'].includes(v.permission as string)
    )
      throw new ChannelError('invalid_input');
    let model: import('@hi-harness/contracts').RuntimeModelSelection | null | undefined;
    if (v.model === null) model = null;
    else if (v.model !== undefined) {
      if (!v.model || typeof v.model !== 'object' || Array.isArray(v.model))
        throw new ChannelError('invalid_input');
      const m = v.model as Record<string, JsonValue>;
      if (
        Object.keys(m).some(
          (k) =>
            !['id', 'provider', 'configurationId', 'accountProviderId', 'reasoningEffort'].includes(
              k,
            ),
        ) ||
        (m.reasoningEffort !== undefined &&
          (typeof m.reasoningEffort !== 'string' ||
            !/^[a-z][a-z0-9_-]{0,31}$/.test(m.reasoningEffort))) ||
        typeof m.id !== 'string' ||
        !m.id.trim() ||
        m.id.length > 256 ||
        /[\u0000-\u001f\u007f]/.test(m.id) ||
        (m.provider !== undefined &&
          (typeof m.provider !== 'string' ||
            !m.provider.trim() ||
            m.provider.length > 256 ||
            /[\u0000-\u001f\u007f]/.test(m.provider)))
      )
        throw new ChannelError('invalid_input');
      if (
        m.configurationId !== undefined &&
        (typeof m.configurationId !== 'string' || !/^[a-f0-9-]{36}$/.test(m.configurationId))
      )
        throw new ChannelError('invalid_input');
      if (
        m.accountProviderId !== undefined &&
        (typeof m.accountProviderId !== 'string' ||
          !m.accountProviderId.trim() ||
          m.accountProviderId.length > 256 ||
          /[\u0000-\u001f\u007f]/.test(m.accountProviderId) ||
          m.configurationId !== undefined)
      )
        throw new ChannelError('invalid_input');
      model = {
        ...(typeof m.reasoningEffort === 'string' ? { reasoningEffort: m.reasoningEffort } : {}),
        ...(typeof m.configurationId === 'string' ? { configurationId: m.configurationId } : {}),
        ...(typeof m.accountProviderId === 'string'
          ? { accountProviderId: m.accountProviderId }
          : {}),
        id: m.id,
        ...(typeof m.provider === 'string' ? { provider: m.provider } : {}),
      };
    }
    send(
      await conversations.selectRuntime(context, id, {
        profileId: text(v.profileId),
        ...(model !== undefined ? { model } : {}),
        ...(v.permission !== undefined
          ? { permission: v.permission as import('@hi-harness/contracts').RuntimePermission | null }
          : {}),
      }),
    );
    return true;
  }
  if (parts.length === 4 && parts[3] === 'approvals' && request.method === 'GET') {
    if (!conversations.pendingApprovals) return false;
    const runId = text(url.searchParams.get('runId'));
    send({ runId, requests: await conversations.pendingApprovals(context, id, runId) });
    return true;
  }
  if (parts.length === 4 && parts[3] === 'file-roots' && request.method === 'GET') {
    if (directAccess) return false;
    response.setHeader('Cache-Control', 'private, no-store');
    if (url.search) {
      const query = url.searchParams;
      const messageId = query.get('messageId');
      const artifactId = query.get('artifactId');
      const runId = query.get('runId');
      const source = messageId ?? artifactId ?? runId;
      if (query.size !== 1 || !source || source.length > 4096)
        throw new ChannelError('invalid_input');
      const root = await conversations.fileRoot?.(
        context,
        id,
        messageId ? { messageId } : artifactId ? { artifactId } : { runId: source },
      );
      send({ roots: root ? [root] : [] });
      return true;
    }
    const value = await conversations.get(context, id, 1);
    if (!value) {
      response.writeHead(404);
      response.end(JSON.stringify({ error: 'not_found' }));
    } else send({ roots: value.fileRoots ?? [] });
    return true;
  }
  if (parts.length === 3 && request.method === 'GET') {
    const limit = Number(url.searchParams.get('limit') ?? 200);
    if (!Number.isInteger(limit) || limit < 1) {
      response.writeHead(400);
      response.end(JSON.stringify({ error: 'invalid_input' }));
      return true;
    }
    const seq = url.searchParams.get('beforeSeq'),
      anchor = url.searchParams.get('beforeMessageId'),
      nativeCursor = url.searchParams.get('nativeCursor'),
      source = url.searchParams.get('source'),
      paged = url.searchParams.get('paged'),
      events = url.searchParams.get('events');
    if (
      (seq !== null &&
        (!Number.isSafeInteger(Number(seq)) ||
          Number(seq) < 1 ||
          anchor !== null ||
          nativeCursor !== null)) ||
      (anchor !== null && (!anchor || anchor.length > 1024)) ||
      (nativeCursor !== null && (paged !== '1' || !nativeCursor || nativeCursor.length > 4096)) ||
      (source !== null &&
        (paged !== '1' ||
          (source !== 'conversation' && source !== 'native') ||
          (source === 'conversation' && nativeCursor !== null) ||
          (source === 'native' && (seq !== null || anchor !== null)))) ||
      (events !== null && events !== '0') ||
      (paged !== null && paged !== '1') ||
      ((seq !== null || anchor !== null || paged !== null) && limit > 200)
    )
      throw new ApplicationError('invalid_request', 'Invalid history cursor');
    const value =
      seq !== null || anchor || paged
        ? await conversations.get(context, id, limit, {
            ...(seq !== null && { beforeSeq: Number(seq) }),
            ...(anchor && { beforeMessageId: anchor }),
            ...(paged && { paged: true }),
            ...(nativeCursor && { nativeCursor }),
            ...((source === 'conversation' || source === 'native') && { source }),
          })
        : await conversations.get(context, id, limit);
    response.writeHead(value ? 200 : 404);
    const result = value && events === '0' ? { ...value, events: [] } : value;
    response.end(JSON.stringify(result ? sanitize(result) : { error: 'not_found' }));
    return true;
  }
  if (parts.length === 5 && parts[3] === 'runs' && request.method === 'GET') {
    const value = await conversations.run(context, id, parts[4]!);
    response.writeHead(value ? 200 : 404);
    response.end(JSON.stringify(value ? sanitize(value) : { error: 'not_found' }));
    return true;
  }
  if (parts.length !== 4 || request.method !== 'POST') return false;
  if (parts[3] === 'messages') {
    const projection = url.searchParams.get('response');
    if (projection !== null && projection !== 'receipt') throw new ChannelError('invalid_input');
    const v = await input();
    const references = MessageReferencesSchema.optional().safeParse(v.references);
    if (!references.success) throw new ChannelError('invalid_input');
    const clientMessageId = text(v.clientMessageId);
    const quote = v.quote !== undefined ? MessageQuoteInputSchema.parse(v.quote) : undefined;
    const eventReference =
      v.eventReference !== undefined
        ? MessageEventReferenceSchema.parse(v.eventReference)
        : undefined;
    let prepared: import('./ports.js').PreparedChatAttachments | undefined;
    if (v.attachmentIds !== undefined) {
      if (
        !Array.isArray(v.attachmentIds) ||
        v.attachmentIds.length === 0 ||
        v.attachmentIds.length > CHAT_ATTACHMENT_MAX_PER_MESSAGE ||
        v.attachmentIds.some((item) => typeof item !== 'string')
      ) {
        throw new ChannelError('invalid_input');
      }
      if (!services.chatAttachments) {
        throw new ApplicationError('unavailable', 'Chat attachments unavailable');
      }
      const attachmentIds = v.attachmentIds as string[];
      const target = await conversations.get(context, id, 1);
      if (!target) {
        throw new ApplicationError('not_found', 'Conversation not found');
      }
      prepared = await services.chatAttachments.prepareForConversation(context, id, attachmentIds);
    }
    const attachmentLines = prepared?.lines ?? [];
    const rawText =
      typeof v.text === 'string'
        ? v.text
        : attachmentLines.length > 0 && v.text === undefined
          ? ''
          : text(v.text);
    const combinedText =
      attachmentLines.length > 0
        ? [rawText.trim(), ...attachmentLines].filter(Boolean).join('\n')
        : text(rawText);
    const rawDisplayText =
      v.displayText === undefined
        ? undefined
        : typeof v.displayText === 'string'
          ? v.displayText
          : text(v.displayText);
    const combinedDisplayText =
      rawDisplayText === undefined
        ? undefined
        : attachmentLines.length > 0
          ? [rawDisplayText.trim(), ...attachmentLines].filter(Boolean).join('\n')
          : text(rawDisplayText);
    const message = {
      conversationId: id,
      clientMessageId,
      text: combinedText,
      ...(prepared ? { bindAttachments: prepared.bind } : {}),
      ...(combinedDisplayText === undefined ? {} : { displayText: combinedDisplayText }),
      ...(v.references === undefined ? {} : { references: references.data! }),
      ...(quote !== undefined ? { quote } : {}),
      ...(eventReference !== undefined ? { eventReference } : {}),
    };
    send(
      projection === 'receipt'
        ? await conversations.append(context, message, 'receipt')
        : await conversations.append(context, message),
    );
    return true;
  }
  if (parts[3] === 'steer') {
    const v = await input();
    send(
      await conversations.steer(context, {
        conversationId: id,
        runId: text(v.runId),
        clientMessageId: text(v.clientMessageId),
        text: text(v.text),
        ...(v.quote !== undefined ? { quote: MessageQuoteInputSchema.parse(v.quote) } : {}),
        ...(v.eventReference !== undefined
          ? { eventReference: MessageEventReferenceSchema.parse(v.eventReference) }
          : {}),
      }),
    );
    return true;
  }
  if (parts[3] === 'interrupt') {
    await conversations.interrupt(context, id);
    send({ status: 'accepted' });
    return true;
  }
  if (parts[3] === 'reconcile') {
    send(await conversations.reconcile(context, id));
    return true;
  }
  if (parts[3] === 'card-response') {
    const v = await input();
    const parsed = cardResponseSchema.safeParse(v);
    if (!parsed.success) throw new ChannelError('invalid_input');
    send(await conversations.submitCard(context, { ...parsed.data, conversationId: id }));
    return true;
  }
  if (parts[3] === 'user-input') {
    const v = await input();
    send(
      await conversations.respondUserInput(context, {
        conversationId: id,
        runId: text(v.runId),
        requestId: text(v.requestId),
        answers: v.answers as import('@hi-harness/contracts').RuntimeUserInputAnswers,
      }),
    );
    return true;
  }
  if (parts[3] === 'approvals') {
    const v = await input();
    if (v.decision !== 'allow' && v.decision !== 'deny' && v.decision !== 'allow-always')
      throw new ChannelError('invalid_input');
    await conversations.respondApproval(
      context,
      id,
      text(v.approvalId),
      v.decision,
      v.runId === undefined ? undefined : text(v.runId),
    );
    send({ status: 'accepted' });
    return true;
  }
  return false;
}

function desktopGoalPatch(
  action: 'state' | 'rules' | 'edit',
  fields: Record<string, JsonValue>,
): Record<string, JsonValue> {
  const only = (...allowed: string[]) => Object.keys(fields).every((key) => allowed.includes(key));
  if (action === 'edit') {
    const { title, description, rules } = fields;
    if (
      !only('title', 'description', 'rules') ||
      typeof title !== 'string' ||
      !title.trim() ||
      typeof description !== 'string' ||
      !description.trim() ||
      !Array.isArray(rules) ||
      rules.some((rule) => typeof rule !== 'string' || !rule.trim())
    )
      throw new ChannelError('invalid_input');
    return { title, description, rules: { set: rules } };
  }
  if (action === 'state') {
    const { state } = fields;
    if (!only('state') || (state !== 'active' && state !== 'paused' && state !== 'cancelled'))
      throw new ChannelError('invalid_input');
    return { state };
  }

  const { append, remove, number, text } = fields;
  if (only('append', 'text') && append === true && typeof text === 'string' && text.trim())
    return { rules: { append: [text.trim()] } };
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1)
    throw new ChannelError('invalid_input');
  if (only('number', 'remove') && remove === true) return { rules: { remove: [number] } };
  if (only('number', 'text') && typeof text === 'string' && text.trim())
    return { rules: { replace: [{ number, text: text.trim() }] } };
  throw new ChannelError('invalid_input');
}

// Older gateway embedders can still provide the original tool-only ports during migration.
function legacyDesktopGoals(
  services: GatewayServices,
  context: RequestContext,
): import('./ports.js').DesktopGoals | undefined {
  const tools = services.tools;
  if (!tools) return undefined;
  const invoke = (
    name: string,
    input: JsonValue,
    owner?: import('@hi-harness/contracts').TaskOwner,
  ) =>
    tools.invoke(context, {
      name,
      input,
      runId: context.requestId,
      callId: context.requestId,
      ...(owner ? { taskOwner: owner } : {}),
    });
  return {
    createGoal: (v) => invoke('goals_create', v),
    getGoal: (v) => invoke('goals_get', v),
    listGoals: (v) => invoke('goals_list', v),
    listProgress: (v) => invoke('goals_list_progress', v),
    getTask: (v) => invoke('tasks_get', v),
    listTasks: (v, owner) => invoke('tasks_list', v, owner ?? undefined),
    updateGoal(input) {
      const editor =
        services.goalEdits ??
        ((input['patch'] as Record<string, JsonValue>)['state'] ? tools : undefined);
      if (!editor) throw new ChannelError('unavailable');
      return editor.invoke(context, {
        name: 'goals_edit',
        input,
        runId: context.requestId,
        callId: context.requestId,
      });
    },
    editTask(action, owner, fields) {
      const name = { create: 'tasks_create', update: 'tasks_edit', delete: 'tasks_delete' }[action];
      if ('goalId' in owner) {
        if (!services.goalEdits) throw new ChannelError('unavailable');
        return services.goalEdits.invoke(context, {
          name,
          input: { ...fields, goalId: owner.goalId },
          callId: context.requestId,
          runId: context.requestId,
          userTaskAction: true,
        });
      }
      return tools.invoke(context, {
        name,
        input: fields,
        taskOwner: owner,
        userTaskAction: true,
        callId: context.requestId,
        runId: context.requestId,
      });
    },
  };
}
