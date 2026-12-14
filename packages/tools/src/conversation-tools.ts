import { z } from 'zod';
import {
  ApplicationError,
  OutputRecheckSchema,
  OutputActionSchema,
  outputReasons,
  type JsonValue,
  type OutputInput,
  type OutputService,
  type ToolDefinition,
} from '@hi-harness/contracts';
import type { ToolService } from './api.js';
import { askUserInputSchema, formCardInput } from './card-tools.js';
import { presentArtifactsInput } from './artifact-tools.js';

export const outputInput = z.strictObject({
  content: z.discriminatedUnion('type', [
    z.strictObject({
      type: z.literal('text'),
      text: z.string().trim().min(1).max(4000),
      purpose: z.literal('human_task_proposal').optional(),
    }),
    z.strictObject({ type: z.literal('questionnaire'), data: askUserInputSchema }),
    z.strictObject({ type: z.literal('form'), data: formCardInput }),
    z.strictObject({ type: z.literal('artifacts'), data: presentArtifactsInput }),
    z.strictObject({
      type: z.literal('external'),
      channelId: z.string().min(1).max(100),
      data: z.json(),
    }),
  ]),
  itemRef: z
    .strictObject({ type: z.enum(['task', 'goal', 'event']), id: z.string().min(1).max(256) })
    .optional(),
  reason: z.enum(outputReasons).optional(),
  recheck: OutputRecheckSchema.optional(),
  actions: z.array(OutputActionSchema).min(2).max(8).optional(),
  changeSummary: z.string().max(2000).optional(),
  evidenceRefs: z.array(z.string().max(512)).max(10).optional(),
  latestUsefulAt: z.iso.datetime({ offset: true }).optional(),
});
const query = z.strictObject({ requestId: z.string().min(1).max(256) });
const jsonSchema = (schema: z.ZodType) => {
  const { $schema: _schema, ...value } = z.toJSONSchema(schema);
  return value as JsonValue;
};
export const conversationToolDefinitions: readonly ToolDefinition[] = [
  {
    name: 'request_output',
    description:
      '向用户交付文本、问卷、表单或产物的唯一入口。直接回复即时交付，后台主动输出由宿主审核与安排。content 保留完整事实、用户影响和必要行动。reason 声明原因：direct_reply 直接答复、mention_needs_reply 催本人回复点名、task_followup 跟进待办、update 进展或结果、authorized_external 授权外发。催回复默认从原渠道复核，优先用 event 类型 itemRef 指向来源事件；同批多条点名时在可选 recheck 指明 sourceApp、messageId，关联其他事项时补 eventId。群求助或原私聊也可指定原消息核实。混合提醒可用 actions 分项，给每项稳定 id、action、独立成段的 text 和必要的 recheck、latestUsefulAt；按顺序用空行拼成 content.text，链接及上下文放在对应段内。单项时直接填写 content 和可用的 latestUsefulAt。用 itemRef 关联事项、changeSummary 说明新增信息、evidenceRefs 引用依据（会话材料可用消息 ID），不自行声明授权或紧急豁免。accepted/deferred 不等于已发送，审核决定及后续投递状态由宿主回传原会话。文件链接使用完整绝对路径。',
    inputSchema: jsonSchema(outputInput.required({ reason: true })),
  },
];
export function createOutputToolService(
  service: Pick<OutputService, 'request' | 'get' | 'channels'>,
): ToolService {
  return {
    async list(context) {
      const channels = (await service.channels(context)).filter((c) =>
        c.purposes.includes('authorized_external'),
      );
      return conversationToolDefinitions.map((tool) =>
        tool.name === 'request_output' && channels.length
          ? {
              ...tool,
              description:
                tool.description +
                '\n已注册外发渠道（须有宿主绑定授权；content.type=external，channelId 与 data 按声明）：' +
                JSON.stringify(channels),
            }
          : tool,
      );
    },
    async invoke(context, invocation) {
      const fail = (error: string, message?: string) => ({
        callId: invocation.callId,
        isError: true,
        output: { error, ...(message ? { message } : {}) },
      });
      if (!['request_output', 'get_output_result'].includes(invocation.name))
        return fail('unknown_tool');
      if (!invocation.origin) return fail('managed_run_required');
      try {
        const output =
          invocation.name === 'get_output_result'
            ? await service.get(context, query.parse(invocation.input).requestId)
            : await service.request(context, outputInput.parse(invocation.input) as OutputInput, {
                origin: invocation.origin,
                callId: invocation.callId,
              });
        return {
          callId: invocation.callId,
          isError: false,
          output: output as unknown as JsonValue,
        };
      } catch (error) {
        if (error instanceof z.ZodError) return fail('invalid_input', error.message);
        if (error instanceof ApplicationError) return fail(error.code, error.message);
        throw error;
      }
    },
  };
}
