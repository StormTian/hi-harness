import type { OpenClawOptions } from '@hi-harness/harness-driver-openclaw/contract';
export type { OpenClawOptions } from '@hi-harness/harness-driver-openclaw/contract';
import { randomUUID, createPublicKey, sign } from 'node:crypto';
import { GatewayClient, mergeChatStreamMessage } from '@openclaw/gateway-client';
import { PROTOCOL_VERSION } from '@openclaw/gateway-protocol/version';
import { canonical, optional, traceText } from '@hi-harness/harness-adapter/driver';
import type {
  DriverExecution,
  ControlReceipt,
  Extension,
  DriverPort,
  DriverCapabilities,
  CapabilityDescriptor,
  HarnessInfo,
  RunResult,
  RunFailureReason,
  Snapshot,
  CustomModel,
  HarnessModel,
} from '@hi-harness/harness-adapter/driver';
import { customModels, customCatalog, nativeModelRef } from '@hi-harness/harness-adapter/driver';

interface ChatEvent {
  runId?: string;
  sessionKey?: string;
  state?: string;
  deltaText?: string;
  replace?: boolean;
  message?: { content?: string | { type: string; text?: string }[] };
}
/** Gateway control; extension injection is performed by the separately installed native plugin. */
export class OpenClawDriver implements DriverPort {
  static readonly customModelProtocols = ['responses', 'chat-completions'] as const;
  readonly name = 'openclaw';
  readonly capabilities: {
    tools: boolean;
    systemPrompt: boolean;
    resume: boolean;
    sessionCwd: boolean;
    events: boolean;
    models: boolean;
    modelSelection: boolean;
  };
  private readonly client: GatewayClient;
  private readonly ready: Promise<void>;
  private readonly custom: CustomModel[];
  private customReady?: Promise<void>;
  private readonly handshakeTimer: ReturnType<typeof setTimeout>;
  private rejectReady: (error: Error) => void = () => {};
  private disposed = false;
  private connected = false;
  private version: string | null = null;
  private readonly scopes = new Set<string>();
  private readonly methods = new Set<string>();
  private readonly nativeEvents = new Set<string>();
  private readonly approvals = new Set<string>();
  private readonly sdkTools = new Map<string, Set<string>>();
  private readonly activeRuns = new Map<
    string,
    { key: string; execution?: DriverExecution; interrupted: boolean; unknown(): void }
  >();
  private handshakeSettled = false;
  private readonly sessions = new Map<string, string>();
  private readonly executions = new Map<
    string,
    {
      runId: string;
      result?: RunResult;
      assistantText?: string;
      assistantItemId?: string;
      chatMessage?: NonNullable<ChatEvent['message']>;
    }
  >();
  private readonly listeners = new Set<(event: ChatEvent) => void>();
  private readonly disconnects = new Set<() => void>();
  constructor(private readonly options: OpenClawOptions) {
    this.custom = customModels(options.customModels);
    this.capabilities = {
      tools: !!options.bridge,
      systemPrompt: !!options.bridge,
      resume: true,
      sessionCwd: true,
      events: true,
      models: true,
      modelSelection: true,
    };
    const url = new URL(options.url);
    if (!['ws:', 'wss:'].includes(url.protocol) || url.username || url.password)
      throw new Error('Expected WS(S) URL without embedded credentials');
    let accept: () => void = () => {};
    let reject: (error: Error) => void = () => {};
    this.ready = new Promise<void>((resolve, fail) => {
      accept = resolve;
      reject = fail;
    });
    this.rejectReady = reject;
    const timer = (this.handshakeTimer = setTimeout(() => {
      this.client.stop();
      reject(new Error('OpenClaw handshake deadline'));
    }, options.timeoutMs ?? 30000));
    this.client = new GatewayClient({
      url: options.url,
      token: options.token,
      clientName: 'gateway-client',
      clientVersion: '0.0.0',
      mode: 'backend',
      role: 'operator',
      scopes: ['operator.read', 'operator.write', 'operator.admin', 'operator.approvals'],
      caps: ['tool-events'],
      deviceIdentity: options.deviceIdentity ?? null,
      minProtocol: 3,
      maxProtocol: PROTOCOL_VERSION,
      hostDeps: {
        signDevicePayload: (key, payload) =>
          sign(null, Buffer.from(payload), key).toString('base64url'),
        publicKeyRawBase64UrlFromPem: (pem) => {
          const key = createPublicKey(pem);
          if (key.asymmetricKeyType !== 'ed25519') throw new Error('Expected Ed25519 device key');
          return key.export({ format: 'der', type: 'spki' }).subarray(-32).toString('base64url');
        },
      },
      onHelloOk: (hello) => {
        this.connected = true;
        this.version = hello.server.version;
        this.scopes.clear();
        for (const scope of hello.auth?.scopes ?? []) this.scopes.add(scope);
        this.methods.clear();
        this.nativeEvents.clear();
        for (const method of hello.features.methods) this.methods.add(method);
        for (const event of hello.features.events) this.nativeEvents.add(event);
        this.handshakeSettled = true;
        clearTimeout(timer);
        accept();
      },
      onConnectError: () => {
        if (this.handshakeSettled) return;
        this.handshakeSettled = true;
        clearTimeout(timer);
        this.client.stop();
        reject(new Error('OpenClaw handshake rejected'));
      },
      onClose: () => {
        this.connected = false;
        this.scopes.clear();
        for (const listener of this.disconnects) listener();
      },
      onEvent: (event) => {
        if (event.event === 'agent') {
          const data = event.payload as {
            runId?: string;
            sessionKey?: string;
            stream?: string;
            data?: {
              phase?: string;
              name?: string;
              toolCallId?: string;
              isError?: boolean;
              itemId?: string;
              text?: string;
              delta?: string;
              replace?: boolean;
            };
          };
          const active = data.runId ? this.activeRuns.get(data.runId) : undefined;
          if (
            data.stream === 'assistant' &&
            typeof data.data?.itemId === 'string' &&
            data.data.itemId.length > 0 &&
            (typeof data.data.text === 'string' || typeof data.data.delta === 'string')
          ) {
            const entry = [...this.executions].find(
              ([id, execution]) =>
                execution.runId === data.runId && this.sessions.get(id) === data.sessionKey,
            );
            if (!entry) return;
            const previous =
              entry[1].assistantItemId === data.data.itemId ? entry[1].assistantText : undefined;
            // A native snapshot already includes its delta. Delta-only frames append
            // within the same item; a new item or explicit replacement starts fresh.
            const text =
              data.data.text ??
              (data.data.replace ? '' : (previous ?? '')) + (data.data.delta ?? '');
            entry[1].assistantItemId = data.data.itemId;
            entry[1].assistantText = text;
            if (text !== previous || data.data.replace)
              active?.execution?.emit(
                previous !== undefined && !data.data.replace && text.startsWith(previous)
                  ? {
                      type: 'text.delta',
                      itemId: data.data.itemId,
                      text: text.slice(previous.length),
                    }
                  : { type: 'text.replace', itemId: data.data.itemId, text },
              );
            return;
          }
          if (!active || (data.sessionKey && data.sessionKey !== active.key)) return;
          if (data.stream === 'compaction' && data.data?.phase === 'end') {
            active.execution?.emit({ type: 'context.compacted' });
            return;
          }
          const tool = data.data;
          if (data.stream === 'tool' && tool?.toolCallId && tool.name) {
            const session = [...this.sessions].find(([, key]) => key === active.key)?.[0];
            if (session && this.sdkTools.get(session)?.has(tool.name)) return;
            const reported = tool as { args?: unknown; result?: unknown };
            if (tool.phase === 'start')
              active.execution?.emit({
                type: 'tool.started',
                source: 'native',
                callId: tool.toolCallId,
                name: tool.name,
                ...optional('input', traceText(reported.args)),
              });
            if (tool.phase === 'result')
              active.execution?.emit({
                type: 'tool.completed',
                source: 'native',
                callId: tool.toolCallId,
                name: tool.name,
                failed: tool.isError === true,
                ...optional('output', traceText(reported.result)),
                ...optional(
                  'result',
                  reported.result as import('@hi-harness/harness-adapter/driver').Json | undefined,
                ),
              });
          }
          return;
        }
        if (event.event === 'exec.approval.requested') {
          const approval = event.payload as {
            id?: string;
            expiresAtMs?: number;
            request?: { sessionKey?: string; command?: string; cwd?: string };
          };
          if (
            !approval.id ||
            !approval.request?.sessionKey ||
            !this.methods.has('exec.approval.resolve')
          )
            return;
          // Native protocol supplies sessionKey only: never pretend this is exact-run provenance.
          const active = [...this.activeRuns.values()].find(
            (run) => run.key === approval.request!.sessionKey,
          );
          if (!active?.execution) return;
          const id = approval.id;
          if (this.approvals.has(id)) return;
          this.approvals.add(id);
          const details: Record<string, string> = {};
          if (typeof approval.request.command === 'string')
            details.command = approval.request.command;
          if (typeof approval.request.cwd === 'string') details.cwd = approval.request.cwd;
          void active.execution
            .approve({
              id,
              source: 'native',
              scope: 'session',
              continuation: 'native-followup',
              kind: 'command',
              callId: id,
              details,
              ...(approval.expiresAtMs !== undefined ? { expiresAt: approval.expiresAtMs } : {}),
            })
            .then(async (decision) => {
              if (!this.approvals.delete(id)) return;
              await this.client.request('exec.approval.resolve', {
                id,
                decision: decision === 'allow' ? 'allow-once' : 'deny',
              });
            })
            .catch(() => {
              this.approvals.delete(id);
            });
          return;
        }
        if (event.event === 'exec.approval.resolved') {
          const approval = event.payload as { id?: string };
          if (approval.id) {
            this.approvals.delete(approval.id);
            for (const run of this.activeRuns.values()) run.execution?.expireApproval(approval.id);
          }
          return;
        }
        if (event.event !== 'chat') return;
        const chat = { ...(event.payload as ChatEvent) };
        for (const [id, execution] of this.executions) {
          if (execution.runId === chat.runId && this.sessions.get(id) === chat.sessionKey) {
            const message = mergeChatStreamMessage(execution.chatMessage, chat);
            if (message !== undefined)
              chat.message = execution.chatMessage = message as NonNullable<ChatEvent['message']>;
            const result = this.chatResult(chat, execution.assistantText);
            if (result) execution.result = result;
          }
        }
        for (const listener of this.listeners) listener(chat);
      },
    });
    void this.ready.catch(() => {});
    this.client.start();
  }
  async describeCapabilities(): Promise<DriverCapabilities> {
    const info = await this.describe();
    const ready: CapabilityDescriptor =
      info.availability === 'ready'
        ? { status: 'supported' }
        : { status: 'unavailable', reason: 'openclaw connection is unavailable' };
    const write = this.scopes.has('operator.admin') || this.scopes.has('operator.write');
    const create: CapabilityDescriptor = !this.methods.has('sessions.create')
      ? { status: 'unsupported', reason: 'Gateway does not expose sessions.create' }
      : !write
        ? { status: 'unavailable', reason: 'Gateway credentials lack operator.write' }
        : ready;
    const start: CapabilityDescriptor = !this.methods.has('chat.send')
      ? { status: 'unsupported', reason: 'Gateway does not expose chat.send' }
      : !write
        ? { status: 'unavailable', reason: 'Gateway credentials lack operator.write' }
        : !info.capabilities.events
          ? {
              status: 'unavailable',
              reason: 'Gateway chat events are not observable with these credentials',
            }
          : ready;
    return {
      protocolVersion: 1,
      capabilities: {
        'workspace.manage': {
          status: 'unsupported',
          reason: 'Driver does not implement native workspace management',
        },
        'history.search': {
          status: 'unsupported',
          reason: 'OpenClaw Driver does not expose native history queries',
        },
        'history.read': {
          status: 'unsupported',
          reason: 'OpenClaw Driver does not expose native history queries',
        },
        'session.create': create,
        'session.resume': info.capabilities.resume
          ? ready
          : { status: 'unsupported', reason: 'Gateway does not expose authorized session resume' },
        'session.fork': {
          status: 'unsupported',
          reason: 'OpenClaw Driver does not implement native session fork',
        },
        'session.instructions': info.capabilities.systemPrompt
          ? ready
          : {
              status: 'unsupported',
              reason: 'System instructions require the configured native bridge',
            },
        'session.updateInstructions': {
          status: 'unsupported',
          reason: 'OpenClaw Driver does not support in-place session configuration changes',
        },
        'session.updateModel': {
          status: 'unsupported',
          reason: 'OpenClaw Driver does not support in-place session configuration changes',
        },
        'turn.start': start,
        'turn.reconcile': ready,
        'turn.reconcilePersisted': {
          status: 'unsupported',
          reason: 'OpenClaw Driver has no persisted run lookup',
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
    try {
      await this.ready;
    } catch {
      /* Unavailability is returned as a fact. */
    }
    const allowed = (scope: string) => this.scopes.has('operator.admin') || this.scopes.has(scope);
    const read = allowed('operator.read'),
      write = allowed('operator.write');
    return {
      name: this.name,
      version: this.version,
      availability: this.connected && !this.disposed ? 'ready' : 'unavailable',
      capabilities: {
        models: read && this.methods.has('models.list'),
        modelSelection: write && this.methods.has('sessions.create'),
        tools: this.capabilities.tools && write,
        systemPrompt: this.capabilities.systemPrompt && write,
        // Protocol v3 Gateways can omit sessions.resolve from hello. Resolve the actual ID on resume.
        resume: read && this.methods.has('sessions.list'),
        events: read && this.nativeEvents.has('chat'),
        interrupt: write && this.methods.has('chat.abort'),
        // queueMode is not separately advertised; gate on the verified release baseline.
        steer: write && this.methods.has('chat.send') && this.supportsSteering(),
        nativeApprovals:
          allowed('operator.approvals') &&
          this.methods.has('exec.approval.resolve') &&
          this.nativeEvents.has('exec.approval.requested')
            ? 'session-followup'
            : false,
      },
    };
  }
  private supportsSteering(): boolean {
    const version = this.version?.match(/^(\d{4})\.(\d+)\.(\d+)(?:$|[-+])/);
    if (!version) return false;
    const release = Number(version[1]) * 10000 + Number(version[2]) * 100 + Number(version[3]);
    return release >= 20261009;
  }
  async steer(
    nativeSessionId: string,
    nativeRunId: string,
    input: string,
  ): Promise<ControlReceipt> {
    if (!(await this.describe()).capabilities.steer)
      return { status: 'not_supported', disposition: 'next-turn' };
    const run = this.activeRuns.get(nativeRunId);
    if (!run || run.interrupted || run.key !== this.sessions.get(nativeSessionId))
      throw new Error('Native run not active');
    const nativeInputId = randomUUID();
    try {
      const receipt = await this.client.request<{ runId?: string; status?: string }>('chat.send', {
        sessionKey: run.key,
        sessionId: nativeSessionId,
        message: input,
        queueMode: 'steer',
        suppressCommandInterpretation: true,
        idempotencyKey: nativeInputId,
      });
      if (
        receipt.runId === nativeInputId &&
        ['started', 'in_flight', 'ok', 'accepted'].includes(receipt.status ?? '')
      )
        return { status: 'accepted', disposition: 'current-or-next-turn', nativeInputId };
    } catch {
      // The Gateway may already own this input. Never retry it as another prompt.
    }
    return { status: 'unknown', nativeInputId };
  }
  async interrupt(nativeSessionId: string, nativeRunId: string): Promise<void> {
    const run = this.activeRuns.get(nativeRunId);
    if (!run || run.key !== this.sessions.get(nativeSessionId))
      throw new Error('Native run not active');
    if (run.interrupted) return;
    let receipt: { aborted?: boolean; runIds?: string[] };
    try {
      receipt = await this.client.request('chat.abort', {
        sessionKey: run.key,
        runId: nativeRunId,
      });
    } catch (error) {
      run.unknown();
      throw error;
    }
    if (receipt.aborted !== true || !receipt.runIds?.includes(nativeRunId))
      throw new Error('Native cancellation was not accepted for this run');
    run.interrupted = true;
  }

  validateExtension(extension: Extension): void {
    this.options.bridge?.validate(extension);
  }
  private async prepareModels(): Promise<void> {
    await this.ready;
    if (!this.custom.length) return;
    this.customReady ??= (async () => {
      const current = await this.client.request<{
        hash: string;
        config?: { agents?: { defaults?: { models?: Record<string, unknown> } } };
      }>('config.get', {});
      if (typeof current.hash !== 'string' || !current.hash)
        throw new Error('Native configuration revision missing');
      const providers = Object.fromEntries(
        this.custom.map((m) => [
          m.provider,
          {
            baseUrl: m.baseUrl,
            api: m.protocol === 'responses' ? 'openai-responses' : 'openai-completions',
            ...(m.apiKey ? { apiKey: m.apiKey } : {}),
            models: [
              {
                id: m.id,
                name: m.name ?? m.id,
                contextWindow: m.contextWindow ?? 131072,
                maxTokens: m.maxOutputTokens ?? 8192,
                input: ['text'],
                ...(typeof m.reasoning === 'boolean' ? { reasoning: m.reasoning } : {}),
                ...(m.compat && Object.keys(m.compat).length > 0 ? { compat: m.compat } : {}),
              },
            ],
          },
        ]),
      );
      const allowlist = current.config?.agents?.defaults?.models;
      await this.client.request('config.patch', {
        baseHash: current.hash,
        raw: JSON.stringify({
          models: { providers },
          ...(allowlist && Object.keys(allowlist).length
            ? {
                agents: {
                  defaults: {
                    models: Object.fromEntries(
                      this.custom.map((m) => [nativeModelRef(m), { alias: m.name ?? m.id }]),
                    ),
                  },
                },
              }
            : {}),
        }),
      });
      // A successful native config write can reload the Gateway. Only read probes are retried.
      const deadline = Date.now() + 120000;
      while (Date.now() < deadline) {
        try {
          const result = await this.readModels();
          if (
            this.custom.every((m) =>
              result.some((row) => row.id === m.id && row.provider === m.provider),
            )
          )
            return;
        } catch {
          // Reconnection/catalog publication after our acknowledged configuration write.
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      throw new Error(
        'Custom model configuration was acknowledged but catalog publication is unconfirmed',
      );
    })();
    return this.customReady;
  }
  private async readModels(): Promise<HarnessModel[]> {
    const result = await this.client.request<{
      models: { id: string; name?: string; provider: string }[];
    }>('models.list', {
      ...(this.options.agentId ? { agentId: this.options.agentId } : {}),
      view: 'default',
    });
    if (
      !Array.isArray(result.models) ||
      result.models.some((m) => typeof m.id !== 'string' || !m.id || typeof m.provider !== 'string')
    )
      throw new Error('Invalid native model catalog');
    return result.models.map((m) => ({
      id: m.id,
      provider: m.provider,
      name: m.name ?? m.id,
      source: 'native',
    }));
  }
  async listModels(): Promise<readonly HarnessModel[]> {
    await this.prepareModels();
    const native = await this.readModels();
    return [
      ...native.filter((m) => !this.custom.some((c) => c.provider === m.provider && c.id === m.id)),
      ...customCatalog(this.custom),
    ];
  }
  private async bindBridge(id: string, key: string, snapshot: Snapshot): Promise<void> {
    if (!this.options.bridge) return;
    this.options.bridge.bind(id, snapshot, [key]);
    const response = await this.client.request<{ fingerprint: string }>('harness.bind', {
      sessionId: id,
      sessionKey: key,
    });
    if (response.fingerprint !== snapshot.fingerprint)
      throw new Error('Native bridge configuration mismatch');
  }
  async create(snapshot: Snapshot): Promise<string> {
    if (this.disposed) throw new Error('Driver disposed');
    await this.ready;
    await this.prepareModels();
    if ((snapshot.tools.length || snapshot.systemPrompt) && !this.options.bridge)
      throw new Error('OpenClaw control extension bridge not configured');
    if (this.options.bridge) {
      this.options.bridge.validate(snapshot);
      const description = await this.client.request<{ origin: string; tools: Snapshot['tools'] }>(
        'harness.describe',
        {},
      );
      if (
        description.origin !== this.options.bridge.connection().url ||
        canonical(description.tools) !== canonical(this.options.bridge.declarations())
      )
        throw new Error('Wrong native bridge installation');
    }
    const bindingId = randomUUID();
    const result = await this.client.request<{ key: string; sessionId: string }>(
      'sessions.create',
      {
        key: `agent:${this.options.agentId ?? 'main'}:hh-${bindingId}`,
        agentId: this.options.agentId ?? 'main',
        ...(snapshot.model || this.options.model
          ? { model: nativeModelRef(snapshot.model ?? this.options.model!) }
          : {}),
        ...optional('cwd', snapshot.cwd),
        // Gateway labels are unique: configuration equality must not merge sessions.
        label: 'harness:' + snapshot.fingerprint + ':' + bindingId,
      },
      // A newly started gateway loads its agent database on the first session.
      { timeoutMs: this.options.timeoutMs ?? 120000 },
    );
    if (!result.key || !result.sessionId) throw new Error('Missing native OpenClaw binding');
    await this.bindBridge(result.sessionId, result.key, snapshot);
    this.sessions.set(result.sessionId, result.key);
    this.sdkTools.set(result.sessionId, new Set(snapshot.tools.map((tool) => tool.name)));
    return result.sessionId;
  }
  async resume(nativeId: string, snapshot: Snapshot): Promise<void> {
    if (this.disposed) throw new Error('Driver disposed');
    await this.ready;
    await this.prepareModels();
    if ((snapshot.tools.length || snapshot.systemPrompt) && !this.options.bridge)
      throw new Error('OpenClaw control extension bridge not configured');
    const agent = optional('agentId', this.options.agentId);
    const timeout = optional('timeoutMs', this.options.timeoutMs);
    const result = await this.client.request<{ key: string }>(
      'sessions.resolve',
      { sessionId: nativeId, ...agent },
      timeout,
    );
    if (!result.key) throw new Error('Native session not found');
    const listing = await this.client.request<{
      sessions: { key: string; sessionId: string; label?: string }[];
    }>(
      'sessions.list',
      {
        ...agent,
        search: result.key,
        limit: 2,
        includeDerivedTitles: false,
        includeLastMessage: false,
      },
      timeout,
    );
    if (
      !listing.sessions.some(
        (row) =>
          row.key === result.key &&
          row.sessionId === nativeId &&
          (row.label === 'harness:' + snapshot.fingerprint ||
            (row.label?.startsWith('harness:' + snapshot.fingerprint + ':') &&
              /^[a-f0-9-]{36}$/.test(
                row.label.slice(('harness:' + snapshot.fingerprint + ':').length),
              ))),
      )
    )
      throw new Error('Native session configuration mismatch');
    if (snapshot.model || this.options.model)
      await this.client.request('sessions.patch', {
        key: result.key,
        expectedSessionId: nativeId,
        model: nativeModelRef(snapshot.model ?? this.options.model!),
      });
    await this.bindBridge(nativeId, result.key, snapshot);
    this.sessions.set(nativeId, result.key);
    this.sdkTools.set(nativeId, new Set(snapshot.tools.map((tool) => tool.name)));
  }
  async close(nativeId: string): Promise<void> {
    const key = this.sessions.get(nativeId);
    this.options.bridge?.release(nativeId);
    if (this.options.bridge && key)
      await this.client.request('harness.release', { sessionId: nativeId, sessionKey: key });
    this.sessions.delete(nativeId);
    this.sdkTools.delete(nativeId);
    this.executions.delete(nativeId);
  }
  private chatResult(event: ChatEvent, assistantText?: string): RunResult | undefined {
    if (!event.runId || !['final', 'error', 'aborted'].includes(event.state ?? '')) return;
    const content = event.message?.content;
    return {
      nativeId: event.runId,
      status:
        event.state === 'final' ? 'completed' : event.state === 'aborted' ? 'cancelled' : 'failed',
      ...(event.state === 'error' ? { failureReason: 'runtime_failed' as const } : {}),
      text:
        assistantText ??
        (typeof content === 'string'
          ? content
          : (content
              ?.filter((p) => p.type === 'text')
              .map((p) => p.text ?? '')
              .join('\n') ?? '')),
    };
  }
  async reconcile(nativeId: string, runId: string): Promise<RunResult> {
    if (!this.sessions.has(nativeId)) throw new Error('Native session not bound');
    const execution = this.executions.get(nativeId);
    // Gateway history has no durable runId-to-output association. Do not infer
    // success from the latest assistant message or resubmit chat.send.
    return execution?.runId === runId && execution.result
      ? { ...execution.result }
      : { nativeId: runId, status: 'unknown', text: '' };
  }
  async run(
    nativeId: string,
    input: string,
    callTool: Parameters<DriverPort['run']>[2],
    signal?: AbortSignal,
    execution?: DriverExecution,
  ): Promise<RunResult> {
    if (this.disposed) throw new Error('Driver disposed');
    await this.ready;
    signal?.throwIfAborted();
    const sessionKey = this.sessions.get(nativeId);
    if (!sessionKey) throw new Error('Native session not bound');
    this.options.bridge?.activate(nativeId, callTool);
    const runId = randomUUID();
    this.executions.set(nativeId, { runId });
    const stored = this.executions.get(nativeId)!;
    this.activeRuns.set(runId, {
      key: sessionKey,
      interrupted: false,
      unknown: () => unknown(),
      ...(execution ? { execution } : {}),
    });
    let streamedText = '';
    let finish: (result: RunResult) => void = () => {};
    const done = new Promise<RunResult>((resolve) => {
      finish = resolve;
    });
    const unknown = (failureReason: RunFailureReason = 'runtime_connection_lost') =>
      finish({ nativeId: runId, status: 'unknown', text: '', failureReason });
    const listener = (event: ChatEvent) => {
      if (event.runId !== runId || event.sessionKey !== sessionKey) return;
      if (stored.assistantText === undefined && ['delta', 'final'].includes(event.state ?? '')) {
        const content = event.message?.content;
        const text =
          typeof content === 'string'
            ? content
            : content
                ?.filter((part) => part.type === 'text')
                .map((part) => part.text ?? '')
                .join('\n');
        if (text !== undefined && text !== streamedText) {
          execution?.emit(
            text.startsWith(streamedText)
              ? { type: 'text.delta', itemId: runId, text: text.slice(streamedText.length) }
              : { type: 'text.replace', itemId: runId, text },
          );
          streamedText = text;
        }
      }
      const result = this.chatResult(event, stored.assistantText);
      if (result) {
        execution?.started(runId);
        finish(result);
      }
    };
    this.listeners.add(listener);
    this.disconnects.add(unknown);
    const abort = () => {
      void this.interrupt(nativeId, runId).catch(() => {});
    };
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => unknown('runtime_timeout'), this.options.timeoutMs ?? 120000);
    try {
      const dispatch = this.client
        .request<{ runId: string }>('chat.send', {
          sessionKey,
          message: input,
          idempotencyKey: runId,
        })
        .then(
          (accepted) => {
            if (accepted.runId !== runId)
              return { nativeId: runId, status: 'unknown' as const, text: '' };
            clearTimeout(timer);
            execution?.started(runId);
            if (signal?.aborted) abort();
            return done;
          },
          () => ({ nativeId: runId, status: 'unknown' as const, text: '' }),
        );
      // The receipt itself can be lost. A deadline/terminal event must also bound
      // this wait, without issuing another chat.send or guessing the outcome.
      return await Promise.race([dispatch, done]);
    } catch {
      return { nativeId: runId, status: 'unknown', text: '' };
    } finally {
      clearTimeout(timer);
      this.activeRuns.delete(runId);
      this.listeners.delete(listener);
      this.disconnects.delete(unknown);
      signal?.removeEventListener('abort', abort);
      this.options.bridge?.deactivate(nativeId);
    }
  }
  async dispose(): Promise<void> {
    for (const id of this.sessions.keys()) this.options.bridge?.release(id);
    this.disposed = true;
    clearTimeout(this.handshakeTimer);
    this.rejectReady(new Error('Driver disposed'));
    await this.client.stopAndWait({ timeoutMs: 3000 });
    this.sessions.clear();
    this.sdkTools.clear();
    this.executions.clear();
  }
}
