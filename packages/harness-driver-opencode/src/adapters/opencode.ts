import type { OpenCodeOptions } from '@hi-harness/harness-driver-opencode/contract';
export type { OpenCodeOptions } from '@hi-harness/harness-driver-opencode/contract';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { openCodeToolArguments } from '../plugins/opencode.js';
import type {
  Extension,
  DriverPort,
  DriverCapabilities,
  CapabilityDescriptor,
  RunResult,
  RunFailureReason,
  Snapshot,
  ModelSelection,
  CustomModel,
  HarnessModel,
  HarnessInfo,
  DriverExecution,
} from '@hi-harness/harness-adapter/driver';
import { customModels, customCatalog } from '@hi-harness/harness-adapter/driver';

interface NativeSession {
  id: string;
  directory?: string;
  model?: { id: string; providerID: string };
  metadata?: { hhHarnessConfig?: string; hhSidechatModel?: ModelSelection | null };
}
type NativeSessionStatus = { type: string; action?: { reason?: string } };
interface NativeMessage {
  info: {
    id: string;
    parentID?: string;
    sessionID?: string;
    role?: string;
    finish?: string;
    error?: { name?: string; data?: { statusCode?: number } };
    time?: { completed?: number };
  };
  parts: { type: string; text?: string }[];
}
function modelFailure(error: NonNullable<NativeMessage['info']['error']>): RunFailureReason {
  const status = error.data?.statusCode;
  if (error.name === 'ProviderAuthError' || status === 401 || status === 403)
    return 'model_authorization_failed';
  if (error.name === 'ContextOverflowError') return 'model_context_exceeded';
  if (status === 429) return 'model_rate_limited';
  if (typeof status === 'number' && status >= 500) return 'model_service_unavailable';
  return 'runtime_failed';
}
/** HTTP control port. Native tool/plugin installation is a distinct capability. */
export class OpenCodeDriver implements DriverPort {
  static readonly customModelProtocols = ['responses', 'chat-completions'] as const;
  readonly name = 'opencode';
  readonly capabilities: {
    tools: boolean;
    systemPrompt: boolean;
    resume: boolean;
    events: boolean;
    models: boolean;
    modelSelection: boolean;
    sessionCwd: boolean;
  };
  private readonly custom: CustomModel[];
  private customReady?: Promise<void>;
  private readonly sessions = new Map<string, Snapshot>();
  private disposed = false;
  constructor(private readonly options: OpenCodeOptions) {
    this.custom = customModels(options.customModels);
    this.capabilities = {
      tools: !!options.bridge,
      systemPrompt: true,
      resume: true,
      events: true,
      models: true,
      modelSelection: true,
      sessionCwd: true,
    };
    if (options.bridge) openCodeToolArguments(options.bridge.declarations());
    const url = new URL(options.baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password)
      throw new Error('Expected HTTP(S) server URL without embedded credentials');
  }
  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    directory = this.options.directory,
  ): Promise<T> {
    if (this.disposed) throw new Error('Driver disposed');
    const url = new URL(this.options.baseUrl.replace(/\/$/, '') + path);
    url.searchParams.set('directory', directory);
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 120000);
    const response = await fetch(url, {
      method,
      headers: { ...this.options.headers, 'content-type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`OpenCode HTTP ${response.status}`);
    }
    return (await response.json()) as T;
  }
  validateExtension(extension: Extension): void {
    this.options.bridge?.validate(extension);
  }
  private async prepareModels(): Promise<void> {
    if (!this.custom.length) return;
    this.customReady ??= (async () => {
      for (const model of this.custom)
        if (model.apiKey)
          await this.request('PUT', '/auth/' + encodeURIComponent(model.provider), {
            type: 'api',
            key: model.apiKey,
          });
      await this.request('PATCH', '/global/config', {
        provider: Object.fromEntries(
          this.custom.map((m) => [
            m.provider,
            {
              npm: m.protocol === 'responses' ? '@ai-sdk/openai' : '@ai-sdk/openai-compatible',
              name: m.name ?? m.provider,
              options: { baseURL: m.baseUrl },
              models: {
                [m.id]: {
                  name: m.name ?? m.id,
                  limit: { context: m.contextWindow ?? 131072, output: m.maxOutputTokens ?? 8192 },
                },
              },
            },
          ]),
        ),
      });
    })();
    return this.customReady;
  }
  async listModels(): Promise<readonly HarnessModel[]> {
    await this.prepareModels();
    const result = await this.request<{
      all: { id: string; models: Record<string, { id: string; name?: string }> }[];
      connected: string[];
      default: Record<string, string>;
    }>('GET', '/provider');
    if (
      !Array.isArray(result.all) ||
      !Array.isArray(result.connected) ||
      result.all.some((p) => typeof p.id !== 'string' || !p.models || typeof p.models !== 'object')
    )
      throw new Error('Invalid native model catalog');
    const models = result.all
      .filter((p) => result.connected.includes(p.id))
      .flatMap((p) =>
        Object.values(p.models).map((m) => {
          if (typeof m.id !== 'string' || !m.id) throw new Error('Invalid native model catalog');
          return {
            id: m.id,
            provider: p.id,
            name: m.name ?? m.id,
            source: 'native' as const,
            isDefault: this.options.model
              ? m.id === this.options.model.modelID && p.id === this.options.model.providerID
              : result.default?.[p.id] === m.id,
          };
        }),
      );
    return [
      ...models.filter((m) => !this.custom.some((c) => c.provider === m.provider && c.id === m.id)),
      ...customCatalog(this.custom),
    ];
  }
  async describeCapabilities(): Promise<DriverCapabilities> {
    const info = await this.describe();
    const ready: CapabilityDescriptor =
      info.availability === 'ready'
        ? { status: 'supported' }
        : { status: 'unavailable', reason: 'opencode connection is unavailable' };
    return {
      protocolVersion: 1,
      capabilities: {
        'workspace.manage': {
          status: 'unsupported',
          reason: 'Driver does not implement native workspace management',
        },
        'history.search': {
          status: 'unsupported',
          reason: 'OpenCode Driver does not expose native history queries',
        },
        'history.read': {
          status: 'unsupported',
          reason: 'OpenCode Driver does not expose native history queries',
        },
        'session.create': ready,
        'session.resume': ready,
        'session.fork': {
          status: 'unsupported',
          reason: 'OpenCode Driver does not implement native session fork',
        },
        'session.instructions': ready,
        'session.updateInstructions': {
          status: 'unsupported',
          reason: 'OpenCode Driver does not support in-place session configuration changes',
        },
        'session.updateModel': {
          status: 'unsupported',
          reason: 'OpenCode Driver does not support in-place session configuration changes',
        },
        'turn.start': ready,
        'turn.reconcile': ready,
        'turn.reconcilePersisted': ready,
      },
      configuration: [
        {
          name: 'cwd',
          scope: 'session',
          schema: { type: 'string', description: 'Absolute working directory' },
        },
        {
          name: 'model',
          scope: 'session',
          schema: {
            type: 'object',
            properties: { id: { type: 'string' }, provider: { type: 'string' } },
            required: ['id'],
            additionalProperties: false,
          },
        },
        { name: 'systemPrompt', scope: 'session', schema: { type: 'string' } },
      ],
    };
  }
  async describe(): Promise<HarnessInfo> {
    let health: { healthy?: boolean; version?: string } | undefined;
    try {
      health = await this.request('GET', '/global/health');
    } catch {
      /* Report connection availability. */
    }
    return {
      name: this.name,
      version: health?.version ?? null,
      availability: health?.healthy && !this.disposed ? 'ready' : 'unavailable',
      capabilities: {
        ...this.capabilities,
        interrupt: false,
        steer: false,
        nativeApprovals: false,
      },
    };
  }
  private validateModel(model: ModelSelection | undefined): void {
    if (model && !model.provider && !this.options.model?.providerID)
      throw new Error('OpenCode model provider is required');
  }
  async create(snapshot: Snapshot): Promise<string> {
    this.validateModel(snapshot.model);
    await this.prepareModels();
    if (snapshot.tools.length && !this.options.bridge)
      throw new Error('OpenCode native tool bridge not configured');
    if (this.options.bridge) {
      this.options.bridge.validate(snapshot);
      const ids = await this.request<string[]>(
        'GET',
        '/experimental/tool/ids',
        undefined,
        undefined,
        snapshot.cwd,
      );
      if (!this.options.bridge.declarations().every((t) => ids.includes(t.name)))
        throw new Error('OpenCode native bridge plugin not loaded');
    }
    const session = await this.request<NativeSession>(
      'POST',
      '/session',
      {
        title: 'Harness Adapter',
        metadata: {
          hhHarnessConfig: snapshot.fingerprint,
          ...(snapshot.purpose === 'sidechat' && { hhSidechatModel: snapshot.model ?? null }),
        },
        ...(snapshot.model || this.options.model
          ? {
              model: {
                providerID: snapshot.model?.provider ?? this.options.model?.providerID,
                id: snapshot.model?.id ?? this.options.model?.modelID,
              },
            }
          : {}),
      },
      undefined,
      snapshot.cwd,
    );
    if (!session.id) throw new Error('Missing native session identity');
    this.options.bridge?.bind(session.id, snapshot);
    this.sessions.set(session.id, structuredClone(snapshot));
    return session.id;
  }
  async resume(
    nativeId: string,
    snapshot: Snapshot,
    fingerprintForModel?: (model?: ModelSelection) => string,
  ): Promise<void> {
    this.validateModel(snapshot.model);
    await this.prepareModels();
    if (snapshot.tools.length && !this.options.bridge)
      throw new Error('OpenCode native tool bridge not configured');
    this.options.bridge?.validate(snapshot);
    const session = await this.request<NativeSession>(
      'GET',
      '/session/' + encodeURIComponent(nativeId),
      undefined,
      undefined,
      snapshot.cwd,
    );
    if (session.id !== nativeId) throw new Error('Native session configuration mismatch');
    const fingerprint = session.metadata?.hhHarnessConfig;
    if (fingerprint !== snapshot.fingerprint) {
      if (!fingerprint || snapshot.purpose !== 'sidechat' || !fingerprintForModel)
        throw new Error('Native session configuration mismatch');
      const recorded = session.metadata?.hhSidechatModel;
      const candidates: (ModelSelection | null)[] = recorded === undefined ? [null] : [recorded];
      if (recorded === undefined && session.model) {
        // Older sessions may have inherited the whole model or just its provider from the driver.
        const { id, providerID } = session.model;
        candidates.push({ id, provider: providerID }, { id });
      }
      const original = candidates.find(
        (model) => fingerprintForModel(model ?? undefined) === fingerprint,
      );
      if (original === undefined) throw new Error('Native session configuration mismatch');
      if (recorded === undefined) {
        // OpenCode replaces session.model on each message. Preserve the verified creation model
        // before the first switch so subsequent attachments can still check the original binding.
        await this.request(
          'PATCH',
          '/session/' + encodeURIComponent(nativeId),
          {
            metadata: { ...session.metadata, hhSidechatModel: original },
          },
          undefined,
          snapshot.cwd,
        );
      }
    }
    this.options.bridge?.bind(nativeId, snapshot);
    this.sessions.set(nativeId, structuredClone(snapshot));
  }
  async close(nativeId: string): Promise<void> {
    // OpenCode DELETE removes persistent history; close releases this binding only.
    this.options.bridge?.release(nativeId);
    this.sessions.delete(nativeId);
  }
  async reconcile(nativeId: string, runId: string): Promise<RunResult> {
    const snapshot = this.sessions.get(nativeId);
    if (!snapshot) throw new Error('Native session not bound');
    return this.reconcilePersisted(nativeId, runId, snapshot.cwd);
  }
  /** Read a persisted receipt from the host ledger without reopening the native session. */
  async reconcilePersisted(
    nativeId: string,
    runId: string,
    directory?: string,
  ): Promise<RunResult> {
    const unknown: RunResult = { nativeId: runId, status: 'unknown', text: '' };
    try {
      const messages = await this.request<NativeMessage[]>(
        'GET',
        '/session/' + encodeURIComponent(nativeId) + '/message?limit=100',
        undefined,
        undefined,
        directory,
      );
      const message = [...messages]
        .reverse()
        .find(
          (m) =>
            m.info.parentID === runId &&
            m.info.role === 'assistant' &&
            m.info.sessionID === nativeId,
        );
      if (!message) return unknown;
      const result = this.result(runId, message);
      if (result.status !== 'unknown' || !message.info.time?.completed || message.info.finish)
        return result;
      // OpenCode can complete cleanup on abort without persisting an error or finish reason.
      const sessionDirectory =
        directory ??
        (await this.request<NativeSession>('GET', '/session/' + encodeURIComponent(nativeId)))
          .directory;
      if (!sessionDirectory) return unknown;
      const statuses = await this.request<Record<string, NativeSessionStatus>>(
        'GET',
        '/session/status',
        undefined,
        undefined,
        sessionDirectory,
      );
      return !statuses[nativeId] || statuses[nativeId].type === 'idle'
        ? { ...result, status: 'failed' }
        : unknown;
    } catch {
      return unknown;
    }
  }
  private result(runId: string, message: NativeMessage): RunResult {
    const error = message.info.error;
    return {
      nativeId: runId,
      status:
        error?.name === 'MessageAbortedError'
          ? 'cancelled'
          : error
            ? 'failed'
            : message.info.finish === 'stop'
              ? 'completed'
              : 'unknown',
      ...(error && error.name !== 'MessageAbortedError'
        ? { failureReason: modelFailure(error) }
        : {}),
      text: message.parts
        .filter((p) => p.type === 'text')
        .map((p) => p.text ?? '')
        .join('\n'),
    };
  }
  async run(
    nativeId: string,
    input: string,
    callTool: Parameters<DriverPort['run']>[2],
    signal?: AbortSignal,
    execution?: DriverExecution,
  ): Promise<RunResult> {
    const snapshot = this.sessions.get(nativeId);
    if (!snapshot) throw new Error('Native session not bound');
    signal?.throwIfAborted();
    if (this.options.bridge) this.options.bridge.activate(nativeId, callTool);
    const path = '/session/' + encodeURIComponent(nativeId);
    // Native message IDs sort by a 48-bit millisecond/counter prefix.
    // Reserve counter zero for our user message, before native assistant messages.
    const runId =
      'msg_' +
      ((BigInt(Date.now()) * 4096n) & 0xffffffffffffn).toString(16).padStart(12, '0') +
      randomBytes(11).toString('base64url').slice(0, 14);
    const observation = new AbortController();
    let abortRequest: Promise<boolean> | undefined;
    const abort = () => {
      abortRequest ??= this.request<boolean>(
        'POST',
        path + '/abort',
        {},
        AbortSignal.timeout(5000),
        snapshot.cwd,
      ).catch(() => false);
    };
    signal?.addEventListener('abort', abort, { once: true });
    let quotaExhausted = false;
    const monitor = (async () => {
      let accepted = false;
      let retrying = false;
      while (!observation.signal.aborted) {
        await delay(750, undefined, { signal: observation.signal });
        if (!accepted) {
          const message = await this.request<NativeMessage>(
            'GET',
            path + '/message/' + encodeURIComponent(runId),
            undefined,
            observation.signal,
            snapshot.cwd,
          ).catch(() => undefined);
          if (
            message?.info?.id !== runId ||
            message.info.sessionID !== nativeId ||
            message.info.role !== 'user'
          )
            continue;
          accepted = true;
          execution?.started(runId);
        }
        if (signal?.aborted) return;
        const statuses = await this.request<Record<string, NativeSessionStatus>>(
          'GET',
          '/session/status',
          undefined,
          observation.signal,
          snapshot.cwd,
        ).catch(() => undefined);
        const status = statuses?.[nativeId];
        const retry = status?.type === 'retry';
        if (statuses && retry !== retrying) {
          retrying = retry;
          execution?.emit({ type: 'run.retrying', active: retry });
        }
        if (
          retry &&
          ['free_tier_limit', 'account_rate_limit'].includes(status?.action?.reason ?? '') &&
          !signal?.aborted &&
          !observation.signal.aborted
        ) {
          quotaExhausted = true;
          abort();
          return;
        }
      }
    })().catch(() => {});
    const withQuotaReason = (result: RunResult): RunResult =>
      quotaExhausted && result.status !== 'completed'
        ? {
            ...result,
            status: result.status === 'unknown' ? 'unknown' : 'failed',
            failureReason: 'model_quota_exhausted',
          }
        : result;
    try {
      // Keep awaiting the native response after cancellation: acceptance is not a terminal result.
      const message = await this.request<NativeMessage>(
        'POST',
        path + '/message',
        {
          messageID: runId,
          parts: [{ type: 'text', text: input }],
          ...(this.options.bridge
            ? {
                tools: Object.fromEntries(
                  this.options.bridge
                    .declarations()
                    .map((t) => [
                      t.name,
                      snapshot.tools.some((selected) => selected.name === t.name),
                    ]),
                ),
              }
            : { system: snapshot.systemPrompt }),
          ...(snapshot.model || this.options.model
            ? {
                model: {
                  providerID: snapshot.model?.provider ?? this.options.model?.providerID,
                  modelID: snapshot.model?.id ?? this.options.model?.modelID,
                },
              }
            : {}),
        },
        undefined,
        snapshot.cwd,
      );
      const result = this.result(runId, message);
      execution?.started(runId);
      if (result.text)
        execution?.emit({ type: 'text.replace', itemId: message.info.id, text: result.text });
      return withQuotaReason(
        result.status === 'unknown' && quotaExhausted && (await abortRequest)
          ? await this.reconcile(nativeId, runId)
          : result,
      );
    } catch (error) {
      if (quotaExhausted) {
        await abortRequest;
        return withQuotaReason(await this.reconcile(nativeId, runId));
      }
      return {
        nativeId: runId,
        status: 'unknown',
        text: '',
        failureReason:
          error instanceof Error && error.name === 'TimeoutError'
            ? 'runtime_timeout'
            : 'runtime_connection_lost',
      };
    } finally {
      observation.abort();
      await monitor;
      await abortRequest;
      signal?.removeEventListener('abort', abort);
      this.options.bridge?.deactivate(nativeId);
    }
  }
  async dispose(): Promise<void> {
    for (const id of this.sessions.keys()) this.options.bridge?.release(id);
    this.sessions.clear();
    this.disposed = true;
  }
}
