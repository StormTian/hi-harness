import { presentation } from './presentation.js';
import { z } from 'zod';
import { ChannelError, type PluginManifest } from '@hi-harness/contracts';
import type { ChannelPluginDefinition } from '@hi-harness/plugin-sdk';
import type { MacosChannelConfig } from './api.js';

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
  id: 'macos-notifications',
  name: 'macOS 通知',
  description: '将本机应用通知同步给 PA，用于判断是否需要跟进。',
  localization: {
    defaultLocale: 'zh-CN',
    translations: {
      en: {
        name: 'macOS notifications',
        description:
          'Sync notifications from this Mac so your assistant can identify items that need follow-up.',
      },
    },
  },
  kind: 'channel',
  version: '0.0.0',
  contractVersion: 1,
  implementation: 'experimental',
} as const satisfies PluginManifest;

export function createMacosChannel(config: MacosChannelConfig): ChannelPluginDefinition {
  if (!config.deviceId) throw new Error('macos_source_scope_required');
  return {
    manifest,
    presentation,
    async create(host) {
      let started = false;
      return {
        account: () => '这台 Mac',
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
                request_id: `notification:${item.id}`,
                timestamp: item.timestamp,
                client: {
                  os: 'macos',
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
