import { ApplicationError, ChannelError } from '@hi-harness/contracts';
import type { PluginDefinition } from '@hi-harness/plugin-sdk';
export const settingsPlugin: PluginDefinition = {
  manifest: {
    id: 'dingtalk-settings',
    name: '钉钉设置',
    description: '钉钉消息订阅与操作权限',
    kind: 'extension',
    version: '0.0.1',
    contractVersion: 1,
    implementation: 'implemented',
    localization: {
      defaultLocale: 'zh-CN',
      translations: {
        en: {
          name: 'DingTalk settings',
          description: 'DingTalk subscriptions and operation permissions',
        },
      },
    },
    capabilities: ['channels:manage', 'http:register'],
  },
  async create(api) {
    api.http.register({
      method: 'POST',
      path: '/accounts',
      handle: ({ body }) =>
        api.channels.request('dingtalk', 'POST', '/accounts', { query: {}, body }),
    });
    for (const section of ['subscriptions', 'permissions']) {
      const path = '/' + section;
      for (const method of ['GET', 'POST'] as const)
        api.http.register({
          method,
          path,
          async handle({ body }) {
            try {
              return await api.channels.request('dingtalk', method, path, { query: {}, body });
            } catch (error) {
              if (error instanceof ChannelError && error.code === 'not_connected')
                return { body: { connected: false } };
              if (error instanceof ChannelError && error.code === 'invalid_input')
                throw new ApplicationError('invalid_request', 'Invalid DingTalk setting');
              throw error;
            }
          },
        });
    }
  },
};
