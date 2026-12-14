import { ApplicationError, type RequestContext, type ToolOrigin } from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import type { SqliteStorageHandle } from '@hi-harness/storage';

/** Hand a Goal update to its home conversation: wake it now, or hold it for its next Agent loop. */
export async function notifyGoal(
  dependencies: {
    storage: Pick<SqliteStorageHandle, 'goals'>;
    conversations: Pick<ConversationService, 'get' | 'deliver'>;
  },
  context: RequestContext,
  input: { summary: string; wake: 'now' | 'next'; origin: ToolOrigin; operationId: string },
) {
  const source = await dependencies.conversations.get(context, input.origin.conversationId);
  if (source.purpose !== 'goal' || !source.goalId)
    throw new ApplicationError('forbidden', 'Only a Goal conversation can send Goal updates');
  const goal = await dependencies.storage.goals.get(context.scope, source.goalId);
  if (!goal || goal.ownerPrincipalId !== context.principalId)
    throw new ApplicationError('not_found', 'Goal not found');
  const home = await dependencies.conversations.get(context, goal.homeConversationId);
  if (home.purpose === 'goal')
    throw new ApplicationError('conflict', 'Goal home must be the main conversation');
  const receipt = await dependencies.conversations.deliver(context, {
    conversationId: home.conversationId,
    clientMessageId: input.operationId,
    text: input.summary,
    wake: input.wake,
    sourceRef: `goal:${goal.goalId}:${source.conversationId}:${input.origin.runId}`,
    trigger: {
      kind: 'session',
      conversationId: source.conversationId,
      runId: input.origin.runId,
      summary: input.summary,
    },
  });
  return {
    goalId: goal.goalId,
    conversationId: home.conversationId,
    messageId: receipt.message.messageId,
  };
}
