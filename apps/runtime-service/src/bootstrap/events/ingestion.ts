import { createDecisionModelSettings } from '../decisions/decision-settings.js';
import { installedPlugins } from '../../installed-plugins.js';
import { createSourceToolService, type ToolService } from '@hi-harness/tools';
import { createDiagnosticService } from '@hi-harness/diagnostics';
import { ApplicationError, dataScopeKey, type RequestContext } from '@hi-harness/contracts';
import { assembleRuntime } from '../runtime.js';
import { modelSettingsRoutes } from '../conversations/inference-model-catalog.js';
import {
  createGoalDefaultSchedules,
  type GoalDefaultSchedules,
} from '../goals/goal-default-schedules.js';
import { writePrivateTextFile } from '@hi-harness/fs';
import { join, resolve } from 'node:path';
import { createRuntimeModelSettings } from '@hi-harness/runtime';
import { createRuntimeSecretStore, createScopedSecretStore } from '@hi-harness/credentials';
import { randomBytes } from 'node:crypto';
import { closeRuntimeStorage, openRuntimeStorage } from '../storage.js';
import { upgradeEventStorage, type EventService } from '@hi-harness/events';
import {
  createScheduledConversationRouting,
  startEventProcessing,
  startLoop,
} from './event-processing.js';
import { createChannelHost } from '@hi-harness/channel-host';
import { startGateway, type GatewayHandle } from '@hi-harness/gateway';
import type { IngestionServiceOptions } from '../../api.js';
import {
  createConversationEventReceiver,
  liveDecisionSnapshot,
  withEventContext,
} from './event-routing.js';
import { withGoalContext } from '../goals/goal-context.js';
import { compileConversationContext } from '@hi-harness/context';

