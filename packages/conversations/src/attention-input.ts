import { ApplicationError } from '@hi-harness/contracts';
import { getRunBodies } from './run-details.js';
import type { AttentionInput, AttentionTurnReference } from './api.js';
import type {
  ConversationRunDetail,
  ConversationSnapshot,
  ConversationView,
  MessageView,
} from '@hi-harness/contracts';
import type { ConversationRows, Work } from './conversation-rows.js';

type State = Pick<
  ConversationRows,
  'control' | 'changes' | 'work' | 'get' | 'messages' | 'views' | 'runIds' | 'tx'
>;

/** Read changes and the facts they refer to at one committed cursor. A missing range needs a new baseline. */
async function changedSnapshot(
  state: State,
  from: string,
  knownTurns: readonly AttentionTurnReference[],
): Promise<ConversationSnapshot | null> {
  const { streamId, cursor: end, floor } = state.control.value;
  const [stream, position] = from.split(':');
  const after = Number(position);
  if (
    stream !== streamId ||
    from !== streamId + ':' + after ||
    !Number.isSafeInteger(after) ||
    after < floor ||
    after > end
  )
    return null;
  const cursor = streamId + ':' + end;
  const changes = end === after ? [] : await state.changes(after, end - after);
  const messageIds = new Set<string>();
  // A native approval event is persisted before its turn is reconciled and the cursor advances.
  const runIds = new Set(
    knownTurns.flatMap((t) => (t.state === 'awaiting_approval' && t.runId ? [t.runId] : [])),
  );
  const prior = new Map(knownTurns.map((t) => [t.turnId, t]));
  const createdTurns = new Set<string>();
  const changedReplies = new Map<string, Map<number, MessageView>>();
  const views = new Map<string, ConversationView>();
  for (const change of changes) {
    switch (change.type) {
      case 'conversation.created':
        views.set(change.conversation.conversationId, change.conversation);
        break;
      case 'turn.updated':
        messageIds.add(change.turn.messageId);
        if (change.turn.state === 'queued') createdTurns.add(change.turn.turnId);
        break;
      case 'run.updated':
        runIds.add('detail' in change ? change.detail.run.runId : change.runId);
        break;
      case 'message.updated':
      case 'message.created': {
        const m = change.message;
        messageIds.add(m.messageId);
        if (m.originRunId) {
          runIds.add(m.originRunId);
          const replies = changedReplies.get(m.originRunId) ?? new Map<number, MessageView>();
          replies.set(m.seq, m);
          changedReplies.set(m.originRunId, replies);
        }
        const prefix = 'speak:' + m.conversationId + ':';
        if (m.sourceRef?.startsWith(prefix)) runIds.add(m.sourceRef.slice(prefix.length));
        break;
      }
    }
  }
  const work = new Map<string, Work>();
  function add(rows: Work[]) {
    for (const row of rows) work.set(row.view.turnId, row);
  }
  if (messageIds.size || runIds.size)
    add(
      await state.work({
        ...(messageIds.size && { messageIds: [...messageIds] }),
        ...(runIds.size && { runIds: [...runIds] }),
      }),
    );
  const outputs: MessageView[] = [];
  const inputs = new Map<string, MessageView>();
  const visibleAssistant = (m: MessageView) =>
    m.role === 'assistant' && !!(m.displayText ?? m.text).trim();
  const details: ConversationRunDetail[] = [];
  async function view(id: string) {
    if (!views.has(id)) {
      const saved = await state.get('conversation-views', id);
      if (saved) views.set(id, saved);
    }
    return views.get(id);
  }
  // A Goal reply and Main's report share one result key. Pull the other contributor by ID/reference.
  for (const { view: turn } of work.values()) {
    const conversation = await view(turn.conversationId);
    const input = (
      await state.messages({
        messageId: turn.messageId,
        latest: true,
        limit: 1,
      })
    )[0];
    if (input) inputs.set(input.messageId, input);
    if (!turn.runId) continue;
    const known = prior.get(turn.turnId);
    const changed = changedReplies.get(turn.runId);
    const replies = [...(changed?.values() ?? [])].filter(visibleAssistant);
    const savedSeq = known?.replySeq;
    let lookUpOlder = !known && !createdTurns.has(turn.turnId);
    if (savedSeq !== undefined) {
      const saved =
        changed?.get(savedSeq) ??
        (
          await state.messages({
            conversationId: turn.conversationId,
            afterSeq: savedSeq - 1,
            throughSeq: savedSeq,
            limit: 1,
          })
        )[0];
      if (saved?.originRunId === turn.runId && visibleAssistant(saved)) replies.push(saved);
      else lookUpOlder = true;
    }
    // An already-settled turn outside the checkpoint can re-enter through a Goal report.
    // Ordinary completions get their assistant outputs from this very batch of committed changes.
    if (lookUpOlder && turn.state === 'succeeded') {
      replies.push(
        ...(
          await state.messages({ conversationId: turn.conversationId, originRunId: turn.runId })
        ).filter(visibleAssistant),
      );
    }
    const reply = replies.reduce<MessageView | undefined>(
      (last, m) => (!last || m.seq > last.seq ? m : last),
      undefined,
    );
    if (reply) outputs.push(reply);
    if (!['succeeded', 'awaiting_approval', 'failed'].includes(turn.state)) continue;
    if ((await state.get('conversation-run-index', turn.runId)) === undefined) continue;
    const detail = await state.tx.get<ConversationRunDetail>(
      'conversation-run-details',
      turn.runId,
    );
    if (!detail) throw new ApplicationError('unavailable', 'Conversation run detail is missing');
    details.push(detail.value);
    if (turn.state !== 'succeeded' || detail.value.run.status !== 'succeeded') continue;
    const run = detail.value.run;
    const speech = await state.messages({
      conversationId: turn.conversationId,
      sourceRef: 'speak:' + turn.conversationId + ':' + turn.runId,
    });
    outputs.push(...speech);
    if (run.trigger.kind === 'human') {
      if (conversation?.goalId) {
        const reports = await state.messages({
          sourceRef: 'goal:' + conversation.goalId + ':' + turn.conversationId + ':' + turn.runId,
        });
        if (reports.length) add(await state.work({ messageIds: reports.map((m) => m.messageId) }));
      }
    } else if (speech.length && run.trigger.kind === 'session' && run.trigger.runId) {
      const source = await view(run.trigger.conversationId);
      if (
        source?.goalId &&
        input?.sourceRef ===
          'goal:' + source.goalId + ':' + source.conversationId + ':' + run.trigger.runId
      )
        add(await state.work({ runIds: [run.trigger.runId] }));
    }
  }
  return {
    cursor,
    conversations: [...views.values()],
    turns: [...work.values()].map((w) => w.view),
    messages: [...outputs, ...inputs.values()],
    runtimeRuns: details,
  };
}

