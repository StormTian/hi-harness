import { createHash } from 'node:crypto';
import type { ConversationView, RequestContext, RuntimeHistoryPage } from '@hi-harness/contracts';
import { WorkspaceError } from '@hi-harness/harness-adapter';
import type { StorageService } from '@hi-harness/storage';

const collection = 'conversation-link-locations';
const maxLookupPages = 8;
const maxCursorRestarts = 2;

function hasLink(text: string) {
  return text.includes('[') || /<file:/i.test(text);
}

type Page = RuntimeHistoryPage & { transcriptConversationId?: string };
type Location = { cursor?: string; limit: number; transcriptConversationId?: string };

// Storage scopes records by tenant, account and agent. A location is only a
// pagination hint. It must never substitute for a fresh, authorized page read.
function locationKey(context: RequestContext, view: ConversationView, id: string) {
  const session = view.historySession!;
  return createHash('sha256')
    .update(
      JSON.stringify([
        context.principalId,
        context.delegationRef,
        view.conversationId,
        session.profileId,
        session.nativeSessionId,
        session.nativeSessionVersion,
        id,
      ]),
    )
    .digest('hex');
}

export function createNativeImagePages(
  storage: StorageService,
  readHistory: (
    context: RequestContext,
    conversationId: string,
    profileId: string,
    nativeId: string,
    cursor: string | undefined,
    limit: number,
  ) => Promise<Page>,
) {
  async function remember(
    context: RequestContext,
    view: ConversationView,
    page: Page,
    cursor: string | undefined,
    limit: number,
  ) {
    const ids = page.messages
      .filter((m) => m.role === 'assistant' && hasLink(m.text))
      .map((m) => locationKey(context, view, m.id));
    if (!ids.length) return;
    const value: Location = {
      limit,
      ...(cursor && { cursor }),
      ...(page.transcriptConversationId && {
        transcriptConversationId: page.transcriptConversationId,
      }),
    };
    await storage.transaction(context, async (tx) => {
      const previous = new Map(
        (await tx.getMany<Location>(collection, ids)).map((row) => [row.id, row]),
      );
      for (const id of ids) {
        const row = previous.get(id);
        // A narrow refresh must not replace a wider hint for the same page.
        if (
          row &&
          row.value.cursor === cursor &&
          row.value.transcriptConversationId === page.transcriptConversationId &&
          row.value.limit >= limit
        )
          continue;
        await tx.put(collection, { id, expectedRevision: row?.revision ?? null, value });
      }
    });
  }
  return {
    remember,
    async read(context: RequestContext, view: ConversationView, id: string, kind: string) {
      const session = view.historySession;
      if (!session || session.summaryOnly || session.localTranscript) return null;
      const location = await storage.transaction(
        context,
        async (tx) => (await tx.get<Location>(collection, locationKey(context, view, id)))?.value,
      );
      if (!location) return null;
      let { cursor, limit } = location;
      const visited = new Set<string>();
      let restarts = 0;
      let remaining = maxLookupPages;
      while (remaining-- > 0) {
        if (cursor) {
          if (visited.has(cursor)) return null;
          visited.add(cursor);
        }
        let page: Page;
        try {
          page = await readHistory(
            context,
            view.conversationId,
            session.profileId,
            session.nativeSessionId,
            cursor,
            limit,
          );
        } catch (error) {
          // An append invalidates every OpenCode cursor for the previous revision.
          if (
            !cursor ||
            kind !== 'opencode' ||
            !(error instanceof WorkspaceError) ||
            error.code !== 'rejected'
          )
            throw error;
          if (restarts === maxCursorRestarts) return null;
          restarts++;
          visited.clear();
          cursor = undefined;
          limit = 200;
          // Allow one spill page for replies displaced by the append.
          remaining = maxLookupPages + 1;
          continue;
        }
        if (
          page.session.nativeSessionId !== session.nativeSessionId ||
          page.session.nativeSessionVersion !== session.nativeSessionVersion ||
          page.transcriptConversationId !== location.transcriptConversationId
        )
          return null;
        const message = page.messages.find((item) => item.id === id);
        if (message) {
          if (message.role !== 'assistant' || !hasLink(message.text)) return null;
          if (restarts || cursor !== location.cursor)
            await remember(context, view, page, cursor, limit);
          return {
            text: message.text,
            transcriptConversationId: page.transcriptConversationId,
            root: page.session.cwd,
          };
        }
        if (!page.nextCursor) return null;
        cursor = page.nextCursor;
        limit = 200;
      }
      return null;
    },
  };
}
