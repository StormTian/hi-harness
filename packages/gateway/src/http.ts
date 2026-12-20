import {
  pluginCommandSchemas,
  ReplyStyleChangeSchema,
  OutputSettingsUpdateSchema,
  OutputPresenceSchema,
  OutputReceiptSchema,
  type OutputSettings,
} from '@hi-harness/contracts';
import { randomUUID } from 'node:crypto';
import { dispatchPluginCommand } from './plugin-commands.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  All,
  Catch,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Inject,
  Injectable,
  Param,
  Post,
  Req,
  Res,
  UseGuards,
  type ArgumentsHost,
  type CanActivate,
  type ExceptionFilter,
  type ExecutionContext,
  type CallHandler,
  type NestInterceptor,
} from '@nestjs/common';
import { finalize } from 'rxjs';
import { isPrivateTempDirectoryError } from '@hi-harness/fs';
import { createLogger } from '@hi-harness/observability';
import { projectAttention } from '@hi-harness/notifications';
import {
  ApplicationError,
  petAssetMime,
  petReleaseReferenceSchema,
  themeZipMaxBytes,
  petZipMaxBytes,
  MessageReferencesSchema,
  assertDataScope,
  type DeviceLoginResult,
  type DevicePlatform,
  type DirectAccessSettingsUpdate,
  type DirectAccessStatusView,
  type HubAccessSettingsUpdate,
  type ErrorCode,
  type JsonValue,
  type RequestContext,
  type AccountLoginResult,
  type SaveConversationArtifactsInput,
} from '@hi-harness/contracts';
import type { GatewayDependencies } from './api.js';
import {
  GATEWAY,
  requestContext,
  type GatewayContext,
  type GatewayRequest,
} from './nest-context.js';
import { redactDevicePayload } from './device-redaction.js';
import { projectDeviceMessage } from './runtime-routes.js';

const log = createLogger('gateway', { prefix: 'http' });
/** Finish/close listeners include denied, OPTIONS and unmatched requests; exactly one RT log. */
export function observeHttp(
  request: GatewayRequest,
  response: ServerResponse,
  onHttpError?: GatewayDependencies['onHttpError'],
): void {
  const start = performance.now();
  let recorded = false;
  const record = (aborted: boolean) => {
    if (recorded) return;
    recorded = true;
    const status = aborted ? 499 : response.statusCode;
    const scope = request.context?.scope;
    const route =
      request.routeTemplate ??
      (typeof request.route?.path === 'string' ? request.route.path : 'unmatched');
    const connection = request.runtimeConnection;
    log.write({
      level: status >= 500 ? 'error' : status >= 400 || connection?.failureCode ? 'warn' : 'info',
      event: 'http.request',
      fields: {
        requestId: request.requestId,
        traceId: request.context?.traceId ?? request.requestId,
        method: request.method,
        route,
        status,
        aborted,
        ...(request.httpErrorCode ? { errorCode: request.httpErrorCode } : {}),
        ...(connection
          ? {
              connectionTrigger: connection.trigger,
              connectionOutcome: connection.outcome,
              ...(connection.failureCode ? { connectionFailure: connection.failureCode } : {}),
            }
          : {}),
        rtMs: Math.round((performance.now() - start) * 100) / 100,
        ...(scope
          ? { tenantId: scope.tenantId, accountId: scope.accountId, agentId: scope.agentId }
          : {}),
      },
    });
    if (!aborted && status >= 500 && request.context && onHttpError) {
      try {
        onHttpError(request.context, {
          method: request.method ?? '',
          route,
          status,
          error: request.httpError ?? new Error(`HTTP ${status}`),
        });
      } catch {
        // 上报回调不能影响响应完成或进程稳定性。
      }
    }
  };
  response.once('finish', () => record(false));
  response.once('close', () => record(!response.writableFinished));
}

export const statusCodes: Record<ErrorCode, number> = {
  invalid_request: 400,
  unauthenticated: 401,
  pairing_invalid: 401,
  plugin_upgrade_required: 403,
  forbidden: 403,
  not_found: 404,
  background_target_mismatch: 404,
  conflict: 409,
  local_data_conflict: 409,
  model_switch_busy: 409,
  codex_thread_busy: 409,
  sidechat_running: 409,
  sidechat_history_mismatch: 409,
  sidechat_model_required: 409,
  cursor_expired: 409,
  harness_cli_missing: 503,
  harness_startup_failed: 503,
  unavailable: 503,
  unknown_outcome: 503,
  too_large: 413,
  rate_limited: 429,
  not_implemented: 501,
  internal: 500,
};
export function respond(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(JSON.stringify(value));
}
export function publicError(error: unknown, requestId: string) {
  if (error instanceof ApplicationError) {
    return {
      code: error.code,
      message: error.message,
      requestId,
      retryable: error.code === 'unavailable',
    };
  }
  if (isPrivateTempDirectoryError(error)) {
    return {
      code: 'unavailable',
      message: error.code,
      requestId,
      retryable: true,
    };
  }
  return {
    code: 'internal_error',
    message: 'Internal server error',
    requestId,
    retryable: false,
  };
}
export async function authenticated(
  deps: GatewayDependencies,
  token: string,
  requestId: string = randomUUID(),
  agentId?: string,
): Promise<RequestContext> {
  if (agentId !== undefined && !/^[A-Za-z0-9_.:-]{1,160}$/.test(agentId))
    throw new ApplicationError('invalid_request', 'Invalid agentId');
  const context = await deps.authenticate(token, agentId);
  assertDataScope(context.scope);
  if (
    typeof context.principalId !== 'string' ||
    !/^[A-Za-z0-9_.:-]{1,160}$/.test(context.principalId)
  )
    throw new ApplicationError('unauthenticated', 'Valid principal required');
  if (agentId !== undefined && context.scope.agentId !== agentId)
    throw new ApplicationError('forbidden', 'Requested Agent was not authorized');
  return requestContext(context, requestId);
}
async function body(
  request: IncomingMessage,
  maxBytes = 128 * 1024,
): Promise<Record<string, JsonValue>> {
  if (!request.headers['content-type']?.startsWith('application/json'))
    throw new ApplicationError('invalid_request', 'Expected application/json');
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    const bytes = Buffer.from(chunk as Uint8Array);
    length += bytes.length;
    if (length > maxBytes) throw new ApplicationError('too_large', 'Request body exceeds limit');
    chunks.push(bytes);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, JsonValue>;
  } catch {
    throw new ApplicationError('invalid_request', 'Invalid JSON object');
  }
}
async function assetZip(request: IncomingMessage, limit = petZipMaxBytes): Promise<Buffer> {
  if (request.headers['content-type'] !== 'application/zip')
    throw new ApplicationError('invalid_request', 'Expected application/zip');
  if (Number(request.headers['content-length']) > limit)
    throw new ApplicationError('too_large', 'Package ZIP exceeds limit');
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const bytes = chunk as Buffer;
    length += bytes.length;
    if (length > limit) throw new ApplicationError('too_large', 'Package ZIP exceeds limit');
    chunks.push(bytes);
  }
  return Buffer.concat(chunks, length);
}

