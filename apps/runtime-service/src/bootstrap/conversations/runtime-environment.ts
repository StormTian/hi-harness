import { execFile } from 'node:child_process';
import { release as osRelease } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { JsonValue, RequestContext, ToolOrigin } from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import { readOptionalTextFile } from '@hi-harness/fs';
import { createRuntimeEnvironmentToolService } from '@hi-harness/tools';
import { readDeviceOperatingSystem } from '../device-environment.js';
import { projectRoot } from '../environment.js';

const execFileAsync = promisify(execFile);
const repositoryUrl = 'https://github.com/hi-harness/hi-harness';
const proxyEnvKeys = [
  'HTTP_PROXY',
  'http_proxy',
  'HTTPS_PROXY',
  'https_proxy',
  'ALL_PROXY',
  'all_proxy',
] as const;
const noProxyEnvKeys = ['NO_PROXY', 'no_proxy'] as const;

export interface RuntimeEnvironmentToolOptions {
  build?: JsonValue;
  deviceEnvironmentFile?: string;
  publicUrl?: string;
  defaultModelProvider?: string;
  decisionEnabled: boolean;
  decisionProvider?: string;
  conversations: () => Pick<ConversationService, 'get'> | undefined;
  sourceRoot?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

interface SafeBuildMetadata {
  version?: string;
  branch?: string;
  revision?: string;
  tag?: string;
  dirty?: boolean;
  builtAt?: string;
  sourceMode: 'packaged' | 'source' | 'unknown';
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function parsePackagedBuild(build: JsonValue | undefined): SafeBuildMetadata | undefined {
  if (!build || typeof build !== 'object' || Array.isArray(build)) return undefined;
  const record = build as Record<string, unknown>;
  const version = asNonEmptyString(record['version']);
  const branch = asNonEmptyString(record['branch']);
  const revision = asNonEmptyString(record['revision']);
  const builtAt = asNonEmptyString(record['builtAt']);
  const dirty = typeof record['dirty'] === 'boolean' ? record['dirty'] : undefined;
  if (!version && !revision && !branch) return undefined;
  return {
    sourceMode: 'packaged',
    ...(version ? { version } : {}),
    ...(branch ? { branch } : {}),
    ...(revision ? { revision } : {}),
    ...(dirty !== undefined ? { dirty } : {}),
    ...(builtAt ? { builtAt } : {}),
  };
}

async function gitOutput(cwd: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', [...args], {
      cwd,
      timeout: 2000,
      maxBuffer: 64 * 1024,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function readSourceBuild(root: string): Promise<SafeBuildMetadata> {
  const releaseText = await readOptionalTextFile(
    join(root, 'distributions/public/config/desktop-release.json'),
  );
  let version: string | undefined;
  if (releaseText) {
    try {
      version = asNonEmptyString((JSON.parse(releaseText) as { version?: unknown }).version);
    } catch {
      version = undefined;
    }
  }
  const [revision, branch, tag, dirtyStatus] = await Promise.all([
    gitOutput(root, ['rev-parse', '--short', 'HEAD']),
    gitOutput(root, ['rev-parse', '--abbrev-ref', 'HEAD']),
    gitOutput(root, ['describe', '--tags', '--exact-match']),
    gitOutput(root, ['status', '--porcelain']),
  ]);
  const hasGit = Boolean(revision || branch || tag);
  if (!version && !hasGit) return { sourceMode: 'unknown' };
  return {
    sourceMode: hasGit ? 'source' : 'unknown',
    ...(version ? { version } : {}),
    ...(tag ? { tag } : {}),
    ...(branch ? { branch } : {}),
    ...(revision ? { revision } : {}),
    ...(revision !== undefined ? { dirty: Boolean(dirtyStatus) } : {}),
  };
}

export function runtimeEnvironmentTool(options: RuntimeEnvironmentToolOptions) {
  const packaged = parsePackagedBuild(options.build);
  let cachedSourceBuild: Promise<SafeBuildMetadata> | undefined;
  const resolveBuild = () => {
    if (packaged) return Promise.resolve(packaged);
    cachedSourceBuild ??= readSourceBuild(options.sourceRoot ?? projectRoot);
    return cachedSourceBuild;
  };

  return createRuntimeEnvironmentToolService({
    async read(context: RequestContext, origin?: ToolOrigin): Promise<JsonValue> {
      const [appBuild, deviceOs] = await Promise.all([
        resolveBuild(),
        readDeviceOperatingSystem(options.deviceEnvironmentFile),
      ]);
      const store = options.conversations();
      let conversation: Awaited<ReturnType<Pick<ConversationService, 'get'>['get']>> | undefined;
      if (store && origin?.conversationId) {
        conversation = await store.get(context, origin.conversationId).catch(() => undefined);
      }

      const env = options.env ?? process.env;
      const proxyConfigured = proxyEnvKeys.some((key) => Boolean(env[key]?.trim()));
      const noProxyConfigured = noProxyEnvKeys.some((key) => Boolean(env[key]?.trim()));
      const deploymentMode = options.publicUrl
        ? 'remote_public'
        : packaged
          ? 'local_desktop'
          : 'standalone_local';

      const harness: Record<string, JsonValue> = {};
      if (origin?.runtimeKind) harness['kind'] = origin.runtimeKind;
      if (conversation?.runtimeProfileId) harness['profileId'] = conversation.runtimeProfileId;

      const model: Record<string, JsonValue> = {
        decisionEnabled: options.decisionEnabled,
      };
      if (conversation?.runtimeModel?.id) model['selectedModel'] = conversation.runtimeModel.id;
      if (conversation?.runtimeModel?.provider)
        model['provider'] = conversation.runtimeModel.provider;
      if (conversation?.runtimeModel?.reasoningEffort)
        model['reasoningEffort'] = conversation.runtimeModel.reasoningEffort;
      if (options.defaultModelProvider) model['defaultProvider'] = options.defaultModelProvider;
      if (options.decisionEnabled && options.decisionProvider)
        model['decisionProvider'] = options.decisionProvider;

      const runtime: Record<string, JsonValue> = {
        ...(appBuild.version ? { version: appBuild.version } : {}),
        nodeVersion: process.version,
        platform: process.platform,
        osRelease: osRelease(),
        arch: process.arch,
        deploymentMode,
        ...(deviceOs ? { deviceOs } : {}),
      };

      return {
        repository: repositoryUrl,
        app: {
          sourceMode: appBuild.sourceMode,
          ...(appBuild.version ? { version: appBuild.version } : {}),
          ...(appBuild.tag ? { tag: appBuild.tag } : {}),
          ...(appBuild.branch ? { branch: appBuild.branch } : {}),
          ...(appBuild.revision ? { revision: appBuild.revision } : {}),
          ...(appBuild.dirty !== undefined ? { dirty: appBuild.dirty } : {}),
          ...(appBuild.builtAt ? { builtAt: appBuild.builtAt } : {}),
        },
        runtime,
        harness,
        model,
        network: {
          proxyConfigured,
          noProxyConfigured,
          remoteRuntime: Boolean(options.publicUrl),
        },
      };
    },
  });
}
