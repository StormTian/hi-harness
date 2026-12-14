import { singleApplication } from '@hi-harness/plugin-sdk';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import type { ChannelPluginFactory } from '@hi-harness/plugin-sdk';
import { createMacosChannel } from './channel.js';

const schema = z.strictObject({
  connectionId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
  deviceId: z.string().min(1),
  enabledByDefault: z.boolean().default(true),
});
export const channelPlugin: ChannelPluginFactory = {
  id: 'macos',
  desktop: {
    async bundle() {},
    async prepare(value) {
      return schema.parse(value ?? { connectionId: 'macos-local', deviceId: randomUUID() });
    },
  },
  async configure(value) {
    const config = schema.parse(value);
    return singleApplication({
      registration: {
        connectionId: config.connectionId,
        enabledByDefault: config.enabledByDefault,
        plugin: createMacosChannel(config),
      },
      async close() {},
    });
  },
};
