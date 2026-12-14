import { ApplicationError, type RequestContext, type ToolOrigin } from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import type { SqliteStorageHandle } from '@hi-harness/storage';

/** Hand one main-chat item to its Goal session: run it now, or hold it for the next Agent loop. */
export async function advanceGoal(
  dependencies: {
    storage: Pick<SqliteStorageHandle, 'goals'>;
    conversations: Pick<ConversationService, 'get' | 'goal' | 'deliver'>;
  },
  context: RequestContext,
  input: {
    goalId: string;
    instruction: string;
    wake: 'now' | 'next';
    origin: ToolOrigin;
    operationId: string;
  },
) {
  const source = await dependencies.conversations.get(context, input.origin.conversationId);
  if (source.purpose === 'goal')
    throw new ApplicationError(
      'forbidden',
      'Only the main conversation can advance a Goal. Use goals_notify to ask the main conversation to coordinate, including the target Goal and instruction. This request was not delivered; do not retry goals_advance from this Goal conversation.',
    );
  const goal = await dependencies.storage.goals.get(context.scope, input.goalId);
  if (!goal || goal.ownerPrincipalId !== context.principalId)
    throw new ApplicationError('not_found', 'Goal not found');
  if (goal.state !== 'active')
    throw new ApplicationError('conflict', 'Only an active Goal can be advanced');
  const conversation = await dependencies.conversations.goal(context, {
    goalId: goal.goalId,
    title: goal.title,
  });
  const receipt = await dependencies.conversations.deliver(context, {
    conversationId: conversation.conversationId,
    clientMessageId: input.operationId,
    text: input.instruction,
    wake: input.wake,
    sourceRef: `session:${input.origin.conversationId}:${input.origin.runId}`,
    trigger: {
      kind: 'session',
      conversationId: input.origin.conversationId,
      runId: input.origin.runId,
      summary: input.instruction,
    },
  });
  return {
    goalId: goal.goalId,
    conversationId: conversation.conversationId,
    messageId: receipt.message.messageId,
    ...(receipt.status === 'queued' ? { turnId: receipt.turn.turnId } : {}),
    status: receipt.status === 'queued' ? receipt.turn.state : receipt.status,
    ...(receipt.status === 'queued' ? { duplicate: receipt.duplicate } : {}),
  };
}
