import { spawn, type ChildProcess } from 'node:child_process';
import { isAbsolute, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import {
  ClientApp,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type ClientConnection,
  type ClientCapabilities,
  type ContentBlock,
  type PromptResponse,
  type InitializeResponse,
  type ForkSessionResponse,
  type ForkSessionRequest,
  type NewSessionRequest,
  type NewSessionResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type SessionConfigOption,
  type SessionInfo,
  type SessionUpdate,
} from '@agentclientprotocol/sdk/unstable';
import type {
  CapabilityContext,
  DriverCapabilities,
  DriverExecution,
  DriverPort,
  HarnessInfo,
  HarnessModel,
  ModelSelection,
  PromptInputBlock,
  RunResult,
  RunFailureReason,
  Snapshot,
} from './api.js';
import { serveAcpTools } from './driver-acp-tools.js';
import {
  AcpInstructions,
  confirmInstructions,
  type InstructionReceipt,
} from './driver-acp-instructions.js';
import { AcpTurn } from './driver-acp-turn.js';
import { ModelSwitchBusyError, modelSelectionSchema } from './models.js';

export { recordedInstructions } from './driver-acp-instructions.js';
export type { ContentBlock as AcpContentBlock, SessionUpdate as AcpSessionUpdate };
export type AcpTurnUsage = NonNullable<PromptResponse['usage']>;

export { fetchGeminiApiModels } from './gemini-models.js';
export {
  AcpClient,
  AcpMcpHttpBridge,
  AcpRpcError,
  AcpSessionDriver,
  AcpTransportError,
  asAcpRecord,
  extractAcpModels,
  findAcpModelConfig,
  mapAcpUsage,
  type AcpConfigOption,
  type AcpConfigOptionValue,
  type AcpInitializeResult,
  type AcpManagedSession,
  type AcpMcpBridgeOptions,
  type AcpModeInfo,
  type AcpModelInfo,
  type AcpSessionDriverOptions,
  type AcpSessionResult,
  type AcpStartOptions,
} from './acp-session-driver.js';

export type {
  InitializeResponse as AcpInitializeResponse,
  SessionInfo as AcpSessionInfo,
  ClientApp as AcpClientApp,
} from '@agentclientprotocol/sdk/unstable';

/** Windows batch launchers (.cmd/.bat) only run through cmd.exe; quote paths with spaces. */
function windowsShellCommand(command: string) {
  if (process.platform !== 'win32' || !/\.(cmd|bat)$/i.test(command))
    return { command, shell: false };
  return { command: `"${command}"`, shell: true };
}

/** cmd.exe does not exit its children when terminated; kill the whole tree and await taskkill. */
function killWindowsProcessTree(child: ChildProcess) {
  const pid = child.pid;
  const systemRoot = process.env.SystemRoot;
  if (process.platform !== 'win32' || !pid || !systemRoot) {
    child.kill();
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const killer = spawn(
      join(systemRoot, 'System32', 'taskkill.exe'),
      ['/pid', String(pid), '/t', '/f'],
      { stdio: 'ignore', windowsHide: true },
    );
    const done = () => resolve();
    killer.once('error', () => {
      child.kill();
      done();
    });
    killer.once('exit', (code) => {
      if (code !== 0) child.kill();
      done();
    });
  });
}

export interface AcpDriverOptions {
  cwd: string;
  command?: string;
  commandArgs?: readonly string[];
  /** Complete environment for the native ACP process. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Maximum wait for setup, teardown or confirmation of cancellation. */
  timeoutMs?: number;
}

type HistoryQuery = Parameters<NonNullable<DriverPort['listHistorySessions']>>[0];

interface AcpProcess {
  connection: ClientConnection;
  ready: Promise<InitializeResponse>;
  initialized?: InitializeResponse;
  stop(): Promise<void>;
}

interface NativeSession {
  process: AcpProcess;
  instructions: AcpInstructions;
  compactionId?: string;
  checkCompaction?: () => Promise<string | undefined>;
  tools?: Awaited<ReturnType<typeof serveAcpTools>>;
  configOptions?: readonly SessionConfigOption[];
  defaultSelection?: ModelSelection;
  modelSelectionUnconfirmed?: boolean;
  permission?: Snapshot['permission'];
  turn?: AcpTurn;
}

const instructionConstraint =
  'Instructions are sent as text on first use, after changes or compaction, or when delivery cannot be verified. Replacing or clearing them does not erase earlier messages.';
const maxClosedReceipts = 128;

type SelectConfig = Extract<SessionConfigOption, { type: 'select' }>;

function selectConfig(
  options: readonly SessionConfigOption[] | null | undefined,
  category: string,
) {
  return options?.find(
    (option): option is SelectConfig => option.type === 'select' && option.category === category,
  );
}

