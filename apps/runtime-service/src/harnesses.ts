import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ApplicationError, isHhHistory, isRuntimeKind, dataScopeKey } from '@hi-harness/contracts';
import {
  createHarness,
  harnessModelProtocols,
  harnessSidechatForks,
  type Harness,
} from '@hi-harness/harness-adapter';
import {
  createRuntimeHost as createHost,
  acpReferences,
  dshReferences,
  type RuntimeProfileConfiguration as HostProfile,
} from '@hi-harness/runtime';
import { startCodexNativeTiming, createLogger } from '@hi-harness/observability';
import type { CodexStartupEvent } from '@hi-harness/harness-adapter/harness/codex';
import { acpEntryIdentity } from './install/harness-tools.js';
import { geminiLaunch, readSavedGeminiApiKey } from './install/gemini-setup.js';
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
  const {
    driver: configured,
    requireConnection,
    sidechatForks: registeredForks,
    ...base
  } = profile;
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
  const nativeHistory = profile.nativeHistory ?? profile.historySidechat === true;
  const openCodeAcp =
    configured.kind === 'opencode' && configured.options.transport === 'acp'
      ? configured.options
      : undefined;
  const openCodeSource = {
    id: 'opencode:' + profile.profileId,
    profileId: profile.profileId,
    label: 'OpenCode',
    iconUrl: '/source-opencode.png',
    searchable: true,
  };
  const geminiRoot = options.geminiDataRoot ?? options.harnessInstallations?.geminiDataRoot;
  async function entry(
    kind: 'pi' | 'codex' | 'dsh' | 'antigravity' | 'claude-code' | 'opencode' | 'gemini',
    native: { command?: string; commandArgs?: readonly string[]; env?: NodeJS.ProcessEnv },
    missingCliError = (): Error => new Error('harness_cli_missing'),
  ): Promise<{
    env: NodeJS.ProcessEnv;
    command?: string;
    commandArgs?: string[];
    entryIdentity?: string | null;
    useGeminiApiKey?: boolean;
  }> {
    const commandAlias = kind === 'antigravity' ? 'agy' : kind === 'claude-code' ? 'claude' : kind;
    const installations =
      native.command && native.command !== kind && native.command !== commandAlias
        ? undefined
        : options.harnessInstallations;
    const googleCli = kind === 'gemini' || kind === 'antigravity';
    const [baseEnv, selected, savedGeminiKey] = await Promise.all([
      localHarnessEnvironment(native.env),
      kind === 'opencode'
        ? installations?.discover(kind, true, undefined, 'acp')
        : installations?.discover(kind),
      googleCli && geminiRoot ? readSavedGeminiApiKey(geminiRoot, kind) : undefined,
    ]);
    const launch =
      googleCli && geminiRoot
        ? await geminiLaunch(kind, baseEnv, geminiRoot, savedGeminiKey)
        : { env: baseEnv };
    if (!installations) return launch;
    if (!selected) throw missingCliError();
    const commandArgs = [...selected.args, ...(native.commandArgs ?? [])];
    if (
      kind === 'codex' &&
      selected.command.endsWith('/CodexCLI.app/Contents/MacOS/codex') &&
      !commandArgs.includes('--no-daemon')
    )
      commandArgs.push('--no-daemon');
    return {
      ...launch,
      ...(kind === 'dsh' || kind === 'claude-code' || kind === 'opencode'
        ? { entryIdentity: await acpEntryIdentity(selected) }
        : {}),
      command: selected.command,
      commandArgs,
    };
  }
  const protocols = configured.kind === 'registered' ? [] : harnessModelProtocols(configured.kind);
  const sidechatForks =
    configured.kind === 'registered' ? registeredForks : harnessSidechatForks(configured.kind);
  return {
    ...base,
    ...(sidechatForks && { sidechatForks }),
    managedCredentials:
      !!geminiRoot && (configured.kind === 'antigravity' || configured.kind === 'gemini'),
    managedEntry:
      !!options.harnessInstallations &&
      (openCodeAcp
        ? !openCodeAcp.command || openCodeAcp.command === 'opencode'
        : (configured.kind === 'codex' ||
            configured.kind === 'antigravity' ||
            configured.kind === 'gemini' ||
            configured.kind === 'claude-code' ||
            configured.kind === 'dsh') &&
          (!configured.options.command ||
            configured.options.command === configured.kind ||
            (configured.kind === 'antigravity' && configured.options.command === 'agy') ||
            (configured.kind === 'claude-code' && configured.options.command === 'claude'))),
    ...((configured.kind === 'dsh' || configured.kind === 'gemini' || openCodeAcp) && {
      deferSessionCreation: true,
    }),
    ...(openCodeAcp && { permissionModes: ['ask', 'full'] as const, reportsChildSessions: true }),
    ...(openCodeAcp && nativeHistory && { useConversationTranscript: true }),
    modelProtocols: protocols,
    desktopDefaultConnection: requireConnection === true,
    boundToolOrigin:
      configured.kind === 'codex' ||
      configured.kind === 'pi' ||
      configured.kind === 'antigravity' ||
      configured.kind === 'gemini' ||
      configured.kind === 'claude-code' ||
      configured.kind === 'dsh' ||
      (configured.kind === 'opencode' && configured.options.transport === 'acp'),
    ...(configured.kind === 'codex' || openCodeAcp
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
            open: async () => {
              const native = referenceCodexOptions(configured);
              const selected = await entry(
                'codex',
                native,
                () =>
                  new ApplicationError(
                    'harness_cli_missing',
                    'No usable Codex installation was found',
                  ),
              );
              let reader: Harness | undefined;
              try {
                reader = createHarness('codex', {
                  ...native,
                  ...selected,
                  preserveNativeSession: true,
                  excludeHistory: isHhHistory,
                });
                if ((await reader.describe()).availability === 'ready') return reader;
              } catch {
                // Driver startup errors can contain private command lines and paths.
              }
              await reader?.dispose();
              throw new ApplicationError(
                'harness_startup_failed',
                'Codex reference reader could not start',
              );
            },
          },
        }
      : openCodeAcp && nativeHistory
        ? {
            referenceSource: {
              ...openCodeSource,
              open: async () =>
                createHarness('opencode', {
                  ...openCodeAcp,
                  ...(await entry('opencode', openCodeAcp)),
                }),
              provider: (resource, readTranscript) =>
                acpReferences(openCodeSource, resource, { readTranscript }),
            },
          }
        : configured.kind === 'dsh' && nativeHistory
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
    ...(configured.kind === 'pi' || openCodeAcp ? { defaultPermission: 'ask' as const } : {}),
    ...(configured.kind === 'antigravity' ? { defaultPermission: 'ask' as const } : {}),
    ...(configured.kind === 'gemini' ? { defaultPermission: 'ask' as const } : {}),
    ...(configured.kind === 'codex' &&
    (configured.options.approvalPolicy === undefined ||
      configured.options.approvalPolicy === 'on-request')
      ? { defaultPermission: 'auto' as const }
      : {}),
    ...(configured.kind === 'openclaw'
      ? { resourceEndpoint: new URL(configured.options.url).href }
      : configured.kind === 'opencode' && configured.options.transport !== 'acp'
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
    ...((configured.kind === 'codex' || configured.kind === 'pi' || openCodeAcp) && {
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
          } else if (openCodeAcp) {
            const resolved = await entry('opencode', openCodeAcp);
            const base = JSON.parse(resolved.env.OPENCODE_CONFIG_CONTENT || '{}');
            input.signal.throwIfAborted();
            harness = createHarness('opencode', {
              ...openCodeAcp,
              ...resolved,
              ephemeralSessions: true,
              env: {
                ...resolved.env,
                OPENCODE_CONFIG_CONTENT: JSON.stringify({
                  ...base,
                  permissions: [{ action: '*', resource: '*', effect: 'deny' }],
                  mcp: {},
                }),
              },
              directory: cwd,
              ...(customModel && { customModels: [customModel] }),
            });
          } else if (configured.kind === 'pi') {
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
          } else throw new Error('sidechat_title_inference_unavailable');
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
          configured.kind === 'gemini' ||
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
          if (config.options.transport === 'acp') {
            const { entryIdentity: identity, ...resolved } = await entry(
              config.kind,
              config.options,
            );
            entryIdentity = identity;
            harness = createHarness('opencode', { ...config.options, ...resolved });
          } else harness = createHarness('opencode', { ...config.options, bridge: await bridge() });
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
        else if (config.kind === 'gemini')
          harness = createHarness('gemini', {
            ...config.options,
            ...(await entry('gemini', config.options)),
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
