import type { createChatClient } from '@hi-harness/client-sdk';

type MainClient = Pick<ReturnType<typeof createChatClient>, 'mainConversation' | 'get' | 'send'>;

// Keep the user's composer (including quotes and attachments) out of this request.
export async function sendIdea(client: MainClient, text: string, active: () => boolean) {
  let id: string;
  try {
    const main = await client.mainConversation();
    if (!active()) return 'closed';
    id = main.conversationId;
    if (!id || (main.purpose && main.purpose !== 'main') || !main.runtimeProfileId)
      return 'unavailable';
    const chat = await client.get(id, 20);
    if (!active()) return 'closed';
    if (
      chat.conversationId !== id ||
      (chat.purpose && chat.purpose !== 'main') ||
      chat.profileId !== main.runtimeProfileId
    )
      return 'unavailable';
    if (
      chat.writerBlocked ||
      !['idle', 'succeeded', 'failed', 'cancelled'].includes(chat.status) ||
      chat.userInputRequests?.length ||
      chat.messages.some(
        ({ card }) => card && !card.response && card.payload.interactionLock?.disableInput,
      )
    )
      return 'busy';
    if (!chat.canSend || !chat.model) return 'unavailable';
  } catch {
    return 'unavailable';
  }
  try {
    await client.send(id, text, crypto.randomUUID());
    return 'sent';
  } catch {
    // An interrupted response does not tell us whether the server accepted the message.
    return 'uncertain';
  }
}
