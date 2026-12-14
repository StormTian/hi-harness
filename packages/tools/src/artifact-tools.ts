import { z } from 'zod';
import {
  ApplicationError,
  type JsonValue,
  type RequestContext,
  type ToolDefinition,
  type ToolOrigin,
  type SavedConversationArtifact,
} from '@hi-harness/contracts';
import type { ToolService } from './api.js';

export const presentArtifactsInput = z.strictObject({
  artifacts: z
    .array(
      z.strictObject({
        ref: z.string().trim().min(1).max(8192),
        type: z.enum(['doc', 'sheet', 'webpage', 'code', 'image', 'audio', 'app', 'other']),
        title: z.string().trim().min(1).max(256),
        description: z.string().max(2000),
      }),
    )
    .min(1)
    .max(32),
});
export type PresentArtifactsInput = z.infer<typeof presentArtifactsInput>;

export const artifactToolDefinition: ToolDefinition = {
  name: 'present_artifacts',
  description:
    '将本轮创建或实质更新的最终产物登记到当前 hi harness 会话，在本轮提问下展示可点击的产物卡片。通常在最终回复前一起提交；不包含仅阅读的信源、草稿和临时处理文件。ref 使用当前工作目录内文件的原始绝对路径、已交付的 HTTP(S) URL，或 type=app 时的 appCode。title 为用户可读标题，description 为简短说明。宿主绑定会话和身份；成功表示已登记，不表示用户已阅读。不会上传或发布文档，外部链接打开原地址。结果未知时不得重新调用。',
  inputSchema: (({ $schema: _schema, ...schema }) => schema)(
    z.toJSONSchema(presentArtifactsInput),
  ) as JsonValue,
};

export function createArtifactToolService(options: {
  present(
    context: RequestContext,
    input: PresentArtifactsInput,
    call: { origin: ToolOrigin; callId: string },
  ): Promise<SavedConversationArtifact[]>;
}): ToolService {
  return {
    async list() {
      return [artifactToolDefinition];
    },
    async invoke(context, invocation) {
      const fail = (error: string, message?: string) => ({
        callId: invocation.callId,
        isError: true,
        output: { error, ...(message ? { message } : {}) },
      });
      if (invocation.name !== 'present_artifacts') return fail('unknown_tool');
      if (!invocation.origin) return fail('managed_run_required');
      const parsed = presentArtifactsInput.safeParse(invocation.input);
      if (!parsed.success) return fail('invalid_input', parsed.error.message);
      try {
        const artifacts = await options.present(context, parsed.data, {
          origin: invocation.origin,
          callId: invocation.callId,
        });
        return {
          callId: invocation.callId,
          isError: false,
          output: { status: 'saved', artifacts } as JsonValue,
        };
      } catch (error) {
        if (error instanceof ApplicationError) return fail(error.code, error.message);
        throw error;
      }
    },
  };
}
