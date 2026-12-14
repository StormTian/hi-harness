import type { ChannelPresentation } from '@hi-harness/contracts';

export const presentation = {
  name: 'macOS 通知',
  description: '这台 Mac 上的新通知',
  summary: '接收已订阅应用的新通知，包括标题、内容和来源应用。',
  logo:
    'data:image/svg+xml,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" fill="none" stroke="#202020" stroke-width="2" stroke-linejoin="round"><rect x="4" y="5" width="24" height="18" rx="2"/><path d="M11 28h10m-5-5v5"/></svg>',
    ),
  sources: [{ id: 'notification-center', name: '系统通知', icon: 'notification' }],
  abilities: ['查看和搜索已采集的通知'],
  permissions: ['完全磁盘访问权限'],
  localization: {
    defaultLocale: 'zh-CN',
    translations: {
      en: {
        name: 'macOS notifications',
        description: 'New notifications on this Mac',
        summary:
          'Receive new notifications from subscribed apps, including their title, content, and source.',
        sourceNames: { 'notification-center': 'System notifications' },
        abilities: ['View and search collected notifications'],
        permissions: ['Full Disk Access'],
      },
    },
  },
  deviceCapability: 'system-notifications',
} as const satisfies ChannelPresentation;
