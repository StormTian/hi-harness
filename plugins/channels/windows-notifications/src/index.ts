import { singleApplication } from '@hi-harness/plugin-sdk';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ChannelError, type PluginManifest } from '@hi-harness/contracts';
import type { ChannelPluginDefinition } from '@hi-harness/plugin-sdk';
import type { ChannelPluginFactory } from '@hi-harness/plugin-sdk';

const notification = z.strictObject({
  id: z.string().min(1).max(200),
  appId: z.string().min(1),
  appName: z.string().min(1).max(1000).optional(),
  timestamp: z.iso.datetime({ offset: true }),
  title: z.string().max(65536),
  subtitle: z.string().max(65536),
  text: z.string().max(262144),
});
const batch = z.strictObject({
  deviceId: z.string().min(1),
  items: z.array(notification).min(1).max(200),
});
export const manifest = {
  id: 'windows-notifications',
  name: 'Windows 通知',
  description: '将本机应用通知同步给 PA，用于判断是否需要跟进。',
  localization: {
    defaultLocale: 'zh-CN',
    translations: {
      en: {
        name: 'Windows notifications',
        description:
          'Sync notifications from selected Windows apps so your assistant can identify items that need follow-up.',
      },
    },
  },
  kind: 'channel',
  version: '0.0.0',
  contractVersion: 1,
  implementation: 'experimental',
} as const satisfies PluginManifest;

export function createWindowsChannel(config: { deviceId: string }): ChannelPluginDefinition {
  if (!config.deviceId) throw new Error('windows_source_scope_required');
  return {
    manifest,
    presentation: {
      logo:
        'data:image/svg+xml,' +
        encodeURIComponent(
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path fill="currentColor" d="M3 5h26v18H3zM11 26h10v2H11z"/></svg>',
        ),
      name: manifest.name,
      description: manifest.description,
      summary: '仅同步所选应用的新通知，无法获取已清除或未推送的消息。',
      sources: [{ id: 'notification-center', name: '系统通知', icon: 'notification' }],
      abilities: ['接收订阅应用的通知预览'],
      permissions: ['Windows 通知访问权限'],
      deviceCapability: 'system-notifications',
      localization: {
        defaultLocale: 'zh-CN',
        translations: {
          en: {
            name: 'Windows notifications',
            description: manifest.localization.translations.en.description,
            summary:
              'Only new notifications from selected apps are shared. Cleared or undelivered notifications are skipped.',
            sourceNames: { 'notification-center': 'System notifications' },
            abilities: ['Receive previews from subscribed apps'],
            permissions: ['Windows notification access'],
          },
        },
      },
    },
    async create(host) {
      let started = false;
      return {
        account: () => 'Windows',
        capabilities: () => ({ ingress: ['device'], outbound: false, resumable: true }),
        async start() {
          started = true;
        },
        async stop() {
          started = false;
        },
        async deliver() {
          throw new ChannelError('unsupported');
        },
        async receive(value) {
          if (!started) throw new ChannelError('not_connected');
          const parsed = batch.safeParse(value);
          if (!parsed.success || parsed.data.deviceId !== config.deviceId)
            throw new ChannelError('invalid_input');
          const receipts = [];
          for (const item of parsed.data.items) {
            receipts.push(
              await host.publish({
                request_id: `windows:${config.deviceId}:${item.id}`,
                timestamp: item.timestamp,
                client: {
                  os: 'windows',
                  app: item.appId,
                  detail: {
                    device_id: config.deviceId,
                    ...(item.appName ? { app_name: item.appName } : {}),
                    source: 'notification-center',
                    content_kind: 'notification_preview',
                  },
                },
                body: { title: item.title, subtitle: item.subtitle, text: item.text },
              }),
            );
          }
          return receipts;
        },
      };
    },
  };
}

const configSchema = z.strictObject({
  connectionId: z.literal('windows-local'),
  deviceId: z.uuid(),
});
export const channelPlugin: ChannelPluginFactory = {
  id: 'windows',
  desktop: {
    async bundle() {},
    async prepare(value) {
      return configSchema.parse(value ?? { connectionId: 'windows-local', deviceId: randomUUID() });
    },
  },
  async configure(value) {
    const config = configSchema.parse(value);
    return singleApplication({
      registration: {
        connectionId: config.connectionId,
        enabledByDefault: false,
        plugin: createWindowsChannel(config),
      },
      async close() {},
    });
  },
};
