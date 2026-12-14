import type { AntigravityOptions } from '@hi-harness/harness-driver-antigravity/contract';
export type { AntigravityOptions } from '@hi-harness/harness-driver-antigravity/contract';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type {
  ApprovalDecision,
  CapabilityDescriptor,
  DriverCapabilities,
  DriverExecution,
  DriverPort,
  HarnessInfo,
  HarnessModel,
  Json,
  ModelSelection,
  RunFailureReason,
  RunResult,
  Snapshot,
  TokenUsage,
} from '@hi-harness/harness-adapter/driver';
import { optional, traceText } from '@hi-harness/harness-adapter/driver';
import {
  AcpClient,
  AcpRpcError,
  AcpTransportError,
  type AcpInitializeResult,
  type AcpSessionResult,
} from './acp.js';
import { McpHttpBridge } from './mcp-server.js';

interface AntigravitySession {
  client: AcpClient;
  bridge?: McpHttpBridge;
  snapshot: Snapshot;
  version: string;
  capabilities?: AcpInitializeResult['agentCapabilities'];
  activeModelId?: string;
  modelConfigId?: string;
  activePermission?: Snapshot['permission'];
  activeSystemPrompt: string;
  quarantined?: boolean;
  allowedKinds: Set<'command' | 'file-change' | 'tool'>;
  run?: {
    id: string;
    cancelled: boolean;
    finished: boolean;
    approvals: Set<string>;
    callTool: Parameters<DriverPort['run']>[2];
    execution?: DriverExecution;
    activity(): void;
    requestAbort(): void;
  };
}

const MCP_SERVER_NAME = 'hh';

function mapPermissionMode(permission: Snapshot['permission']): string {
  if (permission === 'auto') throw new Error('Antigravity supports ask or full permission');
  if (permission === 'full') return 'auto';
  return 'default';
}

function mapFailureReason(error: unknown): RunFailureReason {
  if (error instanceof AcpTransportError) return error.reason;
  const message = error instanceof Error ? error.message : String(error);
  const code = error instanceof AcpRpcError ? error.code : undefined;
  if (code === 401 || code === 403 || /unauth|forbidden|login|api key/i.test(message))
    return 'model_authorization_failed';
  if (code === 429 || /rate.?limit|too many requests/i.test(message)) return 'model_rate_limited';
  if (/quota|exhausted|billing|credit/i.test(message)) return 'model_quota_exhausted';
  if (/context|token.?limit|too long/i.test(message)) return 'model_context_exceeded';
  if (/timeout|timed out/i.test(message)) return 'runtime_timeout';
  return 'runtime_failed';
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function isHhMcpToolCall(update: Record<string, unknown>): boolean {
  if (update.name !== 'call_mcp_tool') return false;
  const args = asRecord(update.args) ?? asRecord(update.rawInput);
  return args?.ServerName === MCP_SERVER_NAME;
}

function mapApprovalKind(kind: unknown): 'command' | 'file-change' | 'tool' {
  if (kind === 'execute') return 'command';
  if (kind === 'edit' || kind === 'delete' || kind === 'move') return 'file-change';
  return 'tool';
}

function extractToolOutput(update: Record<string, unknown>): string | undefined {
  if (typeof update.rawOutput === 'string' && update.rawOutput) return traceText(update.rawOutput);
  if (update.rawOutput !== undefined) return traceText(update.rawOutput);
  if (Array.isArray(update.content)) {
    const texts = update.content
      .map((entry) => {
        const rec = asRecord(entry);
        const inner = asRecord(rec?.content);
        if (typeof inner?.text === 'string') return inner.text;
        if (typeof rec?.text === 'string') return rec.text;
        return '';
      })
      .filter(Boolean);
    if (texts.length) return traceText(texts.join('\n'));
  }
  return undefined;
}

function findModelConfig(result: AcpSessionResult) {
  return Array.isArray(result.configOptions)
    ? result.configOptions.find((option) => option.category === 'model' || option.id === 'model')
    : undefined;
}

function extractModels(result: AcpSessionResult): HarnessModel[] {
  const models = result.models?.availableModels;
  if (Array.isArray(models) && models.length) {
    const defaultId = result.models?.currentModelId;
    return models
      .filter((item) => typeof item.modelId === 'string' && item.modelId)
      .map((item) => ({
        id: item.modelId,
        name: item.name || item.modelId,
        source: 'native' as const,
        ...(item.description ? { description: item.description } : {}),
        ...(item.modelId === defaultId ? { isDefault: true } : {}),
      }));
  }
  const config = findModelConfig(result);
  if (!config || !Array.isArray(config.options)) return [];
  const entries = config.options.flatMap((entry) =>
    'options' in entry && Array.isArray(entry.options) ? entry.options : [entry],
  );
  return entries
    .filter(
      (item): item is { value: string; name?: string; description?: string } =>
        'value' in item && typeof item.value === 'string' && item.value.length > 0,
    )
    .map((item) => ({
      id: item.value,
      name: item.name || item.value,
      source: 'native' as const,
      ...(item.description ? { description: item.description } : {}),
      ...(item.value === config.currentValue ? { isDefault: true } : {}),
    }));
}

async function applySessionModel(
  client: AcpClient,
  nativeId: string,
  modelId: string,
  modelConfigId?: string,
  preferConfigOption = false,
): Promise<void> {
  if (preferConfigOption && modelConfigId) {
    await client.request(
      'session/set_config_option',
      { sessionId: nativeId, configId: modelConfigId, value: modelId },
      15_000,
    );
    return;
  }
  try {
    await client.request('session/set_model', { sessionId: nativeId, modelId }, 15_000);
  } catch (error) {
    if (error instanceof AcpRpcError && error.code === -32601 && modelConfigId) {
      await client.request(
        'session/set_config_option',
        { sessionId: nativeId, configId: modelConfigId, value: modelId },
        15_000,
      );
      return;
    }
    throw error;
  }
}

function mapUsage(raw: unknown): TokenUsage | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const num = (key: string) =>
    typeof obj[key] === 'number' && Number.isFinite(obj[key]) ? Math.max(0, obj[key] as number) : 0;
  const inputTokens = num('inputTokens');
  const cachedInputTokens = num('cachedReadTokens') + num('cachedInputTokens');
  const outputTokens = num('outputTokens');
  const reasoningOutputTokens = num('thoughtTokens') + num('reasoningOutputTokens');
  const totalTokens = num('totalTokens') || inputTokens + outputTokens;
  if (!totalTokens && !inputTokens && !outputTokens) return undefined;
  return {
    inputTokens,
    cachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    totalTokens,
  };
}

