import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { readLocalConfigText, writePrivateTextFile } from '@hi-harness/fs';
import type { InstalledPlugins } from '@hi-harness/plugin-sdk';
import type { DecisionProviderConfig } from '@hi-harness/runtime-service';
import { installedPlugins } from '@hi-harness/runtime-service/launch-control';

export const desktopDecisionSchema = z.strictObject({
  enabled: z.boolean(),
  provider: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  endpoint: z.string(),
  model: z.string(),
  tokenEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/),
  headers: z.record(z.string(), z.string()).optional(),
  timeoutMs: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
});
export type DesktopDecision = z.infer<typeof desktopDecisionSchema>;

export async function decisionProviderSettings(
  decision: DesktopDecision,
  installation?: InstalledPlugins,
): Promise<DecisionProviderConfig> {
  const installed = installation ?? (await installedPlugins());
  const contribution = installed
    .desktopDecisions()
    .find((item) => item.providerId === decision.provider);
  if (!contribution) throw new Error('desktop_decision_not_installed');
  const { enabled: _enabled, tokenEnv: _tokenEnv, model, provider, ...connection } = decision;
  const config = {
    ...(contribution.authentication === 'account' ? {} : connection),
    ...(model ? { model } : {}),
  };
  // Validate using the selected server plugin; no plugin code reaches the client bundle.
  const plugin = await installed.decision(provider);
  return { provider, ...plugin.parseConfig(config) };
}

export async function readDesktopDefaults(resources: string) {
  const value = JSON.parse((await readLocalConfigText(join(resources, 'desktop-defaults.json')))!);
  const { decision, channels } = z
    .object({
      decision: desktopDecisionSchema,
      channels: z.array(z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)),
    })
    .parse(value);
  if (decision.enabled) await decisionProviderSettings(decision);
  return { decision, channels };
}

/** Build-time input is reduced to application registration and non-user model settings. */
export async function writeDesktopBundle(
  configFile: string,
  resources: string,
  distributableHeaders: readonly string[] = ['anthropic-version'],
) {
  const source = z
    .object({
      decision: z.record(z.string(), z.unknown()),
      ingestionConfigPath: z.string().min(1),
    })
    .parse(JSON.parse((await readLocalConfigText(configFile))!));
  const { token: _token, ...parameters } = source.decision;
  const decision = desktopDecisionSchema.parse({
    ...parameters,
    enabled: parameters.enabled ?? false,
    model: parameters.model ?? '',
    tokenEnv: parameters.tokenEnv ?? 'HH_DECISION_TOKEN',
  });
  const publicHeaders = new Set(distributableHeaders);
  if (Object.keys(decision.headers ?? {}).some((key) => !publicHeaders.has(key.toLowerCase())))
    throw new Error('desktop_bundle_header_not_distributable');
  const installed = await installedPlugins();
  if (decision.enabled) await decisionProviderSettings(decision, installed);
  const ingestionFile = resolve(dirname(configFile), source.ingestionConfigPath);
  const ingestion = z
    .record(z.string(), z.unknown())
    .parse(JSON.parse((await readLocalConfigText(ingestionFile))!));
  // Windows 新安装的默认来源不包含 macOS 通知数据库。
  if (process.platform === 'win32') {
    delete ingestion.macos;
    if (installed.channels().some((channel) => channel.id === 'windows')) ingestion.windows = {};
  }
  const channels = installed.channels();
  if (Object.keys(ingestion).some((key) => !channels.some((channel) => channel.id === key)))
    throw new Error('desktop_channel_not_installed');
  for (const channel of channels) {
    if (ingestion[channel.id] === undefined) continue;
    if (!channel.desktop) throw new Error('desktop_channel_setup_unavailable');
    await channel.desktop?.bundle(ingestion[channel.id], {
      baseDirectory: dirname(ingestionFile),
      resources,
    });
  }
  await writePrivateTextFile(
    join(resources, 'desktop-defaults.json'),
    JSON.stringify({
      decision,
      channels: Object.keys(ingestion),
      decisionProviders: installed.desktopDecisions(),
    }),
  );
}
