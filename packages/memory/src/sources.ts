import type { ConversationSnapshot, EventRecord } from '@hi-harness/contracts';
import { SourceConversationSchema } from '@hi-harness/contracts';
import type { MemoryInput, MemorySource } from './generation-api.js';

/** Keep source-owned chat locators and full supplied background, without copying arbitrary client metadata. */
export function memorySourceFromEvent(
  { eventId, received }: Pick<EventRecord, 'eventId' | 'received'>,
  timezone: string | null = null,
): MemorySource {
  const event = received.event;
  const detail = event.client.detail;
  const supplied = detail['source_conversation'];
  const id = detail['source_conversation_id'];
  const chat =
    supplied !== undefined
      ? SourceConversationSchema.parse(supplied)
      : typeof id === 'string' && id.trim()
        ? { app: event.client.app, id }
        : undefined;
  if (chat && (chat.app !== event.client.app || (typeof id === 'string' && chat.id !== id)))
    throw new Error('memory_source_conversation_mismatch');
  const connectionId = detail['connection_id'];
  const body = typeof event.body === 'string' ? event.body : JSON.stringify(event.body);
  const background =
    event.context === undefined
      ? undefined
      : typeof event.context === 'string'
        ? event.context
        : JSON.stringify(event.context);
  return {
    sourceId: `event:${eventId}`,
    role: 'event',
    origin: 'event',
    sourceRef: `event:${eventId}`,
    sourceTime: event.timestamp,
    receivedAt: received.receive_timestamp,
    timezone,
    text: background === undefined ? body : `${body}\n\n前文（背景）：\n${background}`,
    ...(chat
      ? {
          sourceConversation: {
            ...chat,
            ...(typeof connectionId === 'string' && connectionId ? { connectionId } : {}),
          },
        }
      : {}),
  };
}

/** Public product DTOs only. Never use the truncated analytics onQuery callback. */
export function memoryInputFromHistory(
  environment: MemoryInput['environment'],
  events: readonly EventRecord[],
  snapshot: ConversationSnapshot,
): MemoryInput {
  if (snapshot.hasEarlier) throw new Error('memory_incomplete_history');
  return {
    environment,
    events: events.map((event) => memorySourceFromEvent(event)),
    sessions: snapshot.conversations.map((conversation) => ({
      conversationId: conversation.conversationId,
      messages: snapshot.messages
        .filter((m) => m.conversationId === conversation.conversationId && m.role !== 'system')
        .sort((a, b) => a.seq - b.seq)
        .map((m) => ({
          sourceId: `message:${m.messageId}`,
          conversationId: m.conversationId,
          role: m.role === 'assistant' ? ('assistant' as const) : ('user' as const),
          sourceTime: m.createdAt,
          receivedAt: m.createdAt,
          timezone: null,
          text: m.text,
          ...(m.origin ? { origin: m.origin } : {}),
          ...(m.sourceRef ? { sourceRef: m.sourceRef } : {}),
          outcome:
            m.steering?.receipt.status ??
            (() => {
              const turn = snapshot.turns.find(
                (t) => (t.runId && t.runId === m.originRunId) || t.messageId === m.messageId,
              );
              return turn?.outcomeUnconfirmed ? 'unknown' : (turn?.state ?? 'unverified');
            })(),
        })),
    })),
  };
}
