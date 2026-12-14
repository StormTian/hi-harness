import type { RuntimeProfileConfiguration } from './harnesses.js';
import type {
  AccountRequestContext,
  DataScope,
  Event,
  JsonValue,
  ModelProviderConfig,
  ModelProviderResolver,
  RequestContext,
  ToolOrigin,
  ToolResult,
} from '@hi-harness/contracts';
import type { ConversationContextPort, ConversationExecutionPort } from '@hi-harness/conversations';
import type { EnterpriseContextLoader } from '@hi-harness/context';
import type { GatewayOptions } from '@hi-harness/gateway';
import type { LogThreshold } from '@hi-harness/observability';
import type {
  AgentDefineProviderPlugin,
  PluginRegistration,
  PluginStaticConfiguration,
} from '@hi-harness/plugin-sdk';
import type { StorageService } from '@hi-harness/storage';

export interface RuntimeServiceHandle {
  url: string;
  storage?: Pick<
    import('@hi-harness/storage').SqliteStorageHandle,
    'databasePath' | 'schemaVersion' | 'startup'
  >;
  /** Trusted desktop host only. Returns true after pausing dispatch for a planned restart. */
  tryPauseForRestart?(): Promise<boolean>;
  /** Trusted desktop host only. Halts new admission before an offline storage restart drains. */
  beginStorageRestart?(): void;
  stop(): Promise<void>;
  /** Trusted, in-process desktop host control. Never exposed through the gateway. */
  localRuntimes?: {
    connection(scope: DataScope): Promise<string>;
    register(profile: RuntimeProfileConfiguration): void;
  };
}
export interface ExecutionFactoryInput {
  modelProviders: ModelProviderResolver;
  storage: StorageService;
}
export interface BrowserHostServices {
  enableBrowserPlugin(ctx: RequestContext): Promise<void>;
  browserPluginEnabled(ctx: RequestContext): Promise<boolean>;
  humanInputsForRun(
    ctx: RequestContext,
    conversationId: string,
    runId: string,
  ): Promise<readonly import('@hi-harness/contracts').MessageView[]>;
  storage: Pick<import('@hi-harness/storage').SqliteStorageHandle, 'transaction' | 'tasks'>;
  secrets: import('@hi-harness/credentials').SecretStore;
  selectionTurns(
    ctx: RequestContext,
    conversationId: string,
  ): Promise<{ cursor: string; turns: import('@hi-harness/contracts').TurnView[] }>;
  /** Trusted server-side tool action. User sends enter through the normal chat API. */
  appendToolMessage(
    ctx: RequestContext,
    message: { conversationId: string; clientMessageId: string; text: string; displayText: string },
  ): Promise<void>;
  mainConversation(ctx: RequestContext): Promise<{ conversationId: string }>;
  url(): string;
  authenticate(bearer: string, agentId: string): Promise<RequestContext>;
  workspace(ctx: RequestContext): Promise<string>;
  previewRuntimeImage?(
    root: string,
    filename: string,
    snapshot: import('@hi-harness/contracts').ChatSnapshot,
  ): Promise<import('@hi-harness/contracts').ArtifactPreview> | undefined;
  channels():
    | Pick<
        import('@hi-harness/channel-host').ChannelHost,
        'publishFromSource' | 'disconnect' | 'list'
      >
    | undefined;
  markViewed(ctx: RequestContext, conversationId: string, ids: string[]): Promise<void>;
  hasPendingWork(ctx: RequestContext): Promise<boolean>;
  conversation(
    ctx: RequestContext,
    id: string,
  ): Promise<import('@hi-harness/contracts').ConversationView>;
  resourcesDir?: string;
  maintenanceError?(error: unknown): void;
}
export interface LocalBrowserContribution {
  open(
    root: string,
    services: BrowserHostServices,
  ): NonNullable<import('@hi-harness/gateway').GatewayServices['browserPairing']> & {
    paired(ctx: RequestContext): boolean;
    invoke(
      ctx: RequestContext,
      call: import('@hi-harness/contracts').ToolInvocation,
    ): Promise<JsonValue>;
    restore(): Promise<void>;
    close(): Promise<void>;
  };
}
export interface RuntimeServiceDependencies {
  /** Optional loopback capability token enabling `/_hh/runtime/storage-instances`. */
  storageControlToken?: string;
  /** Optional storage startup operation ID passed by a supervising host across restart. */
  storageStartupOperationId?: string;
  /** Optional startup migration progress callback used to renew supervisor startup deadlines. */
  reportStartupMigration?(
    progress: import('./launch/control.js').RuntimeStartupMigrationProgress,
  ): Promise<void> | void;
  /** Optional supervisor deadline assertion invoked during offline startup migration. */
  assertStartupMigrationCurrent?(): void;
  /** Optional pre-opened storage handle (for unit tests injecting a custom handle). */
  storage?:
    | import('@hi-harness/storage').StorageManager
    | import('@hi-harness/storage').StandaloneStorageHandle;
  localBrowser?: { id: string; toolName: string; open: LocalBrowserContribution['open'] };
  bundledResources?: string;
  harnessInstallations?: ReturnType<
    typeof import('./install/harness-tools.js').createHarnessInstallations
  >;
  /** Optional distribution installer for trusted registry packages. */
  installPluginPackage?(spec: string, target: string): Promise<void>;
  /** A custom installer must supply its own registry lookup to enable plugin updates. */
  latestPluginVersion?(name: string): Promise<string>;
  canManageHarnesses?(context: RequestContext): Promise<boolean>;
  connectManagedHarness?: ReturnType<
    typeof import('./launch/managed-harnesses.js').createManagedHarnesses
  >['connect'];
  backgroundSubagentRecovery?: boolean;
  /** Defer slow external I/O (managed harness daemon boot and channel restore) off the startup critical path. */
  deferBackgroundStartup?: boolean;
  embeddingTransport?: import('@hi-harness/memory').EmbeddingTransport;
  embeddingSettings?: import('@hi-harness/gateway').GatewayServices['embeddingSettings'];
  registerEmbeddingActivation?(
    activate: (
      configuration: import('@hi-harness/memory').EmbeddingConfiguration | undefined,
      transport: import('@hi-harness/memory').EmbeddingTransport,
    ) => Promise<void>,
  ): void;
  resolvePetArchive?: import('@hi-harness/gateway').GatewayDependencies['resolvePetArchive'];
  /**
   * Distribution-supplied relevance selection for Memory recall. Used unless
   * hh.json memory.rerank.enabled is false; an explicitly enabled memory.rerank.llm takes precedence.
   */
  memoryReranker?: import('@hi-harness/memory').MemoryReranker;
  /** Native relevance scores for a distribution's decision model, when available. */
  memoryDecisionReranker?: {
    providerId: string;
    create(model: string): import('@hi-harness/memory').MemoryReranker;
  };
  /**
   * Revalidate the current source before reading historical candidates for a Goal. Return a
   * nonempty JSON object identifying the verified original and, when available, its version.
   * Return undefined when unverified.
   */
  verifyLocalMemorySource?(
    context: RequestContext,
    input: {
      origin: ToolOrigin;
      source: JsonValue | undefined;
      events: readonly Event[] | undefined;
      readSource(name: string, input: JsonValue): Promise<ToolResult>;
    },
  ): Promise<Record<string, JsonValue> | undefined>;
  /** Install conversation tools and projections supplied by the distribution. */
  createConversationIntegration?(ports: {
    storage: StorageService;
    conversations: Pick<
      import('@hi-harness/conversations').ConversationService,
      'get' | 'deliver' | 'enqueueBackground' | 'notifyRunUpdated'
    >;
  }): {
    snapshotData: NonNullable<
      import('@hi-harness/conversations').RuntimeConversationOptions['snapshotData']
    >;
    tools: import('@hi-harness/contracts').ToolService;
    sidechatToolNames: readonly string[];
    excludedTools(kind: import('@hi-harness/contracts').RuntimeKind | undefined): readonly string[];
    resume(context: RequestContext): Promise<void>;
    isIdle(): boolean;
    close(): Promise<void>;
  };
  onQuery?: import('@hi-harness/conversations').RuntimeConversationOptions['onQuery'];
  /** 发行层订阅对话执行异常；不影响既有监控与业务错误处理。 */
  onRuntimeError?: import('@hi-harness/conversations').RuntimeConversationOptions['onRuntimeError'];
  onHttpError?: import('@hi-harness/gateway').GatewayDependencies['onHttpError'];
  monitoring?: {
    identify(context: RequestContext): void;
    run(
      context: RequestContext,
      runId: string,
      event: import('@hi-harness/contracts').RuntimeEvent,
    ): void;
    selection?: import('@hi-harness/conversations').RuntimeConversationOptions['onRuntimeSelection'];
    /** Installed monitoring adapter only; metadata, never activity or judgment bodies. */
    activity?(
      context: RequestContext,
      event: {
        phase:
          | 'ingestion_started'
          | 'ingested'
          | 'ingestion_failed'
          | 'decision_started'
          | 'decision_evaluated'
          | 'delivery_started'
          | 'delivery_finished';
        eventId?: string;
        batchId?: string;
        targetId?: string;
        targetType?: 'main_session' | 'goal_session';
        state?: string;
        failureReason?: string;
        count: number;
        doCount?: number;
        waitCount?: number;
        recordCount?: number;
      },
    ): void;
  };
  /** 可选的自动诊断交付适配器，只由可信发行装配。 */
  diagnosticReporter?: import('@hi-harness/diagnostics').DesktopDiagnosticReporter;
  /** Desktop-owned log path/build metadata; never accepted from product HTTP input. */
  diagnostics?: Pick<
    import('@hi-harness/diagnostics').DiagnosticOptions,
    'logPath' | 'build' | 'upload'
  >;
  /** Ignore legacy channel entries that are not included in this distribution. */
  ignoreUnknownIngestionChannels?: boolean;
  /** Private installed-desktop tools made available to the built-in Codex profile. */
  localCodexTools?: { bin: string; skillWorkspace: string };
  /** Synchronously register saved local runtime profiles before conversations resume. */
  registerLocalRuntimes?(
    control: NonNullable<RuntimeServiceHandle['localRuntimes']>,
  ): Promise<void>;
  /** Start owned desktop runtimes (synchronously by default, or asynchronously when deferBackgroundStartup is set). */
  startLocalRuntimes?(
    control: NonNullable<RuntimeServiceHandle['localRuntimes']>,
    signal?: AbortSignal,
  ): Promise<void>;
  ingestion?: IngestionServiceOptions;
  execution?: ConversationExecutionPort;
  /** Optional backend adapter factory. Mutually exclusive with execution. */
  createExecution?(input: ExecutionFactoryInput): Promise<ConversationExecutionPort>;
  /** Trusted host-owned environment for Codex/Pi shell commands. */
  shellEnvironment?: import('./harnesses.js').RuntimeHarnessOptions['shellEnvironment'];
  context?: ConversationContextPort;
  authenticate?(token: string): Promise<AccountRequestContext>;
  authorizeDispatch?(context: RequestContext): Promise<void>;
  plugins?: readonly PluginRegistration[];
  /** Trusted process-level provider plugins, in addition to the selected installation. */
  agentDefineProviders?: readonly AgentDefineProviderPlugin[];
  authorizePluginManagement?(context: RequestContext): Promise<void>;
  installedPlugins?: import('@hi-harness/plugin-sdk').InstalledPlugins;
  /** Bind installed extensions to service-owned storage at the composition boundary. */
  configurePlugin?(
    registration: PluginRegistration,
    dataRoot: string,
    services: {
      channels(): import('@hi-harness/channel-host').ChannelHost | undefined;
      browserConnection?():
        | Pick<ReturnType<LocalBrowserContribution['open']>, 'paired' | 'invoke'>
        | undefined;
      opening():
        | ReturnType<NonNullable<RuntimeServiceDependencies['createAccountOpening']>>
        | undefined;
    },
  ): PluginRegistration;
  referenceSources?(
    context: RequestContext,
    channels?: import('@hi-harness/channel-host').ChannelHost,
  ): Promise<import('@hi-harness/contracts').SessionReferenceProvider[]>;
  managesAccountSchedules?(providerId: string | undefined): boolean;
  ideaPrompts?: import('@hi-harness/prompts').PromptService;
  skillSync?: { id: string; run(context: RequestContext, workspace: string): Promise<JsonValue> };
  syncDefaultSkills?: {
    providerId: string;
    run(context: RequestContext, workspace: string, signal: AbortSignal): Promise<void>;
  };
  accountLoginProviders?: readonly import('@hi-harness/plugin-sdk').AccountLoginProvider[];
  /** Distribution-owned default choice from the available executor model catalog. */
  reviewModelPriority?: readonly string[];
  onOutputGate?: import('@hi-harness/contracts').OutputGateObserver;
  /** Distribution policy for a one-time upgrade of persisted conversation model choices. */
  prepareProfileMigration?(
    profiles: readonly unknown[],
  ): (
    context: RequestContext,
    conversations: Pick<
      import('@hi-harness/conversations').ConversationService,
      'main' | 'selectProfile'
    >,
    profiles: readonly import('@hi-harness/runtime').RuntimeProfile[],
  ) => Promise<void>;
  conversationModelUpgrade?: import('@hi-harness/conversations').ConversationModelUpgrade & {
    select(
      runtime: import('@hi-harness/contracts').RuntimeKind,
      models: () => Promise<readonly import('@hi-harness/contracts').RuntimeModel[]>,
    ): Promise<import('@hi-harness/contracts').RuntimeModelSelection | undefined>;
  };
  defaultAccountModel?(
    context: RequestContext,
    models: readonly import('@hi-harness/contracts').RuntimeModel[],
    runtime: import('@hi-harness/contracts').RuntimeKind,
  ): Promise<import('@hi-harness/contracts').RuntimeModelSelection | undefined>;
  accountModelProviders?: readonly import('@hi-harness/plugin-sdk').AccountModelProvider[];
  /** Distribution-owned enterprise profile loader, called when an Agent is initialized. */
  enterpriseContext?: EnterpriseContextLoader;
  legacyFollowupSource?: import('@hi-harness/goals').LegacyFollowupSource;
  messageExtension?: import('@hi-harness/conversations').RuntimeConversationOptions['messageExtension'];
  createAccountOpening?(ports: {
    goalTasks: import('@hi-harness/goals').GoalTaskService;
    storage: Pick<import('@hi-harness/storage').SqliteStorageHandle, 'goals' | 'transaction'>;
    conversations: Pick<
      import('@hi-harness/conversations').ConversationService,
      'main' | 'appendExternalMessage'
    >;
    account(context: RequestContext): Promise<import('@hi-harness/contracts').AccountView | null>;
    agent(context: RequestContext): Promise<{ name: string; usesDefaultName?: true }>;
    enterpriseContext(context: RequestContext): Promise<string>;
    channels(): import('@hi-harness/channel-host').ChannelHost | undefined;
    goalsEnabled(): boolean;
    extensionEnabled(context: RequestContext, pluginId: string): Promise<boolean>;
    refreshGoal?(context: RequestContext, goalId: string): Promise<void>;
    register(context: RequestContext, goalId: string): Promise<unknown>;
  }): {
    initialize(context: RequestContext, locale?: 'zh-CN' | 'en'): Promise<void>;
    step(context: RequestContext, step: string, locale: 'zh-CN' | 'en'): Promise<void>;
  };
}

