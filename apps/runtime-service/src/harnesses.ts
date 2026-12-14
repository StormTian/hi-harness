import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isHhHistory, isRuntimeKind, dataScopeKey } from '@hi-harness/contracts';
import { createHarness, harnessModelProtocols, type Harness } from '@hi-harness/harness-adapter';
import {
  createRuntimeHost as createHost,
  dshReferences,
  type RuntimeProfileConfiguration as HostProfile,
} from '@hi-harness/runtime';
import { startCodexNativeTiming, createLogger } from '@hi-harness/observability';
import type { CodexStartupEvent } from '@hi-harness/harness-adapter/harness/codex';
import { acpEntryIdentity } from './install/harness-tools.js';
import { localHarnessEnvironment } from './launch/environment.js';
import { withPrivateTempDirectory } from '@hi-harness/fs';
import { createCodexInferenceConnection } from './codex-inference.js';
import { completeHarnessInference, createNativeInference } from './native-inference.js';
import type {
  RuntimeHarnessOptions,
  RuntimeHarnessHost,
  RuntimeProfileConfiguration,
} from './harnesses-api.js';

const startupLog = createLogger('runtime-native');

function nativeCodexOptions(
  driver: Extract<RuntimeProfileConfiguration['driver'], { kind: 'codex' }>,
) {
  const args = driver.options.commandArgs ?? [];
  const home = driver.historyHome ?? process.env['CODEX_HOME'] ?? join(homedir(), '.codex');
  const sameHome = home === driver.options.env?.CODEX_HOME;
  return {
    ...(driver.options.command ? { command: driver.options.command } : {}),
    cwd: driver.options.cwd,
    env: {
      ...(driver.options.env ?? process.env),
      CODEX_HOME: home,
    },
    ...(sameHome && driver.options.readChatgptLogin
      ? { readChatgptLogin: driver.options.readChatgptLogin }
      : {}),
    ...(sameHome && driver.options.model ? { model: driver.options.model } : {}),
    commandArgs: args.includes('--no-daemon') ? args : [...args, '--no-daemon'],
  };
}
/** References use the configured read-only home, independently of sidechat execution. */
function referenceCodexOptions(
  driver: Extract<RuntimeProfileConfiguration['driver'], { kind: 'codex' }>,
) {
  const args = driver.options.commandArgs ?? [];
  return {
    ...(driver.options.command ? { command: driver.options.command } : {}),
    cwd: driver.options.cwd,
    ...(driver.historyHome
      ? { env: { ...(driver.options.env ?? process.env), CODEX_HOME: driver.historyHome } }
      : driver.options.env
        ? { env: driver.options.env }
        : {}),
    commandArgs:
      driver.historyHome && !args.includes('--no-daemon') ? [...args, '--no-daemon'] : args,
  };
}
/** Compose a native implementation before giving its resource factory to Host. */
function configureRuntimeProfile(
  profile: RuntimeProfileConfiguration,
  options: RuntimeHarnessOptions,
): HostProfile {
  const { driver: configured, requireConnection, ...base } = profile;
  if (
    !isRuntimeKind(profile.kind) ||
    (configured.kind !== 'registered' && configured.kind !== profile.kind)
  )
    throw new Error('invalid_runtime_profile');
  if (
    (configured.kind === 'openclaw' || configured.kind === 'opencode') &&
    (!profile.scope?.agentId || (configured.kind === 'openclaw' && !configured.options.agentId))
  )
    throw new Error(configured.kind + '_agent_binding_required');
  async function entry(
    kind: 'pi' | 'codex' | 'dsh' | 'antigravity' | 'claude-code',
    native: { command?: string; commandArgs?: readonly string[]; env?: NodeJS.ProcessEnv },
  ): Promise<{
    env: NodeJS.ProcessEnv;
    command?: string;
    commandArgs?: string[];
    entryIdentity?: string | null;
  }> {
    const commandAlias = kind === 'antigravity' ? 'agy' : kind === 'claude-code' ? 'claude' : kind;
    const installations =
      native.command && native.command !== kind && native.command !== commandAlias
        ? undefined
        : options.harnessInstallations;
    const [env, selected] = await Promise.all([
      localHarnessEnvironment(native.env),
      installations?.discover(kind),
    ]);
    if (!installations) return { env };
    if (!selected) throw new Error('harness_cli_missing');
    const commandArgs = [...selected.args, ...(native.commandArgs ?? [])];
    if (
      kind === 'codex' &&
      selected.command.endsWith('/CodexCLI.app/Contents/MacOS/codex') &&
      !commandArgs.includes('--no-daemon')
    )
      commandArgs.push('--no-daemon');
    return {
      env,
      ...(kind === 'dsh' || kind === 'claude-code'
        ? { entryIdentity: await acpEntryIdentity(selected) }
        : {}),
      command: selected.command,
      commandArgs,
    };
  }
  const protocols = configured.kind === 'registered' ? [] : harnessModelProtocols(configured.kind);
  return {
    ...base,
    managedEntry:
      (configured.kind === 'codex' ||
        configured.kind === 'antigravity' ||
        configured.kind === 'claude-code' ||
        configured.kind === 'dsh') &&
      !!options.harnessInstallations &&
      (!configured.options.command ||
        configured.options.command === configured.kind ||
        (configured.kind === 'antigravity' && configured.options.command === 'agy') ||
        (configured.kind === 'claude-code' && configured.options.command === 'claude')),
    modelProtocols: protocols,
    desktopDefaultConnection: requireConnection === true,
    boundToolOrigin:
      configured.kind === 'codex' ||
      configured.kind === 'pi' ||
      configured.kind === 'antigravity' ||
      configured.kind === 'claude-code' ||
      configured.kind === 'dsh',
    ...(configured.kind === 'codex'
      ? { nativeSessionScope: 'thread' as const }
      : configured.kind === 'pi'
        ? { nativeSessionScope: 'conversation-model' as const }
        : {}),
    ...(configured.kind === 'codex'
      ? {
          referenceSource: {
            searchable: true,
            id: 'codex:' + profile.profileId,
            label: 'Codex',
            iconUrl: '/source-codex.png',
            open: async () =>
              createHarness('codex', {
                ...referenceCodexOptions(configured),
                ...(await entry('codex', referenceCodexOptions(configured))),
                preserveNativeSession: true,
                excludeHistory: isHhHistory,
              }),
          },
        }
      : configured.kind === 'dsh' && (profile.nativeHistory ?? profile.historySidechat === true)
        ? {
            referenceSource: {
              searchable: true,
              id: 'dsh:' + profile.profileId,
              profileId: profile.profileId,
              label: 'DeepSeek Harness',
              iconUrl: '/source-deepseek.svg',
              open: async () => {
                const { entryIdentity: _identity, ...resolved } = await entry(
                  'dsh',
                  configured.options,
                );
                return createHarness('dsh', {
                  ...configured.options,
                  ...resolved,
                });
              },
              provider: (resource) => dshReferences(profile.profileId, resource),
            },
          }
        : {}),
    ...(configured.kind === 'pi' ? { defaultPermission: 'ask' as const } : {}),
    ...(configured.kind === 'antigravity' ? { defaultPermission: 'ask' as const } : {}),
    ...(configured.kind === 'codex' &&
    (configured.options.approvalPolicy === undefined ||
      configured.options.approvalPolicy === 'on-request')
      ? { defaultPermission: 'auto' as const }
      : {}),
    ...(configured.kind === 'openclaw'
      ? { resourceEndpoint: new URL(configured.options.url).href }
      : configured.kind === 'opencode'
        ? { resourceEndpoint: new URL(configured.options.baseUrl).href }
        : {}),
    ...(configured.kind === 'codex'
      ? {
          nativeInference: createNativeInference(
            configured.options,
            options.completeInference,
            () => entry('codex', configured.options),
          ),
        }
      : {}),
    ...((configured.kind === 'codex' || configured.kind === 'pi') && {
      sidechatTitleInference: async (_context, input, customModel) =>
        withPrivateTempDirectory(async (cwd) => {
          let harness: Harness;
          if (configured.kind === 'codex') {
            const native = nativeCodexOptions(configured);
            const resolved = await entry('codex', native);
            input.signal.throwIfAborted();
            harness = createCodexInferenceConnection({
              ...native,
              ...resolved,
              cwd,
              disableMcpServers: true,
              config: {
                'features.plugins': false,
                'features.multi_agent_v2': false,
                'agents.enabled': false,
              },
              ...(customModel && {
                customModels: [customModel],
                modelProvider: customModel.provider,
              }),
            });
          } else {
            const {
              sessionDir: _sessions,
              shellEnvironment: _shell,
              ...native
            } = configured.options;
            const resolved = await entry('pi', native);
            input.signal.throwIfAborted();
            harness = createHarness('pi', {
              ...native,
              ...resolved,
              cwd,
              disableTools: true,
              ...(customModel && { customModels: [customModel] }),
            });
          }
          const model = customModel ?? input.model;
          return completeHarnessInference(
            harness,
            {
              prompt: input.prompt,
              signal: input.signal,
              ...(model && {
                model: model.id,
                ...(model.provider && { provider: model.provider }),
              }),
              ...(input.model?.reasoningEffort && { reasoningEffort: input.model.reasoningEffort }),
            },
            options.completeInference,
            'sidechat_title_inference_failed',
          );
        }),
    }),
    ...(configured.kind === 'codex' ||
    configured.kind === 'dsh' ||
    configured.kind === 'claude-code'
      ? { artifactRoot: configured.options.cwd }
      : configured.kind === 'opencode'
        ? { artifactRoot: configured.options.directory }
        : {}),
    async create({
      context,
      nativeSession,
      ephemeral,
      extension,
      model,
      bridge,
      onConnectionLost,
      onConnectionRestored,
      startup,
    }) {
      const trusted = structuredClone(context);
      let connectionProfile = profile;
      if (model) {
        if (
          configured.kind === 'registered' ||
          configured.kind === 'antigravity' ||
          configured.kind === 'claude-code' ||
          configured.kind === 'dsh'
        )
          throw new Error('runtime_custom_model_unsupported');
        connectionProfile = {
          ...profile,
          driver: {
            ...configured,
            options: {
              ...configured.options,
              customModels: [
                ...(configured.options.customModels ?? []).filter(
                  (item) => item.provider !== model.provider,
                ),
                model,
              ],
              ...(configured.kind === 'codex' ? { modelProvider: model.provider } : {}),
            },
          },
        } as RuntimeProfileConfiguration;
      }
      if (nativeSession && connectionProfile.driver.kind === 'pi') {
        const driver = connectionProfile.driver;
        if (!driver.historyDirectory) throw new Error('pi_history_directory_required');
        // Stable actual account/Agent/principal/Profile scope; unrelated model routes share native history.
        const scopeKey = JSON.stringify([
          dataScopeKey(trusted.scope),
          trusted.principalId,
          profile.profileId,
        ]);
        connectionProfile = {
          ...connectionProfile,
          driver: {
            ...driver,
            options: {
              ...driver.options,
              sessionDir: join(
                driver.historyDirectory,
                createHash('sha256').update(scopeKey).digest('hex'),
                'sessions',
              ),
            },
          },
        };
      }
      const config = connectionProfile.driver;
      const recordStartup = startup
        ? (
            event:
              | CodexStartupEvent
              | {
                  phase:
                    | 'timing_receiver_ready'
                    | 'timing_receiver_unavailable'
                    | 'spawn_requested';
                },
          ) =>
            startupLog.info('runtime.codex.default_startup', {
              ...event,
              attemptId: startup.attemptId,
              elapsedMs: Math.round(performance.now() - startup.startedAt),
            })
        : undefined;
      const timing =
        config.kind === 'codex'
          ? await startCodexNativeTiming({
              ...trusted.scope,
              principalId: trusted.principalId,
            }).catch(() => {
              createLogger('runtime-native-timing').warn('receiver_unavailable');
              return undefined;
            })
          : undefined;
      recordStartup?.({ phase: timing ? 'timing_receiver_ready' : 'timing_receiver_unavailable' });
      let harness: Harness;
      let entryPath: string | undefined;
      let entryIdentity: string | null | undefined;
      try {
        if (config.kind === 'registered' && extension)
          harness = config.create(
            trusted,
            (extension.tools ?? []).map(({ name, description, inputSchema }) => ({
              name,
              description,
              inputSchema: structuredClone(inputSchema),
            })),
            nativeSession,
          );
        else if (config.kind === 'codex') {
          const native = nativeSession ? nativeCodexOptions(config) : config.options;
          const resolved = await entry('codex', native);
          entryPath = resolved.command;
          recordStartup?.({ phase: 'spawn_requested' });
          harness = createHarness('codex', {
            ...native,
            ...resolved,
            ...(ephemeral ? { ephemeral: true } : {}),
            ...(onConnectionLost ? { onConnectionLost } : {}),
            ...(onConnectionRestored ? { onConnectionRestored } : {}),
            ...(startup ? { reconnectOnDisconnect: true } : {}),
            ...(recordStartup ? { onStartup: recordStartup } : {}),
            ...(nativeSession && model
              ? { customModels: [model], modelProvider: model.provider }
              : {}),
            ...(options.shellEnvironment
              ? { shellEnvironment: options.shellEnvironment(structuredClone(trusted)) }
              : {}),
            ...(timing
              ? {
                  commandArgs: [
                    ...(resolved.commandArgs ?? native.commandArgs ?? []),
                    ...timing.commandArgs,
                  ],
                }
              : {}),
            ...(nativeSession
              ? {
                  preserveNativeSession: true,
                  threadSource: 'hh-sidechat',
                  excludeHistory: isHhHistory,
                }
              : { threadSource: 'hh' }),
            ...(options.onModelDiscovery
              ? {
                  onModelDiscovery: (timing) =>
                    options.onModelDiscovery!(profile.profileId, timing),
                }
              : {}),
            ...(options.computerUseAccess
              ? {
                  computerUseAllowed: (app) =>
                    options.computerUseAccess!.allowed(
                      trusted,
                      profile.profileId,
                      app.server,
                      app.appId,
                    ),
                }
              : {}),
          });
        } else if (config.kind === 'dsh') {
          const { entryIdentity: identity, ...resolved } = await entry(config.kind, config.options);
          entryIdentity = identity;
          harness = createHarness(config.kind, {
            ...config.options,
            ...resolved,
          });
        } else if (config.kind === 'openclaw') {
          await profile.waitUntilReady?.();
          harness = createHarness('openclaw', { ...config.options, bridge: await bridge() });
        } else if (config.kind === 'opencode') {
          await profile.waitUntilReady?.();
          harness = createHarness('opencode', { ...config.options, bridge: await bridge() });
        } else if (config.kind === 'pi')
          harness = createHarness('pi', {
            ...config.options,
            ...(await entry('pi', config.options)),
            ...(options.shellEnvironment
              ? { shellEnvironment: options.shellEnvironment(structuredClone(trusted)) }
              : {}),
          });
        else if (config.kind === 'antigravity')
          harness = createHarness('antigravity', {
            ...config.options,
            ...(await entry('antigravity', config.options)),
            ...(options.shellEnvironment
              ? { shellEnvironment: options.shellEnvironment(structuredClone(trusted)) }
              : {}),
          });
        else if (config.kind === 'claude-code') {
          const { entryIdentity: identity, ...resolved } = await entry(
            'claude-code',
            config.options,
          );
          entryIdentity = identity;
          harness = createHarness('claude-code', {
            ...config.options,
            ...resolved,
            ...(options.shellEnvironment
              ? { shellEnvironment: options.shellEnvironment(structuredClone(trusted)) }
              : {}),
          });
        } else throw new Error('runtime_harness_not_configured');
      } catch (error) {
        await timing?.close();
        throw error;
      }
      const close = async () => {
        try {
          await harness.dispose();
        } finally {
          await timing?.close();
        }
      };
      try {
        if (extension) harness.mount(extension);
      } catch (error) {
        await close();
        throw error;
      }
      return {
        harness,
        close,
        ...(entryPath ? { entryPath } : {}),
        ...(entryIdentity ? { entryIdentity } : {}),
      };
    },
  };
}

/** Application composition entry: Host receives only configured resource factories. */
export function createRuntimeHost(options: RuntimeHarnessOptions): RuntimeHarnessHost {
  const startingChecks = new Map<string, () => boolean>();
  for (const profile of options.profiles) {
    if (profile.isStarting) startingChecks.set(profile.profileId, profile.isStarting);
  }
  const host = createHost(
    options,
    options.profiles.map((profile) => configureRuntimeProfile(profile, options)),
  );
  return {
    ...host,
    isProfileStarting: (profileId) => startingChecks.get(profileId)?.() ?? false,
    registerHarnessProfile: (profile) => {
      host.registerProfile(configureRuntimeProfile(profile, options));
      if (profile.isStarting) startingChecks.set(profile.profileId, profile.isStarting);
      else startingChecks.delete(profile.profileId);
    },
  };
}

export type * from './harnesses-api.js';
