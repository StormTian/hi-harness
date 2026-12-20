import {
  ApplicationError,
  type ConversationRunDetail,
  type ForkSidechatInput,
  type MessageView,
  type RequestContext,
} from '@hi-harness/contracts';
import { WorkspaceError } from '@hi-harness/harness-adapter';
import type { StorageTransaction } from '@hi-harness/storage';
import type { Work } from './conversation-rows.js';
import { getRunDetail, getRunDetails } from './run-details.js';
import type { RuntimeConversationOptions } from './chat-api.js';

type ConfirmedFork = { nativeId: string; messageId: string };

// Native runs record the principal, but only the original work also records
// the delegation. A fresh copy inherits that authority from its last reply.
export async function requireSidechatOwner(
  tx: StorageTransaction,
  context: RequestContext,
  target: { conversationId: string } | { runId: string },
) {
  let [work] = await tx.conversationRows<Work>({
    kind: 'work',
    ...('runId' in target ? { runIds: [target.runId] } : target),
    limit: 1,
  });
  if (!work && 'conversationId' in target) {
    const [last] = await tx.conversationRows<MessageView>({
      kind: 'messages',
      conversationId: target.conversationId,
      latest: true,
      limit: 1,
    });
    const runId = last?.value.forkSourceRunId;
    if (runId)
      [work] = await tx.conversationRows<Work>({ kind: 'work', runIds: [runId], limit: 1 });
  }
  const origin = work?.value.origin;
  if (
    !origin ||
    origin.principalId !== context.principalId ||
    origin.delegationRef !== context.delegationRef
  )
    throw new ApplicationError('forbidden', 'Session belongs to a different principal');
}

// Use the same transcript for native validation and the saved copy. A stopped
// turn has a question and a native ID, but no assistant reply to carry that ID.
export async function forkTranscript(
  tx: StorageTransaction,
  context: RequestContext,
  end: MessageView,
) {
  const rows = await tx.conversationRows<MessageView>({
    kind: 'messages',
    conversationId: end.conversationId,
    throughSeq: end.seq,
  });
  const messages = rows
    .map(({ value }) => value)
    .filter((m) => m.role === 'system' || m.displayText !== '' || m.quote);
  const included = new Set<string>();
  const questions: string[] = [];
  const possiblyStopped = new Set<string>();
  for (const row of messages) {
    if (row.role === 'user' || row.role === 'system') {
      if (row.forkSourceRunId) possiblyStopped.add(row.forkSourceRunId);
      else questions.push(row.messageId);
    } else if (!row.userInputRequest) {
      const id = row.forkSourceRunId ?? row.originRunId;
      if (id) included.add(id);
    }
  }

  const questionRuns = new Map<string, string | undefined>();
  for (let start = 0; start < questions.length; start += 512) {
    const work = await tx.conversationRows<Work>({
      kind: 'work',
      conversationId: end.conversationId,
      messageIds: questions.slice(start, start + 512),
    });
    for (const { value } of work) {
      const { view, origin } = value;
      questionRuns.set(view.messageId, view.runId);
      if (
        view.runId &&
        (view.state === 'failed' || view.state === 'cancelled') &&
        !value.outcomeUnconfirmed &&
        origin.principalId === context.principalId &&
        origin.delegationRef === context.delegationRef
      )
        possiblyStopped.add(view.runId);
    }
  }

  // A question can be queued before the selected reply, then fail after it.
  // Compare dispatch sequence numbers only within the same source conversation.
  const candidates = [...possiblyStopped].filter((id) => !included.has(id));
  const endId = end.forkSourceRunId ?? end.originRunId;
  if (candidates.length && endId) {
    const boundary = (await getRunDetail(tx, endId))?.value.run;
    const endSeq = boundary?.messages[0]?.seq;
    if (!boundary || endSeq === undefined)
      throw new ApplicationError('unavailable', 'Conversation run detail is missing');
    for (let start = 0; start < candidates.length; start += 64) {
      const details = await getRunDetails(tx, candidates.slice(start, start + 64));
      for (const { id, value } of details) {
        const { run, events } = value;
        if (run.status !== 'failed' && run.status !== 'cancelled') continue;
        const seq = run.messages[0]?.seq;
        if (seq === undefined || (run.conversationId === boundary.conversationId && seq >= endSeq))
          continue;
        if (events.some((event) => event.nativeRunId)) included.add(id);
      }
    }
  }

  const transcript: { message: MessageView; runId: string | undefined }[] = [];
  for (const message of messages) {
    let runId: string | undefined;
    if (message.role === 'user' || message.role === 'system') {
      runId = message.forkSourceRunId ?? questionRuns.get(message.messageId);
      if (!runId && questionRuns.has(message.messageId)) continue;
      if (runId && !included.has(runId)) continue;
      if (message.role === 'system') {
        // A stopped background turn has no reply. Preserve only its position
        // and run ID for later forks, never the instruction or its attachments.
        if (runId && possiblyStopped.has(runId)) {
          const { conversationId, messageId, seq, createdAt } = message;
          transcript.push({
            runId,
            message: {
              conversationId,
              messageId,
              seq,
              createdAt,
              role: 'system',
              text: '',
              displayText: '',
            },
          });
        }
        continue;
      }
    } else if (!message.userInputRequest) {
      runId = message.forkSourceRunId ?? message.originRunId;
    }
    transcript.push({ message, runId });
  }
  return transcript;
}

