import { z } from 'zod';
import { ApplicationError, type JsonValue } from '@hi-harness/contracts';
import type { ToolService, WorkspaceReadToolServiceOptions } from './api.js';

const workspaceInput = z.strictObject({ path: z.string().min(1) });

/** The host selects authorized roots; this tool never grants arbitrary local file access. */
export function createWorkspaceReadToolService(
  options: WorkspaceReadToolServiceOptions,
): ToolService {
  return {
    async list() {
      return [
        {
          name: 'workspace_read',
          description:
            '读取 hi harness 本机工作材料。path 为当前 PA 工作空间、已授权 Goal 工作目录内的绝对文件路径（Goal 目录从 goals_get/list 的 workspace 取得），或当前身份的子 Agent 完成回执提供的结果文件路径。只读 UTF-8 普通文件，最多 1 MiB；拒绝目录、符号链接和越界路径。不走云端 read 或远端审批，不执行脚本；技能及其附属资料使用 skill 工具，Goal/Task/Progress 最新状态使用领域工具。',
          inputSchema: z.toJSONSchema(workspaceInput, {
            target: 'draft-7',
            io: 'input',
          }) as JsonValue,
        },
      ];
    },
    async invoke(context, call) {
      const result = (output: JsonValue, isError = false) => ({
        callId: call.callId,
        isError,
        output,
      });
      if (call.name !== 'workspace_read') return result({ error: 'unknown_tool' }, true);
      const parsed = workspaceInput.safeParse(call.input);
      if (!parsed.success) return result({ error: 'invalid_input' }, true);
      try {
        return result({ content: await options.read(context, parsed.data.path) });
      } catch (error) {
        if (error instanceof ApplicationError) return result({ error: error.code }, true);
        throw error;
      }
    },
  };
}