function string(value: Record<string, JsonValue>, name: string) {
  if (typeof value[name] !== 'string')
    throw new ApplicationError('invalid_request', 'Missing string field: ' + name);
  return value[name];
}

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(@Inject(GATEWAY) private readonly gateway: GatewayContext) {}
  async canActivate(execution: ExecutionContext) {
    const request = execution.switchToHttp().getRequest<GatewayRequest>();
    const deps = this.gateway.dependencies;
    if (this.gateway.draining) throw new ApplicationError('unavailable', 'Gateway is draining');
    if (!deps) throw new ApplicationError('not_found', 'Route not found');
    const authorization = request.headers.authorization;
    if (!authorization?.startsWith('Bearer '))
      throw new ApplicationError('unauthenticated', 'Bearer token required');
    const selected = request.headers['x-agent-id'];
    if (selected !== undefined && typeof selected !== 'string')
      throw new ApplicationError('invalid_request', 'Expected one X-Agent-Id header');
    const task = authenticated(deps, authorization.slice(7), request.requestId, selected).then(
      (context) => {
        request.context = context;
      },
    );
    this.gateway.active.add(task);
    try {
      await task;
    } finally {
      this.gateway.active.delete(task);
    }
    return true;
  }
}
@Catch()
export class ApiErrorFilter implements ExceptionFilter {
  constructor(private readonly gateway: GatewayContext) {}
  catch(error: unknown, host: ArgumentsHost) {
    const request = host.switchToHttp().getRequest<GatewayRequest>();
    request.httpError = error;
    const response = host.switchToHttp().getResponse<ServerResponse>();
    if (response.headersSent) {
      response.end();
      return;
    }
    if (error instanceof HttpException) {
      const status = error.getStatus();
      respond(response, status, {
        error: {
          code: status === 404 ? 'not_found' : 'invalid_request',
          message: error.message,
          requestId: request.requestId,
          retryable: false,
        },
      });
    } else {
      respond(
        response,
        error instanceof ApplicationError
          ? statusCodes[error.code]
          : isPrivateTempDirectoryError(error)
            ? statusCodes.unavailable
            : 500,
        {
          error: publicError(error, request.requestId),
        },
      );
      if (!(error instanceof ApplicationError)) {
        log.error('http.unhandled_error', {
          requestId: request.requestId,
          errorType: error instanceof Error ? error.name : 'Unknown',
        });
        this.gateway.dependencies?.onError?.(error);
      }
    }
  }
}
export class DrainInterceptor implements NestInterceptor {
  constructor(private readonly gateway: GatewayContext) {}
  intercept(_context: ExecutionContext, next: CallHandler) {
    let release!: () => void;
    const task = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.gateway.active.add(task);
    return next.handle().pipe(
      finalize(() => {
        release();
        this.gateway.active.delete(task);
      }),
    );
  }
}
@Controller('v1/e2ee')
export class EncryptedDirectController {
  constructor(@Inject(GATEWAY) private readonly gateway: GatewayContext) {}
  @Post('rpc')
  async rpc(@Req() request: GatewayRequest, @Res() response: ServerResponse) {
    // A 20 MiB attachment is base64-encoded twice inside the encrypted envelope.
    const frame = await body(request, 40 * 1024 * 1024);
    const result = await this.gateway.dependencies!.encryptedDirect!.rpc(
      frame,
      request.socket.remoteAddress ?? '',
    );
    respond(response, result.status, result.body);
  }
}
@Controller('healthz')
export class HealthController {
  constructor(@Inject(GATEWAY) private readonly gateway: GatewayContext) {}
  @Get() health() {
    return this.gateway.health;
  }
  @All() unsupported(@Res() response: ServerResponse) {
    response.setHeader('Allow', 'GET');
    respond(response, 405, { error: 'method_not_allowed' });
  }
}
@Controller('v1')
@UseGuards(AuthGuard)
export class ConversationController {
  constructor(@Inject(GATEWAY) private readonly gateway: GatewayContext) {}
  private get deps() {
    return this.gateway.dependencies!;
  }
  @Post('client/device-profile')
  @HttpCode(200)
  async deviceProfile(@Req() request: GatewayRequest) {
    if (!this.deps.updateDeviceProfile) throw new ApplicationError('not_found', 'Route not found');
    const profile = await body(request, 4096);
    if (
      typeof profile['deviceName'] !== 'string' ||
      (profile['deviceModel'] !== undefined && typeof profile['deviceModel'] !== 'string')
    )
      throw new ApplicationError('invalid_request', 'Invalid device profile');
    return this.deps.updateDeviceProfile(request.headers.authorization!.slice(7), {
      deviceName: profile['deviceName'],
      ...(profile['deviceModel'] !== undefined ? { deviceModel: profile['deviceModel'] } : {}),
    });
  }
  @Get('status') status(@Req() request: GatewayRequest) {
    return { ...this.deps.status, scope: request.context.scope };
  }
  @Get('me') me(@Req() request: GatewayRequest) {
    const { tenantId, accountId } = request.context.scope;
    return { tenantId, accountId, principalId: request.context.principalId };
  }
  @Get('me/workspace') async workspace(@Req() request: GatewayRequest) {
    if (!this.deps.agents)
      throw new ApplicationError('not_implemented', 'Agent directory is not configured');
    const definition = await this.deps.agents.getDefinition(request.context);
    return { workspace: definition.workspace };
  }
  @Get('agents') async agents(@Req() request: GatewayRequest) {
    if (!this.deps.agents)
      throw new ApplicationError('not_implemented', 'Agent directory is not configured');
    return { items: await this.deps.agents.list(request.context) };
  }
  @Post('agents') async createAgent(@Req() request: GatewayRequest) {
    if (!this.deps.agents)
      throw new ApplicationError('not_implemented', 'Agent directory is not configured');
    const input = await body(request);
    const agent = await this.deps.agents.create(request.context, {
      clientAgentId: string(input, 'clientAgentId'),
      name: string(input, 'name'),
    });
    const context = await this.deps.agents.resolve(request.context, agent.agentId);
    await this.deps.conversations.main(context);
    return agent;
  }
  @Get('me/reply-style')
  async replyStyle(@Req() request: GatewayRequest) {
    if (!this.deps.agents)
      throw new ApplicationError('not_implemented', 'Agent directory is not configured');
    return this.deps.agents.readReplyStyle(request.context);
  }
  @Post('me/reply-style')
  @HttpCode(200)
  async changeReplyStyle(@Req() request: GatewayRequest) {
    if (!this.deps.agents)
      throw new ApplicationError('not_implemented', 'Agent directory is not configured');
    const result = ReplyStyleChangeSchema.safeParse(await body(request));
    if (!result.success)
      throw new ApplicationError('invalid_request', 'Invalid reply style setting');
    return this.deps.agents.changeReplyStyle(request.context, result.data);
  }
  private async redactIfDevice<T>(request: GatewayRequest, value: T): Promise<T> {
    if (!request.deviceSession) return value;
    const def = this.deps.agents
      ? await this.deps.agents.getDefinition(request.context).catch(() => undefined)
      : undefined;
    return redactDevicePayload(value, {
      ...(def?.workspace ? { workspaceRoots: [def.workspace] } : {}),
      transformMessage: projectDeviceMessage,
    });
  }
  @Get('conversations/main') async main(@Req() request: GatewayRequest) {
    return this.redactIfDevice(request, await this.deps.conversations.main(request.context));
  }
  @Post('agents/:agentId/name')
  @HttpCode(200)
  async renameAgent(@Req() request: GatewayRequest, @Param('agentId') agentId: string) {
    if (!this.deps.agents)
      throw new ApplicationError('not_implemented', 'Agent directory is not configured');
    const input = await body(request);
    return this.deps.agents.rename(request.context, agentId, string(input, 'name'));
  }
  @Get('conversations') async list(@Req() request: GatewayRequest) {
    return { items: await this.deps.conversations.list(request.context) };
  }
  @Post('conversations') async create(@Req() request: GatewayRequest) {
    const input = await body(request);
    return this.deps.conversations.create(request.context, {
      clientConversationId: string(input, 'clientConversationId'),
      title: string(input, 'title'),
    });
  }
  @Get('conversations/:id') async get(@Req() request: GatewayRequest, @Param('id') id: string) {
    return this.redactIfDevice(request, await this.deps.conversations.get(request.context, id));
  }
  @Post('conversations/:id/artifacts')
  @HttpCode(200)
  async saveArtifacts(@Req() request: GatewayRequest, @Param('id') id: string) {
    // Conversations validates the complete untrusted payload before opening its transaction.
    return this.redactIfDevice(
      request,
      await this.deps.conversations.saveArtifacts(
        request.context,
        id,
        (await body(request)) as unknown as SaveConversationArtifactsInput,
      ),
    );
  }
  @Get('conversations/:id/artifacts')
  async listArtifacts(@Req() request: GatewayRequest, @Param('id') id: string) {
    return this.redactIfDevice(
      request,
      await this.deps.conversations.listArtifacts(request.context, id),
    );
  }
  @Get('conversations/:id/artifacts/:artifactId/preview')
  async previewArtifact(
    @Req() request: GatewayRequest,
    @Param('id') id: string,
    @Param('artifactId') artifactId: string,
  ) {
    return this.redactIfDevice(
      request,
      await this.deps.conversations.previewArtifact(request.context, id, artifactId),
    );
  }
  @Get('conversations/:id/messages') async history(
    @Req() request: GatewayRequest,
    @Param('id') id: string,
  ) {
    const query = new URL(request.url!, 'http://localhost').searchParams;
    return this.redactIfDevice(
      request,
      await this.deps.conversations.history(request.context, id, {
        afterSeq: Number(query.get('afterSeq') ?? '0'),
        limit: Number(query.get('limit') ?? '100'),
      }),
    );
  }
  @Post('conversations/:id/messages')
  @HttpCode(202)
  async send(@Req() request: GatewayRequest, @Param('id') id: string) {
    const input = await body(request);
    const references = MessageReferencesSchema.optional().safeParse(input.references);
    if (!references.success)
      throw new ApplicationError('invalid_request', 'Invalid message references');
    const receipt = await this.deps.conversations.send(request.context, {
      conversationId: id,
      clientMessageId: string(input, 'clientMessageId'),
      text: string(input, 'text'),
      ...(input.displayText === undefined ? {} : { displayText: string(input, 'displayText') }),
      ...(input.references === undefined ? {} : { references: references.data! }),
    });
    if (!receipt.duplicate) this.deps.outputs?.observeUserMessage(request.context, id);
    return receipt;
  }
  @Post('conversations/:id/turns/:turnId/cancel')
  @HttpCode(202)
  cancel(@Req() request: GatewayRequest, @Param('id') id: string, @Param('turnId') turnId: string) {
    return this.deps.conversations.cancelTurn(request.context, id, turnId);
  }
  @Post('conversations/:id/turns/:turnId/reconcile')
  @HttpCode(202)
  reconcile(
    @Req() request: GatewayRequest,
    @Param('id') id: string,
    @Param('turnId') turnId: string,
  ) {
    return this.deps.conversations.reconcileTurn(request.context, id, turnId);
  }
  @Get('runs/:id') async run(@Req() request: GatewayRequest, @Param('id') id: string) {
    return this.redactIfDevice(request, await this.deps.conversations.getRun(request.context, id));
  }
  @Post('runs/:id/cancel')
  @HttpCode(202)
  async cancelRun(@Req() request: GatewayRequest, @Param('id') id: string) {
    const view = await this.deps.conversations.getRun(request.context, id);
    return this.deps.conversations.cancelTurn(request.context, view.conversationId, view.turnId);
  }
  @Get('notifications') async notifications(@Req() request: GatewayRequest) {
    const snapshot = this.deps.readAttention
      ? await this.deps.readAttention(request.context)
      : projectAttention(await this.deps.conversations.snapshot(request.context));
    const attention = this.deps.outputs
      ? await this.deps.outputs.attention(request.context, snapshot)
      : snapshot;
    return this.deps.attentionReads
      ? this.deps.attentionReads.annotate(request.context, attention)
      : attention;
  }
  @Post('notifications/read')
  @HttpCode(200)
  async markNotificationsRead(@Req() request: GatewayRequest) {
    if (!this.deps.attentionReads)
      throw new ApplicationError('unavailable', 'Notification read receipts unavailable');
    const input = await body(request);
    const conversationId = string(input, 'conversationId');
    const rawIds = input['messageIds'];
    if (
      conversationId.length > 160 ||
      !Array.isArray(rawIds) ||
      rawIds.length === 0 ||
      rawIds.length > 100 ||
      rawIds.some((item) => typeof item !== 'string' || !item.trim() || item.length > 160)
    )
      throw new ApplicationError('invalid_request', 'Invalid notification read receipt');
    const messageIds = [...new Set((rawIds as string[]).map((item) => item.trim()))];
    await this.deps.attentionReads.mark(request.context, conversationId, messageIds);
    return { ok: true };
  }
  private outputs() {
    if (!this.deps.outputs) throw new ApplicationError('unavailable', 'Output service unavailable');
    return this.deps.outputs;
  }
  @Get('outputs/channels') outputChannels(@Req() request: GatewayRequest) {
    return this.outputs().channels(request.context);
  }
  @Get('outputs/review-models') outputReviewModels(@Req() request: GatewayRequest) {
    return this.outputs().reviewModels(request.context);
  }
  @Get('outputs/settings') outputSettings(@Req() request: GatewayRequest) {
    return this.outputs().settings(request.context);
  }
  @Post('outputs/settings') async updateOutputSettings(@Req() request: GatewayRequest) {
    const input = OutputSettingsUpdateSchema.safeParse(await body(request));
    if (!input.success) throw new ApplicationError('invalid_request', 'Invalid output settings');
    return this.outputs().settings(request.context, input.data as Partial<OutputSettings>);
  }
  @Post('outputs/presence')
  @HttpCode(200)
  async outputPresence(@Req() request: GatewayRequest) {
    const sample = OutputPresenceSchema.safeParse(await body(request));
    if (!sample.success) throw new ApplicationError('invalid_request', 'Invalid output presence');
    this.outputs().observePresence(request.context, sample.data);
    return {};
  }
  @Get('outputs/:id') outputResult(@Req() request: GatewayRequest, @Param('id') id: string) {
    return this.outputs().get(request.context, id);
  }
  @Post('outputs/:id/claim') async claimOutput(
    @Req() request: GatewayRequest,
    @Param('id') id: string,
  ) {
    return this.outputs().claim(request.context, id, string(await body(request), 'channelId'));
  }
  @Post('outputs/:id/receipt') async outputReceipt(
    @Req() request: GatewayRequest,
    @Param('id') id: string,
  ) {
    const input = OutputReceiptSchema.safeParse(await body(request));
    if (!input.success) throw new ApplicationError('invalid_request', 'Invalid output receipt');
    return this.outputs().receipt(request.context, id, input.data.deliveryId, input.data.state);
  }
  @Get('sync/snapshot') async snapshot(@Req() request: GatewayRequest) {
    return this.redactIfDevice(request, await this.deps.conversations.snapshot(request.context));
  }
  @Get('sync/changes') async changes(@Req() request: GatewayRequest) {
    return this.redactIfDevice(
      request,
      await this.deps.conversations.changes(
        request.context,
        new URL(request.url!, 'http://localhost').searchParams.get('cursor') ?? '',
      ),
    );
  }
  @Post('debug/external-message') async external(@Req() request: GatewayRequest) {
    if (!this.deps.debug) throw new ApplicationError('not_found', 'Route not found');
    const input = await body(request);
    return this.deps.conversations.appendExternalMessage(request.context, {
      conversationId: string(input, 'conversationId'),
      messageKey: string(input, 'messageKey'),
      text: string(input, 'text'),
      sourceRef: 'debug:notification',
    });
  }
}