function modelConfig(options: readonly SessionConfigOption[] | null | undefined) {
  return selectConfig(options, 'model');
}

function thoughtLevelConfig(options: readonly SessionConfigOption[] | null | undefined) {
  return selectConfig(options, 'thought_level');
}

function flattenSelectOptions(config: SelectConfig) {
  return config.options.flatMap((option) => ('options' in option ? option.options : [option]));
}

function advertisedReasoningEfforts(options: readonly SessionConfigOption[] | null | undefined) {
  const thought = thoughtLevelConfig(options);
  if (!thought) return undefined;
  const efforts = flattenSelectOptions(thought)
    .map(({ value }) => value)
    .filter((value) => modelSelectionSchema.shape.reasoningEffort.safeParse(value).success);
  if (!efforts.length) return undefined;
  return {
    reasoningEfforts: efforts,
    ...(efforts.includes(thought.currentValue)
      ? { defaultReasoningEffort: thought.currentValue }
      : {}),
  };
}

function defaultSelectionFromOptions(
  options: readonly SessionConfigOption[] | null | undefined,
): ModelSelection | undefined {
  const model = modelConfig(options);
  if (!model || !modelSelectionSchema.shape.id.safeParse(model.currentValue).success)
    return undefined;
  const thought = thoughtLevelConfig(options);
  const reasoningEffort =
    thought && modelSelectionSchema.shape.reasoningEffort.safeParse(thought.currentValue).success
      ? thought.currentValue
      : undefined;
  return {
    id: model.currentValue,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

export class AcpDriver implements DriverPort {
  get capabilities(): DriverPort['capabilities'] & { events: boolean } {
    return {
      tools: true,
      systemPrompt: true,
      sessionCwd: true,
      resume: true,
      events: true,
      models: true,
      modelSelection: true,
    };
  }
  protected readonly clientCapabilities: ClientCapabilities = {};
  protected configureClient(_app: ClientApp, _ownsSession: (id: string) => boolean) {}
  /** Only newly created, one-shot inference sessions belong to this cleanup. Resumed history is never included. */
  protected readonly ephemeralSessions: boolean = false;
  private readonly ephemeral = new Map<string, AcpProcess>();
  protected readonly supportsFork: boolean = false;
  protected readonly modelSpecificEfforts: boolean = false;
  // A null entry reserves the ID until native setup or its cleanup has finished.
  private readonly sessions = new Map<string, NativeSession | null>();
  private readonly closedReceipts = new Map<string, InstructionReceipt>();
  private readonly pendingPrompts = new Set<string>();
  private readonly timeoutMs: number;
  private native?: AcpProcess;
  private modelDiscovery: Promise<readonly HarnessModel[]> | undefined;
  private readonly processes = new Set<AcpProcess>();
  private disposed = false;

  constructor(
    readonly name: string,
    protected readonly options: AcpDriverOptions,
    private readonly agentName: string,
    private readonly launchArgs: readonly string[] = ['acp'],
  ) {
    this.timeoutMs = options.timeoutMs ?? 15_000;
    if (!isAbsolute(options.cwd)) throw new Error('ACP requires an absolute working directory');
    if (
      !Number.isSafeInteger(this.timeoutMs) ||
      this.timeoutMs < 1 ||
      this.timeoutMs > 2_147_483_647
    )
      throw new Error('Invalid ACP timeout');
  }

  private deadline() {
    return { cancellationSignal: AbortSignal.timeout(this.timeoutMs), stopWaitingOnCancel: true };
  }

  private connect() {
    if (this.native && !this.native.connection.signal.aborted) return this.native;
    return (this.native = this.startProcess());
  }

  protected completedCompaction(update: SessionUpdate): string | undefined {
    if (update.sessionUpdate === 'compaction_update' && update.status === 'completed')
      return update.compactionId;
  }

  private compacted(session: NativeSession, id: string) {
    if (session.compactionId === id) return;
    session.compactionId = id;
    session.instructions.compact();
    session.turn?.compacted();
  }

  protected confirmInstructions(id: string, runId: string) {
    confirmInstructions(
      this.sessions.get(id)?.instructions.receipt ?? this.closedReceipts.get(id),
      runId,
    );
  }

  protected invalidateInstructions(id: string, compactionId?: string) {
    const session = this.sessions.get(id);
    if (session) {
      if (compactionId !== undefined) {
        if (session.compactionId === compactionId) return;
        session.compactionId = compactionId;
      }
      session.instructions.compact();
      return;
    }
    this.closedReceipts.delete(id);
  }

  private startProcess() {
    if (this.disposed) throw new Error('Driver disposed');
    const shim = windowsShellCommand(this.options.command ?? this.name);
    const child = spawn(shim.command, [...(this.options.commandArgs ?? []), ...this.launchArgs], {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      ...(shim.shell ? { shell: true } : {}),
    });
    const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
    const activeTurn = (id: string): AcpTurn | undefined => {
      const session = this.sessions.get(id);
      return session?.process.connection === connection ? session.turn : undefined;
    };
    const app = new ClientApp()
      .onNotification('session/update', ({ params }) => {
        const session = this.sessions.get(params.sessionId);
        if (!session || session.process.connection !== connection) return;
        const compaction = this.completedCompaction(params.update);
        if (compaction) this.compacted(session, compaction);
        session.turn?.update(params.update);
      })
      .onRequest('session/request_permission', ({ requestId, params, signal }) => {
        const turn = activeTurn(params.sessionId);
        return turn
          ? turn.permission(requestId, params, signal)
          : { outcome: { outcome: 'cancelled' as const } };
      });
    this.configureClient(app, (id) => this.sessions.get(id)?.process.connection === connection);
    const connection = app.connect(
      ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)),
    );
    child.once('error', () => connection.close());
    child.stdin.on('error', () => connection.close());
    let stopping: Promise<void> | undefined;
    const stop = () => {
      if (!stopping) {
        connection.close();
        let killed: Promise<void>;
        if (shim.shell) {
          killed = killWindowsProcessTree(child);
        } else {
          child.kill();
          killed = Promise.resolve();
        }
        const force = setTimeout(() => {
          if (shim.shell) void killWindowsProcessTree(child);
          else child.kill('SIGKILL');
        }, 1000);
        stopping = Promise.all([exited, killed]).then(() => clearTimeout(force));
      }
      return stopping;
    };
    void connection.closed.then(stop);
    const ready = connection.agent
      .request(
        'initialize',
        {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {
            ...this.clientCapabilities,
            session: { ...this.clientCapabilities.session, compaction: {} },
          },
          clientInfo: { name: 'hi-harness', version: '1' },
        },
        this.deadline(),
      )
      .then((response) => {
        if (
          response.protocolVersion !== PROTOCOL_VERSION ||
          response.agentInfo?.name !== this.agentName ||
          typeof response.agentInfo.version !== 'string' ||
          !response.agentInfo.version
        )
          throw new Error('Unexpected ACP agent or protocol version');
        native.initialized = response;
        return response;
      })
      .catch(async () => {
        await stop();
        throw new Error(this.name + ' ACP initialization failed');
      });
    const native: AcpProcess = { connection, ready, stop };
    this.processes.add(native);
    void exited.then(() => this.processes.delete(native));
    return native;
  }

  private async describeProcess(native: AcpProcess): Promise<{
    info: HarnessInfo;
    canListHistory: boolean;
  }> {
    const initialized = await native.ready.catch(() => undefined);
    const caps = initialized?.agentCapabilities;
    const available = !!initialized && !native.connection.signal.aborted;
    return {
      canListHistory: available && Boolean(caps?.sessionCapabilities?.list),
      info: {
        name: this.name,
        version: available ? initialized.agentInfo!.version : null,
        availability: available ? 'ready' : 'unavailable',
        ...(!available ? { unavailableReason: this.name + ' ACP connection unavailable' } : {}),
        capabilities: this.extendCapabilities(
          {
            ...this.capabilities,
            tools: caps?.mcpCapabilities?.http === true,
            resume: !!(caps?.sessionCapabilities?.resume || caps?.loadSession),
            interrupt: true,
            steer: false,
            nativeApprovals: 'run',
            resourceLinks: true,
            imageInput: available && Boolean(caps?.promptCapabilities?.image),
          },
          initialized,
          available,
        ),
      },
    };
  }

  protected extendCapabilities(
    capabilities: HarnessInfo['capabilities'],
    _initialized: InitializeResponse | undefined,
    _available: boolean,
  ): HarnessInfo['capabilities'] {
    return capabilities;
  }

  describe(): Promise<HarnessInfo> {
    return this.describeProcess(this.connect()).then(({ info }) => info);
  }

  async describeCapabilities(context: CapabilityContext = {}): Promise<DriverCapabilities> {
    const owner = context.nativeSessionId
      ? this.sessions.get(context.nativeSessionId)?.process
      : undefined;
    const ownerOrPeer = owner ?? this.connect();
    const { info, canListHistory } = await this.describeProcess(ownerOrPeer);
    const ready =
      info.availability === 'ready'
        ? { status: 'supported' as const }
        : { status: 'unavailable' as const, reason: info.unavailableReason! };
    const unsupported = {
      status: 'unsupported' as const,
      reason: 'Not implemented by this ACP driver',
    };
    return {
      protocolVersion: 1,
      capabilities: {
        'workspace.manage': unsupported,
        'history.search': info.availability === 'ready' && !canListHistory ? unsupported : ready,
        'history.read': {
          status: 'unsupported',
          reason: 'ACP session/list exposes session summaries only, not transcript reads',
        },
        'session.create': ready,
        'session.resume':
          info.availability === 'ready' && !info.capabilities.resume ? unsupported : ready,
        'session.fork':
          this.supportsFork &&
          ownerOrPeer.initialized?.agentCapabilities?.sessionCapabilities?.fork &&
          info.availability === 'ready'
            ? { ...ready, semantics: { independentConversation: true, acceptsTools: true } }
            : unsupported,
        'session.instructions': { ...ready, constraints: [instructionConstraint] },
        'session.updateInstructions': { ...ready, constraints: [instructionConstraint] },
        'session.updateModel': ready,
        'turn.start': ready,
        'turn.reconcile': unsupported,
        'turn.reconcilePersisted': unsupported,
      },
      configuration: [
        { name: 'cwd', scope: 'session', schema: { type: 'string' } },
        { name: 'command', scope: 'connection', schema: { type: 'string' } },
      ],
    };
  }

  protected historyVersion(item: SessionInfo) {
    return item.updatedAt ?? item.sessionId;
  }

  protected historySummaries(sessions: SessionInfo[]): SessionInfo[] | Promise<SessionInfo[]> {
    return sessions;
  }

  listHistorySessions(input?: HistoryQuery) {
    return this.historyPage(input);
  }

  protected async historyPage(input?: HistoryQuery, nativeId?: string) {
    const native = this.connect();
    const { agentCapabilities } = await native.ready;
    if (!agentCapabilities?.sessionCapabilities?.list)
      throw new Error('ACP session listing unavailable');
    const result = await native.connection.agent.request(
      'session/list',
      {
        ...(input?.allProjects ? {} : { cwd: this.options.cwd }),
        ...(input?.cursor ? { cursor: input.cursor } : {}),
      },
      this.deadline(),
    );
    const query = input?.query?.trim().toLowerCase();
    const selected =
      nativeId === undefined
        ? result.sessions
        : result.sessions.filter((session) => session.sessionId === nativeId);
    const sessions = await this.historySummaries(selected);
    let items = sessions.map((item) => {
      const updatedAt = item.updatedAt ? Date.parse(item.updatedAt) : Number.NaN;
      return {
        nativeSessionId: item.sessionId,
        nativeSessionVersion: this.historyVersion(item),
        title: item.title?.trim() || item.sessionId,
        ...(item.cwd ? { cwd: item.cwd } : {}),
        ...(Number.isFinite(updatedAt) ? { updatedAt } : {}),
      };
    });
    if (query) {
      items = items.filter(
        (item) =>
          item.title.toLowerCase().includes(query) ||
          item.nativeSessionId.toLowerCase().includes(query) ||
          (item.cwd?.toLowerCase().includes(query) ?? false),
      );
    }
    const nextCursor = result.nextCursor || undefined;
    if (input?.limit !== undefined && !nextCursor && items.length > input.limit) {
      items = items.slice(0, input.limit);
    }
    return { items, ...(nextCursor ? { nextCursor } : {}) };
  }

  listModels(): Promise<readonly HarnessModel[]> {
    this.modelDiscovery ??= this.discoverModels().finally(() => {
      this.modelDiscovery = undefined;
    });
    return this.modelDiscovery;
  }

  private async discoverModels(): Promise<HarnessModel[]> {
    const shared = this.connect();
    const { agentCapabilities } = await shared.ready;
    // A peer without session/close needs a process whose lifetime ends with the probe.
    const native = agentCapabilities?.sessionCapabilities?.close ? shared : this.startProcess();
    let probeId: string | undefined;
    try {
      const session = await this.newSession(native, this.options.cwd);
      probeId = session.sessionId;
      const config = modelConfig(session.configOptions);
      if (!config) return [];
      const models: HarnessModel[] = [];
      for (const { value, name, description } of flattenSelectOptions(config)) {
        if (!modelSelectionSchema.shape.id.safeParse(value).success) continue;
        const isDefault = value === config.currentValue;
        const options =
          this.modelSpecificEfforts && !isDefault
            ? await this.setConfigOption(native, session.sessionId, config, value)
            : session.configOptions;
        models.push({
          id: value,
          name,
          ...(description ? { description } : {}),
          ...advertisedReasoningEfforts(options),
          isDefault,
          source: 'native',
        });
      }
      return models;
    } finally {
      try {
        if (probeId && this.modelSpecificEfforts && agentCapabilities?.sessionCapabilities?.delete)
          await native.connection.agent.request(
            'session/delete',
            { sessionId: probeId },
            this.deadline(),
          );
        else if (probeId && native === shared) await this.closeNativeSession(native, probeId);
      } finally {
        if (native !== shared) await native.stop();
      }
    }
  }

  private async mountTools(native: AcpProcess, snapshot: Snapshot) {
    if (!snapshot.tools?.length) return;
    if (!(await native.ready).agentCapabilities?.mcpCapabilities?.http)
      throw new Error('ACP peer does not support HTTP MCP tools');
    const tools = await serveAcpTools(snapshot.tools);
    if (native.connection.signal.aborted) {
      tools.close();
      throw new Error('ACP session disconnected');
    }
    return tools;
  }

  private async newSession(native: AcpProcess, cwd: string, tools?: NativeSession['tools']) {
    await native.ready;
    const result = await native.connection.agent.request<NewSessionResponse, NewSessionRequest>(
      'session/new',
      { cwd, mcpServers: tools ? [tools.descriptor] : [] },
      this.deadline(),
    );
    if (
      typeof result.sessionId !== 'string' ||
      !result.sessionId ||
      this.sessions.has(result.sessionId) ||
      this.pendingPrompts.has(result.sessionId)
    )
      throw new Error('Invalid ACP session identity');
    return result;
  }

  private reserveSession(id: string) {
    if (this.sessions.has(id)) throw new Error('ACP session already open');
    this.sessions.set(id, null);
  }

  private async setConfigOption(
    native: AcpProcess,
    id: string,
    config: SelectConfig,
    value: string,
  ) {
    const result = await native.connection.agent.request(
      'session/set_config_option',
      { sessionId: id, configId: config.id, value },
      this.deadline(),
    );
    return result.configOptions;
  }

  protected promptBlocks(
    _id: string,
    instructions: string,
    content: ContentBlock[],
    _userText?: string,
  ): ContentBlock[] {
    return instructions ? [{ type: 'text', text: instructions }, ...content] : content;
  }
  protected turnUsage(usage: AcpTurnUsage) {
    return {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
      ...(usage.cachedReadTokens != null && { cachedInputTokens: usage.cachedReadTokens }),
      ...(usage.cachedWriteTokens != null && { cacheWriteTokens: usage.cachedWriteTokens }),
      ...(usage.thoughtTokens != null && { reasoningOutputTokens: usage.thoughtTokens }),
    };
  }
  protected requestFailureReason(code: number, _data: unknown): RunFailureReason | undefined {
    if (code === -32000) return 'model_authorization_failed';
  }

  protected modelId(model: ModelSelection): string | undefined {
    return model.provider ? undefined : model.id;
  }

  private modelSession(id: string) {
    const session = this.session(id);
    if (session.turn || this.pendingPrompts.has(id)) throw new ModelSwitchBusyError();
    return session;
  }

  canSetModel(id: string, model?: ModelSelection) {
    const session = this.modelSession(id);
    if (session.process.connection.signal.aborted) return false;
    const target = model ?? session.defaultSelection;
    const config = modelConfig(session.configOptions);
    if (!target || !config) return false;
    const requested = this.modelId(target);
    if (!requested) return false;
    // Reasoning levels can change with the model. Confirm both settings in setModel.
    return (
      config.currentValue === requested ||
      flattenSelectOptions(config).some(({ value }) => value === requested)
    );
  }

  private async applyModelSelection(
    native: AcpProcess,
    id: string,
    currentOptions: readonly SessionConfigOption[] | null | undefined,
    model: ModelSelection,
    onChange?: () => void,
  ) {
    const idToSelect = this.modelId(model);
    let options = currentOptions ?? undefined;
    const config = modelConfig(options);
    if (!config || !idToSelect) throw new Error('ACP session model selection unavailable');
    if (config.currentValue !== idToSelect) {
      onChange?.();
      options = await this.setConfigOption(native, id, config, idToSelect);
      if (modelConfig(options)?.currentValue !== idToSelect)
        throw new Error('ACP session model selection unconfirmed');
    }
    if (model.reasoningEffort) {
      const thought = thoughtLevelConfig(options);
      // Older OpenCode selections stored the picker’s default even for models without effort.
      if (!thought && model.reasoningEffort === 'default' && this.modelSpecificEfforts)
        return options;
      if (!thought) throw new Error('ACP session reasoning effort unavailable');
      if (thought.currentValue !== model.reasoningEffort) {
        onChange?.();
        options = await this.setConfigOption(native, id, thought, model.reasoningEffort);
        if (thoughtLevelConfig(options)?.currentValue !== model.reasoningEffort)
          throw new Error('ACP session reasoning effort unconfirmed');
        if (modelConfig(options)?.currentValue !== idToSelect)
          throw new Error('ACP session model selection unconfirmed');
      }
    }
    return options;
  }

  private async restoreModelSelection(id: string, session: NativeSession) {
    const previousModel = modelConfig(session.configOptions);
    const previousEffort = thoughtLevelConfig(session.configOptions);
    if (!previousModel) throw new Error('Previous ACP session model selection unavailable');
    // Always ask the peer to confirm the old model because an earlier request may have applied.
    let options = await this.setConfigOption(
      session.process,
      id,
      previousModel,
      previousModel.currentValue,
    );
    if (modelConfig(options)?.currentValue !== previousModel.currentValue)
      throw new Error('ACP session model rollback unconfirmed');
    const thought = thoughtLevelConfig(options);
    if (previousEffort && thought && thought.currentValue !== previousEffort.currentValue)
      options = await this.setConfigOption(
        session.process,
        id,
        thought,
        previousEffort.currentValue,
      );
    if (
      modelConfig(options)?.currentValue !== previousModel.currentValue ||
      (previousEffort && thoughtLevelConfig(options)?.currentValue !== previousEffort.currentValue)
    )
      throw new Error('ACP session configuration rollback unconfirmed');
    session.configOptions = options;
    delete session.modelSelectionUnconfirmed;
  }

  protected instructionHistory(
    _id: string,
    _cwd: string,
  ):
    | {
        restore(): Promise<string | undefined>;
        checkCompaction?(): Promise<string | undefined>;
      }
    | undefined {
    return undefined;
  }

  private async bindSession(
    native: AcpProcess,
    id: string,
    snapshot: Snapshot,
    options: readonly SessionConfigOption[] | null | undefined,
    tools?: NativeSession['tools'],
    prior?: InstructionReceipt,
  ) {
    const defaultSelection = defaultSelectionFromOptions(options);
    const history = this.instructionHistory(id, snapshot.cwd ?? this.options.cwd);
    // Another client may have compacted or revised the context while detached.
    const recheckClosedReceipt = history && this.closedReceipts.has(id);
    const session: NativeSession = {
      process: native,
      instructions: new AcpInstructions(snapshot.systemPrompt, prior),
      ...(history?.checkCompaction && { checkCompaction: history.checkCompaction }),
      ...(snapshot.permission && { permission: snapshot.permission }),
      ...(tools ? { tools } : {}),
      ...(options ? { configOptions: options } : {}),
      ...(defaultSelection ? { defaultSelection } : {}),
    };
    try {
      if (snapshot.model) await this.updateModelSelection(id, session, snapshot.model);
      if (prior && (recheckClosedReceipt || !prior.delivered || prior.pending)) {
        const hash = await history?.restore();
        if (hash) {
          prior.delivered = hash;
          if (prior.pending?.hash === hash) delete prior.pending;
        } else delete prior.delivered;
      }
    } catch (error) {
      try {
        await this.closeNativeSession(native, id);
      } catch (closeError) {
        throw new AggregateError([error, closeError], 'ACP session setup and close failed');
      } finally {
        this.sessions.delete(id);
      }
      throw error;
    }
    if (tools) {
      const signal = native.connection.signal;
      if (signal.aborted) {
        this.sessions.delete(id);
        throw new Error('ACP session disconnected');
      }
      signal.addEventListener('abort', tools.close, { once: true });
    }
    this.closedReceipts.delete(id);
    this.sessions.set(id, session);
  }

  async create(snapshot: Snapshot): Promise<string> {
    const native = this.connect();
    if (
      this.ephemeralSessions &&
      !(await native.ready).agentCapabilities?.sessionCapabilities?.delete
    )
      throw new Error('ACP temporary sessions unavailable');
    const tools = await this.mountTools(native, snapshot);
    try {
      const result = await this.newSession(native, snapshot.cwd ?? this.options.cwd, tools);
      if (this.ephemeralSessions) this.ephemeral.set(result.sessionId, native);
      this.reserveSession(result.sessionId);
      await this.bindSession(native, result.sessionId, snapshot, result.configOptions, tools);
      return result.sessionId;
    } catch (error) {
      tools?.close();
      throw error;
    }
  }

  async fork(id: string, snapshot: Snapshot) {
    const native = this.connect();
    if (!this.supportsFork || !(await native.ready).agentCapabilities?.sessionCapabilities?.fork)
      throw new Error('ACP session fork unavailable');
    const tools = await this.mountTools(native, snapshot);
    try {
      // The parent may have started a prompt while we were mounting tools.
      this.requireSettledPrompt(id);
      const parent = this.sessions.get(id)?.instructions.receipt;
      const delivered = parent?.pending ? undefined : parent?.delivered;
      const result = await native.connection.agent.request<ForkSessionResponse, ForkSessionRequest>(
        'session/fork',
        {
          sessionId: id,
          cwd: snapshot.cwd ?? this.options.cwd,
          mcpServers: tools ? [tools.descriptor] : [],
        },
        this.deadline(),
      );
      if (!result.sessionId || result.sessionId === id)
        throw new Error('Invalid ACP fork identity');
      this.reserveSession(result.sessionId);
      // Check the child's history unless the parent stayed open and unchanged.
      const current = this.sessions.get(id)?.instructions.receipt;
      const inherited =
        delivered && current === parent && delivered === current?.delivered && !current.pending
          ? { delivered }
          : {};
      await this.bindSession(
        native,
        result.sessionId,
        snapshot,
        result.configOptions,
        tools,
        inherited,
      );
      return result.sessionId;
    } catch (error) {
      tools?.close();
      throw error;
    }
  }

  async resume(id: string, snapshot: Snapshot) {
    const native = this.connect();
    const { agentCapabilities } = await native.ready;
    this.requireSettledPrompt(id);
    const method = agentCapabilities?.sessionCapabilities?.resume
      ? 'session/resume'
      : agentCapabilities?.loadSession
        ? 'session/load'
        : undefined;
    if (!method) throw new Error('ACP session resumption unavailable');
    this.reserveSession(id);
    let tools: NativeSession['tools'];
    try {
      tools = await this.mountTools(native, snapshot);
      const result = await native.connection.agent.request<LoadSessionResponse, LoadSessionRequest>(
        method,
        {
          sessionId: id,
          cwd: snapshot.cwd ?? this.options.cwd,
          mcpServers: tools ? [tools.descriptor] : [],
        },
        this.deadline(),
      );
      await this.bindSession(
        native,
        id,
        snapshot,
        result?.configOptions,
        tools,
        this.closedReceipts.get(id) ?? {},
      );
    } catch (error) {
      tools?.close();
      this.sessions.delete(id);
      throw error;
    }
  }

  private session(id: string) {
    const session = this.sessions.get(id);
    if (!session) throw new Error('ACP session not open');
    return session;
  }

  private requireSettledPrompt(id: string) {
    if (this.pendingPrompts.has(id) || this.sessions.get(id)?.turn)
      throw new Error('ACP session has a pending prompt');
  }

  async prepareRun(id: string) {
    this.requireSettledPrompt(id);
    const session = this.session(id);
    if (session.process.connection.signal.aborted) throw new Error('ACP session disconnected');
    if (session.modelSelectionUnconfirmed) await this.restoreModelSelection(id, session);
  }

  async setSystemPrompt(id: string, instructions: string) {
    const session = this.session(id);
    this.requireSettledPrompt(id);
    session.instructions.set(instructions);
  }

  async setModel(id: string, model?: ModelSelection) {
    const session = this.modelSession(id);
    if (session.process.connection.signal.aborted) throw new Error('ACP session disconnected');
    if (session.modelSelectionUnconfirmed) await this.restoreModelSelection(id, session);
    const target = model ?? session.defaultSelection;
    if (target) await this.updateModelSelection(id, session, target);
  }

  private async updateModelSelection(id: string, session: NativeSession, target: ModelSelection) {
    let attempted = false;
    try {
      const confirmed = await this.applyModelSelection(
        session.process,
        id,
        session.configOptions,
        target,
        () => {
          attempted = true;
        },
      );
      if (confirmed) session.configOptions = confirmed;
    } catch (error) {
      if (attempted) {
        session.modelSelectionUnconfirmed = true;
        try {
          await this.restoreModelSelection(id, session);
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            'ACP session configuration rollback failed',
          );
        }
      }
      throw error;
    }
  }

  async interrupt(id: string, runId: string) {
    const session = this.session(id);
    const turn = session.turn;
    if (!turn || turn.id !== runId) throw new Error('ACP turn not active');
    session.tools?.setTurn();
    await turn.cancel();
  }

  async run(
    id: string,
    input: string,
    callTool: Parameters<DriverPort['run']>[2],
    signal?: AbortSignal,
    execution?: DriverExecution,
    inputBlocks?: readonly PromptInputBlock[],
  ): Promise<RunResult> {
    const session = this.session(id);
    const { connection } = session.process;
    this.requireSettledPrompt(id);
    if (connection.signal.aborted) throw new Error('ACP session unavailable');
    if (session.modelSelectionUnconfirmed) throw new Error('ACP session configuration unconfirmed');
    signal?.throwIfAborted();
    const turn = new AcpTurn(
      connection,
      id,
      this.timeoutMs,
      execution,
      this.capabilities.permission ? session.permission : undefined,
    );
    if (
      inputBlocks?.some((block) => block.type === 'image') &&
      !session.process.initialized?.agentCapabilities?.promptCapabilities?.image
    ) {
      return {
        nativeId: turn.id,
        text: '',
        status: 'failed',
        failureReason: 'image_input_unsupported',
      };
    }
    const contentBlocks: ContentBlock[] = inputBlocks?.length
      ? inputBlocks.map((block): ContentBlock => {
          if (block.type === 'text') return { type: 'text', text: block.text };
          if (block.type === 'resource_link')
            return {
              type: 'resource_link',
              uri: block.uri,
              name: block.name,
              ...(block.mimeType ? { mimeType: block.mimeType } : {}),
              ...(block.title ? { title: block.title } : {}),
            };
          return {
            type: 'image',
            data: block.data,
            mimeType: block.mimeType,
            ...(block.uri ? { uri: block.uri } : {}),
          };
        })
      : [{ type: 'text', text: input }];
    session.turn = turn;
    session.tools?.setTurn(callTool);
    const abort = () => {
      session.tools?.setTurn();
      void turn.cancel().catch(() => turn.observation.abort());
    };
    const outcome = (status: RunResult['status'], failureReason?: RunFailureReason): RunResult => {
      // Streaming output proves receipt, but an interrupted write may be missing
      // from native history. Leave unknown turns pending for reconciliation or resume.
      if (status !== 'unknown' && turn.received)
        confirmInstructions(session.instructions.receipt, turn.id);
      return {
        nativeId: turn.id,
        text: turn.output.join(''),
        status,
        ...(failureReason && { failureReason }),
      };
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const observationEnded = new Promise<void>((resolve) => {
        turn.observation.signal.onabort = () => resolve();
      });
      // ACP updates identify only the session. Reserve it until the peer actually replies.
      const instructions = session.instructions.begin(turn.id);
      const result = connection.agent
        .request(
          'session/prompt',
          {
            sessionId: id,
            prompt: this.promptBlocks(
              turn.id,
              instructions,
              contentBlocks,
              execution?.historyUserText,
            ),
          },
          { cancellationSignal: turn.observation.signal },
        )
        .finally(() => this.pendingPrompts.delete(id));
      this.pendingPrompts.add(id);
      execution?.admitted(turn.id);
      const response = await Promise.race([result, observationEnded]);
      if (!response) return outcome('unknown', 'runtime_timeout');
      const { stopReason, usage } = response;
      if (usage || ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal'].includes(stopReason))
        turn.received = true;
      if (usage)
        execution?.emit({
          type: 'usage.updated',
          usage: this.turnUsage(usage),
        });
      if (stopReason === 'cancelled') return outcome('cancelled');
      execution?.started(turn.id);
      if (stopReason === 'end_turn') return outcome('completed');
      return outcome('failed', 'runtime_rejected');
    } catch (error) {
      if (error instanceof RequestError) {
        if (error.code === -32800) return outcome('cancelled');
        const failureReason = this.requestFailureReason(error.code, error.data);
        if (failureReason) return outcome('failed', failureReason);
      }
      return outcome(
        'unknown',
        connection.signal.aborted ? 'runtime_connection_lost' : 'runtime_failed',
      );
    } finally {
      signal?.removeEventListener('abort', abort);
      turn.observation.signal.onabort = null;
      session.tools?.setTurn();
      try {
        const compacted = await session.checkCompaction?.();
        if (compacted) this.compacted(session, compacted);
      } finally {
        turn.finish();
        delete session.turn;
      }
    }
  }

  private async closeNativeSession(native: AcpProcess, id: string) {
    const caps = (await native.ready).agentCapabilities;
    if (caps?.sessionCapabilities?.close && !native.connection.signal.aborted) {
      await native.connection.agent.request('session/close', { sessionId: id }, this.deadline());
    }
  }

  async close(id: string) {
    const session = this.session(id);
    session.tools?.setTurn();
    await this.closeNativeSession(session.process, id);
    if (session.tools) {
      session.process.connection.signal.removeEventListener('abort', session.tools.close);
      session.tools.close();
    }
    // The native archive outlives the ACP process. Cache only digests and an unresolved run ID.
    const receipt = session.instructions.receipt;
    if (!this.ephemeral.has(id) && (receipt.delivered || receipt.pending)) {
      this.closedReceipts.set(id, receipt);
      if (this.closedReceipts.size > maxClosedReceipts)
        this.closedReceipts.delete(this.closedReceipts.keys().next().value!);
    }
    this.sessions.delete(id);
  }

  async dispose() {
    this.disposed = true;
    try {
      await Promise.all(
        [...this.ephemeral].map(([sessionId, native]) =>
          native.connection.agent.request('session/delete', { sessionId }, this.deadline()),
        ),
      );
    } finally {
      this.ephemeral.clear();
      await Promise.all([...this.processes].map((native) => native.stop()));
      this.sessions.clear();
      this.closedReceipts.clear();
    }
  }
}
