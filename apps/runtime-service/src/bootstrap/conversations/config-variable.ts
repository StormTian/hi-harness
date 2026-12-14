import { ApplicationError, type RequestContext, type ToolOrigin } from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import {
  readMemory,
  readCommunicationLanguage,
  setCommunicationLanguage,
} from '@hi-harness/context';
import { createConfigVariableTool } from '@hi-harness/tools';
import type { AgentDirectory } from '@hi-harness/identity';

export function configVariableTool(
  agents: Pick<AgentDirectory, 'getDefinition' | 'changeReplyStyle' | 'readReplyStyle'>,
  conversations: () => Pick<ConversationService, 'get' | 'humanInputsForRun'>,
) {
  async function managed(context: RequestContext, origin: ToolOrigin) {
    const store = conversations();
    const session = await store.get(context, origin.conversationId);
    if (session.purpose === 'history' && session.sidechatOrigin !== 'hh')
      throw new ApplicationError('forbidden', 'A managed conversation is required.');
    return store;
  }
  return createConfigVariableTool({
    async read(context, origin, key) {
      await managed(context, origin);
      if (key === 'user.communication.reply_language') {
        const profile = await readMemory(await agents.getDefinition(context), 'user');
        return readCommunicationLanguage(profile.text) ?? null;
      }
      const style = await agents.readReplyStyle(context);
      return style[key] ?? (key === 'voice' ? 'default' : null);
    },
    async write(context, origin, change, quote) {
      const store = await managed(context, origin);
      if (origin.freshBackground)
        throw new ApplicationError('forbidden', 'A direct user instruction is required.');
      const messages = await store.humanInputsForRun(context, origin.conversationId, origin.runId);
      if (!messages.some((message) => (message.displayText ?? message.text).includes(quote)))
        throw new ApplicationError(
          'forbidden',
          "Quote the user's own instruction from the current turn.",
        );
      if (change.key === 'user.communication.reply_language') {
        await setCommunicationLanguage(await agents.getDefinition(context), change.value);
      } else {
        await agents.changeReplyStyle(context, change);
      }
    },
  });
}