@Controller('v1/auth')
export class AccountController {
  constructor(@Inject(GATEWAY) private readonly gateway: GatewayContext) {}
  private get deps() {
    if (this.gateway.draining) throw new ApplicationError('unavailable', 'Gateway is draining');
    const deps = this.gateway.dependencies;
    if (!deps?.accounts || !deps.agents)
      throw new ApplicationError(
        'not_implemented',
        'Local account authentication is not configured',
      );
    return { ...deps, accounts: deps.accounts, agents: deps.agents };
  }
  private async signIn(
    request: GatewayRequest,
    action: 'register' | 'login',
  ): Promise<AccountLoginResult> {
    const deps = this.deps;
    const input = await body(request);
    // Validate onboarding fields before creating an account. They never select an owner.
    const displayName =
      action === 'register' && input['displayName'] !== undefined
        ? string(input, 'displayName').trim()
        : undefined;
    const agentName =
      action === 'register' && input['agentName'] !== undefined
        ? string(input, 'agentName').trim()
        : undefined;
    for (const [name, value, max] of [
      ['displayName', displayName, 80],
      ['agentName', agentName, 120],
    ] as const) {
      if (
        value !== undefined &&
        (!value || value.length > max || /[\u0000-\u001f\u007f]/.test(value))
      )
        throw new ApplicationError('invalid_request', 'Invalid ' + name);
    }
    let guest;
    if (input['transferGuest'] !== undefined) {
      guest = await this.localGuest(request);
      if (!guest || guest.accountId !== input['transferGuest'])
        throw new ApplicationError('local_data_conflict', 'The local guest space has changed');
    }
    const result = await deps.accounts[action](
      {
        username: string(input, 'username'),
        password: string(input, 'password'),
      },
      guest,
    );
    if (action === 'register') {
      const owner = await deps.accounts.authenticate(result.token);
      if (displayName !== undefined) {
        await deps.accounts.setDisplayName(owner, displayName);
        result.account = (await deps.accounts.account(owner))!;
      }
      // Set the first PA name before authentication resumes its welcome/schedules.
      if (agentName !== undefined) await deps.agents.rename(owner, 'default', agentName);
    }
    return this.finishSignIn(request, result);
  }
  private async finishSignIn(request: GatewayRequest, result: Omit<AccountLoginResult, 'agent'>) {
    const deps = this.deps;
    const context = await authenticated(deps, result.token, request.requestId);
    request.context = context;
    await deps.conversations.main(context);
    const agent = await deps.agents.ensureDefault(context);
    deps.onAccountSession?.(context);
    return { ...result, agent };
  }
  private async localGuest(request: GatewayRequest) {
    const header = request.headers.authorization;
    if (!this.gateway.allowRegistration || !header?.startsWith('Bearer ')) return;
    return this.deps.localGuestForToken?.(header.slice(7));
  }
  @Get('providers') async providers(@Req() request: GatewayRequest) {
    if (this.gateway.surface === 'direct_access')
      throw new ApplicationError('not_found', 'Route not found');
    const guest = await this.localGuest(request);
    return {
      items: this.deps.externalLogin?.providers ?? [],
      ...(guest && { transferGuest: guest.accountId }),
    };
  }
  @Post('external/start') @HttpCode(200) async startExternal(@Req() request: GatewayRequest) {
    if (this.gateway.surface === 'direct_access')
      throw new ApplicationError('not_found', 'Route not found');
    const provider = this.deps.externalLogin;
    if (!provider)
      throw new ApplicationError('not_implemented', 'External login is not configured');
    return provider.begin(string(await body(request), 'providerId'));
  }
  @Post('external/complete') @HttpCode(200) async completeExternal(@Req() request: GatewayRequest) {
    if (this.gateway.surface === 'direct_access')
      throw new ApplicationError('not_found', 'Route not found');
    const provider = this.deps.externalLogin;
    if (!provider)
      throw new ApplicationError('not_implemented', 'External login is not configured');
    const input = await body(request);
    const result = await provider.complete(string(input, 'flowId'), string(input, 'secret'));
    if (result.status === 'pending') return result;
    return { status: 'ready', ...(await this.finishSignIn(request, result.login)) };
  }
  @Post('register') @HttpCode(200) register(@Req() request: GatewayRequest) {
    if (!this.gateway.allowRegistration) throw new ApplicationError('not_found', 'Route not found');
    return this.signIn(request, 'register');
  }
  @Post('login') @HttpCode(200) login(@Req() request: GatewayRequest) {
    if (this.gateway.surface === 'direct_access')
      throw new ApplicationError('not_found', 'Route not found');
    return this.signIn(request, 'login');
  }
  @Get('session') @UseGuards(AuthGuard) async session(@Req() request: GatewayRequest) {
    const deps = this.deps;
    const account = await deps.accounts.account(request.context);
    if (!account) throw new ApplicationError('unauthenticated', 'Account is unavailable');
    const bearer = request.headers.authorization?.startsWith('Bearer ')
      ? request.headers.authorization.slice(7)
      : '';
    if (
      account.providerId &&
      new URL(request.url!, 'http://localhost').searchParams.get('verifyProvider') === '1'
    ) {
      const verified = await deps.verifyAccountSession?.(request.context, account.providerId);
      if (verified === false) {
        // The guard already authenticated this bearer. Retire only that hi harness session.
        await deps.accounts.logout(bearer);
        throw new ApplicationError(
          'unauthenticated',
          'External account authorization is no longer valid',
        );
      }
    }
    const agent = (await deps.agents.list(request.context)).find(
      (item) => item.agentId === request.context.scope.agentId,
    )!;
    const device = bearer && deps.sessionDevice ? await deps.sessionDevice(bearer) : null;
    deps.onAccountSession?.(request.context);
    return {
      account,
      agent,
      ...(device ? { device } : {}),
      ...(device && deps.directAccess ? { runtimeId: deps.directAccess.runtimeId } : {}),
      ...(device && deps.encryptedRoutes ? { encryptedRoutes: await deps.encryptedRoutes() } : {}),
    };
  }
  @Post('session/reopen')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  async reopen(@Req() request: GatewayRequest) {
    const deps = this.deps;
    if (deps.onAccountReopen) {
      const account = await deps.accounts.account(request.context);
      if (account?.providerId) await deps.onAccountReopen(request.context, account.providerId);
    }
    return {};
  }
  @Post('logout') @HttpCode(200) async logout(@Req() request: GatewayRequest) {
    const token = request.headers.authorization;
    if (!token?.startsWith('Bearer '))
      throw new ApplicationError('unauthenticated', 'Bearer token required');
    await this.deps.accounts.logout(token.slice(7));
    return { ok: true };
  }
  @Post('profile')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  async profile(@Req() request: GatewayRequest) {
    const input = await body(request);
    if ('displayName' in input && 'avatarDataUrl' in input)
      throw new ApplicationError('invalid_request', 'Update one profile field at a time');
    if ('avatarDataUrl' in input)
      await this.deps.accounts.setAvatar(request.context, string(input, 'avatarDataUrl'));
    else await this.deps.accounts.setDisplayName(request.context, string(input, 'displayName'));
    return this.session(request);
  }
  @Post('password')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  async password(@Req() request: GatewayRequest): Promise<AccountLoginResult> {
    const input = await body(request);
    const bearer = request.headers.authorization?.startsWith('Bearer ')
      ? request.headers.authorization.slice(7)
      : '';
    const device = bearer && this.deps.sessionDevice ? await this.deps.sessionDevice(bearer) : null;
    const result = await this.deps.accounts.changePassword(
      request.context,
      {
        currentPassword: string(input, 'currentPassword'),
        newPassword: string(input, 'newPassword'),
      },
      device?.deviceId ?? null,
    );
    const agent = (await this.deps.agents.list(request.context)).find(
      (item) => item.agentId === request.context.scope.agentId,
    )!;
    return { ...result, agent, ...(device ? { device } : {}) };
  }
}