export interface LocalAccount {
  /** This provisioned credential may manage executables in the Runtime environment. */
  manageHarnesses?: boolean;
  accountId: string;
  token: string;
  tenantId: string;
}
export interface ModelProviderFileConfig {
  enabled?: boolean;
  protocol: string;
  baseUrl: string;
  model: string;
  apiKey?: string;
  apiKeyEnv?: string;
  timeoutMs?: number;
  parameters?: Readonly<Record<string, JsonValue>>;
}
export interface HhConfigFile {
  version: 1;
  /** Validated and resolved by @hi-harness/memory at the configuration boundary. */
  memory?: Readonly<Record<string, JsonValue>>;
  eventMaxAgeSeconds?: number;
  selfCheck?: { enabled?: boolean; intervalSeconds?: number };
  startup?: {
    manageEmbedding?: boolean;
    backgroundSubagentRecovery?: boolean;
    ignoreUnknownIngestionChannels?: boolean;
  };
  logLevel?: LogThreshold;
  gateway?: Partial<GatewayOptions>;
  databasePath?: string;
  runtimeConfigPath?: string;
  ingestionConfigPath?: string;
  ingestionScope?: import('@hi-harness/contracts').DataScope;
  decision?: DecisionFileConfig;
  storage?: import('@hi-harness/storage').SqliteStorageOptions;
  accounts?: readonly (Pick<LocalAccount, 'accountId' | 'token'> &
    Partial<Pick<LocalAccount, 'tenantId' | 'manageHarnesses'>>)[];
  debugExecution?: 'echo' | 'off';
  agent?: {
    provider?: string;
    config?: Readonly<Record<string, JsonValue>>;
  };
  plugins?: Readonly<Record<string, PluginStaticConfiguration>>;
  pluginCatalog?: string;
  pluginDefaults?: Readonly<Record<string, PluginStaticConfiguration>>;
  models?: {
    defaultProvider?: string;
    providers: Readonly<Record<string, ModelProviderFileConfig>>;
  };
}
export interface RuntimeServiceConfig {
  memory?: import('@hi-harness/memory').MemoryConfiguration;
  eventMaxAgeSeconds: number;
  gateway: GatewayOptions;
  apiToken?: string;
  accounts: readonly LocalAccount[];
  logLevel: LogThreshold;
  databasePath: string;
  databasePathExplicit: boolean;
  /** False permits a legacy ingestion dataDirectory to supply the service root. */
  dataRootExplicit?: boolean;
  runtimeConfigPath?: string;
  ingestionConfigPath?: string;
  ingestionScope?: import('@hi-harness/contracts').DataScope;
  /** Explicit hh.json policy; omission preserves the legacy ingestion file settings. */
  decision?: DecisionConfiguration;
  storage: import('@hi-harness/storage').SqliteStorageOptions;
  debugExecution: boolean;
  agent: {
    provider: string;
    config: Readonly<Record<string, JsonValue>>;
    /** Absolute directory of hh.json (or cwd for programmatic configuration). */
    baseDirectory: string;
  };
  plugins: Readonly<Record<string, PluginStaticConfiguration>>;
  pluginCatalog?: string;
  pluginDefaults?: Readonly<Record<string, PluginStaticConfiguration>>;
  models: {
    defaultProvider?: string;
    /** Only enabled providers, with resolved credentials. Kept in backend memory. */
    providers: Readonly<Record<string, ModelProviderConfig>>;
  };
}
export interface LoadConfigOptions {
  cwd?: string;
  /** Trusted desktop host may supply only explicitly referenced model secrets, separate from hi harness controls. */
  memoryEnvironment?: Readonly<Record<string, string | undefined>>;
}

