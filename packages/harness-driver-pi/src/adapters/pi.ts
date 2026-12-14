import type { PiOptions } from '@hi-harness/harness-driver-pi/contract';
export type { PiOptions } from '@hi-harness/harness-driver-pi/contract';
import { randomUUID } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Usage } from '@earendil-works/pi-ai';
import { PiHistoryReader } from './pi-history-reader.js';
import type {
  ControlReceipt,
  CustomModel,
  DriverExecution,
  Extension,
  DriverPort,
  DriverCapabilities,
  CapabilityDescriptor,
  HarnessInfo,
  Json,
  ModelSelection,
  RunFailureReason,
  RunResult,
  Snapshot,
  TokenUsage,
} from '@hi-harness/harness-adapter/driver';
import { customCatalog, customModels } from '@hi-harness/harness-adapter/driver';
import { optional, traceText } from '@hi-harness/harness-adapter/driver';
import { PiRpc, PiTransportError, type HostCall } from './pi-rpc.js';

const nativeTools = ['read', 'bash', 'edit', 'write'];
function modelFailure(message = ''): RunFailureReason {
  // 两种协议的 SDK 分别使用「400 …」和「供应商 API error (400): …」。
  const status = Number(/^(?:[^\n]*? API error \()?(\d{3})\b/.exec(message)?.[1]);
  if (status === 400) {
    if (
      /function tools with reasoning_effort are not supported/i.test(message) &&
      message.includes('/v1/responses')
    )
      return 'model_tools_require_responses';
    if (/regex lookaround is not supported/i.test(message)) return 'model_tool_regex_unsupported';
    if (
      /invalid[_ ](?:json[_ ]schema|function[_ ]parameters)|invalid schema for function/i.test(
        message,
      )
    )
      return 'model_tool_schema_invalid';
    return 'model_request_rejected';
  }
  if (status === 401 || status === 403) return 'model_authorization_failed';
  if (status === 429) return 'model_rate_limited';
  if (status >= 500 && status < 600) return 'model_service_unavailable';
  return 'runtime_failed';
}

interface PiSession {
  rpc: PiRpc;
  snapshot: Snapshot;
  model: CustomModel;
  version: string;

  run?: {
    id: string;
    cancelled: boolean;
    preflightCancelled: boolean;
    admitted: boolean;
    finished: boolean;
    steering?: Promise<ControlReceipt>;
    queueChanged?: () => void;
    signal: AbortSignal;
    approvals: Set<string>;
    activity(): void;
    requestAbort(): Promise<void>;
    callTool: Parameters<DriverPort['run']>[2];
    execution?: DriverExecution;
  };
}

/** External Pi CLI over RPC. The host owns resources, credentials and business tool authorization. */
export class PiDriver implements DriverPort {
  static readonly customModelProtocols = ['responses', 'chat-completions'] as const;
  readonly name = 'pi';
  readonly capabilities = {
    tools: true,
    systemPrompt: true,
    resume: false,
    sessionCwd: true,
    sessionEnvironment: true,
    events: true,
    models: true,
    modelSelection: true,
    permission: true,
  };
  private readonly custom: CustomModel[];
  private readonly sessions = new Map<string, PiSession>();

  private historyReader?: PiHistoryReader;
  private disposed = false;
  private probing?: Promise<string | undefined>;
  private readonly starting = new Set<Promise<unknown>>();

  private async track<T>(operation: Promise<T>): Promise<T> {
    this.starting.add(operation);
    try {
      return await operation;
    } finally {
      this.starting.delete(operation);
    }
  }

  constructor(private readonly options: PiOptions) {
    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) ||
        options.timeoutMs < 1 ||
        options.timeoutMs > 2_147_483_647)
    )
      throw new Error('Invalid Pi timeout');
    if (!isAbsolute(options.cwd)) throw new Error('Pi cwd must be absolute');
    if (options.sessionDir !== undefined && !isAbsolute(options.sessionDir))
      throw new Error('Pi session directory must be absolute');
    this.capabilities.resume = options.sessionDir !== undefined;
    this.custom = customModels(options.customModels);
  }

  async listHistorySessions(
    input: {
      query?: string;
      limit?: number;
      cursor?: string;
    } = {},
  ) {
    if (!this.options.sessionDir) throw new Error('Pi history requires a session directory');
    const needle = input.query?.trim().toLocaleLowerCase();
    const rows = await this.track(
      this.queryHistory<
        {
          nativeSessionId: string;
          nativeSessionVersion: string;
          title: string;
          updatedAt: number;
        }[]
      >(),
    );
    const all = rows.filter((item) => !needle || item.title.toLocaleLowerCase().includes(needle));
    const offset = input.cursor ? Number(input.cursor) : 0;
    if (!Number.isInteger(offset) || offset < 0) throw new Error('invalid_history_cursor');
    const pageLimit = input.limit ?? all.length;
    const items = all.slice(offset, offset + pageLimit);
    return {
      items,
      ...(input.limit !== undefined && offset + items.length < all.length
        ? { nextCursor: String(offset + items.length) }
        : {}),
    };
  }

  private async queryHistory<T>(id?: string): Promise<T> {
    if (this.disposed) throw new Error('Driver disposed');
    const directory = this.options.sessionDir;
    if (!directory) throw new Error('Pi history requires a session directory');
    let result: T | undefined;
    const { rpc } = await PiRpc.start(
      this.options,
      this.options.cwd,
      ['--no-session'],
      async (method, data) => {
        if (method === 'bootstrap')
          return {
            models: [],
            tools: [],
            shell: false,
            history: { cwd: this.options.cwd, directory, id },
          };
        if (method === 'history') result = data as T;
        else if (method !== 'ready') throw new Error('Unexpected Pi history call');
      },
    );
    await rpc.stop();
    if (result === null) throw new Error('Pi native session was not found');
    if (result === undefined) throw new Error('Pi history unavailable');
    return result;
  }

  async readHistorySession(nativeId: string, cursor?: string, limit?: number) {
    if (this.disposed) throw new Error('Driver disposed');
    this.historyReader ??= new PiHistoryReader(this.options);
    return this.track(this.historyReader.read(nativeId, cursor, limit));
  }

  sessionVersion(nativeId: string): string | undefined {
    return this.options.sessionDir ? nativeId : undefined;
  }

  expectSessionVersion(nativeId: string, version: string): void {
    if (version !== nativeId) throw new Error('Pi native session identity changed');
  }

  async listModels() {
    return customCatalog(this.custom);
  }

  async describeCapabilities(): Promise<DriverCapabilities> {
    const info = await this.describe();
    const ready: CapabilityDescriptor =
      info.availability === 'ready'
        ? { status: 'supported' }
        : { status: 'unavailable', reason: 'pi connection is unavailable' };
    return {
      protocolVersion: 1,
      capabilities: {
        'workspace.manage': {
          status: 'unsupported',
          reason: 'Driver does not implement native workspace management',
        },
        'history.search': this.options.sessionDir
          ? ready
          : { status: 'unsupported', reason: 'Native history requires sessionDir' },
        'history.read': this.options.sessionDir
          ? ready
          : { status: 'unsupported', reason: 'Native history requires sessionDir' },
        'session.create': ready,
        'session.resume': this.options.sessionDir
          ? ready
          : { status: 'unsupported', reason: 'Native history requires sessionDir' },
        'session.fork': {
          status: 'unsupported',
          reason: 'Pi Driver does not implement native session fork',
        },
        'session.instructions': ready,
        'session.updateInstructions': ready,
        'session.updateModel': ready,
        'turn.start': ready,
        'turn.reconcile': { status: 'unsupported', reason: 'Pi has no durable run reconciliation' },
        'turn.reconcilePersisted': {
          status: 'unsupported',
          reason: 'Pi has no durable run reconciliation',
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
        { name: 'permission', scope: 'session', schema: { enum: ['ask', 'full'] } },
        {
          name: 'env',
          scope: 'session',
          schema: {
            type: 'object',
            additionalProperties: { type: 'string' },
            description: 'Frozen non-secret command environment',
          },
        },
        {
          name: 'sessionDir',
          scope: 'connection',
          schema: {
            type: 'string',
            description: 'Absolute persistent session directory; omission uses in-memory sessions',
          },
        },
      ],
    };
  }
  async describe(): Promise<HarnessInfo> {
    const sessions = [...this.sessions.values()];
    const version = this.disposed
      ? undefined
      : sessions.length
        ? sessions.find((s) => s.rpc.alive)?.version
        : (this.historyReader?.activeVersion ??
          (await (this.probing ??= this.probe().finally(() => {
            delete this.probing;
          }))));
    return {
      name: this.name,
      version: version ?? 'unknown',
      availability: version ? 'ready' : 'unavailable',
      capabilities: {
        ...this.capabilities,
        interrupt: true,
        steer: true,
        currentRunSteer: true,
        nativeApprovals: 'run',
      },
    };
  }

  private async probe(): Promise<string | undefined> {
    const probeModel: CustomModel = {
      provider: 'hh-probe',
      id: 'probe',
      protocol: 'responses',
      baseUrl: 'http://127.0.0.1:1',
    };
    try {
      const { rpc, version } = await PiRpc.start(
        this.options,
        this.options.cwd,
        ['--no-session'],
        async (method) => {
          if (method === 'bootstrap')
            return {
              models: [probeModel],
              tools: [
                {
                  name: 'hh_probe',
                  description: 'Probe',
                  inputSchema: { type: 'object', properties: {} },
                },
              ],
              shell: true,
            };
          if (method !== 'ready') throw new Error('Unexpected Pi probe request');
        },
      );
      try {
        const selected = await rpc.request({
          type: 'set_model',
          provider: probeModel.provider,
          modelId: probeModel.id,
        });
        if (selected?.id === probeModel.id && selected.provider === probeModel.provider)
          return version;
      } finally {
        await rpc.stop();
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  validateExtension(extension: Extension): void {
    if (extension.tools?.some((tool) => nativeTools.includes(tool.name)))
      throw new Error('Extension tool conflicts with a Pi native tool');
  }

  private select(selection?: ModelSelection): CustomModel {
    const model = this.custom.find(
      (m) => m.id === selection?.id && m.provider === selection.provider,
    );
    if (!model) throw new Error('Select a configured Pi model before starting a session');
    return model;
  }

  async create(snapshot: Snapshot): Promise<string> {
    return this.track(this.open(snapshot));
  }

  private async open(snapshot: Snapshot, nativeId?: string): Promise<string> {
    if (this.disposed) throw new Error('Driver disposed');
    if (snapshot.permission === 'auto') throw new Error('Pi supports ask or full permission');
    const model = this.select(snapshot.model);
    const cwd = snapshot.cwd ?? this.options.cwd;
    const args = this.options.sessionDir
      ? ['--session-dir', this.options.sessionDir]
      : ['--no-session'];
    if (nativeId) {
      const history = await this.queryHistory<{ cwd: string; file: string }>(nativeId);
      if ((await realpath(history.cwd)) !== (await realpath(cwd)))
        throw new Error('Pi session working directory changed');
      args.push('--session', history.file);
    }
    if (this.options.disableTools) args.push('--no-tools');
    else
      args.push('--tools', [...nativeTools, ...snapshot.tools.map((tool) => tool.name)].join(','));
    const allowed = new Set<'command' | 'file-change'>();
    let state: PiSession;
    const host: HostCall = async (method, data) => {
      if (method === 'bootstrap')
        return {
          models: this.custom,
          tools: snapshot.tools,
          shell: Boolean(this.options.shellEnvironment || snapshot.env),
        };
      if (method === 'ready') return;
      const run = state?.run;
      if (!run || run.finished) throw new Error('Pi run is no longer active');
      if (method === 'turn') {
        run.admitted = true;
        run.execution?.admitted(run.id);
        // Let a caller waiting for admission cancel while the CLI is still in preflight.
        await Promise.resolve();
        run.preflightCancelled = run.cancelled;
        return { systemPrompt: state.snapshot.systemPrompt, id: run.id, cancelled: run.cancelled };
      }
      if (run.cancelled || (data as { runId?: unknown })?.runId !== run.id)
        throw new Error('Pi run is no longer active');
      const call = data as { id: string; name: string; input: Record<string, string> };
      if (method === 'tool' && snapshot.tools.some((tool) => tool.name === call.name))
        return run.callTool(call.name, call.input as Json, call.id);
      if (method === 'environment')
        return {
          ...(await this.options.shellEnvironment?.prepare(run.signal, snapshot.env, cwd)),
          ...snapshot.env,
        };
      if (method === 'approve') {
        const kind = call.name === 'bash' ? 'command' : 'file-change';
        if (snapshot.permission === 'full' || allowed.has(kind)) return true;
        run.approvals.add(call.id);
        run.activity();
        try {
          const decision = await run.execution?.approve({
            id: call.id,
            callId: call.id,
            source: 'native',
            scope: 'run',
            continuation: 'same-run',
            kind,
            details: {
              cwd,
              ...(kind === 'command'
                ? { command: call.input.command! }
                : { changes: [call.input.path!] }),
            },
          });
          if (run.finished || run.cancelled) return false;
          if (decision === 'allow-session') allowed.add(kind);
          return decision === 'allow-session' || decision === 'allow';
        } finally {
          run.approvals.delete(call.id);
          run.activity();
        }
      }
      throw new Error('Unknown Pi extension request');
    };
    const { rpc, state: info, version } = await PiRpc.start(this.options, cwd, args, host);
    if (
      this.disposed ||
      (nativeId && info.sessionId !== nativeId) ||
      this.sessions.has(info.sessionId)
    ) {
      await rpc.stop();
      throw new Error(
        this.disposed ? 'Driver disposed' : 'Pi session already open or identity changed',
      );
    }
    state = { rpc, model, snapshot, version };
    this.sessions.set(info.sessionId, state);
    return info.sessionId;
  }

  async resume(nativeId: string, snapshot: Snapshot): Promise<void> {
    await this.track(this.open(snapshot, nativeId));
  }

  async setSystemPrompt(nativeId: string, systemPrompt: string): Promise<void> {
    this.sessions.get(nativeId)!.snapshot.systemPrompt = systemPrompt;
  }

  setModel(nativeId: string, selection?: ModelSelection): void {
    this.sessions.get(nativeId)!.model = this.select(selection);
  }

  async run(
    nativeId: string,
    input: string,
    callTool: Parameters<DriverPort['run']>[2],
    signal?: AbortSignal,
    execution?: DriverExecution,
  ): Promise<RunResult> {
    const state = this.sessions.get(nativeId)!;
    const { rpc, model } = state;
    if (state.run) throw new Error('Pi session busy');
    const idleTimeoutMs = this.options.timeoutMs ?? 120000;
    const cancellation = new AbortController();
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let sent = false;
    let started = false;
    let observedAbort = false;
    let observedAssistant = false;
    let abortCommand: Promise<void> | undefined;
    const run: NonNullable<PiSession['run']> = {
      id: randomUUID(),
      cancelled: false,
      preflightCancelled: false,
      admitted: false,
      finished: false,
      callTool,
      signal: cancellation.signal,
      approvals: new Set<string>(),
      activity() {
        clearTimeout(idleTimer);
        if (!run.finished && (run.cancelled || run.approvals.size === 0)) {
          idleTimer = setTimeout(
            () => void rpc.stop('runtime_timeout').catch(() => {}),
            idleTimeoutMs,
          );
        }
      },
      async requestAbort() {
        if (run.finished) return;
        run.cancelled = true;
        cancellation.abort();
        for (const id of run.approvals) execution?.expireApproval(id);
        run.activity();
        if (started) {
          abortCommand ??= rpc.request({ type: 'abort' });
          await abortCommand;
        }
      },
      ...(execution ? { execution } : {}),
    };
    state.run = run;
    let text = '';
    let item = 0;
    let failureReason: RunFailureReason | undefined;
    const usage: TokenUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
      totalTokens: 0,
    };
    const addUsage = (value: Usage) => {
      usage.inputTokens += value.input + value.cacheRead + value.cacheWrite;
      usage.cachedInputTokens += value.cacheRead;
      usage.outputTokens += value.output;
      usage.reasoningOutputTokens += value.reasoning ?? 0;
      usage.totalTokens += value.totalTokens;
      execution?.emit({ type: 'usage.updated', usage: { ...usage } });
    };
    let settled!: () => void;
    let failed!: (error: Error) => void;
    const completion = new Promise<void>((resolve, reject) => {
      settled = resolve;
      failed = reject;
    });
    void completion.catch(() => {});
    rpc.onFailure = failed;
    rpc.onEvent = (event) => {
      if (run.finished || !run.admitted) return;
      run.activity();
      if (event.type === 'queue_update') run.queueChanged?.();
      if (event.type === 'agent_settled') {
        run.queueChanged?.();
        run.finished = true;
        clearTimeout(idleTimer);
        settled();
        return;
      }
      if (event.type === 'message_start' && event.message.role === 'assistant') item++;
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta')
        execution?.emit({
          type: 'text.delta',
          itemId: run.id + ':' + item,
          text: event.assistantMessageEvent.delta,
        });
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        const message = event.message;
        text = message.content
          .filter((part) => part.type === 'text')
          .map((part) => part.text)
          .join('');
        failureReason =
          message.stopReason === 'error' ? modelFailure(message.errorMessage) : undefined;
        observedAssistant = true;
        observedAbort = message.stopReason === 'aborted';
        addUsage(message.usage);
      }
      if (event.type === 'tool_execution_start' && nativeTools.includes(event.toolName))
        execution?.emit({
          type: 'tool.started',
          callId: event.toolCallId,
          name: event.toolName,
          source: 'native',
          ...optional('input', traceText(event.args)),
        });
      if (event.type === 'tool_execution_end' && nativeTools.includes(event.toolName))
        execution?.emit({
          type: 'tool.completed',
          callId: event.toolCallId,
          name: event.toolName,
          source: 'native',
          failed: event.isError,
          ...optional('output', traceText(event.result)),
        });
      if (event.type === 'compaction_end' && event.result) {
        if (event.result.usage) addUsage(event.result.usage);
        execution?.emit({ type: 'context.compacted' });
      }
      if (event.type === 'auto_retry_start' || event.type === 'auto_retry_end')
        execution?.emit({ type: 'run.retrying', active: event.type === 'auto_retry_start' });
    };
    const abort = () => {
      // A rejected interruption does not settle the native run. Its own completion or timeout does.
      void run.requestAbort().catch(() => {});
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (!signal?.aborted) {
        await rpc.request({ type: 'set_model', modelId: model.id, provider: model.provider });
      }
      if (signal?.aborted) run.cancelled = true;
      if (!run.cancelled) {
        sent = true;
        run.activity();
        const reply = await rpc.request({ type: 'prompt', message: input });
        if (!run.admitted || reply.disposition !== 'started') {
          // Queued and handled are not terminal results of the requested inference.
          await rpc.stop();
          return { nativeId: run.id, status: 'unknown', text };
        }
        started = true;
        execution?.started(run.id);
        if (run.cancelled && !run.finished) abort();
        await completion;
      }
      const cancelled =
        observedAbort || (!sent && run.cancelled) || (run.preflightCancelled && !observedAssistant);
      return {
        nativeId: run.id,
        status: cancelled
          ? 'cancelled'
          : failureReason
            ? 'failed'
            : observedAssistant
              ? 'completed'
              : 'unknown',
        text,
        ...(!cancelled && failureReason ? { failureReason } : {}),
      };
    } catch (error) {
      if (error instanceof PiTransportError) {
        return {
          nativeId: run.id,
          status: sent ? 'unknown' : 'failed',
          text,
          failureReason: error.reason,
        };
      }
      if (run.admitted) {
        await rpc.stop();
        return { nativeId: run.id, status: 'unknown', text };
      }
      // An explicit rejection before the command starts is authoritative.
      return { nativeId: run.id, status: 'failed', text, failureReason: 'runtime_rejected' };
    } finally {
      run.finished = true;
      clearTimeout(idleTimer);
      cancellation.abort();
      for (const id of run.approvals) execution?.expireApproval(id);
      run.queueChanged?.();
      await run.steering;
      if (rpc.alive && (run.cancelled || failureReason))
        await rpc.request({ type: 'clear_queue' }).catch(() => rpc.stop());
      signal?.removeEventListener('abort', abort);
      delete rpc.onEvent;
      delete rpc.onFailure;
      delete state.run;
    }
  }

  async interrupt(nativeId: string, runId: string): Promise<void> {
    const state = this.sessions.get(nativeId)!;
    if (state.run?.id !== runId) throw new Error('Pi run is no longer active');
    if (state.run.finished) throw new Error('Pi run is no longer active');
    await state.run.requestAbort();
  }

  async steer(nativeId: string, runId: string, input: string): Promise<ControlReceipt> {
    const state = this.sessions.get(nativeId);
    const run = state?.run;
    const next = { status: 'not_supported', disposition: 'next-turn' } as const;
    if (!state || !run || run.id !== runId || run.finished || run.cancelled) return next;
    // Pi exposes queue membership rather than a turn ID. Serialize submissions so that
    // an empty queue proves consumption by this turn, and clear any residue before a new turn.
    const previous = run.steering;
    const steer = async (): Promise<ControlReceipt> => {
      let dispatched = false;
      let acknowledged = false;
      try {
        await previous;
        const before = await state.rpc.request({ type: 'get_state' });
        if (!before.isStreaming || run.finished || run.cancelled) return next;
        dispatched = true;
        const reply = await state.rpc.request({ type: 'steer', message: input });
        acknowledged = true;
        if (reply.disposition === 'handled') return { status: 'accepted' };
        if (reply.disposition !== 'queued') {
          await state.rpc.stop();
          return { status: 'unknown' };
        }
        for (;;) {
          const changed = new Promise<void>((resolve) => {
            run.queueChanged = resolve;
          });
          const after = await state.rpc.request({ type: 'get_state' });
          if (
            !Number.isInteger(after.pendingMessageCount) ||
            after.pendingMessageCount < 0 ||
            typeof after.isStreaming !== 'boolean'
          )
            throw new Error('Invalid Pi steering queue');
          if (after.pendingMessageCount === 0) return { status: 'accepted' };
          if (run.finished || !after.isStreaming) {
            const removed = await state.rpc.request({ type: 'clear_queue' });
            return removed.steering.includes(input) ? next : { status: 'accepted' };
          }
          await changed;
        }
      } catch (error) {
        if (acknowledged || (dispatched && error instanceof PiTransportError)) {
          await state.rpc.stop();
          return { status: 'unknown' };
        }
        return next;
      } finally {
        delete run.queueChanged;
      }
    };
    run.steering = steer();
    return run.steering;
  }

  async close(nativeId: string): Promise<void> {
    const state = this.sessions.get(nativeId)!;
    await state.rpc.stop();
    this.sessions.delete(nativeId);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    try {
      await Promise.all([
        this.historyReader?.close(),
        Promise.allSettled([...this.starting, ...(this.probing ? [this.probing] : [])]),
      ]);
      await Promise.all(Array.from(this.sessions.keys(), (id) => this.close(id)));
    } finally {
      await this.options.shellEnvironment?.dispose();
    }
  }
}
