import { ApplicationError, type JsonValue } from '@hi-harness/contracts';
import type { PluginDefinition, PluginRegistration } from '@hi-harness/plugin-sdk';

function object(value: JsonValue): Record<string, JsonValue> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new ApplicationError('invalid_request', 'Expected a JSON object');
  return value as Record<string, JsonValue>;
}
function string(value: Record<string, JsonValue>, name: string) {
  if (typeof value[name] !== 'string')
    throw new ApplicationError('invalid_request', 'Missing string: ' + name);
  return value[name];
}

/** Development fixture. Listed in the default installation catalog; disabled by default. */
export const devtoolsPlugin: PluginDefinition = {
  manifest: {
    id: 'debug-tools',
    name: '插件调试工具',
    description: '开发调试示例，提供插件状态页面与连接页标签，用于验证消息推送、提示词和存储扩展。',
    localization: {
      defaultLocale: 'zh-CN',
      translations: {
        en: {
          name: 'Plugin debugging tools',
          description:
            'Example status page and connection tab for testing message delivery, prompts, and storage extensions.',
        },
      },
    },
    kind: 'extension',
    version: '0.1.0',
    contractVersion: 1,
    implementation: 'experimental',
    capabilities: [
      'http:register',
      'conversation:push',
      'prompt:transform',
      'storage:read',
      'storage:write',
      'storage:intercept',
    ],
  },
  async create(api) {
    const prefix = api.config['promptPrefix'] ?? '[DEBUG PLUGIN]';
    const block = api.config['blockWrites'] ?? false;
    if (typeof prefix !== 'string' || prefix.length > 2000 || typeof block !== 'boolean')
      throw new ApplicationError(
        'invalid_request',
        'Expected promptPrefix string and blockWrites boolean',
      );
    let reads = 0;
    let writes = 0;
    api.http.register({
      method: 'GET',
      path: '/status',
      async handle() {
        return { body: { fixture: true, promptPrefix: prefix, reads, writes } };
      },
    });
    api.http.register({
      method: 'POST',
      path: '/push',
      async handle(request) {
        const input = object(request.body);
        const message = await api.conversations.push({
          conversationId: string(input, 'conversationId'),
          messageKey: string(input, 'messageKey'),
          text: string(input, 'text'),
        });
        return { status: 201, body: message as unknown as JsonValue };
      },
    });
    api.prompts.transform(async (prompt) =>
      prompt.id === 'conversation.main' ? prefix + '\n' + prompt.text : prompt.text,
    );
    api.storage.intercept({
      collections: ['plugin:debug-tools'],
      async beforeWrite(input) {
        if (block) throw new Error('Write rejected by debug plugin configuration');
        writes++;
        return { ...object(input.value), _debugWrite: true };
      },
      async afterRead(input) {
        reads++;
        return input.record ? { ...object(input.record.value), _debugRead: true } : null;
      },
    });
    api.http.register({
      method: 'GET',
      path: '/storage',
      async handle(request) {
        return {
          body: (await api.storage.get(request.query['id'] ?? 'sample')) as unknown as JsonValue,
        };
      },
    });
    api.http.register({
      method: 'POST',
      path: '/storage',
      async handle(request) {
        const input = object(request.body);
        const revision = input['expectedRevision'];
        if (
          revision !== null &&
          (!Number.isInteger(revision) || typeof revision !== 'number' || revision < 1)
        )
          throw new ApplicationError(
            'invalid_request',
            'expectedRevision must be null or a positive integer',
          );
        return {
          body: (await api.storage.put({
            id: string(input, 'id'),
            expectedRevision: revision as number | null,
            value: object(input['value'] ?? null),
          })) as unknown as JsonValue,
        };
      },
    });
  },
};
export const devtoolsRegistration: PluginRegistration = {
  definition: devtoolsPlugin,
  grants: devtoolsPlugin.manifest.capabilities!,
  storageCollections: ['plugin:debug-tools'],
};
