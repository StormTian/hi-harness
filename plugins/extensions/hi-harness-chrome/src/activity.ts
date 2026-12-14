import {
  ApplicationError,
  ChannelError,
  type Event,
  type EventReceipt,
  type RequestContext,
} from '@hi-harness/contracts';
import { singleApplication, type ChannelPluginFactory } from '@hi-harness/plugin-sdk';

const connectionId = 'chrome-activity';
export const browserActivityManifest = {
  id: connectionId,
  kind: 'channel',
  name: 'Browser activity',
  version: '1.0.0',
  description: 'Receives browsing recaps from the paired Chrome extension.',
  contractVersion: 1,
  implementation: 'implemented',
} as const;

export interface BrowserActivityChannel {
  publishFromSource(
    context: RequestContext,
    id: string,
    event: Event,
    options: { expectedPluginId: string; signal: AbortSignal },
  ): Promise<EventReceipt>;
  disconnect(
    context: RequestContext,
    id: string,
    options: { expectedPluginId: string },
  ): Promise<void>;
  list?(context: RequestContext): Promise<readonly { connectionId: string; pluginId?: string }[]>;
}

export async function publishBrowserActivity(
  channel: BrowserActivityChannel | undefined,
  context: RequestContext,
  event: Event,
  signal: AbortSignal,
) {
  if (!channel) throw new ApplicationError('unavailable', 'Browser activity channel unavailable');
  return channel.publishFromSource(context, connectionId, event, {
    expectedPluginId: browserActivityManifest.id,
    signal,
  });
}

export async function disconnectBrowserActivity(
  channel: BrowserActivityChannel | undefined,
  context: RequestContext,
) {
  if (!channel) return;
  if (channel.list) {
    const connections = await channel.list(context);
    const owned = connections.some(
      (entry) =>
        entry.connectionId === connectionId &&
        (entry.pluginId === undefined || entry.pluginId === browserActivityManifest.id),
    );
    if (!owned) return;
  }
  try {
    await channel.disconnect(context, connectionId, {
      expectedPluginId: browserActivityManifest.id,
    });
  } catch (error) {
    if (
      error instanceof ChannelError &&
      ['not_found', 'not_connected', 'invalid_input'].includes(error.code)
    )
      return;
    throw error;
  }
}

export const browserActivityChannel: ChannelPluginFactory = {
  id: connectionId,
  configurationOptional: true,
  async configure() {
    return singleApplication({
      registration: {
        connectionId,
        plugin: {
          manifest: browserActivityManifest,
          async create() {
            return {
              capabilities: () => ({ ingress: ['device'], outbound: false, resumable: true }),
              async start() {},
              async stop() {},
              async deliver() {
                throw new ChannelError('unsupported');
              },
            };
          },
        },
      },
      async close() {},
    });
  },
};
