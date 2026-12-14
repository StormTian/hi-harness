import { withModelUsageSource } from '@hi-harness/model-usage';
import { dataScopeKey, modelUsageSourceForTrigger } from '@hi-harness/contracts';
import { createGoalTaskService, type GoalTaskService } from '@hi-harness/goals';
import { createDesktopGoals } from './goals/desktop-goals.js';
import { selectedHarnesses } from '@hi-harness/harness-adapter';
import { createHarnessRuntime, runHarnessInference } from '@hi-harness/execution';
import { renderDeviceEnvironment } from './device-environment.js';
import { observePreparation } from '@hi-harness/observability';
import { createSubagentResults } from './conversations/subagent-results.js';
import { previewArtifactFile, resolveProgressMediaForOrigin } from './artifacts.js';
import { createComputerUseAccess } from '@hi-harness/policy';
import { prepareLocalCodexLogin } from '@hi-harness/credentials';
import { randomBytes, generateKeyPairSync, createHash, randomUUID } from 'node:crypto';
import { delimiter, join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { z } from 'zod';
import { prepareAgentWorkspace, readTextFile, writePrivateTextFile } from '@hi-harness/fs';
import { cleanLegacySkillCopies, withEnabledSkillSnapshot } from '@hi-harness/skills';
import { createLogger } from '@hi-harness/observability';
import { createRuntimeHost, type RuntimeProfileConfiguration } from '../harnesses.js';
import {
  createOutputToolService,
  createConversationHistoryToolService,
  createGoalToolService,
  combineToolServices,
  type GoalToolServiceOptions,
  type ToolService,
} from '@hi-harness/tools';
import { advanceGoal, createGoalWorkspace, goalWorkspaceDirectory } from '@hi-harness/goals';
import { notifyGoal, createGoalUpdateService } from '@hi-harness/notifications';
import { createRuntimeConversationService } from '@hi-harness/conversations';
import { createPromptService } from '@hi-harness/prompts';
import type { SqliteStorageHandle } from '@hi-harness/storage';
import type {
  RequestContext,
  RuntimeSessionConfiguration,
  ToolInvocation,
  ToolOrigin,
} from '@hi-harness/contracts';
import { ApplicationError, allowsFreshBackgroundTool } from '@hi-harness/contracts';
import { createUnifiedOutput } from './conversations/unified-output.js';
import { modelSettingsRoutes } from './conversations/inference-model-catalog.js';
import { bindGoalTools } from './goals/goal-tool-binding.js';
import { withGoalContext } from './goals/goal-context.js';
import { withGoalWorkspace } from './goals/goal-workspace.js';
import { compileConversationContext, readCommunicationLanguage } from '@hi-harness/context';
import { resolveConfigPath, resolveCommand } from '../config-paths.js';

/** Where each native Runtime looks for project skills, relative to the session cwd. */
const legacyNativeSkillDirectory: Partial<Record<string, string>> = {
  codex: '.agents/skills',
  openclaw: 'skills',
  opencode: '.opencode/skills',
};
const filePath = z
  .string()
  .min(1)
  .refine((value) => Boolean(value.trim()) && !/[\u0000-\u001f\u007f]/.test(value));
const scope = z.strictObject({
  tenantId: z.string().min(1),
  accountId: z.string().min(1),
  agentId: z.string().min(1),
});
const sessionConfiguration = z.strictObject({
  systemPrompt: z.string().optional(),
  toolNames: z.array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/)).optional(),
  cwd: filePath.optional(),
});
const schema = z.strictObject({
  sessions: z
    .strictObject({
      main: sessionConfiguration.optional(),
      goal: sessionConfiguration.optional(),
      goals: z.record(z.string(), sessionConfiguration).optional(),
    })
    .optional(),
  profiles: z.array(
    z.discriminatedUnion('kind', [
      z.strictObject({
        profileId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
        kind: z.literal('dsh'),
        scope: scope.optional(),
        cwd: filePath,
        command: filePath.optional(),
        commandArgs: z.array(z.string()).optional(),
      }),
      z.strictObject({
        profileId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
        kind: z.literal('pi'),
        scope: scope.optional(),
        cwd: filePath,
      }),
      z.strictObject({
        profileId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
        kind: z.literal('antigravity'),
        scope: scope.optional(),
        cwd: filePath,
        model: z.string().optional(),
        command: z.string().optional(),
        commandArgs: z.array(z.string()).optional(),
      }),
      z.strictObject({
        profileId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
        kind: z.literal('claude-code'),
        scope: scope.optional(),
        cwd: filePath,
        model: z.string().optional(),
        command: z.string().optional(),
        commandArgs: z.array(z.string()).optional(),
      }),
      z.strictObject({
        profileId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
        kind: z.literal('codex'),
        requireConnection: z.boolean().optional(),
        scope: scope.optional(),
        cwd: filePath,
        codexHome: filePath.optional(),
        codexHistoryHome: filePath.optional(),
        reuseLocalCodexLogin: z.literal(true).optional(),
        localCodexAccountKey: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        model: z.string().optional(),
        command: z.string().optional(),
        commandArgs: z.array(z.string()).optional(),
        sandbox: z.enum(['read-only', 'workspace-write']).optional(),
        networkAccess: z.boolean().optional(),
        approvalPolicy: z.enum(['never', 'on-request']).optional(),
      }),
      z.strictObject({
        profileId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
        kind: z.literal('opencode'),
        scope: scope.optional(),
        baseUrl: z.string().url(),
        directory: filePath,
        passwordFile: filePath.optional(),
        username: z.string().min(1).optional(),
      }),
      z.strictObject({
        profileId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
        kind: z.literal('openclaw'),
        scope: scope.optional(),
        nativeAgentId: z.string().min(1).optional(),
        // Accepted for existing OpenClaw configurations. All cards now use request_output.
        cardTools: z.enum(['host', 'native']).optional(),
        url: z.string().url(),
        tokenFile: filePath,
        deviceIdentityFile: filePath.optional(),
      }),
    ]),
  ),
});
export async function runtimeToken(dataDirectory: string) {
  const path = join(dataDirectory, 'gateway-token');
  try {
    return (await readTextFile(path)).trim();
  } catch (error) {
    if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT')
      throw new Error('cannot_read_gateway_token');
    const token = randomBytes(32).toString('base64url');
    await writePrivateTextFile(path, token);
    return token;
  }
}

