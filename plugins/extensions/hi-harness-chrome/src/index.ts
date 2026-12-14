import type { PluginDefinition } from '@hi-harness/plugin-sdk';
import { browserToolDefinition } from './definition.js';
export { browserToolDefinition };
export { browserActivityChannel, browserActivityManifest } from './activity.js';
export const hiHarnessChromePlugin = {
  manifest: {
    id: 'hi-harness-chrome',
    kind: 'extension',
    name: 'hi harness for Chrome',
    version: '1.0.0',
    description: 'Use your paired browser extension to read pages and preview text.',
    localization: {
      defaultLocale: 'en',
      translations: {
        'zh-CN': {
          name: '小嗨浏览器助手',
          description: '连接已安装的浏览器扩展，读取页面并原位预览文字。',
        },
      },
    },
    contractVersion: 1,
    implementation: 'implemented',
    capabilities: ['tools:register'],
  },
  tools: [browserToolDefinition],
  // The distribution binds the declared tool to its local connection when one is installed.
  async create() {},
} satisfies PluginDefinition;

export const hiHarnessChromeManifest = hiHarnessChromePlugin.manifest;