async function optionalBody(request: IncomingMessage, maxBytes = 128 * 1024) {
  const hasContent =
    Number(request.headers['content-length'] ?? 0) > 0 ||
    request.headers['transfer-encoding'] !== undefined;
  if (!hasContent) return {};
  return body(request, maxBytes);
}

@Controller('v1/devices')
export class DeviceOnboardingController {
  constructor(@Inject(GATEWAY) private readonly gateway: GatewayContext) {}
  private get deps() {
    if (this.gateway.draining) throw new ApplicationError('unavailable', 'Gateway is draining');
    const deps = this.gateway.dependencies;
    if (!deps?.accounts || !deps.agents)
      throw new ApplicationError('not_implemented', 'Device authentication is not configured');
    return { ...deps, accounts: deps.accounts, agents: deps.agents };
  }
  private parseDevice(input: Record<string, JsonValue>) {
    const deviceId = input['deviceId'] !== undefined ? string(input, 'deviceId') : undefined;
    return {
      ...(deviceId ? { deviceId } : {}),
      platform: string(input, 'platform') as DevicePlatform,
      deviceName: string(input, 'deviceName'),
    };
  }
  private async finishDeviceSignIn(
    request: GatewayRequest,
    result: {
      account: import('@hi-harness/contracts').AccountView;
      device: import('@hi-harness/contracts').DeviceGrantView;
      token: string;
      expiresAt: string;
    },
  ): Promise<DeviceLoginResult> {
    const deps = this.deps;
    const context = await authenticated(deps, result.token, request.requestId);
    request.context = context;
    await deps.conversations.main(context);
    const agent = await deps.agents.ensureDefault(context);
    deps.onAccountSession?.(context);
    return {
      ...result,
      agent,
      runtimeId: deps.directAccess?.runtimeId ?? '',
    };
  }
  @Post('pair')
  @HttpCode(200)
  async pair(@Req() request: GatewayRequest): Promise<DeviceLoginResult> {
    const input = await body(request, 16 * 1024);
    const clientKey = request.socket?.remoteAddress;
    const result = await this.deps.accounts.exchangePairing({
      pairingCode: string(input, 'pairingCode'),
      device: this.parseDevice(input),
      ...(clientKey ? { clientKey } : {}),
    });
    return this.finishDeviceSignIn(request, result);
  }
  @Post('login')
  @HttpCode(200)
  async login(@Req() request: GatewayRequest): Promise<DeviceLoginResult> {
    const input = await body(request, 16 * 1024);
    const result = await this.deps.accounts.loginDevice({
      credentials: {
        username: string(input, 'username'),
        password: string(input, 'password'),
      },
      device: this.parseDevice(input),
    });
    return this.finishDeviceSignIn(request, result);
  }
}