export async function attentionInput(
  state: State,
  checkpoint?: { cursor: string; turns: readonly AttentionTurnReference[] },
): Promise<{ input: AttentionInput; reset: boolean }> {
  if (checkpoint) {
    const input = await changedSnapshot(state, checkpoint.cursor, checkpoint.turns);
    if (input) return { input, reset: false };
  }
  const turns = (await state.work({})).map((w) => w.view);
  const published = new Set(await state.runIds());
  const approvals = new Set(
    turns.flatMap((t) =>
      t.runId && t.state === 'awaiting_approval' && published.has(t.runId) ? [t.runId] : [],
    ),
  );
  const bodies = await getRunBodies(
    state.tx,
    [...published].filter((id) => !approvals.has(id)),
  );
  const pending = await state.tx.getMany<ConversationRunDetail>('conversation-run-details', [
    ...approvals,
  ]);
  if (pending.length !== approvals.size)
    throw new ApplicationError('unavailable', 'Conversation run detail is missing');
  return {
    reset: true,
    input: {
      cursor: state.control.value.streamId + ':' + state.control.value.cursor,
      conversations: await state.views(),
      messages: await state.messages({}),
      turns,
      runtimeRuns: [
        ...bodies.map(({ value: run }) => ({ run, events: [] })),
        ...pending.map(({ value }) => value),
      ],
    },
  };
}
