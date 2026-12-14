import { dirname, join } from 'node:path';
import { z } from 'zod';
import { createRuntimeSecretStore } from '@hi-harness/credentials';
import { readLocalConfigText } from '@hi-harness/fs';
import { configureLogging, createLogger } from '@hi-harness/observability';
import {
  databaseBusyExitCode,
  isStorageStartupOperationId,
  storageStartupTimeoutExitCode,
} from '@hi-harness/runtime-service/launch-control';
import {
  prepareDesktop,
  saveCodexIsolation,
  saveDesktopSettings,
  queueCodexAccountChange,
} from './settings.js';
import { writeDesktopBundle } from './bundle.js';
import { superviseRuntime } from './supervisor.js';
import { prepareLocalLaunch, publishLocalStartup } from './launch.js';
import { codexArchiveIds, hideOldCodexThreads, restoreOldCodexThreads } from './codex-archive.js';
configureLogging({
  sink: (line) => {
    process.stderr.write(line + '\n');
  },
});
const log = createLogger('desktop-host');
process.on('uncaughtExceptionMonitor', (error) =>
  log.error('runtime.uncaught_exception', { error }),
);
async function input(): Promise<unknown> {
  let text = '';
  for await (const chunk of process.stdin) {
    text += String(chunk);
    if (Buffer.byteLength(text) > 1024 * 1024) throw new Error('desktop_input_too_large');
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('desktop_input_invalid');
  }
}