function assertLoopbackSurface(gateway: GatewayContext, request: GatewayRequest) {
  if (gateway.draining) throw new ApplicationError('unavailable', 'Gateway is draining');
  if (gateway.surface === 'direct_access' || !gateway.isLocalRequest(request)) {
    throw new ApplicationError('not_found', 'Route not found');
  }
  const deps = gateway.dependencies;
  if (!deps) throw new ApplicationError('not_found', 'Route not found');
  return deps;
}
async function assertHostCredential(
  deps: GatewayDependencies,
  request: GatewayRequest,
  allowBearerFallback: boolean,
): Promise<void> {
  const header =
    request.headers['x-hh-host-credential'] ?? request.headers['x-hh-install-credential'];
  let credential = typeof header === 'string' ? header : '';
  if (!credential && allowBearerFallback && request.headers.authorization?.startsWith('Bearer ')) {
    credential = request.headers.authorization.slice(7);
  }
  if (!credential || !(await deps.canManageHost?.(credential))) {
    throw new ApplicationError('forbidden', 'Host management credential required');
  }
}
async function rejectDeviceSession(
  deps: GatewayDependencies,
  request: GatewayRequest,
): Promise<void> {
  const bearer = request.headers.authorization?.startsWith('Bearer ')
    ? request.headers.authorization.slice(7)
    : '';
  if (bearer && deps.sessionDevice && (await deps.sessionDevice(bearer))) {
    throw new ApplicationError('forbidden', 'Device sessions cannot access host management');
  }
}

async function requireRemoteManagement(gateway: GatewayContext, request: GatewayRequest) {
  const deps = assertLoopbackSurface(gateway, request);
  await rejectDeviceSession(deps, request);
  await assertHostCredential(deps, request, false);
  return deps;
}

function withHubStatus(deps: GatewayDependencies, status: DirectAccessStatusView) {
  const hub = deps.encryptedDevices?.hubStatus?.();
  return {
    ...status,
    ...(hub ? { hub } : {}),
    ...(deps.encryptedDevices?.hubEnabled ? { hubEnabled: true } : {}),
  };
}

