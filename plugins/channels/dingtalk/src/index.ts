import { singleApplication } from '@hi-harness/plugin-sdk';
import { join, resolve } from 'node:path';
import { ChannelError, type PluginManifest } from '@hi-harness/contracts';
import { listDirectories } from '@hi-harness/fs';
import type { ChannelPluginFactory } from '@hi-harness/plugin-sdk';
import { z } from 'zod';
import { tools } from './tools.js';
import { multiAccountAdapter } from './accounts.js';
import { desktopDingTalkAccounts, dwsSession, findDws } from './desktop-accounts.js';
export { settingsPlugin } from './settings-plugin.js';
const config = z.strictObject({ directory: z.string().min(1) });
export const manifest = {
  id: 'dingtalk',
  name: '钉钉',
  description: '收发钉钉消息和邮件，查询会话和云文档。',
  localization: {
    defaultLocale: 'zh-CN',
    translations: {
      en: {
        name: 'DingTalk',
        description:
          'Send and receive DingTalk messages and email, and read chats and cloud documents.',
      },
    },
  },
  kind: 'channel',
  version: '0.0.0',
  contractVersion: 1,
  implementation: 'experimental',
} as const satisfies PluginManifest;

export const channelPlugin: ChannelPluginFactory = {
  id: manifest.id,
  desktop: {
    async bundle() {},
    async prepare(_value, { directory }) {
      return { directory: join(directory, 'collector/dingtalk') };
    },
  },
  async configure(value, { baseDirectory }) {
    const directory = resolve(baseDirectory, config.parse(value).directory);
    const accounts = desktopDingTalkAccounts(directory);
    return singleApplication({
      registration: {
        connectionId: 'dingtalk',
        managementHttp: { path: '/accounts', handle: accounts.handle },
        enabledByDefault: true,
        syncGroups: [
          { id: 'messages', sourceIds: ['dingtalk.im'] },
          { id: 'oa', sourceIds: ['dingtalk.oa'] },
          { id: 'todo', sourceIds: ['dingtalk.todo'] },
          { id: 'calendar', sourceIds: ['dingtalk.calendar'] },
          { id: 'mail', sourceIds: ['dingtalk.mail'] },
        ],
        plugin: {
          manifest,
          toolExposure: 'direct',
          tools,
          presentation: {
            nativeOnly: true,
            name: manifest.name,
            description: manifest.description,
            summary: manifest.description,
            // 钉钉标志取自 Ant Design Icons 的 dingding，白底和圆角由宿主统一绘制。
            logo:
              'data:image/svg+xml,' +
              encodeURIComponent(
                '<svg xmlns="http://www.w3.org/2000/svg" viewBox="64 64 896 896"><path fill="#0089FF" d="M573.7 252.5C422.5 197.4 201.3 96.7 201.3 96.7c-15.7-4.1-17.9 11.1-17.9 11.1-5 61.1 33.6 160.5 53.6 182.8 19.9 22.3 319.1 113.7 319.1 113.7S326 357.9 270.5 341.9c-55.6-16-37.9 17.8-37.9 17.8 11.4 61.7 64.9 131.8 107.2 138.4 42.2 6.6 220.1 4 220.1 4s-35.5 4.1-93.2 11.9c-42.7 5.8-97 12.5-111.1 17.8-33.1 12.5 24 62.6 24 62.6 84.7 76.8 129.7 50.5 129.7 50.5 33.3-10.7 61.4-18.5 85.2-24.2L565 743.1h84.6L603 928l205.3-271.9H700.8l22.3-38.7c.3.5.4.8.4.8S799.8 496.1 829 433.8l.6-1h-.1c5-10.8 8.6-19.7 10-25.8 17-71.3-114.5-99.4-265.8-154.5z"/></svg>',
              ),
            sources: [
              { id: 'dingtalk.oa', name: '审批动态', icon: 'document', eventApp: 'dingtalk.oa' },
              {
                id: 'dingtalk.todo',
                name: '待办动态',
                icon: 'document',
                eventApp: 'dingtalk.todo',
              },
              {
                id: 'dingtalk.calendar',
                name: '日历动态',
                icon: 'calendar',
                eventApp: 'dingtalk.calendar',
              },
              { id: 'dingtalk.mail', name: '钉钉邮箱', icon: 'mail', eventApp: 'dingtalk.mail' },
              { id: 'dingtalk.im', name: '钉钉消息', icon: 'message', eventApp: 'dingtalk.im' },
            ],
            abilities: [
              '后台接收新邮件，搜索收件箱并阅读正文',
              '按你的要求发送邮件并抄送收件人',
              '接收单聊和群聊新消息',
              '按你的要求发送文本消息',
              '查询会话消息与云文档',
            ],
            permissions: [
              '访问当前账号的钉钉托管邮箱，读取邮件并以所选邮箱发送邮件',
              '读取当前账号的通讯录、会话、消息和文档',
              '以当前账号发送消息',
            ],
            localization: {
              defaultLocale: 'zh-CN',
              translations: {
                en: {
                  name: 'DingTalk',
                  description: manifest.localization.translations.en.description,
                  summary: manifest.localization.translations.en.description,
                  sourceNames: {
                    'dingtalk.oa': 'Approval updates',
                    'dingtalk.todo': 'Task updates',
                    'dingtalk.calendar': 'Calendar changes',
                    'dingtalk.mail': 'DingTalk Mail',
                    'dingtalk.im': 'DingTalk messages',
                  },
                  abilities: [
                    'Receive new email, search the inbox, and read message bodies',
                    'Send email and copy recipients on request',
                    'Receive new direct and group messages',
                    'Send text messages on request',
                    'Query conversations and cloud documents',
                  ],
                  permissions: [
                    'Access your DingTalk-hosted mailboxes to read email and send from the selected mailbox',
                    'Read contacts, chats, messages and documents accessible to this account',
                    'Send messages as this account',
                  ],
                },
              },
            },
          },
          async create(host) {
            const { session, env } = dwsSession(directory, host.request.scope);
            return multiAccountAdapter(host, env, async () => {
              if (!(await listDirectories(session)).includes('config'))
                throw new ChannelError('not_connected');
              const cli = await findDws(directory, env, host.signal).catch(() => undefined);
              if (!cli) throw new ChannelError('not_connected');
              return cli;
            });
          },
        },
      },
      close: accounts.close,
    });
  },
};
