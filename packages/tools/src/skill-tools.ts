import { z } from 'zod';
import type { JsonValue, RequestContext, ToolDefinition, ToolOrigin } from '@hi-harness/contracts';
import type { ToolResult, ToolService } from './api.js';

const skillInput = z.strictObject({
  name: z
    .string()
    .min(1)
    .describe(
      '技能名称，或执行器技能目录中 SKILL.md 的绝对路径。原生目录、插件或自定义位置的技能可直接使用其提供的文件路径，无需安装到 hi harness。',
    ),
  path: z
    .string()
    .min(1)
    .optional()
    .describe('技能目录内的相对路径，例如 playbooks/advance.md；省略时读取 SKILL.md。'),
});

export const skillToolDefinitions: readonly ToolDefinition[] = [
  {
    name: 'skill',
    description:
      '读取技能说明。hi harness 技能和本机个人技能可按名称读取；执行器原生目录、插件和自定义位置中的技能，使用其 SKILL.md 绝对路径作为 name。先读 SKILL.md，再用 path 读取该技能内的相对文件。只读取文件，不安装、启用或执行技能；hi harness 中明确停用的技能保持停用。',
    inputSchema: (({ $schema: _schema, ...schema }) => schema)(
      z.toJSONSchema(skillInput, { io: 'input' }),
    ) as JsonValue,
  },
];

/** The host resolves the caller's workspace; reading and path checks belong to @hi-harness/skills. */
export function createSkillToolService(options: {
  read(
    context: RequestContext,
    name: string,
    path?: string,
    origin?: ToolOrigin,
  ): Promise<string | { content: string; skillRoot: string }>;
}): ToolService {
  return {
    async list() {
      return skillToolDefinitions.map((tool) => ({ ...tool }));
    },
    async invoke(context, invocation): Promise<ToolResult> {
      const result = (output: JsonValue, isError: boolean): ToolResult => ({
        callId: invocation.callId,
        isError,
        output,
      });
      if (invocation.name !== 'skill') return result({ error: 'unknown_tool' }, true);
      const parsed = skillInput.safeParse(invocation.input);
      if (!parsed.success) return result({ error: 'invalid_input' }, true);
      try {
        const doc = await options.read(
          context,
          parsed.data.name,
          parsed.data.path,
          invocation.origin,
        );
        return result(typeof doc === 'string' ? { content: doc } : doc, false);
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === 'skill_not_found')
          return result(
            {
              error: code,
              message:
                '请使用当前技能目录提供的名称或 SKILL.md 路径，不凭记忆猜测技能名；来源查询使用当前实际可用的来源工具。',
            },
            true,
          );
        if (code === 'invalid_path' || code === 'file_not_found')
          return result({ error: code }, true);
        throw error;
      }
    },
  };
}