function settingsObject(value: JsonValue): value is Record<string, JsonValue> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function hubSettings(value: JsonValue): HubAccessSettingsUpdate {
  if (
    !settingsObject(value) ||
    !Object.keys(value).length ||
    Object.keys(value).some((key) => !['enabled', 'relayUrl', 'hostToken'].includes(key)) ||
    (value['enabled'] !== undefined && typeof value['enabled'] !== 'boolean') ||
    (value['relayUrl'] !== undefined &&
      (typeof value['relayUrl'] !== 'string' || value['relayUrl'].length > 2048)) ||
    (value['hostToken'] !== undefined &&
      (typeof value['hostToken'] !== 'string' || !/^[!-~]{1,4096}$/.test(value['hostToken'])))
  )
    throw new ApplicationError('invalid_request', 'Invalid Hub settings');
  return value as HubAccessSettingsUpdate;
}

function directTls(value: JsonValue): NonNullable<DirectAccessSettingsUpdate['tls']> {
  if (settingsObject(value)) {
    const source = value['source'];
    if ((source === 'configured' || source === 'self_signed') && Object.keys(value).length === 1)
      return { source };
    if (
      source === 'imported' &&
      typeof value['certPem'] === 'string' &&
      typeof value['keyPem'] === 'string'
    )
      return { source, certPem: value['certPem'], keyPem: value['keyPem'] };
  }
  throw new ApplicationError('invalid_request', 'Invalid TLS settings');
}

