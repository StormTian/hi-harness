import { createPromptService } from '@hi-harness/prompts';
import type { RuntimeConversationOptions } from './chat-api.js';
import type { ConversationDependencies } from './ports.js';

function excerpt(text: string) {
  return text.length <= 2400 ? text : text.slice(0, 1200) + '\n…\n' + text.slice(-1200);
}

export function sidechatTitleGenerator(
  options: Pick<
    RuntimeConversationOptions,
    'runtimes' | 'sidechatTitleModel' | 'modelUsage' | 'modelSelection'
  >,
): NonNullable<ConversationDependencies['generateSidechatTitle']> {
  return async (context, opening, signal) => {
    signal.throwIfAborted();
    const preference = await options.sidechatTitleModel?.(context);
    let model = opening.model;
    if (preference) {
      if ('profileId' in preference && preference.profileId === opening.profileId) {
        model = {
          id: preference.model,
          ...(preference.provider && { provider: preference.provider }),
        };
      } else {
        // Resolve the configured choice on the opening harness, including its scoped provider ID.
        const available = await options.runtimes.models?.(context, opening.profileId);
        model = available?.find((item) => {
          if (item.available === false || item.id !== preference.model) return false;
          if ('configurationId' in preference)
            return item.configurationId === preference.configurationId;
          if ('accountProviderId' in preference)
            return item.accountProviderId === preference.accountProviderId;
          return item.source === 'native' && item.provider === preference.provider;
        });
        if (!model) return;
      }
    } else if (model && options.modelSelection) {
      model = await options.modelSelection(context, model);
    }
    signal.throwIfAborted();
    const { text: prompt } = await createPromptService().render({
      id: 'conversation.sidechat-title',
      version: '1.1.0',
      variables: { message: JSON.stringify(excerpt(opening.user)) },
    });
    const complete = () => {
      signal.throwIfAborted();
      return options.runtimes.completeSidechatTitle(context, opening.profileId, {
        conversationId: opening.conversationId,
        ...(model && { model }),
        prompt,
        signal,
      });
    };
    return options.modelUsage
      ? options.modelUsage.observe(
          context,
          {
            id: 'sidechat-title:' + opening.conversationId,
            scenario: 'side_chat',
            source: 'background',
            sessionId: opening.conversationId,
            title: 'Side chat title',
          },
          complete,
        )
      : complete();
  };
}
