import { createHash } from 'node:crypto';
import {
  ApplicationError,
  type ConversationSession,
  type ConversationView,
  type MessageView,
  type RequestContext,
  type RuntimeHistoryPage,
} from '@hi-harness/contracts';
import {
  conversationMessageKey,
  type StorageService,
  type StorageTransaction,
} from '@hi-harness/storage';

const sessions = 'conversation-transcript-sessions';
const messages = 'conversation-transcript-messages';
type Owner = {
  principalId: string;
  delegationRef?: string;
  conversationId: string;
  external: boolean;
};
export type TranscriptBinding = { prefix: string; conversationId: string; delegationRef?: string };

function key(profileId: string, nativeId: string) {
  return createHash('sha256')
    .update(JSON.stringify([profileId, nativeId]))
    .digest('hex');
}

async function owner(tx: StorageTransaction, context: RequestContext, id: string) {
  const stored = (await tx.get<Owner>(sessions, id))?.value;
  if (
    stored &&
    (stored.principalId !== context.principalId || stored.delegationRef !== context.delegationRef)
  )
    throw new ApplicationError('forbidden', 'Session belongs to a different principal');
  return stored;
}

/** Even a local-only history page must check who owns the binding. */
export function hasTranscriptPrefix(
  storage: StorageService,
  context: RequestContext,
  sidechatId: string,
  session: Pick<ConversationSession, 'profileId' | 'nativeSessionId'>,
) {
  return storage.transaction(context, async (tx) => {
    const source = await owner(tx, context, key(session.profileId, session.nativeSessionId));
    return !source || source.external || source.conversationId !== sidechatId;
  });
}

// A native session can start in Main or a Goal and later be continued in a sidechat.
// Its creation origin stays fixed even when a new Runtime session attaches to it.
export async function bindTranscript(
  tx: StorageTransaction,
  context: RequestContext,
  session: ConversationSession,
  conversationId: string,
  resumed: boolean,
): Promise<TranscriptBinding> {
  const id = key(session.profileId, session.nativeSessionId);
  const existing = await owner(tx, context, id);
  if (!existing) {
    await tx.put<Owner>(sessions, {
      id,
      expectedRevision: null,
      value: {
        principalId: context.principalId,
        ...(context.delegationRef !== undefined && { delegationRef: context.delegationRef }),
        conversationId,
        external: resumed,
      },
    });
  }
  // Keep the original conversation separately pageable. References merge both by creation time.
  const continuation = existing && existing.conversationId !== conversationId;
  return {
    prefix: id + (continuation ? '/0/' : '/1/'),
    conversationId,
    ...(context.delegationRef !== undefined && { delegationRef: context.delegationRef }),
  };
}

function visible(message: MessageView) {
  const text = message.displayText ?? message.text;
  if (!text.trim() || message.transcriptOnly) return;
  if (message.role === 'user' && !message.origin) return { role: 'user' as const, text };
  if (
    message.role === 'assistant' ||
    message.sourceRef?.startsWith('speak:' + message.conversationId + ':')
  )
    return { role: 'assistant' as const, text };
}

// Index physical message keys only. The conversation remains the sole copy of the display text.
export async function indexTranscriptMessage(
  tx: StorageTransaction,
  message: MessageView,
  options?: { binding?: TranscriptBinding; remove?: boolean },
) {
  let binding = options?.binding;
  if (message.displayText === '' || message.transcriptOnly) return;
  if (!binding) {
    const prefix = 'speak:' + message.conversationId + ':';
    const runId = message.sourceRef?.startsWith(prefix)
      ? message.sourceRef.slice(prefix.length)
      : (message.originRunId ??
        message.steering?.runId ??
        message.userInputRequest?.runId ??
        message.userInputReply?.runId);
    if (!runId) return;
    binding = (await tx.get<{ transcript?: TranscriptBinding }>('conversation-runs', runId))?.value
      .transcript;
  }
  if (!binding || binding.conversationId !== message.conversationId || !visible(message)) return;
  const id = binding.prefix + String(Number.MAX_SAFE_INTEGER - message.seq).padStart(16, '0');
  const value = conversationMessageKey(message.conversationId, message.seq);
  const existing = await tx.get<string>(messages, id);
  if (existing) {
    if (existing.value !== value)
      throw new ApplicationError('conflict', 'Transcript entry belongs to a different message');
    if (options?.remove) await tx.delete(messages, id);
    return;
  }
  if (!options?.remove) await tx.put(messages, { id, expectedRevision: null, value });
}

export function readTranscript(
  storage: StorageService,
  context: RequestContext,
  profileId: string,
  nativeSessionId: string,
  page?: {
    sidechatId: string;
    cursor?: string;
    limit?: number;
    include?: (message: MessageView) => boolean;
  },
) {
  return storage.transaction(context, async (tx) => {
    const id = key(profileId, nativeSessionId);
    const source = await owner(tx, context, id);
    if (!source) return;
    const view = (await tx.get<ConversationView>('conversation-views', source.conversationId))
      ?.value;
    if (!view) throw new ApplicationError('not_found', 'Conversation is unavailable');
    const result: RuntimeHistoryPage = {
      session: {
        nativeSessionId,
        nativeSessionVersion: nativeSessionId,
        title: view.title || nativeSessionId,
      },
      messages: [],
    };
    // The sidechat snapshot already includes its own local rows.
    if (page && (source.external || source.conversationId === page.sidechatId))
      return { ...result, external: source.external };
    const prefix = id + (page ? '/1/' : '/');
    if (
      page?.cursor &&
      (!page.cursor.startsWith(prefix) || !/^\d{16}$/.test(page.cursor.slice(prefix.length)))
    )
      throw new ApplicationError('invalid_request', 'Invalid conversation history cursor');
    const limit = page ? Math.min(page.limit ?? 100, 199) : 199;
    let cursor = page?.cursor ?? prefix;
    const chunks: RuntimeHistoryPage['messages'][] = [];
    do {
      const entries = (await tx.list<string>(messages, { cursor, limit: limit + 1 })).items.filter(
        (entry) => entry.id.startsWith(prefix),
      );
      const selected = entries.slice(0, limit);
      const rows = await tx.getMany<MessageView>(
        'conversation-messages',
        selected.map((entry) => entry.value),
      );
      if (rows.length !== selected.length)
        throw new ApplicationError('unavailable', 'Conversation transcript is incomplete');
      chunks.push(
        rows.reverse().flatMap(({ value }) => {
          if (page?.include && !page.include(value)) return [];
          const item = visible(value);
          return item ? [{ ...item, id: value.messageId, createdAt: value.createdAt }] : [];
        }),
      );
      if (entries.length <= limit) break;
      cursor = selected.at(-1)!.id;
      if (page) {
        result.nextCursor = cursor;
        break;
      }
    } while (true);
    result.messages = chunks.reverse().flat();
    // Sequence numbers are local to each conversation. Stable sorting preserves local ties.
    if (!page) result.messages.sort((a, b) => a.createdAt!.localeCompare(b.createdAt!));
    return {
      ...result,
      external: source.external,
      transcriptConversationId: source.conversationId,
    };
  });
}
