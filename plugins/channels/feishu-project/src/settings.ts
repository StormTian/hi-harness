import { ApplicationError, ChannelError } from '@hi-harness/contracts';
import type { PluginDefinition } from '@hi-harness/plugin-sdk';
import { z } from 'zod';

export const settingsPlugin: PluginDefinition = {
  manifest: {
    id: 'feishu-project-settings',
    name: '飞书项目连接设置',
    description: '管理飞书项目 MCP 连接（远程或本地 Meegle CLI）、写工具权限与关注空间。',
    kind: 'extension',
    version: '0.0.0',
    contractVersion: 1,
    implementation: 'implemented',
    capabilities: ['http:register', 'channels:manage'],
    localization: {
      defaultLocale: 'zh-CN',
      translations: {
        en: {
          name: 'Feishu Project connection settings',
          description:
            'Configure Feishu Project MCP (remote or local Meegle CLI), write tool permissions, and watched spaces.',
        },
      },
    },
  },
  async create(api) {
    api.http.register({
      method: 'POST',
      path: '/manage',
      handle: async ({ body }) => {
        const parsed = z
          .object({ connectionId: z.literal('feishu-project') })
          .catchall(z.json())
          .safeParse(body);
        if (!parsed.success) {
          throw new ApplicationError('invalid_request', '需要飞书项目连接。');
        }
        const { connectionId, ...payload } = parsed.data;
        try {
          return await api.channels.request(connectionId, 'POST', '/manage', {
            query: {},
            body: payload,
          });
        } catch (error) {
          if (error instanceof ChannelError) {
            if (error.code === 'invalid_input') {
              throw new ApplicationError(
                'invalid_request',
                error.toolMessage ?? '飞书项目配置参数无效。',
              );
            }
            if (error.code === 'unauthorized') {
              throw new ApplicationError(
                'forbidden',
                '飞书项目 MCP 鉴权失败，请检查令牌或插件密钥。',
              );
            }
            if (error.code === 'unavailable') {
              throw new ApplicationError(
                'unavailable',
                '无法连接飞书项目 MCP，请检查地址或本机命令。',
              );
            }
          }
          throw error;
        }
      },
    });
  },
};
