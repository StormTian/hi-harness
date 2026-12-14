import { observeGoalEffect } from './mutation-effects.js';
import {
  ApplicationError,
  type RequestContext,
  type TaskConfirmationReceipt,
  type TaskConfirmationReply,
} from '@hi-harness/contracts';
import type { SqliteStorageHandle } from '@hi-harness/storage';
import type { ConversationService } from '@hi-harness/conversations';
import { createPromptService } from '@hi-harness/prompts';

/** A persisted user decision and its resume intent are committed together by TaskStore. */
export function createTaskConfirmationService(
  storage: Pick<SqliteStorageHandle, 'tasks' | 'goals'>,
  conversations: Pick<ConversationService, 'goal' | 'get' | 'deliver'>,
  options: {
    afterChange?(context: RequestContext, taskId: string, goalId: string | null): Promise<void>;
    onPending?(context: RequestContext, confirmationId: string, retry: () => Promise<void>): void;
  } = {},
) {
  const prompts = createPromptService();
  async function send(context: RequestContext, receipt: TaskConfirmationReceipt) {
    let conversationId = receipt.conversationId;
    if (receipt.goalId) {
      const goal = await storage.goals.get(context.scope, receipt.goalId);
      if (!goal || goal.ownerPrincipalId !== context.principalId || goal.state !== 'active')
        return receipt;
      conversationId = (
        await conversations.goal(context, { goalId: goal.goalId, title: goal.title })
      ).conversationId;
    }
    if (!conversationId) throw new Error('Task has no owner conversation');
    await conversations.get(context, conversationId);
    const text = (
      await prompts.render({
        id: 'conversation.task-confirmation',
        version: '1.5.0',
        variables: { receipt: JSON.stringify(receipt) },
      })
    ).text;
    await conversations.deliver(context, {
      conversationId,
      clientMessageId: `task-confirmation:${receipt.confirmationId}`,
      wake: 'now',
      text,
      displayText: `任务「${receipt.taskTitle}」：${receipt.decision === 'approve' ? '确认并继续' : '反馈并调整'}${receipt.feedback ? `\n${receipt.feedback}` : ''}`,
      sourceRef: `task-confirmation:${receipt.taskId}`,
      trigger: {
        kind: 'platform',
        sourceId: `task-confirmation:${receipt.confirmationId}`,
        summary: `用户已答复任务「${receipt.taskTitle}」`,
      },
    });
    // deliver owns in-flight uncertainty and deduplication. Never create a second message identity.
    await storage.tasks.markConfirmationDelivered(context.scope, receipt.confirmationId);
    return { ...receipt, delivery: 'delivered' as const };
  }
  async function deliver(context: RequestContext, receipt: TaskConfirmationReceipt) {
    try {
      return await send(context, receipt);
    } catch (error) {
      options.onPending?.(context, receipt.confirmationId, async () => {
        await deliver(context, receipt);
      });
      throw error;
    }
  }
  return {
    async respond(context: RequestContext, taskId: string, reply: TaskConfirmationReply) {
      const task = await storage.tasks.get(context.scope, taskId);
      if (!task) throw new ApplicationError('not_found', 'Task not found');
      if (task.goalId) {
        const goal = await storage.goals.get(context.scope, task.goalId);
        if (!goal || goal.ownerPrincipalId !== context.principalId)
          throw new ApplicationError('not_found', 'Task not found');
      } else if (task.conversationId) await conversations.get(context, task.conversationId);
      const result = await storage.tasks.respondConfirmation(context.scope, {
        ...reply,
        taskId,
        principalId: context.principalId,
      });
      if (result.status === 'invalid_input')
        throw new ApplicationError('invalid_request', 'confirmation_input_required');
      if (result.status !== 'saved')
        throw new ApplicationError(
          result.status === 'invalid_transition' ? 'conflict' : result.status,
          result.status,
        );
      // Saving succeeded. Delivery recovery uses the persisted intent, not another user submission.
      if (result.receipt.delivery === 'delivered') return result.receipt;
      const afterChange = options.afterChange;
      if (afterChange)
        await observeGoalEffect(context, taskId, 'confirmation_changed', () =>
          afterChange(context, taskId, result.receipt.goalId),
        );
      try {
        return await deliver(context, result.receipt);
      } catch {
        return result.receipt;
      }
    },
    async flush(context: RequestContext) {
      for (const receipt of await storage.tasks.pendingConfirmations(
        context.scope,
        context.principalId,
      ))
        try {
          await deliver(context, receipt);
        } catch (error) {
          if (!options.onPending) throw error;
        }
    },
  };
}