export async function startIngestionService(options: IngestionServiceOptions) {
  const installed = options.installedPlugins ?? (await installedPlugins());
  const runtimeStorage = await openRuntimeStorage({
    dataRoot: options.dataDirectory,
    exclusive: Boolean(options.runtimeConfigPath),
    installedPlugins: installed,
  });
  const storage = runtimeStorage.storage.toStorageHandle({
    databasePath: runtimeStorage.databasePath,
    schemaVersion: runtimeStorage.schemaVersion,
    startup: runtimeStorage.startup,
    close: () => closeRuntimeStorage(runtimeStorage),
  });
  let ingestion: Awaited<ReturnType<typeof assembleIngestion>> | undefined;
  let processing: ReturnType<typeof startEventProcessing> | undefined;
  let sourceTools: ToolService | undefined;
  let cleanupGateway: GatewayHandle | undefined;
  let runtime: Awaited<ReturnType<typeof assembleRuntime>> | undefined;
  let goalDefaultSchedules: GoalDefaultSchedules | undefined;
  const modelSettings = createRuntimeModelSettings({
    storage,
    secrets: createRuntimeSecretStore(resolve(options.dataDirectory, 'auth/runtime-models.json')),
    providers: options.accountModelProviders ?? [],
    async assertUnused(context, id) {
      if (!runtime) return;
      const state = await runtime.queue.snapshot(context);
      if (
        state.conversations.some((c) => c.runtimeModel?.configurationId === id) ||
        state.runtimeRuns?.some(
          (detail) =>
            detail.session.model?.configurationId === id &&
            !['succeeded', 'failed', 'cancelled'].includes(detail.run.status),
        )
      )
        throw new ApplicationError(
          'conflict',
          '请先切换当前 PA 的模型并等待相关任务结束，再删除配置',
        );
    },
  });
  try {
    if (options.runtimeConfigPath)
      runtime = await assembleRuntime(storage, options.context, options.runtimeConfigPath, {
        storage,
        scheduler: () => processing?.scheduler,
        ...(options.shellEnvironment ? { shellEnvironment: options.shellEnvironment } : {}),
        async onGoalCreated(context, goalId) {
          if (!goalDefaultSchedules)
            throw new ApplicationError('unavailable', 'Goal schedule registration unavailable');
          return goalDefaultSchedules.created(context, goalId);
        },
        async onGoalChanged(context, goalId) {
          await goalDefaultSchedules?.changed(context, goalId);
          const goal = await storage.goals.get(context.scope, goalId);
          if (goal)
            await processing?.scheduler.resume(context, {
              type: 'goal_session',
              id: goal.goalSessionId,
            });
        },
        modelSettings,
        tools: () => [
          ...(processing ? [processing.tools] : []),
          ...(sourceTools ? [sourceTools] : []),
        ],
        context: withGoalContext(
          storage,
          withEventContext(() => processing?.events, { compile: compileConversationContext }),
        ),
      });
    const decisionSettings = createDecisionModelSettings({
      storage,
      secrets: createRuntimeSecretStore(
        resolve(options.dataDirectory, 'auth/decision-models.json'),
      ),
      installed: options.installedPlugins ?? (await installedPlugins()),
      ...(options.pluginConfiguration ? { configuration: options.pluginConfiguration } : {}),
      ...(options.decisionDefaults ? { defaults: options.decisionDefaults } : {}),
      ...(options.provider ? { fallback: options.provider } : {}),
    });
    const queue = runtime?.queue;
    const preferences = options.snapshot;
    const snapshot = queue
      ? async (context: import('@hi-harness/contracts').RequestContext) =>
          liveDecisionSnapshot(
            storage,
            queue,
            context,
            typeof preferences === 'function' ? await preferences(context) : preferences,
          )
      : typeof preferences === 'function'
        ? preferences
        : preferences
          ? async () => preferences
          : undefined;
    processing = startEventProcessing(
      storage,
      {
        ...(queue ? createScheduledConversationRouting(storage, queue) : {}),
        ...(options.eventMaxAgeSeconds !== undefined
          ? { maxAgeSeconds: options.eventMaxAgeSeconds }
          : {}),
        ...(snapshot
          ? {
              provider: decisionSettings.resolveProvider,
              decisionEnabled: decisionSettings.enabled,
            }
          : {}),
        ...(snapshot ? { snapshot } : {}),
        ...(options.receiver
          ? { receiver: options.receiver }
          : queue
            ? { receiver: createConversationEventReceiver(storage, queue) }
            : {}),
      },
      async (context, origin) => {
        if (!queue)
          throw new ApplicationError('unavailable', 'Conversation service is unavailable');
        const conversation = await queue.get(context, origin.conversationId);
        return {
          conversationId: conversation.conversationId,
          ...(conversation.goalId ? { goalId: conversation.goalId } : {}),
        };
      },
    );
    if (queue) {
      goalDefaultSchedules = createGoalDefaultSchedules({
        storage,
        scheduler: processing.scheduler,
        conversations: queue,
        goalsRoot: join(storage.databasePath, '..', '..', 'goals'),
      });
      await goalDefaultSchedules.resume(options.context);
    }
    await upgradeEventStorage(storage, options.context);
    ingestion = assembleIngestion(storage, options, processing.events);
    sourceTools = createSourceToolService(processing.events, ingestion.channels);
    await ingestion.resume(options.context);
    await processing.resume(options.context);
    const { events } = processing;
    const { channels } = ingestion;
    const gateway = await startGateway(options.gateway, {
      diagnostics: createDiagnosticService({ storage, channels: ingestion.channels.diagnostics }),
      ...(runtime ?? modelSettingsRoutes(storage, modelSettings)),
      models: modelSettings.api,
      decisions: decisionSettings.api,
      token: options.token,
      context: options.context,
      events,
      scheduler: processing.scheduler,
      channels,
      ...(options.authorization ? { authorization: options.authorization } : {}),
    });
    cleanupGateway = gateway;
    const openClawBridge = runtime ? await runtime.runtimes.nativeBridge(options.context) : null;
    if (runtime)
      await writePrivateTextFile(
        join(options.dataDirectory, 'runtime-goals.json'),
        JSON.stringify({
          url: gateway.url,
          token: options.token,
          definition: await runtime!.runtimes.definition(options.context),
          registeredTools: (
            await runtime!.runtimes.definition(options.context, undefined, 'registered')
          ).tools,
          ...(openClawBridge ? { openClawBridge, openCodeBridge: openClawBridge } : {}),
          bindingsDirectory: join(options.dataDirectory, 'native-goal-bindings'),
        }),
      );
    let stopping: Promise<void> | undefined;
    return {
      url: gateway.url,
      storage,
      stop() {
        stopping ??= (async () => {
          const results = await Promise.allSettled([gateway.close(), ingestion!.close()]);
          await goalDefaultSchedules?.close();
          await processing?.close();
          await runtime?.close();
          await modelSettings.close();
          await storage.close();
          if (results.some((result) => result.status === 'rejected'))
            throw new Error('ingestion_stop_failed');
        })();
        return stopping;
      },
    };
  } catch (error) {
    await Promise.allSettled([cleanupGateway?.close(), ingestion?.close()]);
    await goalDefaultSchedules?.close();
    await processing?.close();
    await runtime?.close();
    await modelSettings.close();
    await storage.close();
    throw error;
  }
}

