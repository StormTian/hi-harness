import { randomUUID } from 'node:crypto';
import {
  ChannelError,
  type ChannelPresentation,
  type Event,
  type PluginManifest,
} from '@hi-harness/contracts';
import type { ChannelPluginFactory } from '@hi-harness/plugin-sdk';

export const manifest = {
  id: 'webhook',
  name: 'Webhook',
  description: 'Receive JSON events from your scripts and services over HTTP.',
  localization: {
    defaultLocale: 'en',
    translations: {
      'zh-CN': { name: 'Webhook', description: '通过 HTTP 接收脚本和服务发送的 JSON 事件。' },
    },
  },
  kind: 'channel',
  version: '0.0.0',
  contractVersion: 1,
  implementation: 'experimental',
} as const satisfies PluginManifest;

const presentation: ChannelPresentation = {
  userCreated: true,
  name: manifest.name,
  description: manifest.description,
  summary: manifest.description,
  logo:
    'data:image/svg+xml,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none" stroke="#087f70" stroke-width="2.6" stroke-linecap="round"><path d="M13 13a6 6 0 1 1 9-5M16 8 8 22m6 0a6 6 0 1 1-9-5m3 5h16m-3-5a6 6 0 1 1-1 10m4-5-5-9"/></svg>',
    ),
  sources: [{ id: 'events', name: 'HTTP events', icon: 'message', eventApp: manifest.id }],
  abilities: [],
  permissions: [],
  localization: {
    defaultLocale: 'en',
    translations: {
      'zh-CN': {
        description: manifest.localization.translations['zh-CN'].description,
        summary: manifest.localization.translations['zh-CN'].description,
        sourceNames: { events: 'HTTP 事件' },
      },
    },
  },
};

export const channelPlugin: ChannelPluginFactory = {
  id: manifest.id,
  configurationOptional: true,
  async configure() {
    return {
      manifest,
      async applications(_context, { applicationId, search = '', category }) {
        const matches =
          !category &&
          (!applicationId || applicationId === manifest.id) &&
          [
            manifest.name,
            manifest.description,
            manifest.localization.translations['zh-CN'].description,
          ].some((value) => value.toLowerCase().includes(search.toLowerCase()));
        return {
          applications: matches
            ? [{ pluginId: manifest.id, applicationId: manifest.id, presentation }]
            : [],
          categories: [],
        };
      },
      bind(_context, applicationId, connectionId) {
        if (applicationId !== manifest.id) throw new ChannelError('invalid_input');
        return {
          connectionId,
          plugin: {
            manifest,
            presentation,
            async create(host) {
              return {
                capabilities: () => ({ ingress: ['webhook'], outbound: false, resumable: false }),
                async start() {},
                async stop() {},
                async deliver() {
                  throw new ChannelError('unsupported');
                },
                async receive(body) {
                  const id =
                    body && typeof body === 'object' && 'event_id' in body && body.event_id;
                  const receipt = await host.publish({
                    request_id: typeof id === 'string' && id.length ? id : randomUUID(),
                    timestamp: new Date().toISOString(),
                    client: {
                      os: 'service',
                      app: manifest.id,
                      detail: { app_name: manifest.name },
                    },
                    body: body as Event['body'],
                  });
                  return [receipt];
                },
              };
            },
          },
        };
      },
      async close() {},
    };
  },
};
