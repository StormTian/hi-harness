import { createLogger } from '@hi-harness/observability';
import { randomBytes } from 'node:crypto';
import { join, dirname, resolve } from 'node:path';
import { z } from 'zod';
import { readTextFile, writePrivateTextFile } from '@hi-harness/fs';
import {
  DecisionInputSchema,
  type DecisionSnapshot,
  type RequestContext,
} from '@hi-harness/contracts';
import type { ChannelDeployment, ChannelPluginFactory } from '@hi-harness/plugin-sdk';
import type { GatewayOptions } from '@hi-harness/gateway';
import { installedPlugins } from '../../installed-plugins.js';
import { startIngestionService } from './ingestion.js';
import { createConfiguredDecisionProvider, loadDecisionProvider } from '../decisions/decision.js';
import type { DecisionConfiguration, RuntimeServiceHandle } from '../../api.js';
import type { DecisionProvider } from '@hi-harness/contracts';
import type { EventDeliveryReceiver } from '@hi-harness/events';
import { resolveConfigPath, resolveIngestionDataRoot } from '../../config-paths.js';
import { writeRuntimeState } from '../runtime-state.js';

const filePath = z
  .string()
  .min(1)
  .refine((value) => Boolean(value.trim()) && !/[\u0000-\u001f\u007f]/.test(value));
const configSchema = z
  .object({
    dataDirectory: filePath.optional(),
    captureOnly: z.boolean().optional(),
    decisionConfig: filePath.optional(),
    decisionSnapshot: filePath.optional(),
  })
  .catchall(z.unknown());

