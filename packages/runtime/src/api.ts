import type {
  RequestContext,
  RuntimeAdapter,
  RuntimeCapabilities,
  RuntimeKind,
} from '@hi-harness/contracts';
export type ReadConversationTranscript = (
  nativeSessionId: string,
) => Promise<
  (import('@hi-harness/contracts').RuntimeHistoryPage & { external: boolean }) | undefined
>;

export interface RuntimeProfile {
  profileId: string;
  kind: RuntimeKind;
  hostId: string;
  /** Set to false when the native protocol has no hi harness tool bridge. */
  hostTools?: boolean;

  /** Opening a session may require credentials that are unavailable at selection time. */
  deferSessionCreation?: boolean;
  permissionModes?: readonly import('@hi-harness/contracts').RuntimePermission[];
  reportsChildSessions?: boolean;
  /** Native history can list both product conversations and external sessions. */
  useConversationTranscript?: boolean;
  modelProtocols?: readonly import('@hi-harness/contracts').RuntimeModelProtocol[];
  /** Derived product default; omitted preserves an explicit native profile policy. */
  defaultPermission?: import('@hi-harness/contracts').RuntimePermission;
}
export interface RuntimeHost {
  models?(
    context: RequestContext,
    profileId: string,
  ): Promise<readonly import('@hi-harness/contracts').RuntimeModel[]>;
  capabilities(context: RequestContext, profileId: string): Promise<RuntimeCapabilities>;
  acquire(
    context: RequestContext,
    profile: RuntimeProfile,
    selection?: {
      model?: import('@hi-harness/contracts').RuntimeModelSelection;
      conversationId: string;
      nativeSession?: boolean;
      /** Native history thread whose prepared connection must be retained for its first turn. */
      nativeSessionId?: string;
    },
  ): Promise<RuntimeAdapter>;
  release(context: RequestContext, profileId: string): Promise<void>;
}