export async function assembleRuntime(
  storage: SqliteStorageHandle,
  context: RequestContext,
  configurationPath: string,
  integration?: {
    storage: import('@hi-harness/storage').StorageService;
    goalTasks?: GoalTaskService;
    deviceEnvironmentFile?: string;
    modelUsage?: import('@hi-harness/model-usage').ModelUsageService;
    canStartBackground?: import('@hi-harness/contracts').BackgroundAdmissionCheck;
    context?: import('@hi-harness/conversations').ConversationContextPort;
    transformPrompt?: import('@hi-harness/plugin-sdk').PluginHost['transformPrompt'];
    authorizeDispatch?(context: RequestContext): Promise<void>;
    onGoalCreated?: NonNullable<GoalToolServiceOptions['onGoalCreated']>;
    onGoalChanged?(context: RequestContext, goalId: string): Promise<void>;
    sidechatBrowserTool?: string;
    onTaskChanged?: NonNullable<import('@hi-harness/goals').GoalMutationHooks['onTaskChanged']>;
    memoryEvidence?: import('./memory/memory-read.js').IssuedMemoryEvidence;
    sharedProfiles?: boolean;
    harnessInstallations?: import('../api.js').RuntimeServiceDependencies['harnessInstallations'];
    backgroundSubagentRecovery?: boolean;
    shellEnvironment?: import('../api.js').RuntimeServiceDependencies['shellEnvironment'];
    localCodexTools?: import('../api.js').RuntimeServiceDependencies['localCodexTools'];
    createConversationIntegration?: import('../api.js').RuntimeServiceDependencies['createConversationIntegration'];
    onRunEvent?: import('@hi-harness/conversations').RuntimeConversationOptions['onRunEvent'];
    onRuntimeSelection?: import('@hi-harness/conversations').RuntimeConversationOptions['onRuntimeSelection'];
    onQuery?: import('@hi-harness/conversations').RuntimeConversationOptions['onQuery'];
    onRuntimeError?: import('@hi-harness/conversations').RuntimeConversationOptions['onRuntimeError'];
    models?: import('../api.js').RuntimeServiceConfig['models'];
    defaultInference?: import('@hi-harness/runtime').RuntimeHostOptions['defaultInference'];
    reviewModelPriority?: readonly string[];
    onOutputGate?: import('@hi-harness/contracts').OutputGateObserver;
    prepareProfileMigration?: import('../api.js').RuntimeServiceDependencies['prepareProfileMigration'];
    conversationModelUpgrade?: import('../api.js').RuntimeServiceDependencies['conversationModelUpgrade'];
    defaultAccountModel?: import('../api.js').RuntimeServiceDependencies['defaultAccountModel'];
    modelSettings?: ReturnType<typeof import('@hi-harness/runtime').createRuntimeModelSettings>;
    tools?(): readonly ToolService[];
    messageExtension?: import('@hi-harness/conversations').RuntimeConversationOptions['messageExtension'];
    createFollowups?: (
      ports: Omit<
        Parameters<typeof import('./conversations/followups.js').createRuntimeFollowups>[0],
        'scheduler' | 'extensionEnabled' | 'legacy'
      >,
    ) => ReturnType<typeof import('./conversations/followups.js').createRuntimeFollowups>;
    readOutputReplies?: import('@hi-harness/channel-host').ChannelHost['readOutputReplies'];
    outputChannels?: import('@hi-harness/plugin-sdk').PluginHost['outputs'];
    scheduler?(): import('@hi-harness/scheduler').SchedulerService | undefined;
    registry?: import('@hi-harness/plugin-sdk').PluginRegistry;
  },
) {
  let config: z.infer<typeof schema>;
  let migrateProfile:
    | ReturnType<
        NonNullable<import('../api.js').RuntimeServiceDependencies['prepareProfileMigration']>
      >
    | undefined;
  try {
    const raw = JSON.parse(await readTextFile(configurationPath)) as Record<string, unknown>;
    if (Array.isArray(raw.profiles)) {
      migrateProfile = integration?.prepareProfileMigration?.(raw.profiles);
      const selected = selectedHarnesses();
      if (raw.profiles.length === 0 && integration?.harnessInstallations)
        raw.profiles = selected
          .filter(
            (kind) =>
              kind === 'pi' ||
              kind === 'codex' ||
              kind === 'antigravity' ||
              kind === 'claude-code' ||
              kind === 'dsh',
          )
          .map((kind) => ({ profileId: kind, kind, cwd: dirname(resolve(configurationPath)) }));
      const configuredProfiles = raw.profiles as unknown[];
      raw.profiles = configuredProfiles.filter(
        (profile) =>
          profile !== null &&
          typeof profile === 'object' &&
          'kind' in profile &&
          typeof profile.kind === 'string' &&
          selected.includes(profile.kind),
      );
    }
    config = schema.parse(raw);
    const base = dirname(resolve(configurationPath));
    for (const value of [
      config.sessions?.main,
      config.sessions?.goal,
      ...Object.values(config.sessions?.goals ?? {}),
    ])
      if (value?.cwd !== undefined) value.cwd = resolveConfigPath(value.cwd, base);
    for (const profile of config.profiles) {
      if (profile.kind === 'codex') {
        profile.cwd = resolveConfigPath(profile.cwd, base);
        if (profile.codexHome !== undefined)
          profile.codexHome = resolveConfigPath(profile.codexHome, base);
        if (profile.codexHistoryHome !== undefined)
          profile.codexHistoryHome = resolveConfigPath(profile.codexHistoryHome, base);
        if (profile.command !== undefined) profile.command = resolveCommand(profile.command, base);
      } else if (profile.kind === 'dsh') {
        profile.cwd = resolveConfigPath(profile.cwd, base);
        if (profile.command !== undefined) profile.command = resolveCommand(profile.command, base);
      } else if (profile.kind === 'pi') {
        profile.cwd = resolveConfigPath(profile.cwd, base);
      } else if (profile.kind === 'antigravity') {
        profile.cwd = resolveConfigPath(profile.cwd, base);
        if (profile.command !== undefined) profile.command = resolveCommand(profile.command, base);
      } else if (profile.kind === 'claude-code') {
        profile.cwd = resolveConfigPath(profile.cwd, base);
        if (profile.command !== undefined) profile.command = resolveCommand(profile.command, base);
      } else if (profile.kind === 'opencode') {
        profile.directory = resolveConfigPath(profile.directory, base);
        if (profile.passwordFile)
          profile.passwordFile = resolveConfigPath(profile.passwordFile, base);
      } else if (profile.kind === 'openclaw') {
        profile.tokenFile = resolveConfigPath(profile.tokenFile, base);
        if (profile.deviceIdentityFile !== undefined)
          profile.deviceIdentityFile = resolveConfigPath(profile.deviceIdentityFile, base);
      }
    }
  } catch (error) {
    throw new Error('invalid_runtime_configuration', {
      ...(error instanceof z.ZodError
        ? { cause: error }
        : error instanceof SyntaxError
          ? { cause: new SyntaxError() }
          : {}),
    });
  }
  const customModels = Object.values(integration?.models?.providers ?? {}).flatMap((model) => {
    const protocol = ['responses', 'openai-responses'].includes(model.protocol)
      ? ('responses' as const)
      : ['chat-completions', 'openai-compatible', 'openai-completions'].includes(model.protocol)
        ? ('chat-completions' as const)
        : undefined;
    if (!protocol) throw new Error('unsupported_native_model_protocol: ' + model.id);
    const parameters = model.parameters;
    if (
      Object.keys(parameters).some((key) => key !== 'name') ||
      (parameters.name !== undefined && typeof parameters.name !== 'string')
    )
      throw new Error('invalid_native_model_parameters: ' + model.id);
    return [
      {
        provider: 'hh-' + model.id,
        id: model.model,
        protocol,
        baseUrl: model.baseUrl,
        ...(model.apiKey ? { apiKey: model.apiKey } : {}),
        ...(typeof parameters.name === 'string' ? { name: parameters.name } : {}),
      },
    ];
  });
  const profiles: RuntimeProfileConfiguration[] = [];
  for (const profile of config.profiles) {
    const common = {
      sidechat:
        profile.kind === 'codex' ||
        profile.kind === 'pi' ||
        profile.kind === 'dsh' ||
        profile.kind === 'antigravity' ||
        profile.kind === 'claude-code' ||
        profile.kind === 'opencode' ||
        profile.kind === 'openclaw',
      nativeHistory: profile.kind === 'codex' || profile.kind === 'pi' || profile.kind === 'dsh',
      profileId: profile.profileId,
      kind: profile.kind,
      hostId: 'local',
      ...(integration?.sharedProfiles
        ? {}
        : { principalId: context.principalId, scope: context.scope }),
      ...(profile.scope ? { scope: profile.scope } : {}),
    };
    if (profile.kind === 'codex')
      profiles.push({
        ...common,
        requireConnection: profile.requireConnection === true,
        driver: {
          kind: 'codex',
          ...(profile.codexHistoryHome ? { historyHome: profile.codexHistoryHome } : {}),
          options: {
            cwd: profile.cwd,
            customModels: customModels.filter((m) => m.protocol === 'responses'),
            // The PA owns Agent instructions; do not pick up AGENTS.md from the Runtime cwd.
            config: { project_doc_max_bytes: 0 },
            ...(profile.codexHome && profile.reuseLocalCodexLogin
              ? {
                  readChatgptLogin: () =>
                    prepareLocalCodexLogin(profile.codexHome!, profile.localCodexAccountKey),
                }
              : {}),
            ...(profile.model ? { model: profile.model } : {}),
            ...(profile.command ? { command: profile.command } : {}),
            ...(profile.commandArgs ? { commandArgs: profile.commandArgs } : {}),
            // Product sessions own a writable workspace for notes and artifacts.
            // Explicit read-only profiles still take precedence.
            sandbox: profile.sandbox ?? 'workspace-write',
            networkAccess: profile.networkAccess ?? true,
            ...(profile.approvalPolicy ? { approvalPolicy: profile.approvalPolicy } : {}),
            env: {
              ...process.env,
              ...(profile.codexHome ? { CODEX_HOME: profile.codexHome } : {}),
              ...(profile.profileId === 'codex' && integration?.localCodexTools
                ? {
                    PATH: [integration.localCodexTools.bin, process.env.PATH]
                      .filter(Boolean)
                      .join(delimiter),
                  }
                : {}),
            },
          },
        },
      });
    else if (profile.kind === 'dsh')
      profiles.push({
        ...common,
        driver: {
          kind: profile.kind,
          options: {
            cwd: profile.cwd,
            ...(profile.command ? { command: profile.command } : {}),
            ...(profile.commandArgs ? { commandArgs: profile.commandArgs } : {}),
          },
        },
      });
    else if (profile.kind === 'pi')
      profiles.push({
        ...common,
        driver: {
          kind: 'pi',
          options: { cwd: profile.cwd, customModels },
          historyDirectory: join(storage.databasePath, '..', '..', 'native', 'pi'),
        },
      });
    else if (profile.kind === 'antigravity')
      profiles.push({
        ...common,
        driver: {
          kind: 'antigravity',
          options: {
            cwd: profile.cwd,
            ...(profile.model ? { model: profile.model } : {}),
            ...(profile.command ? { command: profile.command } : {}),
            ...(profile.commandArgs ? { commandArgs: profile.commandArgs } : {}),
          },
        },
      });
    else if (profile.kind === 'claude-code')
      profiles.push({
        ...common,
        driver: {
          kind: 'claude-code',
          options: {
            cwd: profile.cwd,
            ...(profile.model ? { model: profile.model } : {}),
            ...(profile.command ? { command: profile.command } : {}),
            ...(profile.commandArgs ? { commandArgs: profile.commandArgs } : {}),
          },
        },
      });
    else if (profile.kind === 'opencode') {
      const password = profile.passwordFile
        ? (await readTextFile(profile.passwordFile)).trim()
        : undefined;
      profiles.push({
        ...common,
        driver: {
          kind: 'opencode',
          options: {
            baseUrl: profile.baseUrl,
            directory: profile.directory,
            customModels,
            ...(password
              ? {
                  headers: {
                    authorization:
                      'Basic ' +
                      Buffer.from((profile.username ?? 'opencode') + ':' + password).toString(
                        'base64',
                      ),
                  },
                }
              : {}),
          },
        },
      });
    } else if (profile.kind === 'openclaw') {
      const identityPath =
        profile.deviceIdentityFile ??
        join(storage.databasePath, '..', '..', 'runtime-device-' + profile.profileId + '.json');
      let identity: { deviceId: string; publicKeyPem: string; privateKeyPem: string };
      try {
        identity = JSON.parse(await readTextFile(identityPath));
      } catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 'ENOENT')
          throw new Error('invalid_runtime_device_identity');
        const keys = generateKeyPairSync('ed25519');
        identity = {
          deviceId: createHash('sha256')
            .update(keys.publicKey.export({ type: 'spki', format: 'der' }).subarray(-32))
            .digest('hex'),
          publicKeyPem: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
          privateKeyPem: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        };
        await writePrivateTextFile(identityPath, JSON.stringify(identity));
      }
      profiles.push({
        ...common,
        driver: {
          kind: 'openclaw',
          options: {
            url: profile.url,
            customModels,
            // Legacy single-Agent assembly can use native main; shared profiles must bind explicitly.
            ...(profile.nativeAgentId
              ? { agentId: profile.nativeAgentId }
              : integration?.sharedProfiles
                ? {}
                : { agentId: 'main' }),
            token: (await readTextFile(profile.tokenFile)).trim(),
            deviceIdentity: identity,
          },
        },
      });
    }
  }
  integration?.registry?.register({
    manifest: {
      id: 'hh-goals',
      name: '目标与任务管理',
      description: '让 PA 创建和管理目标、待办与进展，推进目标执行并向主聊汇报结果。',
      localization: {
        defaultLocale: 'zh-CN',
        translations: {
          en: {
            name: 'Goal and task management',
            description:
              'Let the assistant manage goals, tasks, and progress and report results in Main Chat.',
          },
        },
      },
      kind: 'runtime',
      version: '3',
      contractVersion: 1,
      implementation: 'experimental',
    },
  });
  // Each Goal's directory under dataRoot is also its native Runtime cwd.
  const goalsRoot = join(storage.databasePath, '..', '..', 'goals');
  const goalTasks = integration?.goalTasks ?? createGoalTaskService(storage);
  const goalWorkspace = createGoalWorkspace(storage, {
    root: goalsRoot,
    onError: (error, goalId) => console.warn(`goal workspace ${goalId}:`, error),
  });
  const onGoalCreated: NonNullable<GoalToolServiceOptions['onGoalCreated']> = async (
    request,
    goalId,
  ) => {
    const goal = await storage.goals.get(request.scope, goalId);
    if (goal && goal.ownerPrincipalId === request.principalId) {
      try {
        await bundle.conversations.goal(request, { goalId: goal.goalId, title: goal.title });
      } catch (error) {
        console.warn(
          `goal conversation ${goalId}:`,
          error instanceof Error ? error.name : 'Unknown',
        );
      }
    }
    return integration?.onGoalCreated?.(request, goalId);
  };
  const boundTools = bindGoalTools(
    withGoalWorkspace(
      createGoalToolService(
        storage,
        {
          enabled: () => integration?.registry?.policy('hh-goals')?.enabled !== false,
          onGoalCreated,
          ...(integration?.onGoalChanged ? { onGoalChanged: integration.onGoalChanged } : {}),
          ...(integration?.onTaskChanged ? { onTaskChanged: integration.onTaskChanged } : {}),
          ...(integration?.memoryEvidence
            ? { issuedEvidence: integration.memoryEvidence.has }
            : {}),
          // A Goal Session's Tasks belong to its Goal; any other conversation owns its own Tasks.
          async taskOwner(request, origin) {
            const conversation = await bundle.conversations.get(request, origin.conversationId);
            return conversation.purpose === 'goal'
              ? { goalId: conversation.goalId! }
              : { conversationId: conversation.conversationId };
          },
          resolveProgressMedia: (request, origin, callId, mediaInput) =>
            resolveProgressMediaForOrigin(request, origin, callId, mediaInput, {
              conversations: bundle.conversations,
            }),
          advance: (request, input, call) =>
            advanceGoal({ storage, conversations: bundle.conversations }, request, {
              ...input,
              origin: call.origin,
              operationId: createHash('sha256')
                .update(JSON.stringify([call.origin.runId, call.callId, 'goals_advance']))
                .digest('hex'),
            }),
          notify: (request, input, call) =>
            notifyGoal({ storage, conversations: bundle.conversations }, request, {
              ...input,
              origin: call.origin,
              operationId: createHash('sha256')
                .update(JSON.stringify([call.origin.runId, call.callId, 'goals_notify']))
                .digest('hex'),
            }),
        },
        goalTasks,
      ),
      goalWorkspace,
    ),
    async (request) => (await bundle.conversations.main(request)).conversationId,
  );
  let outputs: ReturnType<typeof createUnifiedOutput>;
  const { sidechatTitleSettings, outputReviewModels } = modelSettingsRoutes(
    storage,
    integration?.modelSettings,
    (context) => outputs.reviewModels(context),
  );
  const conversationTools = createOutputToolService({
    channels: (context) => outputs.channels(context),
    request: (...args) => outputs.request(...args),
    get: (...args) => outputs.get(...args),
  });
  const updates = createGoalUpdateService({
    storage,
    conversations: {
      previewArtifact: (...args) => bundle.conversations.previewArtifact(...args),
      get: (request, conversationId) => bundle.conversations.get(request, conversationId),
      getArtifactSource: (request, conversationId, artifactId) =>
        bundle.conversations.getArtifactSource(request, conversationId, artifactId),
    },
    async resolveTrustedSourceRoot(request, entry) {
      if (entry.meta?.sourceConversationId && entry.meta?.sourceArtifactRoot) {
        try {
          await bundle.conversations.get(request, entry.meta.sourceConversationId);
          return entry.meta.sourceArtifactRoot;
        } catch {
          return null;
        }
      }
      if (entry.progress.runId) {
        const detail = await storage.readRecordValue(
          request,
          'conversation-run-details',
          entry.progress.runId,
        );
        if (detail && typeof detail === 'object' && !Array.isArray(detail)) {
          const run = (detail as Record<string, unknown>)['run'];
          if (run && typeof run === 'object' && !Array.isArray(run)) {
            const convId = (run as Record<string, unknown>)['conversationId'];
            const root =
              (run as Record<string, unknown>)['artifactRoot'] ??
              (detail as Record<string, unknown>)['artifactRoot'];
            if (typeof convId === 'string' && typeof root === 'string' && root) {
              try {
                await bundle.conversations.get(request, convId);
                return root;
              } catch {
                return null;
              }
            }
          }
        }
      }
      return null;
    },
  });
  const followups = integration?.createFollowups?.({
    goalTasks,
    storage,
    conversations: () => bundle.conversations,
    ...(integration.onGoalCreated ? { onGoalCreated } : {}),
    ...(integration.onGoalChanged ? { onGoalChanged: integration.onGoalChanged } : {}),
  });
  const combined = combineToolServices(() => [
    boundTools,
    conversationTools,
    createConversationHistoryToolService({
      history: (request, query, startedAt) => {
        const source = integration?.storage ?? storage;
        if (!source.readHistory)
          throw new ApplicationError('unavailable', 'History search is unavailable.');
        return source.readHistory(request, query, startedAt);
      },
    }),
    ...(followups ? [followups.tools] : []),
    ...(conversationIntegration ? [conversationIntegration.tools] : []),
    ...(integration?.tools?.() ?? []),
  ]);
  const tools: ToolService = {
    list: (...args) => combined.list(...args),
    async invoke(request, invocation) {
      const origin = await runtimes.resolveToolOrigin(request, invocation.runId);
      return invokeTool(request, invocation, origin);
    },
  };
  async function invokeTool(
    request: RequestContext,
    invocation: ToolInvocation,
    origin: ToolOrigin | null,
  ) {
    // Reconstruct the invocation with the origin resolved by the host.
    if (origin?.freshBackground && !allowsFreshBackgroundTool(invocation.name))
      return {
        callId: invocation.callId,
        isError: true,
        output: { error: 'tool_not_available_in_fresh_session' },
      };
    return withModelUsageSource(request, modelUsageSourceForTrigger(origin?.trigger), () =>
      combined.invoke(request, {
        name: invocation.name,
        callId: invocation.callId,
        input: invocation.input,
        runId: origin?.runId ?? invocation.runId,
        ...(origin ? { origin } : {}),
        // Only in-process trusted routes set this; the HTTP tool endpoint never forwards it.
        ...(invocation.userTaskAction ? { userTaskAction: true as const } : {}),
        ...(invocation.taskOwner ? { taskOwner: invocation.taskOwner } : {}),
      }),
    );
  }
  const sourcePrompt = integration?.tools
    ? await createPromptService().render({ id: 'runtime.sources', version: '1.2.2', variables: {} })
    : undefined;
  const prompts = createPromptService();
  async function conversationRules(requestOutputAvailable: boolean) {
    const render = (id: string, version: string) =>
      prompts
        .render({ id, version, variables: {}, requestOutputAvailable })
        .then((value) => value.text);
    const [system, main, goal, goals, artifacts] = await Promise.all([
      render('conversation.system', '1.27.0'),
      render('conversation.main-rules', '1.23.0'),
      render('conversation.goal-rules', '1.22.0'),
      integration?.registry?.policy('hh-goals')?.enabled === false
        ? ''
        : render('runtime.goals', '1.22.4'),
      requestOutputAvailable ? render('runtime.artifacts', '1.2.4') : '',
    ]);
    return {
      system,
      main,
      goal,
      shared: [system, artifacts, goals, sourcePrompt?.text].filter(Boolean).join('\n'),
    };
  }
  const [withOutput, withoutOutput] = await Promise.all([
    conversationRules(true),
    conversationRules(false),
  ]);
  let subagentResults: ReturnType<typeof createSubagentResults>;
  const log = createLogger('runtime-host');
  const runtimes = createRuntimeHost({
    ...(integration?.harnessInstallations
      ? { harnessInstallations: integration.harnessInstallations }
      : {}),
    bindRuntime: createHarnessRuntime,
    completeInference: runHarnessInference,
    get sidechatToolNames() {
      return [
        'manage_config_variable',
        'runtime_environment_info',
        'memory_get',
        'memory_search_local',
        'memory_modify',
        ...(integration?.sidechatBrowserTool ? [integration.sidechatBrowserTool] : []),
        ...(conversationIntegration?.sidechatToolNames ?? []),
      ];
    },
    ...(integration?.defaultInference ? { defaultInference: integration.defaultInference } : {}),
    onModelDiscovery: (profileId, timing) =>
      log.info('runtime.models.discovery', { profileId, ...timing }),
    storage,
    onSubagentActivity: (context, activity) => subagentResults.observe(context, activity),
    onSubagentError: () =>
      console.warn('Native subagent result processing failed; pending receipts will be retried'),
    computerUseAccess: createComputerUseAccess(storage),
    ...(integration?.modelSettings ? { modelRegistry: integration.modelSettings.registry } : {}),
    profiles,
    tools,
    invokeBoundTool: invokeTool,
    ...(integration?.shellEnvironment ? { shellEnvironment: integration.shellEnvironment } : {}),
    ...(integration?.registry ? { registry: integration.registry } : {}),
    systemPrompt: withOutput.shared,
    managedSystemPrompt: '',
    onHook: async (context, event) => {
      const id = randomUUID();
      await storage.transaction(context, (t) =>
        t.put('runtime-hooks', {
          id,
          expectedRevision: null,
          value: { principalId: context.principalId, event, recordedAt: new Date().toISOString() },
        }),
      );
    },
  });
  const compiler =
    integration?.context ??
    withGoalContext(storage, {
      compile: compileConversationContext,
      supportsIncrementalHistory: true,
    });
  const bundle = createRuntimeConversationService({
    ...(integration?.canStartBackground
      ? { canStartBackground: integration.canStartBackground }
      : {}),
    ...(integration?.messageExtension ? { messageExtension: integration.messageExtension } : {}),
    async deliverReplyFallback(context, text, origin) {
      await outputs.request(
        context,
        { content: { type: 'text', text } },
        { origin, callId: 'host-reply-fallback' },
      );
    },
    ...(integration?.createConversationIntegration
      ? { snapshotData: (...args) => conversationIntegration!.snapshotData(...args) }
      : {}),
    ...(integration?.modelUsage ? { modelUsage: integration.modelUsage } : {}),
    sidechatTitleModel: async (context) => (await sidechatTitleSettings(context)).model,
    previewArtifactFile: previewRuntimeFile,
    storage: integration?.storage ?? storage,
    runtimes,
    ...(integration?.onRunEvent ? { onRunEvent: integration.onRunEvent } : {}),
    ...(integration?.onQuery ? { onQuery: integration.onQuery } : {}),
    ...(integration?.onRuntimeSelection
      ? { onRuntimeSelection: integration.onRuntimeSelection }
      : {}),
    ...(integration?.onRuntimeError ? { onRuntimeError: integration.onRuntimeError } : {}),
    ...(integration?.modelSettings ? { modelSelection: integration.modelSettings.selection } : {}),
    ...(profiles[0] ? { runtimeProfileId: profiles[0].profileId } : {}),
    async defaultModel(request, profileId) {
      const available = (await runtimes.models!(request, profileId)).filter(
        (model) => model.available !== false,
      );
      const accountModel = await integration?.defaultAccountModel?.(
        request,
        available,
        runtimes.list(request).find((profile) => profile.profileId === profileId)!.kind,
      );
      const model =
        available.find(
          (model) =>
            accountModel &&
            model.id === accountModel.id &&
            model.accountProviderId === accountModel.accountProviderId,
        ) ??
        available.find((model) => model.isDefault) ??
        available[0];
      if (!model) return undefined;
      return {
        id: model.id,
        ...(model.provider ? { provider: model.provider } : {}),
        ...(model.configurationId ? { configurationId: model.configurationId } : {}),
        ...(model.accountProviderId ? { accountProviderId: model.accountProviderId } : {}),
      };
    },
    async goalState(request, goalId) {
      const goal = await storage.goals.get(request.scope, goalId);
      if (!goal || goal.ownerPrincipalId !== request.principalId)
        throw new ApplicationError('not_found', 'Goal not found');
      return goal.state;
    },
    async prepareSessionInstructions(request, input, pack, delivery) {
      const runtime = (pack.runtime ??= {});
      const canReply = delivery === 'request_output';
      const rules = canReply ? withOutput : withoutOutput;
      const shared =
        integration?.registry?.policy('hh-tools')?.enabled === false ? rules.system : rules.shared;
      const role = input.conversation.purpose === 'goal' ? rules.goal : rules.main;
      const text = [
        role,
        runtime.systemPrompt,
        canReply
          ? ''
          : delivery === 'native_final'
            ? 'For direct user requests, put the complete answer in your final response. Background results stay internal.'
            : 'This session has no user-facing output tool. Its final text is internal unless the host explicitly requests a recovery reply.',
      ]
        .filter(Boolean)
        .join('\n\n');
      const sessionInstructions = integration?.transformPrompt
        ? (
            await integration.transformPrompt(request, {
              id: 'runtime.system',
              version: '1.0.0',
              text,
              owner: pack.owner,
            })
          ).text
        : text;
      runtime.systemPrompt = [shared, sessionInstructions].filter(Boolean).join('\n\n');
      if (
        followups &&
        !input.background &&
        input.conversation.purpose === 'main' &&
        !input.trigger.steering
      ) {
        const drafts = await followups.promptDrafts(
          request,
          input.conversation.conversationId,
          canReply,
        );
        if (drafts.length) pack.followupDrafts = drafts;
      }
    },
    context: {
      supportsIncrementalHistory: compiler.supportsIncrementalHistory === true,
      prepareRecentMainMessages: compiler.prepareRecentMainMessages === true,
      compile: withEnabledSkillSnapshot(async (request, input) => {
        const profileId = input.conversation.runtimeProfileId ?? profiles[0]?.profileId;
        const profile = profiles.find((p) => p.profileId === profileId);
        const additionalSkillWorkspace =
          profile?.kind === 'codex' && profile.profileId === 'codex'
            ? integration?.localCodexTools?.skillWorkspace
            : undefined;
        const { additionalSkillWorkspace: _untrustedSource, ...baseInput } = input;
        const pack = await compiler.compile(request, {
          ...baseInput,
          ...(additionalSkillWorkspace ? { additionalSkillWorkspace } : {}),
        });
        const defaults =
          input.conversation.purpose === 'goal' ? config.sessions?.goal : config.sessions?.main;
        const specific = input.conversation.goalId
          ? config.sessions?.goals?.[input.conversation.goalId]
          : undefined;
        const settings = (defaults || specific ? { ...defaults, ...specific } : undefined) as
          | RuntimeSessionConfiguration
          | undefined;
        const runtime = { ...settings, ...pack.runtime };
        const excludedTools = profileId
          ? conversationIntegration?.excludedTools(profile?.kind)
          : undefined;
        if (profileId && excludedTools?.length) {
          const tools =
            runtime.toolNames ??
            (await runtimes.definition(request, profileId)).tools.map((tool) => tool.name);
          runtime.toolNames = tools.filter((name) => !excludedTools.includes(name));
        }
        const goal =
          input.goalContext?.goal ??
          (input.conversation.goalId
            ? await storage.goals.get(request.scope, input.conversation.goalId)
            : undefined);
        const device = await renderDeviceEnvironment(
          integration?.deviceEnvironmentFile,
          input.conversation.purpose === 'goal' && goal?.ownerPrincipalId === request.principalId
            ? goal.homeConversationId
            : undefined,
        );
        const nativeSidechat = input.conversation.purpose === 'history';
        if (nativeSidechat || input.trigger.steering) {
          // Native side chats keep their own system prompt. Send just the applicable language
          // fact, including the English fallback if neither the user nor the device supplies one.
          const savedLanguage =
            !nativeSidechat || input.conversation.sidechatOrigin === 'hh'
              ? readCommunicationLanguage(pack.contextSnapshot?.['USER.md'] ?? '')
              : undefined;
          const languageFact = savedLanguage
            ? 'User’s saved communication language: ' +
              JSON.stringify(savedLanguage).replaceAll('<', '\\u003c')
            : nativeSidechat
              ? 'If the user’s language is unclear, use ' +
                (device.languageField ?? 'English') +
                '.'
              : device.languageField;
          if (languageFact) {
            const reminder = '\n\n<system-reminder>\n' + languageFact + '\n</system-reminder>';
            if (nativeSidechat)
              pack.nativeInstruction = (pack.nativeInstruction ?? input.trigger.text) + reminder;
            else pack.continuation = (pack.continuation ?? input.trigger.text) + reminder;
          }
        }
        runtime.systemPrompt = [runtime.systemPrompt, device.fields].filter(Boolean).join('\n\n');
        if (input.conversation.purpose === 'goal') {
          const guidance = await createPromptService().render({
            id: 'goal.updates',
            version: '1.5.0',
            variables: {},
          });
          runtime.systemPrompt = [runtime.systemPrompt, guidance.text].filter(Boolean).join('\n\n');
        }

        // Each conversation gets its own native directory unless hh.json names one.
        const workspace = pack.agentDefinition?.workspace;
        if (workspace && runtime.cwd === undefined) {
          const cwd = input.conversation.goalId
            ? goalWorkspaceDirectory(goalsRoot, input.conversation.goalId)
            : join(workspace, 'main');
          runtime.cwd = cwd;
          const kind = profile?.kind;
          const native = kind ? legacyNativeSkillDirectory[kind] : undefined;
          await observePreparation('runtime.prepare_workspace', () => prepareAgentWorkspace(cwd));
          // Goals created before workspaces existed get theirs on the next turn; cheap and idempotent.
          if (input.conversation.goalId)
            await goalWorkspace.ensure(request.scope, input.conversation.goalId);
          if (native && workspace) {
            await observePreparation('runtime.clean_legacy_skills', () =>
              cleanLegacySkillCopies(join(cwd, native)),
            );
          }
        }
        const cwd =
          runtime.cwd ??
          (profile?.driver.kind === 'codex' ||
          profile?.driver.kind === 'pi' ||
          profile?.driver.kind === 'antigravity' ||
          profile?.driver.kind === 'claude-code' ||
          profile?.driver.kind === 'dsh'
            ? profile.driver.options.cwd
            : profile?.driver.kind === 'opencode'
              ? profile.driver.options.directory
              : undefined);
        if (cwd) {
          const cwdPrompt = await createPromptService().render({
            id: 'runtime.cwd',
            version: '1.1.0',
            variables: { cwd },
          });
          runtime.systemPrompt = [runtime.systemPrompt, cwdPrompt.text]
            .filter(Boolean)
            .join('\n\n');
        }
        const delegation = await createPromptService().render({
          id: 'runtime.delegation-support',
          version: '1.1.0',
          variables: {
            support:
              profile?.kind === 'codex'
                ? 'Codex persists subtask completion results, delivers them back to the owning conversation and wakes that conversation'
                : 'this runtime does not deliver native subtask results asynchronously, so do not end the parent turn expecting results to arrive automatically',
          },
        });
        runtime.systemPrompt = [runtime.systemPrompt, delegation.text].filter(Boolean).join('\n');
        const { additionalSkillWorkspace: _compilerSource, ...compiledPack } = pack;
        return {
          ...compiledPack,
          ...(additionalSkillWorkspace ? { additionalSkillWorkspace } : {}),
          ...(cwd ? { artifactRoot: cwd } : {}),
          ...(Object.keys(runtime).length ? { runtime: structuredClone(runtime) } : {}),
        };
      }),
    },
    ...(integration?.authorizeDispatch ? { authorizeDispatch: integration.authorizeDispatch } : {}),
  });
  outputs = createUnifiedOutput({
    ...(integration?.onOutputGate && { onOutputGate: integration.onOutputGate }),
    ...(integration?.reviewModelPriority
      ? { reviewModelPriority: integration.reviewModelPriority }
      : {}),
    ...(integration?.readOutputReplies && { readOutputReplies: integration.readOutputReplies }),
    ...(integration?.outputChannels ? { channels: integration.outputChannels } : {}),
    storage,
    conversations: bundle.conversations,
    runtimes,
    scheduler: () => integration?.scheduler?.(),
    ...(integration?.modelSettings ? { models: integration.modelSettings } : {}),
  });
  const conversationIntegration = integration?.createConversationIntegration?.({
    storage,
    conversations: bundle.conversations,
  });
  subagentResults = createSubagentResults({
    storage,
    runtimes,
    conversations: bundle.conversations,
    ...(integration?.modelUsage ? { modelUsage: integration.modelUsage } : {}),
    directory: join(storage.databasePath, '..', '..', 'subagent-results'),
    onError: () =>
      console.warn('Native subagent result recovery failed; pending receipts retained'),
  });
  const modelUpgrade = integration?.conversationModelUpgrade;
  const modelUpgrades = new Map<string, Promise<void>>();
  const waitingForDesktopDefault = Symbol();
  function upgradeConversationModels(context: RequestContext) {
    if (!modelUpgrade) return;
    const scope = dataScopeKey(context.scope);
    const pending = modelUpgrades.get(scope);
    if (pending) return pending;
    const upgrade = bundle.conversations
      .upgradeModels(context, modelUpgrade, async (profileId) => {
        const profile = runtimes.list(context).find((item) => item.profileId === profileId);
        if (!profile) return;
        return modelUpgrade.select(profile.kind, async () => {
          if (runtimes.isProfileStarting?.(profileId)) throw waitingForDesktopDefault;
          const status = runtimes.desktopDefaultStatus?.(context, profileId);
          if (status && status.availability !== 'ready') throw waitingForDesktopDefault;
          return runtimes.models!(context, profileId);
        });
      })
      .catch((error: unknown) => {
        if (error === waitingForDesktopDefault) {
          // The account can resume while this optional migration waits for the
          // desktop connection or background-starting local harness. Leave it eligible for a later read.
          modelUpgrades.delete(scope);
          return;
        }
        log.warn('conversation_model_upgrade_failed', {
          errorType: error instanceof Error ? error.name : 'Unknown',
          ...(error instanceof ApplicationError ? { code: error.code } : {}),
        });
      });
    modelUpgrades.set(scope, upgrade);
    return upgrade;
  }
  function previewRuntimeFile(
    root: string,
    filename: string,
    session?: { kind: string; profileId?: string | undefined; nativeSessionId: string },
  ) {
    const profile =
      session?.kind === 'codex'
        ? config.profiles.find((item) => item.profileId === session.profileId)
        : undefined;
    return previewArtifactFile(
      root,
      filename,
      profile?.kind === 'codex' && session
        ? {
            codexHome: profile.codexHome ?? process.env.CODEX_HOME ?? join(homedir(), '.codex'),
            ...(profile.codexHistoryHome ? { historyHome: profile.codexHistoryHome } : {}),
            threadId: session.nativeSessionId,
          }
        : undefined,
    );
  }
  const conversations = bundle.chat;
  return {
    previewRuntimeFile,
    desktopGoals: createDesktopGoals(
      storage,
      bundle.conversations,
      goalWorkspace,
      { ...integration, onGoalCreated },
      goalTasks,
    ),
    goalWorkspace,
    outputs,
    sidechatTitleSettings,
    outputReviewModels,
    runtimes,
    conversations,
    queue: {
      ...bundle.conversations,
      async resume(context: RequestContext) {
        await migrateProfile?.(context, bundle.conversations, runtimes.list(context));
        await upgradeConversationModels(context);
        await bundle.conversations.resume(context);
        await outputs.resume(context);
        const recoveringSubagents = subagentResults.resume(context);
        if (integration?.backgroundSubagentRecovery)
          void recoveringSubagents.catch(() => {
            log.warn('runtime.subagent_result_recovery_failed');
          });
        else await recoveringSubagents;
        await conversationIntegration?.resume(context);
      },
    },
    execution: bundle.execution,
    tryPauseForRestart: () =>
      bundle.tryPauseForRestart(
        () =>
          outputs.isIdle() &&
          subagentResults.isIdle() &&
          (conversationIntegration?.isIdle() ?? true),
      ),
    tools,
    followups,
    updates,
    async close() {
      await outputs.close();
      await conversationIntegration?.close();
      await subagentResults.close();
      await conversations.close();
      await runtimes.close();
      await goalWorkspace.drain();
    },
  };
}