export function assembleIngestion(
  storage: import('@hi-harness/storage').StorageService,
  options: Pick<
    IngestionServiceOptions,
    'channels' | 'deployments' | 'authorization' | 'pollConnections' | 'dataDirectory'
  >,
  events: EventService,
  registry?: import('@hi-harness/plugin-sdk').PluginRegistry,
  deferRestore = false,
) {
  const secrets = createRuntimeSecretStore(
    resolve(options.dataDirectory, 'auth/channel-ingress.json'),
  );
  const channels = createChannelHost({
    storage,
    async loadIngressKey(context, id) {
      const scoped = createScopedSecretStore(secrets, context, 'channel-ingress', id);
      const saved = await scoped.read('key');
      if (saved) return saved;
      const secret = randomBytes(32).toString('base64url');
      await scoped.write('key', secret);
      return secret;
    },
    channels: options.channels,
    ...(options.deployments ? { deployments: options.deployments } : {}),
    ...(typeof registry !== 'undefined' ? { registry } : {}),
    ingest: events.ingest,
    ingestBatch: events.ingestBatch,
    searchEvents: events.search,
  });

  const polling: { connectionId: string; groupId?: string; intervalMs: number }[] =
    options.channels.flatMap(
      (registration) =>
        registration.pollingGroups?.map((group) => ({
          connectionId: registration.connectionId,
          groupId: group.id,
          intervalMs: group.intervalMs,
        })) ?? [],
    );
  for (const { connectionId, intervalMs } of options.pollConnections ?? []) {
    if (!Number.isSafeInteger(intervalMs) || intervalMs <= 0)
      throw new Error('invalid_channel_poll_interval');
    if (
      options.channels.some(
        (item) =>
          item.connectionId === connectionId &&
          (item.syncGroups !== undefined || item.pollingGroups?.length),
      )
    )
      continue;
    polling.push({ connectionId, intervalMs });
  }
  let closed = false;
  const owners = new Map<string, { ready: Promise<void>; loops: ReturnType<typeof startLoop>[] }>();
  const retryStates = new Map<
    string,
    { attempts: number; timer?: ReturnType<typeof setTimeout> }
  >();
  function clearRetryTimers() {
    for (const state of retryStates.values()) {
      if (state.timer !== undefined) clearTimeout(state.timer);
    }
    retryStates.clear();
  }
  async function runResume(context: RequestContext, fromRetry: boolean) {
    if (closed) return;
    const key = JSON.stringify([dataScopeKey(context.scope), context.principalId]);
    let owner = owners.get(key);
    if (!owner) {
      if (deferRestore && !fromRetry) {
        const retryState = retryStates.get(key);
        if (retryState && (retryState.timer !== undefined || retryState.attempts >= 5)) return;
      }
      const loops: ReturnType<typeof startLoop>[] = [];
      const ready = channels.restore(context).then(() => {
        retryStates.delete(key);
        if (closed) return;
        for (const { connectionId, groupId, intervalMs } of polling) {
          loops.push(
            startLoop(
              async () => {
                const connections = await channels.list(context);
                if (
                  !connections.some(
                    (item) => item.connectionId === connectionId && item.state === 'connected',
                  )
                )
                  return;
                await channels.sync(context, connectionId, groupId);
              },
              intervalMs,
              groupId === undefined ? 'after-completion' : 'from-start',
            ),
          );
        }
      });
      owner = { ready, loops };
      owners.set(key, owner);
      if (deferRestore) {
        void ready.catch(() => {
          if (owners.get(key) === owner) owners.delete(key);
          if (closed) return;
          const prev = retryStates.get(key);
          const attempts = (prev?.attempts ?? 0) + 1;
          if (prev?.timer !== undefined) clearTimeout(prev.timer);
          if (attempts >= 5) {
            retryStates.set(key, { attempts });
            return;
          }
          const delayMs = Math.min(300_000, 30_000 * 2 ** (attempts - 1));
          const state: { attempts: number; timer?: ReturnType<typeof setTimeout> } = { attempts };
          state.timer = setTimeout(() => {
            if (retryStates.get(key) === state) delete state.timer;
            void runResume(context, true);
          }, delayMs);
          state.timer.unref();
          retryStates.set(key, state);
        });
        return;
      }
      try {
        await ready;
      } catch (error) {
        owners.delete(key);
        throw error;
      }
    }
    if (!deferRestore) await owner.ready;
  }
  return {
    channels,
    resume: (context: RequestContext) => runResume(context, false),
    ...(options.authorization ? { authorization: options.authorization } : {}),
    async close() {
      closed = true;
      clearRetryTimers();
      const results = await Promise.allSettled([
        ...[...owners.values()].map(async ({ ready, loops }) => {
          await ready.catch(() => {});
          await Promise.all(loops.map((loop) => loop.stop()));
        }),
        channels.close(),
      ]);
      if (results.some((result) => result.status === 'rejected'))
        throw new Error('ingestion_stop_failed');
    },
  };
}