export interface RuntimeProfileConfiguration extends RuntimeProfile {
  /** Set by the built-in desktop Codex assembly for its unqualified connection. */
  desktopDefaultConnection?: boolean;
  /** SDK tool calls on the built-in local connections carry their owning binding. */
  boundToolOrigin?: boolean;
  /** Trusted, stateless inference supplied by the distribution for this Profile. */
  inference?: {
    models?(
      context: RequestContext,
    ): Promise<readonly import('@hi-harness/contracts').RuntimeModel[]>;
    check(context: RequestContext, signal: AbortSignal): Promise<void>;
    complete(
      context: RequestContext,
      input: {
        prompt: string;
        maxOutputTokens: number;
        signal: AbortSignal;
        model?: string;
        /** 用途命名空间，进入 X-Session-Key（如 memory-compress / graph），隔离会话轨迹。 */
        namespace?: string;
      },
    ): Promise<string>;
  };
  /** @deprecated Cards use request_output for every profile. */
  cardTools?: 'host' | 'native';
  /** Whether this trusted Profile supports creating and continuing hi harness sidechats. */
  sidechat?: boolean;
  /** Driver-declared native sidechat forks available without opening a connection. */
  sidechatForks?: import('@hi-harness/harness-adapter').SidechatForkCapabilities;
  /** Whether this trusted Profile supports browsing and reading external native history. */
  nativeHistory?: boolean;
  /**
   * @deprecated Use `sidechat` and `nativeHistory` separately.
   * When set without explicit `sidechat` / `nativeHistory`, enables both.
   */
  historySidechat?: boolean;
  /** Runtime-owned product routing, before selecting a connection. */
  historyRoute?(nativeId: string | undefined): 'managed' | 'native';
  /** Optional restrictions on a shared profile template. Connections always belong to one Agent. */
  principalId?: string;
  scope?: import('@hi-harness/contracts').AccountScope & { agentId?: string };
  /** Scope of native sidechat connections, as declared by the registered profile. */
  nativeSessionScope?: 'thread' | 'conversation-model';
  referenceSource?: import('@hi-harness/contracts').SessionReferenceSource & {
    isAvailable?(
      context: RequestContext,
      resource: () => Promise<import('@hi-harness/harness-adapter').Harness>,
    ): Promise<boolean>;
    open(
      context: RequestContext,
    ):
      | import('@hi-harness/harness-adapter').Harness
      | Promise<import('@hi-harness/harness-adapter').Harness>;
    provider?(
      resource: () => Promise<import('@hi-harness/harness-adapter').Harness>,
      readTranscript?: ReadConversationTranscript,
    ): import('@hi-harness/contracts').SessionReferenceProvider;
  };
  resourceEndpoint?: string;
  managedEntry?: boolean;
  /** This profile consumes Runtime-managed credentials even with an explicit command. */
  managedCredentials?: boolean;
  artifactRoot?: string;
  /** Isolated one-shot transport using this profile's native sidechat credentials. */
  sidechatTitleInference?(
    context: RequestContext,
    input: Parameters<ConfiguredRuntimeHost['completeSidechatTitle']>[2],
    customModel?: import('@hi-harness/harness-adapter').CustomModel,
  ): Promise<string>;
  nativeInference?: {
    check(): Promise<void>;
    complete(
      context: RequestContext,
      input: Parameters<ConfiguredRuntimeHost['complete']>[2],
    ): Promise<string>;
  };
  create(
    input: {
      context: RequestContext;
      nativeSession: boolean;
      /** Existing source thread for a dedicated writer or fork. */
      nativeSessionId?: string;
      ephemeral?: boolean;
      model?: import('@hi-harness/harness-adapter').CustomModel;
      onConnectionLost?(): void;
      onConnectionRestored?(): void;
      bridge(): Promise<import('@hi-harness/harness-adapter').ExtensionBridge>;
    } & (
      | { extension: import('@hi-harness/harness-adapter').Extension; startup?: never }
      | {
          /** The trusted default Codex factory opens the child while Host prepares its extension. */
          extension?: never;
          startup: { attemptId: string; startedAt: number };
        }
    ),
  ): Promise<{
    harness: import('@hi-harness/harness-adapter').Harness;
    entryPath?: string;
    entryIdentity?: string;
    close(): Promise<void>;
  }>;
}
export interface RuntimeSubagentActivity {
  profileId: string;
  conversationId: string;
  parentRunId?: string;
  /** Derived from the parent Run trigger, never from descendant text. */
  userRequested?: boolean;
  /** True when the parent session ran against the native history home rather than the isolated home. */
  nativeSession?: boolean;
  parentThreadId: string;
  childThreadId: string;
  activityId: string;
  kind: import('@hi-harness/harness-adapter').SubagentActivity['kind'];
}
export interface RuntimeHostOptions {
  /** Trusted distribution opt-in for tools in local native sidechats. */
  sidechatToolNames?: readonly string[];
  /** Distribution-selected local fallback for background inference. */
  defaultInference?: NonNullable<RuntimeProfileConfiguration['inference']>['complete'];
  bindRuntime(input: RuntimeBindingInput): Promise<RuntimeBinding>;
  storage?: import('@hi-harness/storage').StorageService;
  onSubagentActivity?: (
    context: RequestContext,
    activity: RuntimeSubagentActivity,
  ) => Promise<void>;
  onSubagentError?: (error: unknown) => void;
  modelRegistry?: RuntimeModelRegistry;
  onModelDiscovery?: (
    profileId: string,
    timing:
      | { requestId: string; connectionMs: number; nativeMs: number; registryMs: number }
      | { readyMs: number; rpcMs: number; pages: number },
  ) => void;
  registry?: import('@hi-harness/plugin-sdk').PluginRegistry;
  tools: import('@hi-harness/contracts').ToolService;
  invokeBoundTool?(
    context: RequestContext,
    invocation: import('@hi-harness/contracts').ToolInvocation,
    origin: import('@hi-harness/contracts').ToolOrigin | null,
  ): Promise<import('@hi-harness/contracts').ToolResult>;
  systemPrompt: string;
  /** Managed conversations may supply the product instructions per session. */
  managedSystemPrompt?: string;
  computerUseAccess?: import('@hi-harness/policy').ComputerUseAccess;
  onHook?: (
    context: RequestContext,
    event: Readonly<import('@hi-harness/harness-adapter').HookEvent>,
  ) => Promise<void>;
}
export interface ConfiguredRuntimeHost extends RuntimeHost {
  runEventDispatch(
    context: RequestContext,
    input: {
      profileId: string;
      conversationId: string;
      model?: import('@hi-harness/contracts').RuntimeModelSelection;
      attemptId: string;
      readMaterial: import('@hi-harness/contracts').EventMaterialReader;
      instruction: string;
      signal: AbortSignal;
      submit(value: import('@hi-harness/contracts').EventDispatch): Promise<void>;
    },
  ): Promise<void>;
  completeSidechatTitle(
    context: RequestContext,
    profileId: string,
    input: {
      conversationId: string;
      model?: import('@hi-harness/contracts').RuntimeModelSelection;
      prompt: string;
      signal: AbortSignal;
    },
  ): Promise<string>;
  nativeInferenceModels(
    context: RequestContext,
    profileId: string,
  ): Promise<readonly import('@hi-harness/contracts').RuntimeModel[]>;
  /** Readiness check for isolated Profile inference. Does not open a conversation. */
  checkInference(context: RequestContext, profileId: string): Promise<void>;
  /** Isolated one-shot inference through the Profile or the distribution default. */
  complete(
    context: RequestContext,
    profileId: string | undefined,
    input: {
      model?: string;
      provider?: string;
      prompt: string;
      maxOutputTokens: number;
      signal: AbortSignal;
      /** 用途命名空间，进入 Profile 推理的 X-Session-Key（如 memory-compress / graph）。 */
      namespace?: string;
    },
  ): Promise<string>;
  referenceProviders(
    context: RequestContext,
    readTranscript?: (
      profileId: string,
      nativeId: string,
    ) => ReturnType<ReadConversationTranscript>,
  ): import('@hi-harness/contracts').SessionReferenceProvider[];
  workspace(
    context: RequestContext,
    profileId: string,
  ): ReturnType<import('@hi-harness/harness-adapter').Harness['workspace']>;
  /** Authorized profiles that support creating and continuing hi harness sidechats. */
  sidechatSources?(context: RequestContext): Pick<RuntimeProfile, 'profileId' | 'kind'>[];
  sidechatForkCapabilities?(
    context: RequestContext,
    profileId: string,
  ): RuntimeProfileConfiguration['sidechatForks'];
  /** Authorized profiles that expose external native history browsing and reading. */
  historySources(context: RequestContext): Pick<RuntimeProfile, 'profileId' | 'kind'>[];
  historyRoute?(
    context: RequestContext,
    profileId: string,
    nativeId: string | undefined,
  ): Promise<'managed' | 'native'>;
  listHistorySessions(
    context: RequestContext,
    profileId: string,
    input: {
      query?: string;
      limit?: number;
      cursor?: string;
    },
  ): Promise<import('@hi-harness/contracts').RuntimeHistorySessionPage>;
  forkSidechat?(
    context: RequestContext,
    session: Pick<
      import('@hi-harness/contracts').ConversationSession,
      'nativeSessionId' | 'nativeSessionVersion' | 'profileId' | 'kind'
    >,
    lastTurnId: string | undefined,
    beforeDispatch: () => Promise<void>,
    verifyHistory?: (nativeTurnIds: readonly string[]) => Promise<string>,
  ): Promise<string>;
  readHistorySession(
    context: RequestContext,
    profileId: string,
    nativeId: string,
    cursor?: string,
    limit?: number,
  ): Promise<import('@hi-harness/contracts').RuntimeHistoryPage>;
  isHistoryWriteLocked?(
    context: RequestContext,
    profileId: string,
    nativeId: string,
  ): Promise<boolean | undefined>;
  /** Host-internal recovery of a descendant previously observed on an owned parent. */
  readSubagentResult(
    context: RequestContext,
    profileId: string,
    childThreadId: string,
    options?: { nativeSession?: boolean; parentThreadId?: string },
  ): Promise<import('@hi-harness/harness-adapter').RunResult | null>;
  invalidateManagedCredentials(kind: RuntimeProfile['kind']): Promise<void>;
  invalidateManagedEntry(
    kind: RuntimeProfile['kind'],
    discoveredIdentity?: string | null,
  ): Promise<void>;
  defaultEntryPath(context: RequestContext, kind: RuntimeProfile['kind']): string | undefined;
  /** Register a trusted host-owned profile without restarting conversations. */
  registerProfile(profile: RuntimeProfileConfiguration): void;
  list(context: RequestContext): RuntimeProfile[];
  quotas(context: RequestContext): Promise<
    {
      profileId: string;
      kind: RuntimeKind;
      limits: readonly import('@hi-harness/harness-adapter').HarnessRateLimit[];
    }[]
  >;
  /** Cached desktop status. Undefined means the profile follows ordinary readiness checks. */
  desktopDefaultStatus?(
    context: RequestContext,
    profileId: string,
  ): import('@hi-harness/contracts').ChatProfile | undefined;
  startDesktopDefault?(
    context: RequestContext,
    profileId: string,
    retry: boolean,
  ): Promise<import('@hi-harness/contracts').ChatProfile>;
  boundSessionAdapter?(
    context: RequestContext,
    profileId: string,
    runtimeSessionId: string,
  ): RuntimeAdapter | undefined;
  computerUseApps(
    context: RequestContext,
  ): Promise<import('@hi-harness/contracts').ComputerUseAppGrant[]>;
  revokeComputerUseApp(context: RequestContext, id: string): Promise<void>;
  /** Resolve a managed SDK/native session only while its current product Run is executing. */
  resolveToolOrigin(
    context: RequestContext,
    sessionId: string,
  ): Promise<import('@hi-harness/contracts').ToolOrigin | null>;
  recordNativeHook(
    context: RequestContext,
    event: import('@hi-harness/harness-adapter').HookEvent,
  ): Promise<void>;
  definition(
    context: RequestContext,
    profileId?: string,
    catalog?: 'registered',
  ): Promise<RuntimeExtensionDefinition>;
  /** Private plugin connection metadata; never returned to the desktop or model. */
  nativeBridge(
    context: RequestContext,
    prepare?: boolean,
  ): Promise<import('@hi-harness/harness-adapter').BridgeConnection | null>;
  close(): Promise<void>;
}

