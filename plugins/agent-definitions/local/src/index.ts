import path from 'node:path';
import { createHash } from 'node:crypto';
import { assertDataScope, dataScopeKey, type DataScope } from '@hi-harness/contracts';
import type { AgentDefineProviderPlugin } from '@hi-harness/plugin-sdk';
import type { LocalAgentConfig, LocalAgentSettings } from './api.js';
export type * from './api.js';

function invalid(field: string): never {
  throw new Error('Invalid hh.json at agent.config.' + field);
}
function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(field);
  return value as Record<string, unknown>;
}
function text(value: unknown, field: string, max: number): string {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > max ||
    /[\u0000-\u001f]/.test(value)
  )
    invalid(field);
  return value;
}
function settings(value: Record<string, unknown>, field: string): LocalAgentSettings {
  return {
    ...(value['name'] === undefined ? {} : { name: text(value['name'], field + '.name', 120) }),
    ...(value['workspaceRoot'] === undefined
      ? {}
      : { workspaceRoot: text(value['workspaceRoot'], field + '.workspaceRoot', 4000) }),
    ...(value['workspace'] === undefined
      ? {}
      : { workspace: text(value['workspace'], field + '.workspace', 4000) }),
    ...(value['soulPath'] === undefined
      ? {}
      : {
          soulPath:
            value['soulPath'] === null ? null : text(value['soulPath'], field + '.soulPath', 4000),
        }),
  };
}

/** Schema validation is owned by this provider, not by the generic file loader. */
export function parseLocalAgentConfig(input: unknown): LocalAgentConfig {
  const raw = object(input, 'root');
  if (
    Object.keys(raw).some(
      (key) => !['name', 'workspaceRoot', 'workspace', 'soulPath', 'overrides'].includes(key),
    )
  )
    invalid('root');
  const overrides = raw['overrides'] === undefined ? [] : raw['overrides'];
  if (!Array.isArray(overrides) || overrides.length > 1000) invalid('overrides');
  const seen = new Set<string>();
  return {
    ...settings(raw, 'defaults'),
    overrides: overrides.map((entry) => {
      const value = object(entry, 'overrides');
      if (
        Object.keys(value).some(
          (key) => !['scope', 'name', 'workspaceRoot', 'workspace', 'soulPath'].includes(key),
        )
      )
        invalid('overrides');
      const scope = object(value['scope'], 'overrides.scope');
      if (Object.keys(scope).some((key) => !['tenantId', 'accountId', 'agentId'].includes(key)))
        invalid('overrides.scope');
      try {
        assertDataScope(scope as unknown as DataScope);
      } catch {
        invalid('overrides.scope');
      }
      const key = dataScopeKey(scope as unknown as DataScope);
      if (seen.has(key)) invalid('overrides: duplicate scope');
      seen.add(key);
      return {
        ...settings(value, 'overrides'),
        scope: structuredClone(scope) as unknown as DataScope,
      };
    }),
  };
}

/** Reads the validated agent section supplied by the host, never the entire hh.json. */
export const localAgentDefinePlugin: AgentDefineProviderPlugin = {
  manifest: {
    id: 'local',
    name: '本地 PA 配置',
    description: '提供 PA 名称、人格指令文件路径和独立工作目录，支持为不同 PA 设置专属配置。',
    kind: 'agent-definition',
    localization: {
      defaultLocale: 'zh-CN',
      translations: {
        en: {
          name: 'Local PA configuration',
          description:
            'Configure an assistant’s name, persona instructions file, and workspace locally.',
        },
      },
    },
    version: '0.1.0',
    contractVersion: 1,
    implementation: 'implemented',
  },
  create({ config, baseDirectory }) {
    const parsed = parseLocalAgentConfig(config);
    if (!path.isAbsolute(baseDirectory)) throw new Error('Expected an absolute config directory');
    const rootPath = (settings: LocalAgentSettings) => {
      if (
        settings.workspaceRoot !== undefined &&
        settings.workspace !== undefined &&
        path.resolve(baseDirectory, settings.workspaceRoot) !==
          path.resolve(baseDirectory, settings.workspace)
      )
        invalid('workspaceRoot conflicts with workspace');
      const root = settings.workspaceRoot ?? settings.workspace;
      return root === undefined ? undefined : path.resolve(baseDirectory, root);
    };
    const defaultRoot = rootPath(parsed) ?? path.resolve(baseDirectory, '.runtime/agents');
    const overrides = new Map(
      parsed.overrides?.map((entry) => [
        dataScopeKey(entry.scope),
        {
          ...entry,
          workspaceRoot: rootPath(entry),
        },
      ]),
    );
    return {
      async resolve(context, { agent }) {
        assertDataScope(context.scope);
        if (agent.agentId !== context.scope.agentId || agent.accountId !== context.scope.accountId)
          throw new Error('Agent definition scope mismatch');
        const key = dataScopeKey(context.scope);
        const override = overrides.get(key);
        const root = override?.workspaceRoot ?? defaultRoot;
        const soulPath = override?.soulPath !== undefined ? override.soulPath : parsed.soulPath;
        return {
          scope: { ...context.scope },
          name:
            override?.name ??
            (agent.agentId === 'default' ? (parsed.name ?? 'hi bot') : agent.name),
          // Scope IDs never become path components (including valid IDs such as '..').
          workspace: path.resolve(
            baseDirectory,
            root,
            createHash('sha256').update(key).digest('hex'),
          ),
          ...(soulPath == null ? {} : { soulPath: path.resolve(baseDirectory, soulPath) }),
        };
      },
    };
  },
};