// Native history may contain turns written by another client. Verify the complete
// visible prefix before creating a branch, including replies inherited from ancestors.
export async function verifyForkHistory(
  storage: RuntimeConversationOptions['storage'],
  context: RequestContext,
  end: MessageView,
  nativeTurnIds: readonly string[],
  whole: boolean,
  turnId: (detail: ConversationRunDetail) => string | undefined,
) {
  const mismatch = new ApplicationError(
    'sidechat_history_mismatch',
    'Side chat history differs from native history',
  );
  return storage.transaction(context, async (tx) => {
    const rows = await forkTranscript(tx, context, end);
    const runs = new Set<string>();
    for (const { runId } of rows) if (runId) runs.add(runId);
    const ids = [...runs];
    // A reply fork only needs the selected prefix. A whole copy must also
    // account for any turns appended in another client.
    if (whole && ids.length !== nativeTurnIds.length) throw mismatch;
    // Each ancestor contributes a contiguous prefix. Within that conversation,
    // the first recorded message gives the dispatch order, even for queued inputs.
    const sources = new Map<string, { id: string; seq: number; nativeId: string }[]>();
    for (let start = 0; start < ids.length; start += 64) {
      const details = await getRunDetails(tx, ids.slice(start, start + 64));
      for (const { id, value } of details) {
        const nativeId = turnId(value);
        const seq = value.run.messages[0]?.seq;
        if (!nativeId || seq === undefined) throw mismatch;
        const source = value.run.conversationId;
        const group = sources.get(source) ?? [];
        group.push({ id, seq, nativeId });
        sources.set(source, group);
      }
    }
    const ordered = [...sources.values()].flatMap((group) => group.sort((a, b) => a.seq - b.seq));
    const last = nativeTurnIds[ordered.length - 1];
    if (
      !last ||
      rows.at(-1)?.message.messageId !== end.messageId ||
      ordered.at(-1)?.id !== (end.forkSourceRunId ?? end.originRunId) ||
      ordered.some(({ nativeId }, i) => nativeId !== nativeTurnIds[i])
    )
      throw mismatch;
    return last;
  });
}

// Native fork APIs may not accept an idempotency key. Only the caller that
// records the dispatch may send it, including across Runtime restarts.
export async function forkOnce(
  storage: RuntimeConversationOptions['storage'],
  context: RequestContext,
  input: ForkSidechatInput,
  key: string,
  create: (reserve: (end: MessageView) => Promise<void>) => Promise<ConfirmedFork>,
): Promise<ConfirmedFork | { conversationId: string }> {
  const unconfirmed = new ApplicationError(
    'unknown_outcome',
    'Could not confirm the side chat fork',
  );
  const previous = await storage.transaction(context, async (tx) => {
    const saved = await tx.get<string>('conversation-creations', key);
    // A replay skips dispatch, so it must establish ownership independently.
    if (saved) {
      await requireSidechatOwner(tx, context, { conversationId: saved.value });
      return { conversationId: saved.value };
    }
    const intent = await tx.get<Partial<ConfirmedFork>>('sidechat-fork-intents', key);
    if (!intent) return;
    await requireSidechatOwner(tx, context, { conversationId: input.conversationId });
    const { nativeId, messageId = input.messageId } = intent.value;
    if (!nativeId || !messageId) throw unconfirmed;
    return { nativeId, messageId };
  });
  if (previous) return previous;

  let revision: number | undefined;
  try {
    const result = await create(async (end) => {
      // Connect and validate first. A failure before this transaction commits
      // leaves the request free to retry with its original key.
      revision = await storage.transaction(context, async (tx) => {
        if (await tx.get('conversation-creations', key))
          throw new ApplicationError('conflict', 'Side chat fork already saved');
        if (
          input.messageId === undefined &&
          (await tx.lastConversationMessageSeq(input.conversationId)) !== end.seq
        )
          throw new ApplicationError('conflict', 'Side chat changed while preparing the copy');
        const row = await tx.put('sidechat-fork-intents', {
          id: key,
          expectedRevision: null,
          value: { messageId: end.messageId },
        });
        return row.revision;
      });
    });
    if (revision === undefined) throw new ApplicationError('internal', 'Missing fork intent');
    // Save the native ID and original boundary before copying the transcript.
    // A local save failure can then be retried even if the source has grown.
    const expectedRevision = revision;
    await storage.transaction(context, (tx) =>
      tx.put('sidechat-fork-intents', { id: key, expectedRevision, value: result }),
    );
    return result;
  } catch (error) {
    if (revision === undefined) throw error;
    if (error instanceof WorkspaceError && error.code === 'rejected') {
      // Only a definitive refusal can release this dispatch for a retry.
      await storage.transaction(context, async (tx) => {
        const intent = await tx.get<Partial<ConfirmedFork>>('sidechat-fork-intents', key);
        if (!intent || intent.revision !== revision || intent.value.nativeId) throw unconfirmed;
        await tx.delete('sidechat-fork-intents', key);
      });
      throw new ApplicationError('invalid_request', 'The runtime rejected the side chat fork');
    }
    throw unconfirmed;
  }
}