/** External Antigravity CLI (`agy`) over ACP stdio JSON-RPC + loopback HTTP MCP bridge. */
export class AntigravityDriver implements DriverPort {
  static readonly customModelProtocols = [] as const;
  readonly name = 'antigravity';
  readonly capabilities = {
    tools: true,
    systemPrompt: true,
    resume: true,
    sessionCwd: true,
    sessionEnvironment: true,
    events: true,
    models: true,
    modelSelection: true,
    permission: true,
  };

  private readonly sessions = new Map<string, AntigravitySession>();
  private readonly starting = new Set<Promise<unknown>>();
  private cachedModels?: HarnessModel[];
  private lastCapabilities?: AcpInitializeResult['agentCapabilities'];
  private probing?: Promise<string | undefined>;
  private modelDiscovering?: Promise<readonly HarnessModel[]>;
  private disposed = false;

  constructor(private readonly options: AntigravityOptions) {
    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) ||
        options.timeoutMs < 1 ||
        options.timeoutMs > 2_147_483_647)
    )
      throw new Error('Invalid Antigravity timeout');
    if (!isAbsolute(options.cwd)) throw new Error('Antigravity cwd must be absolute');
  }

  private track<T>(operation: Promise<T>): Promise<T> {
    this.starting.add(operation);
    return operation.finally(() => {
      this.starting.delete(operation);
    });
  }

  private async buildEnv(
    signal: AbortSignal | undefined,
    sessionEnv: Snapshot['env'],
    cwd: string,
  ): Promise<NodeJS.ProcessEnv> {
    const shell = this.options.shellEnvironment
      ? await this.options.shellEnvironment.prepare(
          signal ?? new AbortController().signal,
          sessionEnv,
          cwd,
        )
      : undefined;
    return {
      ...process.env,
      ...this.options.env,
      ...shell,
      ...sessionEnv,
    };
  }

  private async startClient(
    cwd: string,
    sessionEnv?: Snapshot['env'],
    signal?: AbortSignal,
    processPerSession = false,
  ): Promise<{ client: AcpClient; info: AcpInitializeResult }> {
    const command = this.options.command || 'agy';
    const extra = this.options.commandArgs ?? [];
    const args = extra[0] === 'acp' || extra.includes('acp') ? [...extra] : ['acp', ...extra];
    if (processPerSession && !args.includes('--process-per-session')) {
      args.push('--process-per-session');
    }
    const env = await this.buildEnv(signal, sessionEnv, cwd);
    return AcpClient.start({
      command,
      args,
      cwd,
      env,
      handshakeTimeoutMs: Math.min(this.options.timeoutMs ?? 30_000, 30_000),
    });
  }

  private async probe(): Promise<string | undefined> {
    try {
      const { client, info } = await this.startClient(this.options.cwd);
      this.lastCapabilities = info.agentCapabilities;
      await client.stop();
      return info.agentInfo?.version ?? '1.0.0';
    } catch {
      return undefined;
    }
  }

  async describe(): Promise<HarnessInfo> {
    const active = [...this.sessions.values()].find((s) => s.client.alive && !s.quarantined);
    const version = this.disposed
      ? undefined
      : active
        ? active.version
        : await (this.probing ??= this.probe().finally(() => {
            delete this.probing;
          }));
    const caps = active?.capabilities ?? this.lastCapabilities;
    const supportsResume = caps
      ? Boolean(caps.sessionCapabilities?.resume || caps.loadSession)
      : true;
    return {
      name: this.name,
      version: version ?? null,
      availability: version ? 'ready' : 'unavailable',
      capabilities: {
        ...this.capabilities,
        resume: supportsResume,
        interrupt: true,
        steer: false,
        currentRunSteer: false,
        nativeApprovals: 'run',
      },
    };
  }

  async describeCapabilities(): Promise<DriverCapabilities> {
    const info = await this.describe();
    const ready: CapabilityDescriptor =
      info.availability === 'ready'
        ? { status: 'supported' }
        : { status: 'unavailable', reason: 'agy CLI is unavailable' };
    const resume: CapabilityDescriptor =
      info.availability !== 'ready'
        ? ready
        : info.capabilities.resume
          ? { status: 'supported' }
          : {
              status: 'unsupported',
              reason: 'Connected ACP peer does not advertise session resume',
            };
    return {
      protocolVersion: 1,
      capabilities: {
        'workspace.manage': {
          status: 'unsupported',
          reason: 'Antigravity Driver does not implement native workspace management',
        },
        'history.search': {
          status: 'unsupported',
          reason: 'Native history search is not enabled on Antigravity Driver',
        },
        'history.read': {
          status: 'unsupported',
          reason: 'Native history read is not enabled on Antigravity Driver',
        },
        'session.create': ready,
        'session.resume': resume,
        'session.fork': {
          status: 'unsupported',
          reason: 'Antigravity Driver does not implement native session fork',
        },
        'session.instructions': ready,
        'session.updateInstructions': ready,
        'session.updateModel': ready,
        'turn.start': ready,
        'turn.reconcile': {
          status: 'unsupported',
          reason: 'Antigravity ACP has no durable run reconciliation',
        },
        'turn.reconcilePersisted': {
          status: 'unsupported',
          reason: 'Antigravity ACP has no durable run reconciliation',
        },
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
            properties: { id: { type: 'string' } },
            required: ['id'],
            additionalProperties: false,
          },
        },
        { name: 'systemPrompt', scope: 'session', schema: { type: 'string' } },
        { name: 'permission', scope: 'session', schema: { enum: ['ask', 'full'] } },
      ],
    };
  }

  async listModels(): Promise<readonly HarnessModel[]> {
    if (this.disposed) throw new Error('Driver disposed');
    if (this.cachedModels?.length) return this.cachedModels;
    return this.track(
      (this.modelDiscovering ??= (async () => {
        const { client } = await this.startClient(this.options.cwd);
        try {
          const created = await client.request<AcpSessionResult>(
            'session/new',
            { cwd: this.options.cwd, mcpServers: [] },
            30_000,
          );
          const models = extractModels(created);
          this.cachedModels = models;
          await client
            .request('session/close', { sessionId: created.sessionId }, 5_000)
            .catch(() => {});
          return models;
        } finally {
          await client.stop();
        }
      })().finally(() => {
        delete this.modelDiscovering;
      })),
    );
  }

  async create(snapshot: Snapshot): Promise<string> {
    return this.track(this.open(snapshot));
  }

  async resume(nativeId: string, snapshot: Snapshot): Promise<void> {
    mapPermissionMode(snapshot.permission);
    const existing = this.sessions.get(nativeId);
    const needsReopen =
      existing &&
      (!existing.client.alive ||
        existing.quarantined ||
        existing.activeSystemPrompt !== (snapshot.systemPrompt ?? '') ||
        (snapshot.tools.length > 0 && !existing.bridge));
    if (existing && !needsReopen) {
      if (existing.snapshot.permission !== snapshot.permission) existing.allowedKinds.clear();
      existing.snapshot = snapshot;
      existing.bridge?.updateTools(snapshot.tools);
      return;
    }
    if (existing) {
      await existing.bridge?.close().catch(() => {});
      await existing.client.stop().catch(() => {});
      this.sessions.delete(nativeId);
    }
    await this.track(this.open(snapshot, nativeId));
  }

  private async open(snapshot: Snapshot, resumeId?: string): Promise<string> {
    if (this.disposed) throw new Error('Driver disposed');
    const permissionMode = mapPermissionMode(snapshot.permission);
    const cwd = snapshot.cwd ?? this.options.cwd;
    const bridge = snapshot.tools.length ? await McpHttpBridge.start(snapshot.tools) : undefined;
    let client: AcpClient | undefined;
    try {
      const started = await this.startClient(cwd, snapshot.env, undefined, Boolean(bridge));
      client = started.client;
      this.lastCapabilities = started.info.agentCapabilities;
      if (bridge && !started.info.agentCapabilities?.mcpCapabilities?.http) {
        throw new Error('Antigravity ACP peer does not advertise HTTP MCP support');
      }
      const version = started.info.agentInfo?.version ?? '1.0.0';
      const mcpServers = bridge
        ? [
            {
              type: 'http',
              name: MCP_SERVER_NAME,
              url: bridge.url,
              headers: [{ name: 'Authorization', value: 'Bearer ' + bridge.token }],
            },
          ]
        : [];
      const params: Record<string, unknown> = {
        cwd,
        mcpServers,
        ...(resumeId ? { sessionId: resumeId } : {}),
        ...(snapshot.systemPrompt
          ? { _meta: { antigravity: { systemPrompt: { append: snapshot.systemPrompt } } } }
          : {}),
      };
      const result = await client.request<AcpSessionResult>(
        resumeId ? 'session/resume' : 'session/new',
        params,
        30_000,
      );
      const nativeId = result.sessionId || resumeId;
      if (!nativeId) throw new Error('Antigravity ACP returned no sessionId');
      const models = extractModels(result);
      if (models.length) this.cachedModels = models;

      const hasNativeModels =
        Array.isArray(result.models?.availableModels) && result.models.availableModels.length > 0;
      const modelConfig = findModelConfig(result);
      const modelConfigId = modelConfig?.id;
      let activeModelId = hasNativeModels
        ? result.models?.currentModelId
        : (modelConfig?.currentValue ?? result.models?.currentModelId);
      const targetModelId = snapshot.model?.id ?? this.options.model;
      if (targetModelId && targetModelId !== activeModelId) {
        await applySessionModel(
          client,
          nativeId,
          targetModelId,
          modelConfigId,
          !hasNativeModels && Boolean(modelConfigId),
        );
        activeModelId = targetModelId;
      }

      const activePermission = snapshot.permission ?? 'ask';
      await client.request(
        'session/set_mode',
        { sessionId: nativeId, modeId: permissionMode },
        15_000,
      );

      if (this.disposed || this.sessions.has(nativeId)) {
        await client.request('session/close', { sessionId: nativeId }, 5_000).catch(() => {});
        throw new Error(this.disposed ? 'Driver disposed' : 'Antigravity session already exists');
      }

      const session: AntigravitySession = {
        client,
        ...(bridge ? { bridge } : {}),
        snapshot,
        version,
        capabilities: started.info.agentCapabilities,
        ...(activeModelId ? { activeModelId } : {}),
        ...(modelConfigId ? { modelConfigId } : {}),
        ...(activePermission ? { activePermission } : {}),
        activeSystemPrompt: snapshot.systemPrompt ?? '',
        allowedKinds: new Set(),
      };
      this.sessions.set(nativeId, session);
      return nativeId;
    } catch (error) {
      await bridge?.close().catch(() => {});
      await client?.stop().catch(() => {});
      throw error;
    }
  }

  async setSystemPrompt(nativeId: string, systemPrompt: string): Promise<void> {
    const session = this.sessions.get(nativeId);
    if (!session) throw new Error('Native session not found');
    if (session.quarantined) throw new Error('Antigravity session retired after cancellation');
    if (session.run) throw new Error('Antigravity session busy');
    const nextSnapshot: Snapshot = { ...session.snapshot, systemPrompt };
    if (session.activeSystemPrompt === systemPrompt && session.client.alive) {
      session.snapshot = nextSnapshot;
      return;
    }
    if (
      session.capabilities &&
      !(session.capabilities.sessionCapabilities?.resume || session.capabilities.loadSession)
    ) {
      throw new Error('Connected ACP peer does not support updating instructions');
    }
    const allowedKinds = new Set(session.allowedKinds);
    await this.close(nativeId);
    const reopenedId = await this.track(this.open(nextSnapshot, nativeId));
    const reopened = this.sessions.get(reopenedId);
    if (reopened) {
      for (const kind of allowedKinds) reopened.allowedKinds.add(kind);
    }
  }

  setModel(nativeId: string, model?: ModelSelection): void {
    const session = this.sessions.get(nativeId);
    if (!session) throw new Error('Native session not found');
    if (session.quarantined) throw new Error('Antigravity session retired after cancellation');
    if (model) session.snapshot.model = model;
    else delete session.snapshot.model;
  }

  async run(
    nativeId: string,
    input: string,
    callTool: Parameters<DriverPort['run']>[2],
    signal?: AbortSignal,
    execution?: DriverExecution,
  ): Promise<RunResult> {
    const session = this.sessions.get(nativeId);
    if (!session) throw new Error('Native session not bound');
    if (session.quarantined) throw new Error('Antigravity session retired after cancellation');
    if (session.run) throw new Error('Antigravity session busy');
    if (!session.client.alive) throw new AcpTransportError('runtime_connection_lost');
    signal?.throwIfAborted();

    const idleTimeoutMs = this.options.timeoutMs ?? 180_000;
    const cancelTimeoutMs = Math.min(this.options.timeoutMs ?? 15_000, 15_000);
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let cancelTimer: ReturnType<typeof setTimeout> | undefined;
    let text = '';
    const activeNativeTools = new Map<string, { name: string }>();

    const run: NonNullable<AntigravitySession['run']> = {
      id: randomUUID(),
      cancelled: false,
      finished: false,
      approvals: new Set(),
      callTool,
      ...(execution ? { execution } : {}),
      activity() {
        clearTimeout(idleTimer);
        if (!run.finished && (run.cancelled || run.approvals.size === 0)) {
          idleTimer = setTimeout(() => {
            session.quarantined = true;
            void session.client.stop('runtime_timeout').catch(() => {});
          }, idleTimeoutMs);
        }
      },
      requestAbort() {
        if (run.finished || run.cancelled) return;
        run.cancelled = true;
        for (const id of run.approvals) execution?.expireApproval(id);
        run.activity();
        // Quarantine and stop the underlying child if `session/prompt` refuses to settle in time,
        // preventing late ACP notifications from leaking into a subsequent turn on this session.
        cancelTimer = setTimeout(() => {
          if (run.finished) return;
          session.quarantined = true;
          void session.client.stop('runtime_timeout').catch(() => {});
        }, cancelTimeoutMs);
        session.client.notify('session/cancel', { sessionId: nativeId });
      },
    };
    session.run = run;
    session.bridge?.activate(callTool);

    const onAbort = () => run.requestAbort();
    signal?.addEventListener('abort', onAbort, { once: true });

    session.client.onNotification = (method, params) => {
      if (run.finished || method !== 'session/update') return;
      const rec = asRecord(params);
      if (rec?.sessionId !== nativeId) return;
      const update = asRecord(rec.update);
      if (!update) return;
      run.activity();

      const kind = update.sessionUpdate;
      if (kind === 'agent_message_chunk') {
        const content = asRecord(update.content);
        const chunk = typeof content?.text === 'string' ? content.text : '';
        if (chunk) {
          text += chunk;
          execution?.emit({ type: 'text.delta', itemId: run.id + ':msg', text: chunk });
        }
        return;
      }

      if (kind === 'tool_call' || kind === 'tool_call_update') {
        if (isHhMcpToolCall(update)) return;
        const callId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
        const name =
          typeof update.name === 'string'
            ? update.name
            : typeof update.title === 'string'
              ? update.title
              : 'tool';
        if (!callId) return;
        const status = update.status;
        if (kind === 'tool_call' && !activeNativeTools.has(callId)) {
          activeNativeTools.set(callId, { name });
          execution?.emit({
            type: 'tool.started',
            callId,
            name,
            source: 'native',
            ...optional('input', traceText(update.rawInput ?? update.args)),
          });
        }
        if (status === 'completed' || status === 'failed') {
          if (!activeNativeTools.has(callId)) {
            execution?.emit({
              type: 'tool.started',
              callId,
              name,
              source: 'native',
              ...optional('input', traceText(update.rawInput ?? update.args)),
            });
          }
          activeNativeTools.delete(callId);
          execution?.emit({
            type: 'tool.completed',
            callId,
            name,
            source: 'native',
            failed: status === 'failed',
            ...optional('output', extractToolOutput(update)),
          });
        }
        return;
      }

      if (kind === 'usage_update') {
        const usage = mapUsage(update);
        if (usage) execution?.emit({ type: 'usage.updated', usage });
      }
    };

    session.client.onServerRequest = async (method, params) => {
      if (method !== 'session/request_permission') {
        throw new Error('Unsupported ACP server request: ' + method);
      }
      const rec = asRecord(params);
      const options = Array.isArray(rec?.options)
        ? (rec.options as { optionId?: string; kind?: string }[])
        : [];
      const allowOnceOption = options.find((opt) => opt.kind === 'allow_once');
      const rejectOnceOption = options.find((opt) => opt.kind === 'reject_once');
      const selected = (optionId: string | undefined) =>
        optionId
          ? { outcome: { outcome: 'selected', optionId } }
          : { outcome: { outcome: 'cancelled' } };

      if (run.finished || run.cancelled) return { outcome: { outcome: 'cancelled' } };

      const toolCall = asRecord(rec?.toolCall);
      if (session.bridge && toolCall && isHhMcpToolCall(toolCall)) {
        return selected(allowOnceOption?.optionId);
      }

      if (session.snapshot.permission === 'full') {
        return selected(allowOnceOption?.optionId);
      }

      const approvalKind = mapApprovalKind(toolCall?.kind);
      if (session.allowedKinds.has(approvalKind)) {
        return selected(allowOnceOption?.optionId);
      }

      if (!execution) return selected(rejectOnceOption?.optionId);

      const approvalId =
        typeof toolCall?.toolCallId === 'string' && toolCall.toolCallId
          ? toolCall.toolCallId
          : randomUUID();
      run.approvals.add(approvalId);
      run.activity();
      try {
        const decision: ApprovalDecision = await execution.approve({
          id: approvalId,
          callId: approvalId,
          source: 'native',
          scope: 'run',
          continuation: 'same-run',
          kind: approvalKind,
          details: (toolCall?.rawInput ??
            toolCall?.args ?? {
              tool: typeof toolCall?.title === 'string' ? toolCall.title : 'native',
            }) as Json,
        });
        if (run.finished || run.cancelled) return { outcome: { outcome: 'cancelled' } };
        if (decision === 'allow-session') {
          if (allowOnceOption?.optionId) session.allowedKinds.add(approvalKind);
          return selected(allowOnceOption?.optionId);
        }
        if (decision === 'allow') {
          return selected(allowOnceOption?.optionId);
        }
        return selected(rejectOnceOption?.optionId);
      } finally {
        run.approvals.delete(approvalId);
        run.activity();
      }
    };

    try {
      const targetModelId = session.snapshot.model?.id ?? this.options.model;
      if (targetModelId && targetModelId !== session.activeModelId) {
        await applySessionModel(session.client, nativeId, targetModelId, session.modelConfigId);
        session.activeModelId = targetModelId;
      }

      const targetPermission = session.snapshot.permission ?? 'ask';
      if (targetPermission !== session.activePermission) {
        await session.client.request(
          'session/set_mode',
          { sessionId: nativeId, modeId: mapPermissionMode(targetPermission) },
          15_000,
        );
        session.activePermission = targetPermission;
      }

      execution?.admitted(run.id);
      execution?.started(run.id);
      if (signal?.aborted) {
        run.requestAbort();
        return { nativeId: run.id, status: 'cancelled', text };
      }

      run.activity();
      const promptResult = await session.client.request<{
        stopReason?: string;
        usage?: unknown;
      }>('session/prompt', {
        sessionId: nativeId,
        prompt: [{ type: 'text', text: input }],
      });

      const finalUsage = mapUsage(promptResult?.usage);
      if (finalUsage) execution?.emit({ type: 'usage.updated', usage: finalUsage });

      const stopReason = promptResult?.stopReason;
      if (run.cancelled || stopReason === 'cancelled') {
        return { nativeId: run.id, status: 'cancelled', text };
      }
      if (stopReason === undefined || stopReason === 'end_turn') {
        return { nativeId: run.id, status: 'completed', text };
      }
      if (stopReason === 'refusal') {
        return {
          nativeId: run.id,
          status: 'failed',
          text,
          failureReason: 'model_request_rejected',
          failureDetails: 'Antigravity ACP prompt ended with refusal',
        };
      }
      if (stopReason === 'max_tokens') {
        return {
          nativeId: run.id,
          status: 'failed',
          text,
          failureReason: 'model_context_exceeded',
          failureDetails: 'Antigravity ACP prompt reached max_tokens limit',
        };
      }
      return {
        nativeId: run.id,
        status: 'failed',
        text,
        failureReason: 'runtime_failed',
        failureDetails: `Antigravity ACP prompt stopped: ${stopReason}`,
      };
    } catch (error) {
      if (run.cancelled) {
        return { nativeId: run.id, status: 'cancelled', text };
      }
      if (error instanceof AcpTransportError) {
        return {
          nativeId: run.id,
          status: 'unknown',
          text,
          failureReason: error.reason,
        };
      }
      return {
        nativeId: run.id,
        status: 'failed',
        text,
        failureReason: mapFailureReason(error),
        ...optional(
          'failureDetails',
          traceText(error instanceof Error ? error.message : String(error)),
        ),
      };
    } finally {
      run.finished = true;
      clearTimeout(idleTimer);
      clearTimeout(cancelTimer);
      for (const id of run.approvals) execution?.expireApproval(id);
      signal?.removeEventListener('abort', onAbort);
      delete session.client.onNotification;
      delete session.client.onServerRequest;
      session.bridge?.deactivate();
      delete session.run;
      if (session.quarantined) {
        this.sessions.delete(nativeId);
        await session.bridge?.close().catch(() => {});
        await session.client.stop().catch(() => {});
      }
    }
  }

  async interrupt(nativeId: string, runId: string): Promise<void> {
    const session = this.sessions.get(nativeId);
    if (!session || session.run?.id !== runId || session.run.finished) {
      throw new Error('Antigravity run is no longer active');
    }
    session.run.requestAbort();
  }

  async close(nativeId: string): Promise<void> {
    const session = this.sessions.get(nativeId);
    if (!session) return;
    this.sessions.delete(nativeId);
    try {
      if (session.client.alive) {
        await session.client
          .request('session/close', { sessionId: nativeId }, 5_000)
          .catch(() => {});
      }
    } finally {
      await session.bridge?.close().catch(() => {});
      await session.client.stop().catch(() => {});
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await Promise.allSettled([
        ...this.starting,
        ...(this.probing ? [this.probing] : []),
        ...(this.modelDiscovering ? [this.modelDiscovering] : []),
      ]);
      await Promise.all(Array.from(this.sessions.keys(), (id) => this.close(id)));
    } finally {
      await this.options.shellEnvironment?.dispose();
    }
  }
}
