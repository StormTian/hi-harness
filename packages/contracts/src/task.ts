import { z } from 'zod';
import type { RequestContext } from './common.js';
import type { StringListEdit } from './goal.js';

/**
 * 轻量待办；完成一项 Task 不代表 Goal 已完成。
 * 归属二选一：Goal Session 中创建的归属该 Goal，其他会话创建的归属该会话；由宿主绑定。
 */
export interface Task {
  taskId: string;
  /** 归属的 Goal；与 conversationId 恰有一个非 null。 */
  goalId: string | null;
  /** 归属的会话（主聊等非 Goal 会话）；与 goalId 恰有一个非 null。 */
  conversationId: string | null;
  /**
   * 主要交付责任。human：用户主导或必须亲自完成关键行动，Agent 可在授权内准备和协助；
   * agent：Agent 主导推进交付，用户可阶段性指导和 review，不因此免除用户知情与回执。
   */
  worker: 'human' | 'agent';
  title: string;
  description: string;
  doneWhen: readonly string[];
  /** 同一 Goal 内的前置任务 ID。 */
  dependsOn: readonly string[];
  /** 读取时计算：dependsOn 中尚未 done 的任务。open 且为空即可执行。 */
  blockedBy: readonly string[];
  /**
   * 警戒线：到此该开始处理。ISO 8601 带时区偏移；null 表示不设。
   * 它不是任务调度器：到点不会自动执行任务，但宿主会把到期任务投给归属会话；
   * 是否推进、是否打扰用户仍由会话判断。
   */
  checkAt: string | null;
  /** 死线：必须完成的时刻。ISO 8601 带时区偏移；null 表示没有硬死线。 */
  dueAt: string | null;
  /** 当前待确认材料；回答后清除，决定保存在持久回执与会话中。 */
  confirmation?: TaskConfirmation | null;
  state:
    | 'awaiting_confirmation' // Agent 保持交付责任，等待用户决定。
    | 'open' // 待办，尚未开始。
    | 'in_progress' // 已开始推进，可包含外部等待，不代表执行器此刻正在运行。
    | 'done' // 已明确完成，不代表自动验收。
    | 'closed'; // 取消或不再推进，不代表完成。
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export type TaskGroupCount = Pick<Task, 'worker' | 'state'> & { count: number };
/** Task 归属，由宿主按调用来源绑定，模型不能指定。 */
export type TaskOwner = { goalId: string } | { conversationId: string };

/** 人类待办的未完成软上限：超过时不拒绝，回执与上下文提示整理。 */
export const humanTaskLimits = { perOwner: 7, total: 16 } as const;

/** Agent 待办的未完成软上限：只提示合并或关闭失效项，不拒绝创建。 */
export const agentTaskLimits = { perOwner: 12 } as const;

export interface TaskPatch {
  worker?: Task['worker'];
  title?: string;
  description?: string;
  doneWhen?: StringListEdit | { set: readonly string[] };
  /** 整体替换前置任务列表。 */
  dependsOn?: readonly string[];
  /** 传 null 清除该时间点。 */
  checkAt?: string | null;
  /** 传 null 清除该时间点。 */
  dueAt?: string | null;
  state?: Task['state'];
  /** 提交一版可决策材料，自动进入 awaiting_confirmation。 */
  confirmation?: TaskConfirmationInput;
}

const confirmationText = z.string().trim().min(1).max(12000);
export const TaskConfirmationInputSchema = z.strictObject({
  question: confirmationText.describe('需要用户决定的具体问题。'),
  context: confirmationText.describe('已完成的调查、证据、方案与可打开的材料链接。'),
  recommendation: confirmationText.describe('推荐选项与理由。'),
  nextAction: confirmationText.describe('确认后继续做什么、范围与明确不包含的操作。'),
  inputPrompt: confirmationText
    .optional()
    .describe(
      '继续前必须由用户补充的全部必要信息，合并说明。设置后确认必须填写答复；可自主查明或已有推荐默认值时不设置。',
    ),
});
export type TaskConfirmationInput = z.infer<typeof TaskConfirmationInputSchema>;
export interface TaskConfirmation extends TaskConfirmationInput {
  confirmationId: string;
  createdAt: string;
}
export const TaskConfirmationReplySchema = z
  .strictObject({
    confirmationId: z.string().uuid(),
    expectedRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    decision: z.enum(['approve', 'revise']),
    feedback: z.string().trim().max(12000).default(''),
  })
  .refine((v) => v.decision !== 'revise' || v.feedback.length > 0, '调整需要填写反馈');
export type TaskConfirmationReply = z.infer<typeof TaskConfirmationReplySchema>;
export interface TaskConfirmationReceipt {
  confirmationId: string;
  taskId: string;
  taskTitle: string;
  goalId: string | null;
  conversationId: string | null;
  principalId: string;
  request: TaskConfirmation;
  decision: TaskConfirmationReply['decision'];
  feedback: string;
  respondedAt: string;
  delivery: 'pending' | 'delivered';
}
export interface TaskConfirmationService {
  respond(
    context: RequestContext,
    taskId: string,
    reply: TaskConfirmationReply,
  ): Promise<TaskConfirmationReceipt>;
}
