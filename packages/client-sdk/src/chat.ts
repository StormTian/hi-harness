import type {
  GoalUpdate,
  TaskConfirmationReply,
  TaskConfirmationReceipt,
  SourceConversation,
  ChatProfile,
  RuntimeKind,
  HarnessInstallationStatus,
  HarnessInstallProgress,
  InstallableHarnessKind,
  ComputerUseAppGrant,
  AgentView,
  ChatSendReceipt,
  ChatSnapshot,
  ConversationRun,
  ConversationView,
  DecisionTag,
  Goal,
  FollowGoalInput,
  GoalProgress,
  GoalSummary,
  IdeaLocale,
  Page,
  Schedule,
  Task,
  TaskPatch,
  TaskTimeInput,
  ChannelConnectionView,
  ChannelConnection,
  ChannelSettings,
  ChannelIdentity,
  ChannelSettingsChange,
  ChannelCapability,
  ChannelDiscovery,
  ChannelApplication,
  ChannelCatalogQuery,
  ChannelApplicationPage,
  ChannelConnectResult,
  AuthorizationStatus,
  PluginCatalogEntry,
  PluginInstallApproval,
  PluginInstallation,
  PluginInstallFailure,
  PluginTrialInput,
  PluginTrialReview,
  PluginVersionSwitch,
  PluginUninstallOptions,
  PluginView,
  PluginUiSnapshot,
  PluginPlatform,
  JsonValue,
  MemoryGenerationSettings,
  MemoryDirectGenerationConfig,
  MemoryGenerationModelSelection,
} from '@hi-harness/contracts';
import type { SyncConnection, SyncOptions } from './sync.js';
import { cancelTurnPath } from './client.js';
import { watchChat, type ChatWatchOptions, type ChatSubscription } from './chat-sync.js';
export type GoalEditResult<T> = T & {
  notificationWarnings?: string[];
  notificationUnconfirmed?: ('main' | 'goal' | 'conversation')[];
};
/** 任务的编辑入参：时间字段用宿主可展开的 date/time/timezone，而不是已入库的绝对时刻。 */
export type TaskPatchInput = Omit<TaskPatch, 'checkAt' | 'dueAt'> & {
  checkAt?: TaskTimeInput | null;
  dueAt?: TaskTimeInput | null;
};

export interface ChatTransport {
  request(
    path: string,
    method?: 'GET' | 'POST',
    body?: unknown,
    options?: { signal?: AbortSignal },
  ): Promise<unknown>;
  connect?(options: SyncOptions): SyncConnection;
}
export interface ChatSendReceiptOptions {
  response: 'receipt';
  displayText?: string;
}
/** updatedAt 缺省表示文件尚未写入，text 为默认模板。 */
export interface MemoryDocument {
  configuredSoul?: string;
  profileEntries?: Array<{ memoryId: string; title: string; summary: string }>;
  file: 'agent' | 'user';
  text: string;
  updatedAt?: string;
}
/** 结构化记忆条目（wiki）；revision 用于编辑/删除的乐观并发。 */
export interface MemoryEntry {
  memoryId: string;
  revision: number;
  wikiPending?: true;
  type: 'observation' | 'experience' | 'reflection' | 'user';
  title: string;
  content: string;
  certainty: 'reported' | 'confirmed' | 'inferred';
  applicability: 'user' | 'workspace' | 'session';
  uncertainty: string | null;
  origin: 'memory-compress' | 'user';
  createdAt: string;
  updatedAt?: string;
  /** 创建该条记忆的原始消息/事件引用；人工创建的条目为空。 */
  sources?: {
    sourceId: string;
    role: string;
    origin?: 'event' | 'session' | 'platform';
    text: string;
    receivedAt: string;
    conversationId?: string;
    sourceConversation?: SourceConversation;
  }[];
  review?: { conflictsWith: string[]; promoted: boolean };
  profileReason?: string;
  evidence?: { sourceId: string; quote: string }[];
  changes?: { at: string; previousTitle: string; previousContent: string }[];
  /** LLM assessment. Value normalizes the two 0–40 component scores to 0–100. */
  importance?: {
    relevance: number;
    usefulness: number;
    value: number;
    reason: string;
  };
}
export type MemoryEntryCard = Pick<
  MemoryEntry,
  'memoryId' | 'title' | 'type' | 'createdAt' | 'certainty' | 'content' | 'applicability' | 'review'
