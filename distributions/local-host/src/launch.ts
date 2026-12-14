import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { createRuntimeSecretStore } from '@hi-harness/credentials';
import { readLocalConfigText, writePrivateTextFile } from '@hi-harness/fs';
import type { HhConfigFile } from '@hi-harness/runtime-service';
import type {
  RuntimeReady,
  RuntimeLaunchInput,
  RuntimeStartupState,
} from '@hi-harness/runtime-service/launch-control';
import { decisionSecretKey, writeLaunchConfiguration } from './settings.js';
import { selectedMemoryEnvironment } from './memory-environment.js';

export function publishLocalStartup(
  directory: string,
  nonce: string,
  state: Omit<RuntimeStartupState, 'nonce' | 'hostPid'>,
) {
  return writePrivateTextFile(
    join(directory, 'desktop-startup.json'),
    JSON.stringify({ nonce, hostPid: process.pid, ...state } satisfies RuntimeStartupState),
  );
}

export async function prepareLocalLaunch(
  directory: string,
  resources: string,
  nonce: string,
  setup: boolean,
  port: string | undefined,
) {
  if (process.platform === 'win32') {
    const { locale, timeZone } = Intl.DateTimeFormat().resolvedOptions();
    await writePrivateTextFile(
      join(directory, '.runtime/desktop-environment.json'),
      JSON.stringify({ systemLanguage: locale, timeZone, operatingSystem: 'Windows' }),
    ).catch(() => process.stderr.write('desktop.device_environment_unavailable\n'));
  }
  const secrets = createRuntimeSecretStore(join(directory, 'auth/model-tokens.json'));
  const { ingestion, runtimeConfigured, codexLogin } = await writeLaunchConfiguration(
    directory,
    resources,
    setup,
  );
  const configFile = join(directory, 'hh.json');
  // No repository .env, inherited HH_CONFIG, API tokens, or developer data are loaded.
  const env: Record<string, string> = { HH_CONFIG: configFile };
  if (port !== undefined) env['HH_PORT'] = port;
  for (const name of [
    'HH_MEMORY_SWEEP_SECONDS',
    'HH_MEMORY_IDLE_SECONDS',
    'HH_MEMORY_EVENT_SECONDS',
  ]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  const hh: HhConfigFile = JSON.parse((await readLocalConfigText(configFile))!);
  const selected = { ...hh };
  const warnings: string[] = [];
  if (!runtimeConfigured) {
    selected.decision = { enabled: false };
    if (!setup) warnings.push('runtime_profile_missing');
  }
  if (!setup && selected.decision?.enabled && selected.decision.tokenEnv) {
    const token = await secrets.read(decisionSecretKey(directory));
    if (token === null) {
      selected.decision = { enabled: false };
      warnings.push('decision_token_missing');
    } else env[selected.decision.tokenEnv] = token;
  }
  if (setup) {
    delete selected.runtimeConfigPath;
    selected.decision = { enabled: false };
  }
  const collector = join(directory, 'collector');
  const source = ingestion['macos'] as { connectionId: string; deviceId: string };
  const input: RuntimeLaunchInput = {
    file: selected,
    directory,
    resources,
    env,
    codexLogin,
    ...(!setup ? { storageControlToken: randomBytes(32).toString('hex') } : {}),
    memoryEnvironment: selectedMemoryEnvironment(selected.memory, process.env),
    diagnostics: {
      logPath: join(directory, 'runtime.log'),
      build: JSON.parse(
        (await readLocalConfigText(join(resources, 'build-info.json'), { optional: true })) ??
          'null',
      ),
    },
  };
  return {
    input,
    warnings,
    async ready(info: RuntimeReady, workerPid: number) {
      if (hh.gateway?.port === 0) {
        const current: HhConfigFile = JSON.parse((await readLocalConfigText(configFile))!);
        current.gateway = { ...current.gateway, port: Number(new URL(info.url).port) };
        await writePrivateTextFile(configFile, JSON.stringify(current, null, 2) + '\n');
      }
      const connection = JSON.parse(
        (await readLocalConfigText(join(info.dataRoot, 'desktop-connection.json')))!,
      );
      await writePrivateTextFile(join(collector, 'control'), '');
      await writePrivateTextFile(
        join(directory, 'desktop-ready.json'),
        JSON.stringify({
          nonce,
          workerPid,
          hostPid: process.pid,
          canApplyCodex: info.canRestart,
          warnings,
          ...(info.storageControlAvailable && input.storageControlToken
            ? { storageControlToken: input.storageControlToken }
            : {}),
          config: {
            ...connection,
            ...(process.platform === 'win32'
              ? {}
              : {
                  ...source,
                  queuePath: join(collector, 'queue.sqlite'),
                  statusPath: join(collector, 'status.json'),
                  controlPath: join(collector, 'control'),
                }),
          },
        }),
      );
    },
  };
}
