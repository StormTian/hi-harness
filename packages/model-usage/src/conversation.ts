import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestContext } from '@hi-harness/contracts';

export const conversationObservation = new AsyncLocalStorage<{
  context: RequestContext;
  id: string;
  title: string;
}>();

/** Preserve the owning conversation across recall and embedding providers without changing their inputs. */
export function observeForConversation<T>(
  context: RequestContext,
  conversation: { conversationId: string; title: string },
  operation: () => T,
): T {
  return conversationObservation.run(
    {
      context,
      id: conversation.conversationId,
      title: conversation.title,
    },
    operation,
  );
}