> & { importance?: { value: number } };
export interface MemoryEntryInput {
  type: MemoryEntry['type'];
  title: string;
  content: string;
  certainty?: MemoryEntry['certainty'];
  applicability?: MemoryEntry['applicability'];
  uncertainty?: string | null;
}
export interface MemoryEntryPatch {
  title?: string;
  content?: string;
  certainty?: MemoryEntry['certainty'];
  applicability?: MemoryEntry['applicability'];
  uncertainty?: string | null;
}
export type {
  MemoryDirectGenerationConfig,
  MemoryGenerationModelSelection,
} from '@hi-harness/contracts';
/** Agent 技能：内置随产品发布，"我的"放在工作区 skills/ 下；同名时内置优先。 */
export interface SkillSummary {
  name: string;
  displayName?: string;
  description: string;
  source: string;
  enabled: boolean;
  /** 此来源被优先级更高的同名技能覆盖。 */
  overridden?: boolean;
}
/** 安装包：最多 200 个相对路径文本文件，必须含 SKILL.md；序列化请求体最多 1 MiB。 */
export interface SkillPackage {
  files: { path: string; text: string }[];
}
type MemoryEntryQuery = {
  cursor?: string;
  text?: string;
  type?: MemoryEntry['type'];
  limit?: number;
};
function memoryListPath(query?: MemoryEntryQuery, cards = false) {
  const search = new URLSearchParams();
  if (query?.cursor) search.set('cursor', query.cursor);
  if (query?.text) search.set('text', query.text);
  if (query?.type) search.set('type', query.type);
  if (query?.limit) search.set('limit', String(query.limit));
  if (cards) search.set('view', 'cards');
  const suffix = search.toString();
  return '/v1/chat/memory-documents' + (suffix ? '?' + suffix : '');
}
type MemoryEntryPage<T> = Page<T> & {
  total?: number;
  typeCounts?: Record<MemoryEntry['type'], number>;
};
// Embedded images must stay within the Gateway's read-only media routes.
export function isChatMediaPath(path: string) {
  return /^\/v1\/(?:chat\/attachments\/[\w-]+\/content|(?:chat\/)?conversations\/[\w-]+\/artifacts\/[\w-]+\/preview)(?:\?[^#\s]*)?$/.test(
    path,
  );
}

export function chatAttachmentUploadPath(name: string): string {
  return '/v1/chat/attachments?' + new URLSearchParams({ name }).toString();
}

export function chatAttachmentContentPath(attachmentId: string): string {
  return '/v1/chat/attachments/' + encodeURIComponent(attachmentId) + '/content';
}

export function createChatClient(transport: ChatTransport, options?: { includeEvents?: boolean }) {
  const subscriptions = new Set<ChatSubscription>();
  let closed = false;
  const request = async <T>(
    path: string,
    method: 'GET' | 'POST' = 'GET',
    body?: unknown,
    reqOptions?: { signal?: AbortSignal },
  ) => {
    if (closed) throw new Error('Chat client is closed');
    return (await transport.request(path, method, body, reqOptions)) as T;
  };
  const path = (id: string) => '/v1/chat/conversations/' + encodeURIComponent(id);
  const goalPath = (id: string) => '/v1/goals/' + encodeURIComponent(id);
  const get = (
    id: string,
    limit?: number,
    before?: import('@hi-harness/contracts').ChatHistoryWindow,
  ) => {
    const query = new URLSearchParams();
    if (limit) query.set('limit', String(limit));
    if (options?.includeEvents === false) query.set('events', '0');
    if (before) {
      if (before.beforeSeq !== undefined) query.set('beforeSeq', String(before.beforeSeq));
      if (before.beforeMessageId) query.set('beforeMessageId', before.beforeMessageId);
      if (before.paged) query.set('paged', '1');
      if (before.nativeCursor) query.set('nativeCursor', before.nativeCursor);
      if (before.source) query.set('source', before.source);
    }
    // Expo's URLSearchParams serializes correctly but has no size getter.
    const suffix = query.toString();
    return request<ChatSnapshot>(path(id) + (suffix ? '?' + suffix : ''));
  };
  function send(
    id: string,
    text: string,
    clientMessageId: string,
    options: ChatSendReceiptOptions,
    references?: import('@hi-harness/contracts').MessageReference[],
    quote?: import('@hi-harness/contracts').MessageQuoteInput,
    eventReference?: import('@hi-harness/contracts').MessageEventReference,
    attachmentIds?: string[],
  ): Promise<ChatSendReceipt>;
  function send(
    id: string,
    text: string,
    clientMessageId: string,
    displayText?: string,
    references?: import('@hi-harness/contracts').MessageReference[],
    quote?: import('@hi-harness/contracts').MessageQuoteInput,
    eventReference?: import('@hi-harness/contracts').MessageEventReference,
    attachmentIds?: string[],
  ): Promise<ChatSnapshot>;
  function send(
    id: string,
    text: string,
    clientMessageId: string,
    display?: string | ChatSendReceiptOptions,
    references?: import('@hi-harness/contracts').MessageReference[],
    quote?: import('@hi-harness/contracts').MessageQuoteInput,
    eventReference?: import('@hi-harness/contracts').MessageEventReference,
    attachmentIds?: string[],
  ) {
    const receipt = display !== null && typeof display === 'object';
    const displayText = receipt ? display.displayText : display;
    return request<ChatSnapshot | ChatSendReceipt>(
      path(id) + '/messages' + (receipt ? '?response=receipt' : ''),
      'POST',
      {
        text,
        clientMessageId,
        ...(displayText == null ? {} : { displayText }),
        ...(eventReference === undefined ? {} : { eventReference }),
        ...(references === undefined ? {} : { references }),
        ...(quote ? { quote } : {}),
        ...(attachmentIds?.length ? { attachmentIds } : {}),
      },
    );
  }
  return {
    goalDraft: (id: string) => request<{ text: string }>(goalPath(id) + '/edit-draft'),
    goalAttentionDraft: (
      id: string,
      input: {
        note: string;
        eventReference: import('@hi-harness/contracts').MessageEventReference;
      },
    ) => request<{ text: string; displayText: string }>(goalPath(id) + '/attention', 'POST', input),
    backgroundBudget: () =>
      request<import('@hi-harness/contracts').BackgroundBudgetSnapshot>('/v1/background-budget'),
    saveBackgroundBudget: (input: import('@hi-harness/contracts').BackgroundBudgetUpdate) =>
      request<import('@hi-harness/contracts').BackgroundBudgetSnapshot>(
        '/v1/background-budget',
        'POST',
        input,
      ),
    modelUsage: (query: import('@hi-harness/contracts').ModelUsageQuery) =>
      request<import('@hi-harness/contracts').ModelUsageReport>(
        '/v1/model-usage?' +
          new URLSearchParams({
            startDate: query.startDate,
            endDate: query.endDate,
            utcOffsetMinutes: String(query.utcOffsetMinutes),
            ...(query.source ? { source: query.source } : {}),
          }),
      ),
    modelUsageOperations: (
      query: Parameters<import('@hi-harness/contracts').ModelObservationReader['operations']>[1],
    ) =>
      request<
        Awaited<ReturnType<import('@hi-harness/contracts').ModelObservationReader['operations']>>
      >('/v1/model-usage/operations', 'POST', query),
    promptCaptureSettings: (enabled?: boolean) =>
      request<import('@hi-harness/contracts').PromptCaptureSettings>(
        '/v1/model-usage/prompt-settings',
        enabled === undefined ? 'GET' : 'POST',
        enabled === undefined ? undefined : { enabled },
      ),
    capturedPrompt: (id: string) =>
      request<import('@hi-harness/contracts').PromptCapture>(
        '/v1/model-usage/prompts/' + encodeURIComponent(id),
      ),
    listDebugTraces: () => request<unknown>('/v1/debug/traces'),
    previewMessageFile: (conversationId: string, messageId: string, offset: number) =>
      request<import('@hi-harness/contracts').ArtifactPreview>(
        path(conversationId) + '/preview-file',
        'POST',
        { messageId, offset },
      ),
    previewArtifact: (conversationId: string, artifactId: string) =>
      request<import('@hi-harness/contracts').ArtifactPreview>(
        `/v1/conversations/${encodeURIComponent(conversationId)}/artifacts/${encodeURIComponent(artifactId)}/preview`,
      ),
    diagnosticUploadStatus: () =>
      request<import('@hi-harness/contracts').DiagnosticUploadStatus>('/v1/diagnostics/upload'),
    uploadDiagnostics: (input: import('@hi-harness/contracts').DiagnosticRange) =>
      request<import('@hi-harness/contracts').DiagnosticUpload>(
        '/v1/diagnostics/upload',
        'POST',
        input,
      ),
    exportDiagnostics: (input: import('@hi-harness/contracts').DiagnosticRange) =>
      request<import('@hi-harness/contracts').DiagnosticArchive>(
        '/v1/diagnostics/export',
        'POST',
        input,
      ),
    watch(id: string, options: ChatWatchOptions): ChatSubscription {
      if (closed) throw new Error('Chat client is closed');
      const watching = watchChat(transport, id, options, () =>
        get(id, options.limit?.(), options.paged ? { paged: true } : undefined),
      );
      const subscription = {
        refresh: watching.refresh,
        close() {
          watching.close();
          subscriptions.delete(subscription);
        },
      };
      subscriptions.add(subscription);
      return subscription;
    },
    /** Dispose the old client before changing trusted account/Agent configuration. */
    close() {
      closed = true;
      for (const subscription of subscriptions) subscription.close();
    },
    outputReviewModels: () =>
      request<import('@hi-harness/contracts').OutputReviewModelCatalog>(
        '/v1/outputs/review-models',
      ),
    sidechatTitleSettings: () =>
      request<import('@hi-harness/contracts').SidechatTitleSettings>('/v1/sidechat-title/settings'),
    saveSidechatTitleSettings: (input: import('@hi-harness/contracts').SidechatTitleSettings) =>
      request<import('@hi-harness/contracts').SidechatTitleSettings>(
        '/v1/sidechat-title/settings',
        'POST',
        input,
      ),
    outputSettings: () =>
      request<import('@hi-harness/contracts').OutputSettings>('/v1/outputs/settings'),
    saveOutputSettings: (input: Partial<import('@hi-harness/contracts').OutputSettings>) =>
      request<import('@hi-harness/contracts').OutputSettings>(
        '/v1/outputs/settings',
        'POST',
        input,
      ),
    voiceCallProviders: () =>
      request<readonly import('@hi-harness/contracts').VoiceCallProviderDescriptor[]>(
        '/v1/notifications/voice-call/providers',
      ),
    voiceCallSettings: () =>
      request<import('@hi-harness/contracts').VoiceCallSettings>(
        '/v1/notifications/voice-call/settings',
      ),
    saveVoiceCallSettings: (input: import('@hi-harness/contracts').VoiceCallSettingsUpdate) =>
      request<import('@hi-harness/contracts').VoiceCallSettings>(
        '/v1/notifications/voice-call/settings',
        'POST',
        input,
      ),
    startVoiceCallVerification: () =>
      request<import('@hi-harness/contracts').VoiceCallVerificationStartResult>(
        '/v1/notifications/voice-call/verify/start',
        'POST',
        {},
      ),
    confirmVoiceCallVerification: (code: string) =>
      request<import('@hi-harness/contracts').VoiceCallSettings>(
        '/v1/notifications/voice-call/verify/confirm',
        'POST',
        { code },
      ),
    sendVoiceCallTest: () =>
      request<import('@hi-harness/contracts').VoiceCallRecord>(
        '/v1/notifications/voice-call/test',
        'POST',
        {},
      ),
    voiceCallRecords: (query?: import('@hi-harness/contracts').VoiceCallListQuery) => {
      const params = new URLSearchParams();
      if (query?.state) params.set('state', query.state);
      if (query?.conversationId) params.set('conversationId', query.conversationId);
      if (query?.limit !== undefined) params.set('limit', String(query.limit));
      if (query?.cursor) params.set('cursor', query.cursor);
      const suffix = params.size ? `?${params.toString()}` : '';
      return request<
        import('@hi-harness/contracts').Page<import('@hi-harness/contracts').VoiceCallRecord>
      >(`/v1/notifications/voice-call/records${suffix}`);
    },
    cancelVoiceCall: (callId: string) =>
      request<import('@hi-harness/contracts').VoiceCallRecord>(
        `/v1/notifications/voice-call/records/${encodeURIComponent(callId)}/cancel`,
        'POST',
        {},
      ),
    decisionSettings: () =>
      request<import('@hi-harness/contracts').DecisionModelConfiguration>('/v1/decision-settings'),
    decisionProviders: () =>
      request<import('@hi-harness/contracts').DesktopDecisionContribution[]>(
        '/v1/decision-settings/providers',
      ),
    saveEventProcessing: (input: import('@hi-harness/contracts').SaveEventProcessingSettings) =>
      request<import('@hi-harness/contracts').DecisionModelConfiguration>(
        '/v1/decision-settings',
        'POST',
        input,
      ),
    saveDecisionSettings: (input: import('@hi-harness/contracts').SaveDecisionModelConfiguration) =>
      request<import('@hi-harness/contracts').DecisionModelConfiguration>(
        '/v1/decision-settings',
        'POST',
        input,
      ),
    ollamaDecisionModels: (endpoint: string) =>
      request<string[]>('/v1/decision-settings/ollama-models', 'POST', { endpoint }),
    testDecisionSettings: (input: import('@hi-harness/contracts').SaveDecisionModelConfiguration) =>
      request<{ ok: boolean; reason?: string; httpStatus?: number }>(
        '/v1/decision-settings/test',
        'POST',
        input,
      ),
    discoverGptModels: (credential: import('@hi-harness/contracts').ModelCatalogCredential) =>
      request<string[]>('/v1/model-configurations/discover-gpt', 'POST', credential),
    importGptModels: (
      credential: import('@hi-harness/contracts').GptImportCredential,
      models: string[],
    ) =>
      request<{ added: number }>('/v1/model-configurations/import-gpt', 'POST', {
        credential,
        models,
      }),
    modelConfigurations: () =>
      request<import('@hi-harness/contracts').RuntimeModelConfiguration[]>(
        '/v1/model-configurations',
      ),
    saveModelConfiguration: (
      input: import('@hi-harness/contracts').SaveRuntimeModelConfiguration,
    ) =>
      request<import('@hi-harness/contracts').RuntimeModelConfiguration>(
        '/v1/model-configurations',
        'POST',
        input,
      ),
    deleteModelConfiguration: (id: string, expectedRevision: number) =>
      request('/v1/model-configurations/' + encodeURIComponent(id) + '/delete', 'POST', {
        expectedRevision,
      }),
    modelProviders: () =>
      request<import('@hi-harness/contracts').RuntimeModelProvider[]>('/v1/model-providers'),
    providerModels: (id: string) =>
      request<import('@hi-harness/contracts').RuntimeModel[]>(
        '/v1/model-providers/' + encodeURIComponent(id) + '/models',
      ),
    referenceSources: () =>
      request<import('@hi-harness/contracts').SessionReferenceSource[]>('/v1/chat/references'),
    previewReference: (id: string) =>
      request<{ content: string }>('/v1/chat/references/' + encodeURIComponent(id)),
    referenceSessions: (input: { sourceId: string; query?: string; cursor?: string }) =>
      request<
        import('@hi-harness/contracts').Page<import('@hi-harness/contracts').SessionReferenceItem>
      >('/v1/chat/references/list', 'POST', input),
    referenceProjects: (input: import('@hi-harness/contracts').SessionReferenceProjectsInput) =>
      request<import('@hi-harness/contracts').SessionReferenceProjectPage[]>(
        '/v1/chat/references/projects',
        'POST',
        input,
      ),
    prepareReference: (input: { sourceId: string; id?: string; url?: string }) =>
      request<import('@hi-harness/contracts').PreparedSessionReference>(
        '/v1/chat/references/prepare',
        'POST',
        input,
      ),
    sidechats: (page?: { limit: number; before?: string; onlyId?: string; archived?: boolean }) => {
      const query = new URLSearchParams();
      if (page) {
        query.set('limit', String(page.limit));
        if (page.before) query.set('before', page.before);
        if (page.onlyId) query.set('id', page.onlyId);
        if (page.archived) query.set('archived', '1');
      }
      return request<import('@hi-harness/contracts').SidechatWorkspace>(
        '/v1/chat/sidechats' + (page ? '?' + query : ''),
      );
    },
    markNotificationsRead: (conversationId: string, messageIds: readonly string[]) =>
      request<{ ok: boolean }>('/v1/notifications/read', 'POST', {
        conversationId,
        messageIds: [...messageIds],
      }),
    forkSidechat: (input: Omit<import('@hi-harness/contracts').ForkSidechatInput, 'action'>) =>
      request<ChatSnapshot>('/v1/chat/sidechats', 'POST', { ...input, action: 'fork' }),
    manageSidechats: (command: import('@hi-harness/contracts').SidechatCommand) =>
      request<void>('/v1/chat/sidechats', 'POST', command),
    historySources: () =>
      request<{ profileId: string; kind: import('@hi-harness/contracts').RuntimeKind }[]>(
        '/v1/chat/history-sources',
      ),
    profiles: (kind?: RuntimeKind, desktopMain?: boolean | 'selection', profileId?: string) => {
      const query = new URLSearchParams();
      if (kind) query.set('kind', kind);
      if (desktopMain) query.set('view', desktopMain === 'selection' ? 'selection' : 'main');
      if (profileId) query.set('profileId', profileId);
      const suffix = query.toString();
      return request<ChatProfile[]>('/v1/runtime-profiles' + (suffix ? '?' + suffix : ''));
    },
    codexInstallation: (selectedOnly = false) =>
      request<import('@hi-harness/contracts').CodexInstallationStatus>(
        '/v1/harness-installations/codex' + (selectedOnly ? '?view=selected' : ''),
      ),
    selectCodexEntry: (path: string) =>
      request<void>('/v1/harness-installations/codex/select', 'POST', { value: path }),
    updateCodex: (version: string) =>
      request<void>('/v1/harness-installations/codex/update', 'POST', { value: version }),
    harnessInstallations: () =>
      request<
        HarnessInstallationStatus &
          Record<'pi' | 'codex' | 'openclaw' | 'opencode' | 'canManage', boolean>
      >('/v1/harness-installations'),
    harnessInstallation: (kind?: InstallableHarnessKind) =>
      request<HarnessInstallationStatus & { canManage: boolean }>(
        '/v1/harness-installations' + (kind ? '/' + kind + '/status' : ''),
      ),
    harnessInstallProgress: () =>
      request<HarnessInstallProgress[]>('/v1/harness-installations/progress'),
    cancelHarnessInstall: (kind: InstallableHarnessKind, attemptId: string) =>
      request<void>('/v1/harness-installations/' + kind + '/install/cancel', 'POST', { attemptId }),
    installHarness: (kind: InstallableHarnessKind) =>
      request<{ version: string }>('/v1/harness-installations/' + kind + '/install', 'POST', {}),
    openCodeSetup: () =>
      request<import('@hi-harness/contracts').OpenCodeSetupStatus>(
        '/v1/harness-installations/opencode/setup',
      ),
    harnessSetupStatus: (kind: 'dsh' | 'gemini' | 'antigravity') =>
      request<import('@hi-harness/contracts').NativeCliSetupStatus>(
        '/v1/harness-installations/' + kind + '/setup',
      ),
    configureGemini: (
      input: { apiKey?: string; clear?: boolean },
      kind: 'gemini' | 'antigravity' = 'gemini',
    ) =>
      request<import('@hi-harness/contracts').NativeCliActionResult>(
        '/v1/harness-installations/' + kind + '/configure',
        'POST',
        input,
      ),
    startDshConfigure: () =>
      request<import('@hi-harness/contracts').NativeCliActionResult>(
        '/v1/harness-installations/dsh/configure',
        'POST',
        {},
      ),
    cancelDshConfigure: () =>
      request<import('@hi-harness/contracts').NativeCliActionResult>(
        '/v1/harness-installations/dsh/configure/cancel',
        'POST',
        {},
      ),
    connectHarness: (kind: 'openclaw' | 'opencode') =>
      request<{ profileId: string }>('/v1/harness-installations/' + kind + '/connect', 'POST', {}),
    startDesktopDefault: (retry: boolean) =>
      request<ChatProfile>('/v1/runtime-profiles/codex/default-connection', 'POST', { retry }),
    sidechatPermission: (profileId: string) =>
      request<{ permission?: import('@hi-harness/contracts').RuntimePermission }>(
        '/v1/runtime-profiles/' + encodeURIComponent(profileId) + '/sidechat-permission',
      ),
    createHistoryDraft: (profileId: string, clientConversationId: string) =>
      request<ChatSnapshot>('/v1/chat/history-sessions/create', 'POST', {
        profileId,
        clientConversationId,
      }),
    historySessions: (
      profileId: string,
      options?: import('@hi-harness/contracts').RuntimeHistoryQuery,
    ) => {
      const query = new URLSearchParams({ profileId });
      if (options?.cursor) query.set('cursor', options.cursor);
      if (options?.query) query.set('query', options.query);
      if (options?.limit !== undefined) query.set('limit', String(options.limit));
      return request<
        import('@hi-harness/contracts').RuntimeHistorySessionPage & { supportsTranscript: boolean }
      >('/v1/chat/history-sessions?' + query);
    },
    resumeHistorySession: (
      profileId: string,
      input: {
        nativeSessionId: string;
        nativeSessionVersion?: string;
        title?: string;
        cwd?: string;
      },
    ) =>
      request<ChatSnapshot>('/v1/chat/history-sessions/resume', 'POST', {
        profileId,
        nativeSessionId: input.nativeSessionId,
        ...(input.nativeSessionVersion ? { nativeSessionVersion: input.nativeSessionVersion } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
      }),
    models: (profileId: string) =>
      request<import('@hi-harness/contracts').RuntimeModel[]>(
        '/v1/runtime-profiles/' + encodeURIComponent(profileId) + '/models',
      ),
    selectRuntime: (
      id: string,
      input: {
        profileId: string;
        model?: import('@hi-harness/contracts').RuntimeModelSelection | null;
        permission?: import('@hi-harness/contracts').RuntimePermission | null;
      },
    ) => request<ChatSnapshot>(path(id) + '/runtime', 'POST', input),
    computerUseApps: () => request<ComputerUseAppGrant[]>('/v1/computer-use/apps'),
    revokeComputerUseApp: (id: string) =>
      request('/v1/computer-use/apps/' + encodeURIComponent(id) + '/revoke', 'POST', {}),
    goalUpdates: (cursor?: string) => {
      const query = new URLSearchParams();
      if (cursor) query.set('cursor', cursor);
      const search = query.toString();
      return request<Page<GoalUpdate>>('/v1/goal-updates' + (search ? '?' + search : ''));
    },
    goalUpdatesFeedV2: (options?: {
      goalId?: string;
      cursor?: string;
      timezone?: string;
      days?: number;
      limit?: number;
      afterSeq?: number;
    }) => {
      const query = new URLSearchParams();
      if (options?.cursor) query.set('cursor', options.cursor);
      if (options?.goalId !== undefined) query.set('goalId', options.goalId);
      if (options?.timezone) query.set('tz', options.timezone);
      if (options?.days !== undefined) query.set('days', String(options.days));
      if (options?.limit !== undefined) query.set('limit', String(options.limit));
      if (options?.afterSeq !== undefined) query.set('afterSeq', String(options.afterSeq));
      const search = query.toString();
      return request<import('@hi-harness/contracts').GoalUpdateV2FeedPage>(
        '/v1/goal-updates/v2/feed' + (search ? '?' + search : ''),
      );
    },
    goalUpdateDetailV2: (progressId: string) =>
      request<import('@hi-harness/contracts').GoalUpdateV2Detail>(
        '/v1/goal-updates/v2/items/' + encodeURIComponent(progressId),
      ),
    goalUpdateAttachmentPreview: (
      progressId: string,
      ref: string,
      options?: { signal?: AbortSignal },
    ) =>
      request<import('@hi-harness/contracts').ArtifactPreview>(
        `/v1/goal-updates/v2/items/${encodeURIComponent(progressId)}/attachments/${encodeURIComponent(ref)}/preview`,
        'GET',
        undefined,
        options?.signal ? { signal: options.signal } : undefined,
      ),
    goalUpdateCover: (progressId: string) =>
      request<{ kind: 'image'; mimeType: string; base64: string }>(
        `/v1/goal-updates/v2/items/${encodeURIComponent(progressId)}/cover`,
      ),
    goalUpdateInlineImage: (progressId: string, index: number) =>
      request<{ kind: 'image'; mimeType: string; base64: string }>(
        `/v1/goal-updates/v2/items/${encodeURIComponent(progressId)}/inline-images/${index}`,
      ),
    taskProgress: (taskId: string, cursor?: string, limit?: number, goalId?: string) => {
      const query = new URLSearchParams();
      if (cursor) query.set('cursor', cursor);
      if (limit !== undefined) query.set('limit', String(limit));
      if (goalId) query.set('goalId', goalId);
      const search = query.toString();
      return request<Page<import('@hi-harness/contracts').GoalUpdateV2FeedItem>>(
        `/v1/tasks/${encodeURIComponent(taskId)}/progress` + (search ? '?' + search : ''),
      );
    },
    installPlugin: (spec: string, allow?: string[]) =>
      request<PluginInstallation>('/v1/plugins/install', 'POST', {
        spec,
        ...(allow && { allow }),
      }),
    installPluginWithReview: (spec: string, allow?: string[], installationId?: string | null) =>
      request<PluginInstallation | PluginInstallApproval | PluginInstallFailure>(
        '/v1/plugins/install',
        'POST',
        {
          spec,
          reviewPermissions: true,
          ...(installationId !== undefined && { installationId }),
          ...(allow && { allow }),
        },
      ),
    inspectPluginTrial: (trial: PluginTrialInput) =>
      request<PluginTrialReview>('/v1/plugins/install', 'POST', { trial, inspect: true }),
    startPluginTrial: (trial: PluginTrialInput) =>
      request<PluginInstallation>('/v1/plugins/install', 'POST', { trial }),
    stopPluginTrial: async (trialId: string, installationId?: string) => {
      await request('/v1/plugins/uninstall', 'POST', {
        trialId,
        ...(installationId !== undefined && { installationId }),
      });
    },
    reapprovePlugin: (id: string, installationId: string, permissions: string[]) =>
      request<PluginView>('/v1/plugins/update', 'POST', {
        reapprove: id,
        installationId,
        permissions,
      }),
    revokePluginPermissions: (id: string, permissions: string[], installationId?: string) =>
      request<PluginView>('/v1/plugins/update', 'POST', {
        revoke: id,
        permissions,
        ...(installationId !== undefined && { installationId }),
      }),
    rollbackPlugin: (name: string, version: string, allow?: string[], installationId?: string) =>
      request<PluginVersionSwitch | PluginInstallApproval | PluginInstallFailure>(
        '/v1/plugins/install',
        'POST',
        {
          spec: name + '@' + version,
          rollback: true,
          ...(installationId !== undefined && { installationId }),
          reviewPermissions: true,
          ...(allow && { allow }),
        },
      ),
    updatePlugins: (options: import('@hi-harness/contracts').PluginUpdateOptions = {}) =>
      request<import('@hi-harness/contracts').PluginUpdateResult[]>(
        '/v1/plugins/update',
        'POST',
        options,
      ),
    async updatePluginsFromChat(conversationId: string, text: string, clientMessageId: string) {
      await request('/v1/plugins/update', 'POST', { conversationId, text, clientMessageId });
      return get(conversationId);
    },
    async installPluginFromChat(conversationId: string, text: string, clientMessageId: string) {
      await request('/v1/plugins/install', 'POST', { conversationId, text, clientMessageId });
      return get(conversationId);
    },
    uninstallPlugin: (target: string, options: PluginUninstallOptions = {}) =>
      request<import('@hi-harness/contracts').PluginUninstallResult>(
        '/v1/plugins/uninstall',
        'POST',
        { target, ...options },
      ),
    async uninstallPluginFromChat(conversationId: string, text: string, clientMessageId: string) {
      await request('/v1/plugins/uninstall', 'POST', { conversationId, text, clientMessageId });
      return get(conversationId);
    },
    pluginCatalog: () => request<readonly PluginCatalogEntry[]>('/v1/plugins/catalog'),
    themes: (currentOnly = false) =>
      request<import('@hi-harness/contracts').ThemeCatalog>(
        currentOnly ? '/v1/themes/current' : '/v1/themes',
      ),
    applyTheme: (id: string, contentDigest: string, failedDigest?: string) =>
      request('/v1/themes/apply', 'POST', {
        id,
        contentDigest,
        ...(failedDigest !== undefined ? { failedDigest } : {}),
      }),
    deleteTheme: (id: string, contentDigest: string) =>
      request('/v1/themes/' + encodeURIComponent(id) + '/delete', 'POST', { contentDigest }),
    pets: () => request<import('@hi-harness/contracts').PetCatalog>('/v1/pets?petApiVersion=1'),
    deletePet: (id: string, contentDigest: string) =>
      request('/v1/pets/' + encodeURIComponent(id) + '/delete', 'POST', { contentDigest }),
    plugins: () => request<{ items: readonly PluginView[] }>('/v1/plugins'),
    configurePlugin: (id: string, config: Record<string, JsonValue>, installationId?: string) =>
      request<PluginView>('/v1/plugins/' + encodeURIComponent(id) + '/config', 'POST', {
        config,
        ...(installationId !== undefined && { installationId }),
      }),
    setPluginEnabled: (id: string, enabled: boolean, installationId?: string) =>
      request<PluginView>(
        '/v1/plugins/' + encodeURIComponent(id) + (enabled ? '/enable' : '/disable'),
        'POST',
        installationId === undefined ? {} : { installationId },
      ),
    pluginUi: (platform: PluginPlatform) =>
      request<PluginUiSnapshot>('/v1/plugins/ui?platform=' + platform + '&uiApiVersion=1'),
    previewIdea: (
      idea: Pick<import('@hi-harness/contracts').IdeaView, 'pluginId' | 'id' | 'activationId'>,
      requestId: string,
      selection: JsonValue,
      locale: IdeaLocale,
    ) =>
      request<{ draft: string }>(
        `/v1/plugins/${encodeURIComponent(idea.pluginId)}/ideas/${encodeURIComponent(idea.id)}/start`,
        'POST',
        { activationId: idea.activationId, requestId, selection, locale, previewOnly: true },
      ),
    startIdea: (
      idea: Pick<import('@hi-harness/contracts').IdeaView, 'pluginId' | 'id' | 'activationId'>,
      requestId: string,
      selection: JsonValue,
      locale?: IdeaLocale,
    ) =>
      request<import('@hi-harness/contracts').IdeaStartResult>(
        `/v1/plugins/${encodeURIComponent(idea.pluginId)}/ideas/${encodeURIComponent(idea.id)}/start`,
        'POST',
        { activationId: idea.activationId, requestId, selection, ...(locale && { locale }) },
      ),
    ideaStatus: (
      idea: Pick<import('@hi-harness/contracts').IdeaView, 'pluginId' | 'id' | 'activationId'>,
      sourceKeys: readonly (readonly string[])[],
    ) =>
      request<import('@hi-harness/contracts').IdeaStatus[]>(
        `/v1/plugins/${encodeURIComponent(idea.pluginId)}/ideas/${encodeURIComponent(idea.id)}/status`,
        'POST',
        { activationId: idea.activationId, sourceKeys },
      ),
    pluginRequest: (id: string, method: 'GET' | 'POST', relativePath: string, body?: JsonValue) => {
      if (!/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(relativePath))
        throw new Error('Invalid plugin route');
      return request<JsonValue>(
        '/v1/plugins/' + encodeURIComponent(id) + '/http' + relativePath,
        method,
        body,
      );
    },
    channelApplications: ({ logos, ...filters }: ChannelCatalogQuery = {}) => {
      const params = new URLSearchParams();
      if (logos) params.set('logos', logos);
      for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
      return request<ChannelApplicationPage & { unavailable: string[] }>(
        '/v1/channel-applications' + (params.size ? '?' + params : ''),
      );
    },
    channelApplicationLogo: (pluginId: string, key: string) =>
      request<{ logo: string }>(
        '/v1/channel-applications/' +
          encodeURIComponent(pluginId) +
          '/logos/' +
          encodeURIComponent(key),
      ),
    addChannel: (application: ChannelApplication, identity?: ChannelIdentity) =>
      request<ChannelConnection>('/v1/connections', 'POST', {
        pluginId: application.pluginId,
        applicationId: application.applicationId,
        ...(identity ? { identity } : {}),
      }),
    channelIngressUrl: (id: string) =>
      request<{ url: string }>(
        '/v1/connections/' + encodeURIComponent(id) + '/ingest-url',
        'POST',
        {},
      ),
    channelSettings: (id: string) =>
      request<ChannelSettings>('/v1/connections/' + encodeURIComponent(id) + '/settings'),
    channelCapabilities: (id: string, query: ChannelDiscovery) =>
      request<Page<ChannelCapability>>(
        '/v1/connections/' + encodeURIComponent(id) + '/capabilities',
        'POST',
        query,
      ),
    configureChannel: (id: string, change: ChannelSettingsChange) =>
      request('/v1/connections/' + encodeURIComponent(id) + '/settings', 'POST', change),
    connections: () => request<ChannelConnectionView[]>('/v1/connections/catalog'),
    connectChannel: (id: string, choice?: string) =>
      request<ChannelConnectResult>(
        '/v1/connections/' + encodeURIComponent(id) + '/start',
        'POST',
        choice ? { choice } : {},
      ),
    disconnectChannel: (id: string, keepAuthorization = false) =>
      request(
        '/v1/connections/' +
          encodeURIComponent(id) +
          (keepAuthorization ? '/disconnect' : '/revoke'),
        'POST',
        {},
      ),
    channelAuthorization: (flowId: string) =>
      request<{ status: AuthorizationStatus }>('/v1/authorization/' + encodeURIComponent(flowId)),
    conversations: () => request<{ items: ConversationView[] }>('/v1/conversations'),
    notifications: () =>
      request<import('@hi-harness/contracts').AttentionSnapshot>('/v1/notifications'),
    agents: () => request<{ items: AgentView[] }>('/v1/agents'),
    createAgent: (name: string, clientAgentId: string) =>
      request<AgentView>('/v1/agents', 'POST', { name, clientAgentId }),
    renameAgent: (agentId: string, name: string) =>
      request<AgentView>('/v1/agents/' + encodeURIComponent(agentId) + '/name', 'POST', { name }),
    /** A saved grant may still be revocable when the local connection cannot be restored. */
    browserPairingState: () =>
      request<{
        available?: boolean;
        corrupt?: boolean;
        waiting: boolean;
        connected: boolean;
        authorized?: boolean;
        ready: boolean;
        extensionPath?: string;
      }>('/v1/browser/pairing'),
    pairBrowser: (language: 'en' | 'zh-CN') =>
      request<{ state: 'connected' | 'ready' }>('/v1/browser/pairing', 'POST', { language }),
    revokeBrowsers: (repair = false) =>
      request<{ revoked: boolean }>('/v1/browser/revoke', 'POST', repair ? { repair } : {}),
    /** 读取持久主聊及其已选 Runtime，不切换 Runtime。 */
    mainConversation: () => request<ConversationView>('/v1/chat/conversations/main'),
    create: (profileId: string) =>
      request<ChatSnapshot>('/v1/chat/conversations', 'POST', { profileId }),
    /** 当前 Agent 唯一的主聊；不存在时创建。 */
    main: (profileId: string) =>
      request<ChatSnapshot>('/v1/chat/conversations/main', 'POST', { profileId }),
    /** Goal 自己的会话；不存在时创建。 */
    goalConversation: (goalId: string, profileId: string) =>
      request<ChatSnapshot>(goalPath(goalId) + '/conversation', 'POST', { profileId }),
    /** 读取或创建 Goal 会话元数据，保留已选或实际使用过的 Runtime。 */
    goalConversationInfo: (goalId: string) =>
      request<ConversationView>(goalPath(goalId) + '/conversation'),
    get,
    run: (id: string, runId: string) =>
      request<ConversationRun>(path(id) + '/runs/' + encodeURIComponent(runId)),
    send,
    submitCard: (id: string, response: import('@hi-harness/contracts').CardResponse) =>
      request<ChatSnapshot>(path(id) + '/card-response', 'POST', response),
    respondUserInput: (
      id: string,
      runId: string,
      requestId: string,
      answers: import('@hi-harness/contracts').RuntimeUserInputAnswers,
    ) => request<ChatSnapshot>(path(id) + '/user-input', 'POST', { runId, requestId, answers }),
    steer: (id: string, runId: string, text: string, clientMessageId: string) =>
      request<ChatSnapshot>(path(id) + '/steer', 'POST', { runId, text, clientMessageId }),
    cancelTurn: (id: string, turnId: string) =>
      request<import('@hi-harness/contracts').TurnView>(cancelTurnPath(id, turnId), 'POST', {}),
    interrupt: async (id: string) => {
      await request(path(id) + '/interrupt', 'POST', {});
    },
    reconcile: (id: string) => request<ChatSnapshot>(path(id) + '/reconcile', 'POST', {}),
    respondApproval: async (
      id: string,
      approvalId: string,
      decision: 'allow' | 'deny' | 'allow-always',
    ) => {
      await request(path(id) + '/approvals', 'POST', { approvalId, decision });
    },
    event: (id: string) =>
      request<import('@hi-harness/contracts').EventRecord>('/v1/events/' + encodeURIComponent(id)),
    eventRequest: (id: string, batchId?: string) =>
      request<import('@hi-harness/contracts').DecisionRequest | null>(
        '/v1/events/' +
          encodeURIComponent(id) +
          '/request' +
          (batchId ? '?batchId=' + encodeURIComponent(batchId) : ''),
      ),
    task: (taskId: string) => request<Task>('/v1/tasks/' + encodeURIComponent(taskId)),
    taskCounts: (goalId?: string) =>
      request<{ items: import('@hi-harness/contracts').TaskGroupCount[] }>(
        goalId ? goalPath(goalId) + '/tasks/counts' : '/v1/tasks/counts',
      ),
    goalTaskVersions: () =>
      request<{ goalsVersion: string; tasksVersion: string }>('/v1/goals-tasks/version'),
    goals: (cursor?: string, limit = 100) =>
      request<Page<GoalSummary> & { version?: string }>(
        '/v1/goals?limit=' + limit + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
      ),
    followGoal: (input: FollowGoalInput) => request<Goal>('/v1/goals', 'POST', input),
    editGoal: (
      goalId: string,
      details: Pick<Goal, 'title' | 'description' | 'rules'>,
      expectedRevision: number,
    ) =>
      request<GoalEditResult<Goal>>(goalPath(goalId) + '/edit', 'POST', {
        title: details.title,
        description: details.description,
        rules: details.rules,
        expectedRevision,
      }),
    setGoalState: (
      goalId: string,
      state: 'active' | 'paused' | 'cancelled',
      expectedRevision: number,
    ) =>
      request<GoalEditResult<Goal>>(goalPath(goalId) + '/state', 'POST', {
        state,
        expectedRevision,
      }),
    addGoalRule: (goalId: string, text: string, expectedRevision: number) =>
      request<GoalEditResult<Goal>>(goalPath(goalId) + '/rules', 'POST', {
        append: true,
        text,
        expectedRevision,
      }),
    createTask: (
      goalId: string,
      input: {
        worker: Task['worker'];
        title: string;
        description: string;
        doneWhen: readonly string[];
        dependsOn: readonly string[];
        checkAt?: TaskTimeInput | null;
        dueAt?: TaskTimeInput | null;
      },
    ) =>
      request<GoalEditResult<Task>>(goalPath(goalId) + '/tasks', 'POST', {
        action: 'create',
        ...input,
      }),
    updateTask: (goalId: string, taskId: string, patch: TaskPatchInput, expectedRevision: number) =>
      request<GoalEditResult<Task>>(goalPath(goalId) + '/tasks', 'POST', {
        action: 'update',
        taskId,
        patch,
        expectedRevision,
      }),
    deleteTask: (goalId: string, taskId: string, expectedRevision: number) =>
      request<GoalEditResult<{ status: 'deleted' }>>(goalPath(goalId) + '/tasks', 'POST', {
        action: 'delete',
        taskId,
        expectedRevision,
      }),
    deleteGoalRule: (goalId: string, number: number, expectedRevision: number) =>
      request<GoalEditResult<Goal>>(goalPath(goalId) + '/rules', 'POST', {
        number,
        remove: true,
        expectedRevision,
      }),
    updateGoalRule: (goalId: string, number: number, text: string, expectedRevision: number) =>
      request<GoalEditResult<Goal>>(goalPath(goalId) + '/rules', 'POST', {
        number,
        text,
        expectedRevision,
      }),
    goalScheduleRuns: (scheduleId: string, cursor?: string) =>
      request<Page<import('@hi-harness/contracts').GoalScheduleRun>>(
        '/v1/schedules/' +
          encodeURIComponent(scheduleId) +
          '/runs' +
          (cursor ? '?cursor=' + encodeURIComponent(cursor) : ''),
      ),
    schedules: (cursor?: string, goalId?: string) =>
      request<Page<Schedule>>(
        '/v1/schedules?limit=100' +
          (cursor ? '&cursor=' + encodeURIComponent(cursor) : '') +
          (goalId ? '&goalId=' + encodeURIComponent(goalId) : ''),
      ),
    previewGoalSchedule: (
      id: string,
      expectedVersion: number,
      preview: Pick<Schedule, 'rule' | 'timezone'>,
    ) =>
      request<{ upcoming: string[] }>('/v1/schedules/' + encodeURIComponent(id) + '/edit', 'POST', {
        expectedVersion,
        preview,
      }),
    editGoalSchedule: (
      id: string,
      expectedVersion: number,
      patch: Pick<
        import('@hi-harness/contracts').SchedulePatch,
        'rule' | 'instruction' | 'state' | 'timezone'
      >,
    ) =>
      request<GoalEditResult<Schedule>>(
        '/v1/schedules/' + encodeURIComponent(id) + '/edit',
        'POST',
        { expectedVersion, patch },
      ),
    pendingConfirmations: (cursor?: string) =>
      transport.request(
        '/v1/tasks?limit=100&state=awaiting_confirmation' +
          (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
      ) as Promise<Page<Task>>,
    confirmTask: (taskId: string, reply: TaskConfirmationReply) =>
      transport.request(
        '/v1/tasks/' + encodeURIComponent(taskId) + '/confirm',
        'POST',
        reply,
      ) as Promise<TaskConfirmationReceipt>,
    setTaskState: (
      taskId: string,
      state: Exclude<Task['state'], 'awaiting_confirmation'>,
      expectedRevision: number,
    ) =>
      request<GoalEditResult<Task>>('/v1/tasks/' + encodeURIComponent(taskId) + '/state', 'POST', {
        state,
        expectedRevision,
      }),
    allTasks: (
      cursor?: string,
      limit = 100,
      filter: 'all' | 'needs_me' | 'human' | 'agent' = 'all',
      group?: 'open' | 'done' | 'closed' | { state: Task['state'] },
    ) =>
      request<Page<Task & { groupCount?: number }> & { version?: string }>(
        '/v1/tasks?limit=' +
          limit +
          (filter === 'needs_me' ? '&view=needs_me' : filter === 'all' ? '' : '&worker=' + filter) +
          (typeof group === 'object'
            ? '&state=' + group.state
            : group === 'open'
              ? '&section=unfinished'
              : group
                ? '&section=' + group
                : '') +
          (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
      ),
    agentTasks: (cursor?: string, limit = 100) =>
      request<Page<Task> & { version?: string }>(
        '/v1/tasks?limit=' +
          limit +
          '&worker=agent' +
          (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
      ),
    humanTasks: (cursor?: string, state?: Task['state'], limit = 100) =>
      request<Page<Task> & { version?: string }>(
        '/v1/tasks?limit=' +
          limit +
          '&worker=human' +
          (state ? '&state=' + state : '') +
          (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
      ),
    completeConversationTask: (taskId: string, expectedRevision: number) =>
      request<GoalEditResult<Task>>(
        '/v1/tasks/' + encodeURIComponent(taskId) + '/complete',
        'POST',
        {
          expectedRevision,
        },
      ),
    goal: (goalId: string) => request<Goal>(goalPath(goalId)),
    tasks: (goalId: string, cursor?: string, limit = 100) =>
      request<Page<Task> & { version?: string }>(
        goalPath(goalId) +
          '/tasks?limit=' +
          limit +
          (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
      ),
    progress: (
      goalId: string,
      cursor?: string,
      limit = 50,
      scope?: 'all' | 'goal_only' | 'legacy_only',
    ) =>
      request<
        Page<GoalProgress> & {
          scopeApplied?: 'all' | 'goal_only' | 'legacy_only';
          hasLegacy?: boolean;
        }
      >(
        goalPath(goalId) +
          '/progress?limit=' +
          limit +
          (cursor ? '&cursor=' + encodeURIComponent(cursor) : '') +
          (scope ? '&scope=' + encodeURIComponent(scope) : ''),
      ),
    /** The decided events that started an event-triggered Run. */
    eventBatch: (batchId: string) =>
      request<{
        batch_id: string;
        events: {
          event: { request_id: string; timestamp: string; client: { app: string }; body: unknown };
          decision_result: { tag: DecisionTag; target: { type: 'main_session' | 'goal_session' } };
        }[];
      }>('/v1/events/batches/' + encodeURIComponent(batchId)),
    /** 主聊记忆文件：agent 为 AGENT.md（关于小嗨），user 为 USER.md（小嗨眼中的我）。 */
    memory: (file: 'agent' | 'user') => request<MemoryDocument>('/v1/chat/memory/' + file),
    replyStyle: () => request<import('@hi-harness/contracts').ReplyStyle>('/v1/me/reply-style'),
    changeReplyStyle: (change: import('@hi-harness/contracts').ReplyStyleChange) =>
      request<import('@hi-harness/contracts').ReplyStyle>('/v1/me/reply-style', 'POST', change),
    saveMemory: (file: 'agent' | 'user', text: string, expectedText?: string) =>
      request<MemoryDocument>('/v1/chat/memory/' + file, 'POST', { text, expectedText }),
    /** 结构化记忆条目（wiki）的分页查询；按 createdAt 倒序，cursor 为偏移量。 */
    memoryEntries: (query?: MemoryEntryQuery) =>
      request<MemoryEntryPage<MemoryEntry>>(memoryListPath(query)),
    memoryEntryCards: (query?: MemoryEntryQuery) =>
      request<MemoryEntryPage<MemoryEntryCard>>(memoryListPath(query, true)),
    memoryEntry: (id: string) =>
      request<MemoryEntry>('/v1/chat/memory-documents/' + encodeURIComponent(id)),
    createMemoryEntry: (input: MemoryEntryInput) =>
      request<MemoryEntry>('/v1/chat/memory-documents', 'POST', input),
    updateMemoryEntry: (memoryId: string, expectedRevision: number, patch: MemoryEntryPatch) =>
      request<MemoryEntry>(
        '/v1/chat/memory-documents/' + encodeURIComponent(memoryId) + '/update',
        'POST',
        { expectedRevision, ...patch },
      ),
    deleteMemoryEntry: (memoryId: string, expectedRevision: number) =>
      request<{ status: 'deleted' }>(
        '/v1/chat/memory-documents/' + encodeURIComponent(memoryId) + '/delete',
        'POST',
        { expectedRevision },
      ),
    similarMemories: (text: string, limit = 20, type?: MemoryEntry['type']) =>
      request<{ items: MemoryEntry[] }>(
        '/v1/chat/memory-documents/similar?' +
          new URLSearchParams({ text, limit: String(limit), ...(type ? { type } : {}) }),
      ),
    /**
     * 记忆生成模型选择；profileModel 来自 Runtime 模型列表，
     * model 来自模型设置，direct 为直连接口；全部为空时回退本地 Codex CLI。
     */
    memoryGenerationConfig: () =>
      request<MemoryGenerationSettings>('/v1/chat/memory-documents/generation-config'),
    saveMemoryGenerationConfig: (input: {
      profileModel?: { profileId: string; model?: string; provider?: string } | null;
      model: MemoryGenerationModelSelection | null;
      direct?: MemoryDirectGenerationConfig;
    }) =>
      request<MemoryGenerationSettings>(
        '/v1/chat/memory-documents/generation-config',
        'POST',
        input,
      ),
    saveMemoryGraphModel: (
      graphModel: import('@hi-harness/contracts').MemoryGraphModelSelection | null,
    ) =>
      request<MemoryGenerationSettings>('/v1/chat/memory-documents/generation-config', 'POST', {
        graphModel,
      }),
    saveMemoryRecallModel: (recallProvider: string | null) =>
      request<MemoryGenerationSettings>('/v1/chat/memory-documents/generation-config', 'POST', {
        recallProvider,
      }),
    skills: () => request<{ items: SkillSummary[] }>('/v1/chat/skills'),
    skill: (name: string, source?: SkillSummary['source']) =>
      request<{ name: string; text: string }>(
        '/v1/chat/skills/' + encodeURIComponent(name) + (source ? '?source=' + source : ''),
      ),
    setSkillEnabled: (name: string, enabled: boolean) =>
      request<{ status: 'ok' }>(
        '/v1/chat/skills/' + encodeURIComponent(name) + '/enabled',
        'POST',
        {
          enabled,
        },
      ),
    syncSkills: (source: string) =>
      request<{
        updated: string[];
        added: string[];
        unchanged: string[];
        failed: { code: string; reason: string }[];
      }>('/v1/chat/skills/' + encodeURIComponent(source) + '-sync', 'POST', {}),
    installSkill: (pkg: SkillPackage) => request<SkillSummary>('/v1/chat/skills', 'POST', pkg),
    deleteSkill: (name: string, source?: string) =>
      request<{ status: 'ok' }>(
        '/v1/chat/skills/' + encodeURIComponent(name) + '/delete',
        'POST',
        source ? { source } : {},
      ),
  };
}
