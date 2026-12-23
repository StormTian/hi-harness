import { spawn, type ChildProcess } from 'node:child_process';
import { homedir, hostname, userInfo } from 'node:os';
import { join } from 'node:path';
import type { NativeCliActionResult, NativeCliSetupStatus } from '@hi-harness/contracts';
import {
  listDirectories,
  listRegularFiles,
  readOptionalTextFile,
  withPrivateTempDirectory,
} from '@hi-harness/fs';
import { createHarness } from '@hi-harness/harness-adapter';
import { localHarnessEnvironment } from '../launch/environment.js';
import { killWindowsProcessTree, windowsShimCommand } from './environment.js';

type DiscoveredEntry = { command: string; args: string[]; version: string };

function safeUsername(): string {
  try {
    return userInfo().username || process.env.USER || process.env.USERNAME || 'unknown';
  } catch {
    return process.env.USER || process.env.USERNAME || 'unknown';
  }
}

function quoteArg(value: string): string {
  return /[\s"'\\]/.test(value) ? JSON.stringify(value) : value;
}

function formatCommand(entry: Pick<DiscoveredEntry, 'command' | 'args'>, extra: string[]): string {
  return [entry.command, ...entry.args, ...extra].map(quoteArg).join(' ');
}

function isNonEmptyJsonRecord(raw: string): boolean {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return false;
    if (Array.isArray(parsed)) return parsed.length > 0;
    return Object.keys(parsed).length > 0;
  } catch {
    return false;
  }
}

async function hasSavedDshCredentials(dshHome: string): Promise<boolean> {
  const candidates = [join(dshHome, 'credentials.json')];
  for (const dir of [join(dshHome, 'storages'), join(dshHome, 'credentials')]) {
    for (const file of await listRegularFiles(dir)) {
      if (file.endsWith('.json')) candidates.push(join(dir, file));
    }
    for (const sub of await listDirectories(dir)) {
      for (const file of await listRegularFiles(join(dir, sub))) {
        if (file.endsWith('.json')) candidates.push(join(dir, sub, file));
      }
    }
  }
  for (const file of candidates) {
    const text = await readOptionalTextFile(file).catch(() => undefined);
    if (text && isNonEmptyJsonRecord(text)) return true;
  }
  return false;
}

export async function isDshProviderConfigured(
  dshHome: string,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (env.DEEPSEEK_API_KEY?.trim()) return true;
  return hasSavedDshCredentials(dshHome);
}

async function hasDshModels(entry: DiscoveredEntry, env: NodeJS.ProcessEnv): Promise<boolean> {
  return withPrivateTempDirectory(async (cwd) => {
    const harness = createHarness('dsh', {
      cwd,
      command: entry.command,
      commandArgs: entry.args,
      env: { ...env, DSH_TELEMETRY_DISABLED: '1' },
    });
    try {
      return (await harness.listModels()).length > 0;
    } catch {
      return false;
    } finally {
      await harness.dispose();
    }
  });
}

function terminateChild(child: ChildProcess, shell = false): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
  let killed: Promise<void>;
  if (shell) {
    killed = killWindowsProcessTree(child);
  } else {
    child.kill();
    killed = Promise.resolve();
  }
  const force = setTimeout(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (shell) void killWindowsProcessTree(child);
    else child.kill('SIGKILL');
  }, 1000);
  force.unref();
  return Promise.all([closed, killed]).then(() => {
    clearTimeout(force);
  });
}

export function createDshSetupManager(options: {
  discover(kind: 'dsh'): Promise<DiscoveredEntry | undefined>;
  localRuntime: boolean;
}) {
  let activeDshConfig: { child: ChildProcess; shell: boolean } | undefined;

  async function status(kind: 'dsh', canManage: boolean): Promise<NativeCliSetupStatus> {
    const host = hostname();
    const user = safeUsername();
    const entry = await options.discover(kind);
    const env = await localHarnessEnvironment(process.env);
    const dshHome = env.DSH_HOME?.trim() || join(homedir(), '.dsh');
    if (!entry) {
      return {
        kind,
        installed: false,
        providerConfigured: false,
        actionPending: false,
        modelReady: false,
        host,
        user,
        ...(canManage ? { configHome: dshHome } : {}),
        commandHint: 'dsh --profile web',
        canManage,
        localRuntime: options.localRuntime,
      };
    }
    const providerConfigured = await isDshProviderConfigured(dshHome, env);
    return {
      kind,
      installed: true,
      providerConfigured,
      actionPending: Boolean(activeDshConfig),
      modelReady: providerConfigured && (await hasDshModels(entry, env)),
      host,
      user,
      ...(canManage ? { configHome: dshHome } : {}),
      commandHint: canManage ? formatCommand(entry, ['--profile', 'web']) : 'dsh --profile web',
      canManage,
      localRuntime: options.localRuntime,
    };
  }

  async function startDshConfigure(canManage: boolean): Promise<NativeCliActionResult> {
    if (activeDshConfig) return { status: 'started', setup: await status('dsh', canManage) };
    const entry = await options.discover('dsh');
    if (!entry) throw new Error('harness_cli_missing');
    const env = await localHarnessEnvironment(process.env);
    const shim = windowsShimCommand(entry.command);
    const child = spawn(shim.command, [...entry.args, '--profile', 'web'], {
      cwd: homedir(),
      env: { ...env, DSH_TELEMETRY_DISABLED: '1' },
      stdio: ['ignore', 'ignore', 'ignore'],
      windowsHide: true,
      ...(shim.shell ? { shell: true } : {}),
    });
    const record = { child, shell: shim.shell };
    activeDshConfig = record;
    const clear = () => {
      if (activeDshConfig === record) activeDshConfig = undefined;
    };
    const earlyExit = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(true), 250);
      timer.unref();
      child.once('error', () => {
        clearTimeout(timer);
        clear();
        resolve(false);
      });
      child.once('close', (code) => {
        clearTimeout(timer);
        clear();
        resolve(code === 0);
      });
    });
    const ok = await earlyExit;
    return { status: ok ? 'started' : 'failed', setup: await status('dsh', canManage) };
  }

  async function cancelDshConfigure(canManage: boolean): Promise<NativeCliActionResult> {
    const current = activeDshConfig;
    activeDshConfig = undefined;
    if (current) await terminateChild(current.child, current.shell);
    return { status: 'cancelled', setup: await status('dsh', canManage) };
  }

  async function dispose(): Promise<void> {
    const tasks: Promise<void>[] = [];
    if (activeDshConfig) {
      tasks.push(terminateChild(activeDshConfig.child, activeDshConfig.shell));
      activeDshConfig = undefined;
    }
    await Promise.all(tasks);
  }

  return {
    status,
    startDshConfigure,
    cancelDshConfigure,
    dispose,
  };
}