export interface RuntimeExtensionDefinition {
  systemPrompt: string;
  version: string;
  tools: readonly import('@hi-harness/contracts').ToolDefinition[];
}

export interface RuntimeModelTarget {
  kind: RuntimeKind;
  protocols: readonly import('@hi-harness/contracts').RuntimeModelProtocol[];
}

export interface RuntimeModelRegistry {
  list(
    context: RequestContext,
    target: RuntimeModelTarget,
  ): Promise<readonly import('@hi-harness/contracts').RuntimeModel[]>;
  resolve(
    context: RequestContext,
    target: RuntimeModelTarget,
    selection: import('@hi-harness/contracts').RuntimeModelSelection,
    conversationId: string,
    lifetime?: 'one-shot',
  ): Promise<{
    release?(): void;
    model: import('@hi-harness/harness-adapter').CustomModel;
    beginRun?(runId: string, namespace?: 'direct' | 'side' | 'goal'): void;
  }>;
}

/** One product Runtime binding per Host-owned Harness connection. */
export interface RuntimeBindingInput {
  artifactRoot?: string;
  harness: import('@hi-harness/harness-adapter').Harness;
  context: RequestContext;
  profile: RuntimeProfile;
  nativeSession: boolean;
  extension: import('@hi-harness/harness-adapter').Extension;
  activeToolNames(
    session?: Pick<
      import('@hi-harness/contracts').CreateRuntimeSessionInput,
      'purpose' | 'sidechatOrigin'
    >,
  ): Promise<readonly string[]>;
  beginRun?(runId: string, namespace?: 'direct' | 'side' | 'goal'): void;
  bindSession(id: string, bound: boolean): void;
  bindRun(id: string, bound: boolean): void;
  product: Pick<
    RuntimeHostOptions,
    'onSubagentActivity' | 'onSubagentError' | 'computerUseAccess' | 'storage'
  >;
}
export interface RuntimeBinding {
  adapter: RuntimeAdapter;
  idle(): boolean;
  resolveToolOrigin(sessionId: string): import('@hi-harness/contracts').ToolOrigin | null;
  close(): Promise<void>;
}
