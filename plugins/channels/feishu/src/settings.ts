import { ApplicationError, ChannelError } from '@hi-harness/contracts';
import type { PluginDefinition } from '@hi-harness/plugin-sdk';
import { z } from 'zod';

export const settingsPlugin: PluginDefinition = {
  manifest: {
    id: 'feishu-settings',
    name: '飞书连接设置',
    description: '管理飞书工具权限、消息关注和文档关注。',
    kind: 'extension',
    version: '0.0.0',
    contractVersion: 1,
    implementation: 'implemented',
    capabilities: ['http:register', 'channels:manage'],
    localization: {
      defaultLocale: 'zh-CN',
      translations: {
        en: {
          name: 'Feishu connection settings',
          description: 'Manage tool permissions, message preferences and watched documents.',
        },
      },
    },
  },
  async create(api) {
    const routes = {
      '/permissions': 'GET',
      '/permissions/set': 'POST',
      '/watch': 'GET',
      '/watch/add': 'POST',
      '/watch/remove': 'POST',
      '/notices': 'GET',
      '/message-priority': 'GET',
      '/message-priority/candidates': 'GET',
      '/message-priority/set': 'POST',
    } as const;
    for (const [path, method] of Object.entries(routes)) {
      api.http.register({
        method: 'POST',
        path,
        handle: async ({ body }) => {
          const input = z
            .object({ connectionId: z.literal('feishu') })
            .catchall(z.json())
            .safeParse(body);
          if (!input.success) throw new ApplicationError('invalid_request', '需要飞书连接。');
          const { connectionId, ...params } = input.data;
          try {
            return await api.channels.request(connectionId, method, path, {
              query: {},
              body: params,
            });
          } catch (error) {
            if (error instanceof ChannelError && error.code === 'invalid_input')
              throw new ApplicationError(
                'invalid_request',
                path.startsWith('/permissions')
                  ? '工具权限参数无效。'
                  : path.startsWith('/message-priority')
                    ? '消息关注参数无效。'
                    : '请粘贴飞书 Docx、Wiki 节点或文件夹链接。',
              );
            if (error instanceof ChannelError && error.code === 'not_connected')
              throw new ApplicationError('conflict', '请先连接飞书。');
            throw error;
          }
        },
      });
    }
  },
};
