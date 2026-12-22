import { ApplicationError, ChannelError } from '@hi-harness/contracts';
import type { PluginDefinition } from '@hi-harness/plugin-sdk';
import { z } from 'zod';

export const settingsPlugin: PluginDefinition = {
  manifest: {
    id: 'mcp-settings',
    name: 'MCP Server Settings',
    description: 'Configure MCP transport, authentication, and tool permissions.',
    kind: 'extension',
    version: '0.0.0',
    contractVersion: 1,
    implementation: 'implemented',
    capabilities: ['http:register', 'channels:manage'],
    localization: {
      defaultLocale: 'en',
      translations: {
        'zh-CN': {
          name: 'MCP 服务设置',
          description: '配置 MCP 传输方式、鉴权凭据和写操作工具权限。',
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
          .object({ connectionId: z.string().trim().min(1).max(128) })
          .catchall(z.json())
          .safeParse(body);
        if (!parsed.success) {
          throw new ApplicationError('invalid_request', 'Missing MCP connection ID.');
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
                error.toolMessage ?? 'Invalid MCP configuration.',
              );
            }
            if (error.code === 'unauthorized') {
              throw new ApplicationError(
                'forbidden',
                'MCP authentication failed. Check your token or credentials.',
              );
            }
            if (error.code === 'unavailable') {
              throw new ApplicationError(
                'unavailable',
                'Could not reach the MCP server. Check the endpoint or command.',
              );
            }
          }
          throw error;
        }
      },
    });
  },
};