import type { DecisionProvider, DecisionSnapshot } from '@hi-harness/contracts';
import type { ChannelRegistration } from '@hi-harness/channel-host';
import type { GatewayAuthorization } from '@hi-harness/gateway';
import type { EventDeliveryReceiver } from '@hi-harness/events';

export type DecisionProviderConfig = { provider: string } & Readonly<
  Record<string, import('@hi-harness/contracts').JsonValue | undefined>
>;

export type DecisionFileConfig =
  | { enabled: false }
  | (DecisionProviderConfig & { enabled?: boolean; tokenEnv?: string });

export type DecisionConfiguration =
  | { enabled: false }
  | (DecisionProviderConfig & { enabled: true });

export interface IngestionServiceOptions {
  shellEnvironment?: RuntimeServiceDependencies['shellEnvironment'];
  installedPlugins?: import('@hi-harness/plugin-sdk').InstalledPlugins;
  pluginConfiguration?: Readonly<
    Record<string, import('@hi-harness/plugin-sdk').PluginStaticConfiguration>
  >;
  decisionDefaults?: DecisionConfiguration;
  eventMaxAgeSeconds?: number;
  dataDirectory: string;
  token: string;
  context: RequestContext;
  gateway: GatewayOptions;
  /** Omit both in capture-only mode; durable events remain queued for a future Decision. */
  provider?: DecisionProvider;
  snapshot?: DecisionSnapshot | ((context: RequestContext) => Promise<DecisionSnapshot>);
  deployments?: readonly import('@hi-harness/plugin-sdk').ChannelDeployment[];
  channels: readonly ChannelRegistration[];
  pollConnections?: readonly { connectionId: string; intervalMs: number }[];
  authorization?: GatewayAuthorization;
  accountModelProviders?: readonly import('@hi-harness/plugin-sdk').AccountModelProvider[];
  /** Distribution-owned enterprise profile loader, called when an Agent is initialized. */
  enterpriseContext?: EnterpriseContextLoader;
  receiver?: EventDeliveryReceiver;
  runtimeConfigPath?: string;
}