async function main(
  distributableHeaders: readonly string[],
  monitoringWorker: import('./supervisor.js').DesktopMonitorWorker | undefined,
  startupPhase: (phase: string) => void,
) {
  const [command, directory, resources, nonce, port] = process.argv.slice(2);
  if (!directory || !resources) throw new Error('desktop_host_arguments_required');
  if (command === 'inspect-onboarding-harnesses') {
    const { createHarnessInstallations, harnessKinds } = await import(
      '@hi-harness/runtime-service/harness-installations'
    );
    const installations = createHarnessInstallations(directory, resources);
    const kinds = harnessKinds.filter(
      (kind) =>
        kind === 'pi' ||
        kind === 'openclaw' ||
        kind === 'opencode' ||
        kind === 'dsh' ||
        kind === 'claude-code',
    );
    const found = await Promise.all(
      kinds.map(async (kind) => [kind, Boolean(await installations.discover(kind, true))] as const),
    );
    process.stdout.write(JSON.stringify(Object.fromEntries(found)));
    return;
  }
  if (command === 'inspect-onboarding-codex') {
    const { createHarnessInstallations } = await import(
      '@hi-harness/runtime-service/harness-installations'
    );
    const text = await readLocalConfigText(join(directory, 'desktop-settings.json'), {
      optional: true,
    });
    const login = z
      .object({
        isolatedCodexHome: z.boolean().default(true),
        reuseLocalCodexLogin: z.boolean().default(true),
        localCodexAccountKey: z.string().optional(),
      })
      .parse(JSON.parse(text ?? '{}'));
    const status = await createHarnessInstallations(directory, resources, login).codexStatus(true);
    process.stdout.write(JSON.stringify(status));
    return;
  }
  if (command === 'serve' || command === 'serve-setup') {
    if (!nonce || !/^[a-zA-Z0-9-]{1,100}$/.test(nonce)) throw new Error('desktop_nonce_required');
    startupPhase('launch_configuration');
    const operationId =
      process.platform === 'win32' ? process.env['HH_STORAGE_STARTUP_OPERATION_ID'] : undefined;
    const startedAt = Number(process.env['HH_DESKTOP_START_STARTED_AT']);
    delete process.env['HH_STORAGE_STARTUP_OPERATION_ID'];
    delete process.env['HH_DESKTOP_START_STARTED_AT'];
    const exitCode = await superviseRuntime({
      directory,
      resources,
      setup: command === 'serve-setup',
      ...(command === 'serve' && isStorageStartupOperationId(operationId)
        ? { storageStartupOperationId: operationId }
        : {}),
      ...(Number.isSafeInteger(startedAt) && startedAt > 0 && startedAt <= Date.now()
        ? { startedAt }
        : {}),
      monitoringWorker,
      entry: join(dirname(process.argv[1]!), 'runtime.js'),
      prepare: (setup) => prepareLocalLaunch(directory, resources, nonce, setup, port),
      publishStartup: (state) => publishLocalStartup(directory, nonce, state),
    });
    if (exitCode === storageStartupTimeoutExitCode) {
      await new Promise<void>((resolve) => process.stderr.write('', () => resolve()));
      process.exit(exitCode);
    }
    process.exitCode = exitCode;
    return;
  }
  async function selectedCodexPath() {
    const ready = JSON.parse(
      (await readLocalConfigText(join(directory!, 'desktop-ready.json')))!,
    ).config;
    const url = new URL('/v1/harness-installations/codex', ready.url);
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
      throw new Error('desktop_runtime_not_local');
    const response = await fetch(url, {
      headers: {
        Authorization: 'Bearer ' + ready.token,
        ...(ready.agentId ? { 'X-Agent-Id': ready.agentId } : {}),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(60000),
    });
    if (!response.ok) throw new Error('desktop_codex_status_unavailable');
    const status = z
      .object({ runningPath: z.string(), pendingPath: z.string().optional() })
      .parse(await response.json());
    return status.pendingPath ?? status.runningPath;
  }
  const secrets = createRuntimeSecretStore(join(directory, 'auth/model-tokens.json'));
  if (command === 'prepare') {
    process.stdout.write(JSON.stringify(await prepareDesktop(directory, resources)) + '\n');
  } else if (command === 'configure' || command === 'set-codex-isolation') {
    const value = await input();
    const saving = performance.now();
    const settings =
      command === 'configure'
        ? await saveDesktopSettings(directory, value, secrets)
        : await saveCodexIsolation(directory, z.boolean().parse(value));
    const settingsMs = Math.round(performance.now() - saving);
    let codexRestore;
    if (settings.isolatedCodexHome === false) {
      try {
        codexRestore = await restoreOldCodexThreads(directory, selectedCodexPath);
      } catch {
        // Settings are already saved. Leave the archive ledger available for reconciliation.
        codexRestore = { remaining: null };
      }
    }
    process.stdout.write(JSON.stringify({ ...settings, codexRestore, settingsMs }) + '\n');
  } else if (command === 'codex-archive-preview' || command === 'codex-archive-confirm') {
    const settings = await prepareDesktop(directory, resources);
    if (!settings.isolatedCodexHome) throw new Error('desktop_codex_isolation_required');
    const ids =
      command === 'codex-archive-confirm' ? codexArchiveIds.parse(await input()) : undefined;
    const result = await hideOldCodexThreads(directory, await selectedCodexPath(), ids);
    process.stdout.write(JSON.stringify(result) + '\n');
  } else if (command === 'queue-codex-account') {
    await queueCodexAccountChange(directory, await input());
    process.stdout.write('{}\n');
  } else if (command === 'codex-login-entry') {
    process.stdout.write(JSON.stringify({ path: await selectedCodexPath() }) + '\n');
  } else if (command === 'bundle') {
    await writeDesktopBundle(directory, resources, distributableHeaders);
    process.stdout.write('{}\n');
  } else throw new Error('desktop_host_unknown_command');
}

function startupError(error: unknown, stage: string) {
  const file =
    error instanceof Error && error.message === 'invalid_runtime_configuration'
      ? 'runtime-profiles.json'
      : error instanceof Error && error.message === 'desktop_settings_invalid'
        ? 'desktop-settings.json'
        : undefined;
  for (
    let cause = error, depth = 0;
    cause instanceof Error && depth < 4;
    cause = cause.cause, depth++
  ) {
    if (cause instanceof z.ZodError) {
      return {
        code: 'schema_validation_failed',
        file,
        issues: cause.issues.slice(0, 8).map((issue) => ({
          path: issue.path
            .slice(0, 8)
            .map((part, index) =>
              typeof part === 'number'
                ? part
                : typeof part === 'string' &&
                    /^[a-zA-Z][a-zA-Z0-9_]{0,39}$/.test(part) &&
                    !['goals', 'headers'].includes(String(issue.path[index - 1]))
                  ? part
                  : '*',
            ),
          code: issue.code,
          ...(issue.code === 'invalid_type' ? { expected: issue.expected } : {}),
        })),
        issueCount: cause.issues.length,
      };
    }
    if (
      stage === 'config_validation' &&
      /^Invalid hh\.json at [\w.\[\]-]{1,150}: [\w (),–-]{1,120}$/.test(cause.message)
    )
      return {
        code: 'schema_validation_failed',
        message: cause.message.replace(
          /(plugins\.|pluginDefaults\.|models\.providers\.)[a-z0-9-]+/g,
          '$1*',
        ),
      };
    if (cause instanceof SyntaxError) return { code: 'invalid_json', file };
    if ('code' in cause && typeof cause.code === 'string' && /^E[A-Z0-9_]{2,39}$/.test(cause.code))
      return { code: cause.code };
  }
}

export function runDesktopHost(
  distributableHeaders: readonly string[] = ['anthropic-version'],
  monitoringWorker?: import('./supervisor.js').DesktopMonitorWorker,
) {
  let stage: string | undefined;
  const mode = process.argv[2] === 'serve-setup' ? 'setup' : 'normal';
  const startupPhase = (phase: string) => {
    stage = phase;
    log.info('desktop.startup_phase', {
      phase,
      mode,
      workerElapsedMs: Math.round(process.uptime() * 1000),
    });
  };
  void main(distributableHeaders, monitoringWorker, startupPhase).catch((error: unknown) => {
    // 只返回错误码，避免无效配置中的凭据进入输出。
    const code =
      error instanceof Error &&
      (/^desktop_[a-z_]+$/.test(error.message) ||
        ['credential_file_invalid', 'invalid_runtime_configuration', 'storage_in_use'].includes(
          error.message,
        ))
        ? error.message
        : 'desktop_host_failed';
    const errorType = error instanceof Error ? error.name : 'Unknown';
    if (stage && code !== 'storage_in_use') {
      // This last record is needed even when the configured Runtime log level is silent.
      configureLogging({ level: 'error' });
      log.error('desktop.startup_failed', {
        code,
        stage,
        mode,
        errorType,
        durationMs: Math.round(process.uptime() * 1000),
        error: startupError(error, stage) ?? { code },
      });
    } else log.error(code, { errorType });
    if (!process.argv[2]?.startsWith('serve'))
      process.stdout.write(JSON.stringify({ error: code }) + '\n');
    process.stdin.destroy();
    process.exitCode = code === 'storage_in_use' ? databaseBusyExitCode : 1;
  });
}