@Controller('v1')
export class DeviceManagementController {
  constructor(@Inject(GATEWAY) private readonly gateway: GatewayContext) {}
  @Get('direct-access/status')
  async directAccessStatus(@Req() request: GatewayRequest): Promise<DirectAccessStatusView> {
    const deps = assertLoopbackSurface(this.gateway, request);
    await rejectDeviceSession(deps, request);
    await assertHostCredential(deps, request, true);
    if (!deps.directAccess)
      throw new ApplicationError('not_implemented', 'Direct access is not configured');
    const status = await deps.directAccess.status();
    return withHubStatus(deps, status);
  }
  @Post('direct-access/settings')
  @HttpCode(200)
  async updateDirectAccessSettings(
    @Req() request: GatewayRequest,
  ): Promise<DirectAccessStatusView> {
    const deps = assertLoopbackSurface(this.gateway, request);
    await rejectDeviceSession(deps, request);
    await assertHostCredential(deps, request, true);
    if (!deps.directAccess)
      throw new ApplicationError('not_implemented', 'Direct access is not configured');
    const input = await body(request);
    const update: DirectAccessSettingsUpdate = {};
    // Legacy Direct CLI commands support a standalone host bearer. New settings also
    // require a signed-in owner and the separate credential from the desktop bridge.
    if (
      input['hub'] !== undefined ||
      input['tls'] !== undefined ||
      input['serviceName'] !== undefined
    ) {
      await assertHostCredential(deps, request, false);
      const auth = request.headers.authorization;
      if (!auth?.startsWith('Bearer ')) throw new ApplicationError('forbidden', 'Account required');
      const owner = await authenticated(deps, auth.slice(7), request.requestId);
      const account = await deps.accounts?.account(owner);
      if (!account || account.kind === 'local' || owner.principalId !== owner.scope.accountId)
        throw new ApplicationError('forbidden', 'Signed-in account owner required');
      if (input['hub'] !== undefined) {
        if (!deps.encryptedDevices?.updateHub)
          throw new ApplicationError('not_implemented', 'Hub management is unavailable');
        if (Object.keys(input).length !== 1)
          throw new ApplicationError('invalid_request', 'Update one connection at a time');
        const settings = hubSettings(input['hub']);
        if (settings.hostToken === auth.slice(7))
          throw new ApplicationError('invalid_request', 'Use a separate Hub credential');
        await deps.encryptedDevices.updateHub(settings);
        return withHubStatus(deps, await deps.directAccess.status());
      }
      if (input['serviceName'] !== undefined) {
        const name = string(input, 'serviceName');
        if (name.length > 64 || /[\x00-\x1f]/.test(name))
          throw new ApplicationError('invalid_request', 'Invalid service name');
        update.serviceName = name.trim();
      }
      if (input['tls'] !== undefined) update.tls = directTls(input['tls']);
    }
    if (input['enabled'] !== undefined) {
      if (typeof input['enabled'] !== 'boolean')
        throw new ApplicationError('invalid_request', 'enabled must be a boolean');
      update.enabled = input['enabled'];
    }
    if (input['port'] !== undefined) {
      if (
        typeof input['port'] !== 'number' ||
        !Number.isInteger(input['port']) ||
        input['port'] < 0 ||
        input['port'] > 65535
      )
        throw new ApplicationError(
          'invalid_request',
          'port must be an integer between 0 and 65535',
        );
      update.port = input['port'];
    }
    if (input['host'] !== undefined) {
      if (typeof input['host'] !== 'string' || !input['host'].trim())
        throw new ApplicationError('invalid_request', 'host must be a non-empty string');
      update.host = input['host'].trim();
    }
    if (input['customEndpoints'] !== undefined) {
      if (
        !Array.isArray(input['customEndpoints']) ||
        input['customEndpoints'].length > 16 ||
        input['customEndpoints'].some((item) => typeof item !== 'string')
      )
        throw new ApplicationError(
          'invalid_request',
          'customEndpoints must be an array of strings',
        );
      update.customEndpoints = input['customEndpoints'] as string[];
    }
    const status = await deps.directAccess.updateSettings(update);
    return withHubStatus(deps, status);
  }
  @Post('devices/:deviceId/rename')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  async renameDevice(@Req() request: GatewayRequest, @Param('deviceId') deviceId: string) {
    const deps = await requireRemoteManagement(this.gateway, request);
    if (!deps.encryptedDevices)
      throw new ApplicationError('unavailable', 'Encrypted access is inactive');
    const input = await body(request, 4096);
    if (typeof input['alias'] !== 'string')
      throw new ApplicationError('invalid_request', 'Invalid alias');
    return {
      device: await deps.encryptedDevices.rename(request.context, deviceId, input['alias']),
    };
  }
  @Post('devices/pairing')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  async createPairing(@Req() request: GatewayRequest) {
    const deps = await requireRemoteManagement(this.gateway, request);
    if (!deps.accounts || !deps.directAccess)
      throw new ApplicationError('not_implemented', 'Device pairing is not configured');
    const input = await optionalBody(request, 4096);
    const endpoint = input['endpoint'] !== undefined ? string(input, 'endpoint') : undefined;
    if (input['transport'] !== undefined) {
      const transport = input['transport'];
      if (
        !deps.encryptedDevices ||
        (transport !== 'direct-e2ee' && transport !== 'hub') ||
        (transport === 'hub' && endpoint !== undefined)
      )
        throw new ApplicationError('invalid_request', 'Unsupported pairing transport');
      return deps.encryptedDevices.invite(request.context, transport, endpoint);
    }
    const issued = await deps.accounts.createPairing(request.context);
    return deps.directAccess.buildPairingTicket(issued, endpoint);
  }
  @Post('devices/pairing/clear')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  async clearPairing(@Req() request: GatewayRequest) {
    const deps = await requireRemoteManagement(this.gateway, request);
    if (!deps.accounts)
      throw new ApplicationError('not_implemented', 'Device pairing is not configured');
    await deps.accounts.clearPairing(request.context);
    return { ok: true };
  }
  @Get('devices')
  @UseGuards(AuthGuard)
  async listDevices(@Req() request: GatewayRequest) {
    const deps = assertLoopbackSurface(this.gateway, request);
    await rejectDeviceSession(deps, request);
    if (!deps.accounts)
      throw new ApplicationError('not_implemented', 'Device management is not configured');
    const grants = await deps.accounts.listDevices(request.context);
    const profiles = await deps.encryptedDevices?.profiles(request.context);
    return { items: grants.map((grant) => ({ ...grant, ...profiles?.get(grant.deviceId) })) };
  }
  @Post('devices/:deviceId/revoke')
  @HttpCode(200)
  @UseGuards(AuthGuard)
  async revokeDevice(@Req() request: GatewayRequest, @Param('deviceId') deviceId: string) {
    const deps = await requireRemoteManagement(this.gateway, request);
    if (!deps.accounts)
      throw new ApplicationError('not_implemented', 'Device management is not configured');
    const revoked = await deps.accounts.revokeDevice(request.context, deviceId);
    return { revoked };
  }
}
abstract class AssetPackageController {
  protected abstract host(): NonNullable<
    NonNullable<GatewayContext['dependencies']>['pets' | 'themes']
  >;
  protected abstract limit: number;
  @Post('archive/import')
  @HttpCode(200)
  async installArchive(@Req() request: GatewayRequest) {
    const expected =
      request.headers['x-hh-asset-expected-digest'] ?? request.headers['x-hh-pet-expected-digest'];
    if (expected !== 'none' && (typeof expected !== 'string' || !/^[a-f0-9]{64}$/.test(expected)))
      throw new ApplicationError('invalid_request', 'Expected content digest required');
    const host = this.host();
    if (!host.importArchive)
      throw new ApplicationError('not_implemented', 'Package import unavailable');
    return host.importArchive(
      request.context,
      await assetZip(request, this.limit),
      expected === 'none' ? null : expected,
    );
  }
  @Post('archive/:id/export')
  async exportArchive(
    @Req() request: GatewayRequest,
    @Param('id') id: string,
    @Res() response: ServerResponse,
  ) {
    const input = await body(request),
      host = this.host();
    if (!host.exportArchive)
      throw new ApplicationError('not_implemented', 'Package export unavailable');
    const bytes = await host.exportArchive(request.context, id, string(input, 'contentDigest'));
    this.sendArchive(response, bytes);
  }
  protected sendArchive(response: ServerResponse, bytes: Uint8Array) {
    response.writeHead(200, {
      'Content-Type': 'application/zip',
      'Content-Length': bytes.byteLength,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(bytes);
  }
  @Post(':id/delete')
  @HttpCode(200)
  async remove(@Req() request: GatewayRequest, @Param('id') id: string) {
    const input = await body(request),
      host = this.host();
    if (!host.remove) throw new ApplicationError('not_implemented', 'Package deletion unavailable');
    await host.remove(request.context, id, string(input, 'contentDigest'));
    return { deleted: true };
  }
}
@Controller('v1/themes')
@UseGuards(AuthGuard)
export class ThemeController extends AssetPackageController {
  protected limit = themeZipMaxBytes;
  @Post('archive/preferences')
  @HttpCode(200)
  async savePreferences(@Req() request: GatewayRequest) {
    await this.host().savePreferences(request.context, await assetZip(request, this.limit));
    return { saved: true };
  }
  @Post('archive/:id/preferences')
  async preferences(
    @Req() request: GatewayRequest,
    @Param('id') id: string,
    @Res() response: ServerResponse,
  ) {
    const input = await body(request);
    this.sendArchive(
      response,
      await this.host().preferences(request.context, id, string(input, 'contentDigest')),
    );
  }
  @Post('apply')
  @HttpCode(200)
  async apply(@Req() request: GatewayRequest) {
    const input = await body(request);
    let failedDigest: string | undefined;
    if (input.failedDigest !== undefined) {
      if (typeof input.failedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(input.failedDigest))
        throw new ApplicationError('invalid_request', 'Invalid failedDigest');
      failedDigest = input.failedDigest;
    }
    await this.host().apply(
      request.context,
      string(input, 'id'),
      string(input, 'contentDigest'),
      failedDigest,
    );
    return { ok: true };
  }
  constructor(@Inject(GATEWAY) private readonly gateway: GatewayContext) {
    super();
  }
  protected host() {
    const host = this.gateway.dependencies!.themes;
    if (!host) throw new ApplicationError('not_implemented', 'Theme catalog unavailable');
    return host;
  }
  @Get() catalog(@Req() request: GatewayRequest) {
    return this.host().catalog(request.context);
  }
}
@Controller('v1/pets')
@UseGuards(AuthGuard)
export class PetController extends AssetPackageController {
  protected limit = petZipMaxBytes;
  constructor(@Inject(GATEWAY) private readonly gateway: GatewayContext) {
    super();
  }
  protected host() {
    const pets = this.gateway.dependencies!.pets;
    if (!pets) throw new ApplicationError('not_implemented', 'Pet catalog is not configured');
    return pets;
  }
  @Post('resolve')
  async resolve(@Req() request: GatewayRequest, @Res() response: ServerResponse) {
    const parsed = petReleaseReferenceSchema.safeParse(await body(request));
    if (!parsed.success) throw new ApplicationError('invalid_request', 'Invalid Pet release');
    const resolve = this.gateway.dependencies!.resolvePetArchive;
    const host = this.host();
    if (!resolve || !host.inspectArchive)
      throw new ApplicationError('not_implemented', 'Remote Pet import unavailable');
    const archive = await resolve(request.context, parsed.data);
    const preview = await host.inspectArchive(request.context, archive.bytes);
    if (preview.item.id !== archive.pluginId || preview.item.version !== archive.version)
      throw new ApplicationError('invalid_request', 'Pet release does not match archive');
    this.sendArchive(response, archive.bytes);
  }
  @Get() catalog(@Req() request: GatewayRequest) {
    if (new URL(request.url!, 'http://localhost').searchParams.get('petApiVersion') !== '1')
      throw new ApplicationError('invalid_request', 'Unsupported Pet API version');
    return this.host().catalog(request.context);
  }

  @Post('archive/inspect')
  async inspectArchive(@Req() request: GatewayRequest, @Res() response: ServerResponse) {
    const host = this.host();
    if (!host.inspectArchive)
      throw new ApplicationError('not_implemented', 'Pet import unavailable');
    const { item, images } = await host.inspectArchive(request.context, await assetZip(request));
    const boundary = 'hh-pet-' + randomUUID();
    response.writeHead(200, {
      'Content-Type': 'multipart/form-data; boundary=' + boundary,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.write(
      '--' +
        boundary +
        '\r\nContent-Disposition: form-data; name="item"\r\n\r\n' +
        JSON.stringify(item) +
        '\r\n',
    );
    for (const [path, bytes] of Object.entries(images)) {
      response.write(
        '--' +
          boundary +
          '\r\nContent-Disposition: form-data; name="' +
          path +
          '"; filename="' +
          path.split('/').at(-1) +
          '"\r\nContent-Type: ' +
          petAssetMime(path) +
          '\r\n\r\n',
      );
      response.write(bytes);
      response.write('\r\n');
    }
    response.end('--' + boundary + '--\r\n');
  }
  @Get(':id/assets/:version/:digest/*path') async asset(
    @Req() request: GatewayRequest,
    @Param('id') id: string,
    @Param('version') version: string,
    @Param('digest') digest: string,
    @Res() response: ServerResponse,
  ) {
    const path = new URL(request.url!, 'http://localhost').pathname;
    const prefix = '/v1/pets/' + id + '/assets/' + version + '/' + digest + '/';
    const bytes = await this.host().readAsset(
      id,
      version,
      digest,
      path.slice(prefix.length),
      request.context,
    );
    response.writeHead(200, {
      'Content-Type': petAssetMime(path),
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'Content-Length': bytes.byteLength,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(bytes);
  }
}
@Controller('v1/plugins')
@UseGuards(AuthGuard)
export class PluginController {
  constructor(@Inject(GATEWAY) private readonly gateway: GatewayContext) {}
  private host() {
    const host = this.gateway.dependencies!.plugins;
    if (!host) throw new ApplicationError('not_implemented', 'Plugin host is not configured');
    return host;
  }
  private async manage(request: GatewayRequest) {
    const deps = this.gateway.dependencies!;
    const bearer = request.headers.authorization?.startsWith('Bearer ')
      ? request.headers.authorization.slice(7)
      : '';
    if (bearer && deps.sessionDevice && (await deps.sessionDevice(bearer))) {
      throw new ApplicationError('forbidden', 'Device sessions cannot manage plugins');
    }
    const authorize = deps.authorizePluginManagement;
    if (!authorize) throw new ApplicationError('forbidden', 'Plugin management is not granted');
    await authorize(request.context);
    return this.host();
  }
  @Get('catalog') async catalog(@Req() request: GatewayRequest) {
    const host = await this.manage(request);
    await host.initialize(request.context);
    return host.catalog(request.context);
  }
  @Post('install')
  @HttpCode(200)
  async install(@Req() request: GatewayRequest) {
    return this.packageCommand(request, 'install');
  }
  @Post('update')
  @HttpCode(200)
  async update(@Req() request: GatewayRequest) {
    return this.packageCommand(request, 'update');
  }
  @Post('uninstall')
  @HttpCode(200)
  async uninstall(@Req() request: GatewayRequest) {
    return this.packageCommand(request, 'uninstall');
  }
  private async packageCommand(
    request: GatewayRequest,
    action: 'install' | 'update' | 'uninstall',
  ) {
    const host = await this.manage(request);
    const deps = this.gateway.dependencies!;
    const credential =
      request.headers['x-hh-install-credential'] ?? request.headers.authorization!.slice(7);
    if (
      typeof credential !== 'string' ||
      !(await deps.canManageInstallations?.(request.context, credential))
    )
      throw new ApplicationError(
        'forbidden',
        'Installing code requires Runtime installation privileges',
      );
    const input = await body(request, action === 'install' ? 12 * 1024 * 1024 : 4096);
    return dispatchPluginCommand(host, request.context, action, input, deps);
  }
  @Get('ui') async ui(@Req() request: GatewayRequest) {
    const url = new URL(request.url!, 'http://localhost');
    const platform = url.searchParams.get('platform');
    if (
      !platform ||
      !['desktop', 'ios', 'android'].includes(platform) ||
      url.searchParams.get('uiApiVersion') !== '1'
    )
      throw new ApplicationError('invalid_request', 'Unsupported plugin UI platform or version');
    return this.host().ui(
      request.context,
      platform as import('@hi-harness/contracts').PluginPlatform,
    );
  }
  @Post(':id/ideas/:idea/start')
  @HttpCode(200)
  async startIdea(
    @Req() request: GatewayRequest,
    @Param('id') id: string,
    @Param('idea') idea: string,
  ) {
    return this.host().startIdea(request.context, id, idea, await body(request));
  }
  @Post(':id/ideas/:idea/status')
  @HttpCode(200)
  async ideaStatus(
    @Req() request: GatewayRequest,
    @Param('id') id: string,
    @Param('idea') idea: string,
  ) {
    return this.host().ideaStatus(request.context, id, idea, await body(request));
  }
  @Get(':id/assets/:version/:activation/*path') async asset(
    @Req() request: GatewayRequest,
    @Param('id') id: string,
    @Param('version') version: string,
    @Param('activation') activation: string,
    @Res() response: ServerResponse,
  ) {
    const pathname = new URL(request.url!, 'http://localhost').pathname;
    const prefix = '/v1/plugins/' + id + '/assets/' + version + '/' + activation + '/';
    const result = await this.host().asset(
      request.context,
      id,
      version,
      activation,
      pathname.slice(prefix.length),
    );
    response.writeHead(200, {
      'Content-Type': result.contentType,
      'Content-Length': result.bytes.byteLength,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(result.bytes);
  }
  @Get() async list(@Req() request: GatewayRequest) {
    const host = await this.manage(request);
    return {
      items: await host.list(request.context),
      reservedHooks: ['goal.beforeExecute', 'run.beforeDispatch'],
    };
  }
  @Post(':id/config')
  @HttpCode(200)
  async configure(@Req() request: GatewayRequest, @Param('id') id: string) {
    const host = await this.manage(request);
    const input = pluginCommandSchemas.configure.safeParse(await body(request)).data;
    if (!input) throw new ApplicationError('invalid_request', 'Invalid plugin configuration');
    return host.configure(request.context, id, input.config, input.installationId);
  }
  private async toggle(request: GatewayRequest, id: string, action: 'enable' | 'disable') {
    const host = await this.manage(request);
    // Older debug clients send POST with no body at all.
    const hasBody =
      request.headers['transfer-encoding'] || Number(request.headers['content-length']);
    const input = pluginCommandSchemas.toggle.safeParse(hasBody ? await body(request) : {}).data;
    if (!input) throw new ApplicationError('invalid_request', 'Invalid plugin target');
    return host[action](request.context, id, input.installationId);
  }
  @Post(':id/enable')
  @HttpCode(200)
  async enable(@Req() request: GatewayRequest, @Param('id') id: string) {
    return this.toggle(request, id, 'enable');
  }
  @Post(':id/disable')
  @HttpCode(200)
  async disable(@Req() request: GatewayRequest, @Param('id') id: string) {
    return this.toggle(request, id, 'disable');
  }
  @All(':id/http/*path') async pluginRoute(
    @Req() request: GatewayRequest,
    @Param('id') id: string,
    @Res() response: ServerResponse,
  ) {
    const url = new URL(request.url!, 'http://localhost');
    const prefix = '/v1/plugins/' + id + '/http';
    const result = await this.host().handleHttp(
      request.context,
      id,
      request.method!,
      url.pathname.slice(prefix.length),
      {
        query: Object.fromEntries(url.searchParams),
        body: request.method === 'POST' ? await body(request) : null,
      },
    );
    respond(response, result.status ?? 200, result.body);
  }
}