export async function startConfiguredIngestionService(
  configPath: string,
  gateway: GatewayOptions,
  overrides: {
    receiver?: EventDeliveryReceiver;
    channelPlugins?: readonly ChannelPluginFactory[];
    installedPlugins?: import('@hi-harness/plugin-sdk').InstalledPlugins;
    pluginConfiguration?: Readonly<
      Record<string, import('@hi-harness/plugin-sdk').PluginStaticConfiguration>
    >;
    decisionProvider?: DecisionProvider;
    decision?: DecisionConfiguration;
    /** Canonical integrated service root; any legacy dataDirectory must agree. */
    dataRoot?: string;
    /** Used only when neither the host nor the legacy file selected a root. */
    defaultDataRoot?: string;
    runtimeConfigPath?: string;
    shellEnvironment?: import('../../api.js').RuntimeServiceDependencies['shellEnvironment'];
    ignoreUnknownChannels?: boolean;
    context?: RequestContext;
    start?: (
      options: import('../../api.js').IngestionServiceOptions,
    ) => Promise<import('../../api.js').RuntimeServiceHandle>;
  } = {},
) {
  const text = await readTextFile(configPath);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`invalid_ingestion_configuration: ${configPath}: invalid JSON`);
  }
  const parsed = configSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.flatMap((issue) =>
      issue.code === 'unrecognized_keys'
        ? issue.keys.map((key) => `${[...issue.path, key].join('.')}: unrecognized field`)
        : [`${issue.path.join('.') || '<root>'}: ${issue.code}`],
    );
    throw new Error(`invalid_ingestion_configuration: ${configPath}: ${issues.join('; ')}`);
  }
  const config = parsed.data;
  const installed = overrides.installedPlugins ?? (await installedPlugins());
  const base = dirname(resolve(configPath));
  const dataDirectory = resolveIngestionDataRoot(
    config.dataDirectory,
    base,
    overrides.dataRoot,
    overrides.defaultDataRoot,
  );
  if (config.decisionConfig) config.decisionConfig = resolveConfigPath(config.decisionConfig, base);
  if (config.decisionSnapshot)
    config.decisionSnapshot = resolveConfigPath(config.decisionSnapshot, base);
  let snapshot: DecisionSnapshot | undefined;
  let provider: DecisionProvider | undefined;
  const decision = overrides.decision;
  if (decision !== undefined && overrides.decisionProvider)
    throw new Error('provide_decision_configuration_or_provider_not_both');
  const captureOnly = decision === undefined ? config.captureOnly : !decision.enabled;
  if (captureOnly) {
    if (
      decision === undefined &&
      (config.decisionConfig || config.decisionSnapshot || overrides.decisionProvider)
    )
      throw new Error('capture_only_conflicts_with_decision_configuration');
  } else {
    if (!decision?.enabled && !overrides.decisionProvider && !config.decisionConfig)
      throw new Error('decision_provider_configuration_required');
    if (config.decisionSnapshot) {
      let snapshotValue: unknown;
      try {
        snapshotValue = JSON.parse(await readTextFile(config.decisionSnapshot));
      } catch {
        throw new Error('invalid_decision_snapshot');
      }
      if (
        typeof snapshotValue !== 'object' ||
        snapshotValue === null ||
        Array.isArray(snapshotValue)
      )
        throw new Error('invalid_decision_snapshot');
      const parsed = DecisionInputSchema.safeParse({
        ...snapshotValue,
        batch_id: 'configuration-check',
        events: [],
      });
      if (!parsed.success) throw new Error('invalid_decision_snapshot');
      const { batch_id: _batch, events: _events, ...value } = parsed.data;
      snapshot = value;
    }
    if (decision?.enabled) {
      const { enabled: _enabled, ...settings } = decision;
      provider = await createConfiguredDecisionProvider(
        settings,
        overrides.pluginConfiguration,
        installed,
      );
    } else {
      provider =
        overrides.decisionProvider ??
        (await loadDecisionProvider(
          config.decisionConfig!,
          overrides.pluginConfiguration,
          installed,
        ));
    }
  }
  const context: RequestContext = overrides.context ?? {
    scope: { tenantId: 'default', accountId: 'local-user', agentId: 'default' },
    principalId: 'local-user',
    requestId: 'service',
    traceId: 'service',
  };
  const factories = new Map(
    (overrides.channelPlugins ?? installed.channels()).map((plugin) => [plugin.id, plugin]),
  );
  const {
    dataDirectory: _directory,
    captureOnly: _capture,
    decisionConfig: _decision,
    decisionSnapshot: _snapshot,
    ...channelConfig
  } = config;
  const unknown = Object.keys(channelConfig).filter((id) => !factories.has(id));
  if (unknown.length && !overrides.ignoreUnknownChannels)
    throw new Error(
      `invalid_ingestion_configuration: ${configPath}: unregistered channel: ${unknown.join(', ')}; installed channels: ${[...factories.keys()].join(', ') || '(none)'}`,
    );
  const configuredChannels = Object.entries(channelConfig).filter(([id]) => factories.has(id));
  for (const plugin of factories.values())
    if (plugin.configurationOptional && !Object.hasOwn(channelConfig, plugin.id))
      configuredChannels.push([plugin.id, {}]);
  const deployments: ChannelDeployment[] = [];
  let started: import('../../api.js').RuntimeServiceHandle | undefined;
  try {
    for (const [id, value] of configuredChannels) {
      if (overrides.pluginConfiguration?.[factories.get(id)!.pluginId ?? id]?.enabled === false)
        continue;
      try {
        const deployment = await factories
          .get(id)!
          .configure(value, { baseDirectory: base, dataDirectory, request: context });
        const registration = deployment.registration;
        if (
          !Object.hasOwn(channelConfig, id) &&
          registration &&
          deployments.some(
            (entry) => entry.registration?.connectionId === registration.connectionId,
          )
        ) {
          await deployment.close();
          createLogger('ingestion').warn('channel.installation.connection_id_in_use', {
            pluginId: id,
            connectionId: registration.connectionId,
          });
          continue;
        }
        deployments.push(deployment);
      } catch (error) {
        if (!Object.hasOwn(channelConfig, id)) {
          createLogger('ingestion').warn('channel.installation.unavailable', { pluginId: id });
          continue;
        }
        if (error instanceof z.ZodError) {
          const fields = error.issues
            .flatMap((issue) =>
              issue.code === 'unrecognized_keys'
                ? issue.keys.map(
                    (key) => `${[id, ...issue.path, key].join('.')}: unrecognized field`,
                  )
                : [`${[id, ...issue.path].join('.')}: ${issue.code}`],
            )
            .join('; ');
          throw new Error(`invalid_ingestion_configuration: ${configPath}: ${fields}`);
        }
        throw error;
      }
    }
    const tokenPath = join(dataDirectory, 'gateway-token');
    let token: string;
    try {
      token = (await readTextFile(tokenPath)).trim();
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT')
        throw new Error('cannot_read_gateway_token');
      token = randomBytes(32).toString('base64url');
      await writePrivateTextFile(tokenPath, token);
    }
    const service: RuntimeServiceHandle = await (overrides.start ?? startIngestionService)({
      ...(overrides.shellEnvironment ? { shellEnvironment: overrides.shellEnvironment } : {}),
      ...(overrides.runtimeConfigPath ? { runtimeConfigPath: overrides.runtimeConfigPath } : {}),
      dataDirectory,
      installedPlugins: installed,
      ...(overrides.pluginConfiguration
        ? { pluginConfiguration: overrides.pluginConfiguration }
        : {}),
      ...(decision ? { decisionDefaults: decision } : {}),
      token,
      context,
      gateway,
      ...(provider ? { provider } : {}),
      ...(snapshot ? { snapshot } : {}),
      deployments,
      channels: deployments.flatMap((item) => (item.registration ? [item.registration] : [])),
      pollConnections: deployments.flatMap((item) =>
        !item.registration || item.pollIntervalMs === undefined
          ? []
          : [{ connectionId: item.registration.connectionId, intervalMs: item.pollIntervalMs }],
      ),
      ...(overrides.receiver ? { receiver: overrides.receiver } : {}),
    });
    started = service;
    await writeRuntimeState(dataDirectory, service.url);
    return {
      url: service.url,
      ...(service.storage ? { storage: service.storage } : {}),
      ...(service.localRuntimes ? { localRuntimes: service.localRuntimes } : {}),
      ...(service.tryPauseForRestart ? { tryPauseForRestart: service.tryPauseForRestart } : {}),
      async stop() {
        try {
          await service.stop();
        } finally {
          await Promise.all(deployments.map((item) => item.close()));
        }
      },
    };
  } catch (error) {
    await started?.stop();
    await Promise.allSettled(deployments.map((item) => item.close()));
    throw error;
  }
}
