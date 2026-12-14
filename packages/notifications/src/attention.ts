import type { AttentionInput } from '@hi-harness/conversations';
import type {
  AttentionItem,
  AttentionSnapshot,
  ConversationSnapshot,
  ConversationView,
  TurnView,
} from '@hi-harness/contracts';

type View = Pick<ConversationView, 'conversationId' | 'title' | 'goalId' | 'purpose'>;
type Turn = Pick<TurnView, 'turnId' | 'conversationId' | 'state' | 'runId' | 'updatedAt'> & {
  seq: number;
  replySeq?: number;
  approvals?: string[];
  reportFailure?: true;
  result?: {
    key: string;
    messageId: string;
    summary: string;
    humanBanner?: boolean;
    sourceConversationId?: string;
  };
};

export interface AttentionCheckpoint {
  cursor: string;
  conversations: View[];
  turns: Turn[];
}

/** Store only what the companion can display, never transcripts, tool payloads or execution logs. */
function summarize(snapshot: AttentionInput): AttentionCheckpoint {
  const conversations = snapshot.conversations.map(
    ({ conversationId, title, goalId, purpose }) => ({
      conversationId,
      title,
      ...(goalId !== undefined && { goalId }),
      ...(purpose !== undefined && { purpose }),
    }),
  );
  const views = new Map(conversations.map((v) => [v.conversationId, v]));
  const runs = new Map(snapshot.runtimeRuns?.map((detail) => [detail.run.runId, detail]));
  const inputs = new Map(snapshot.messages.map((m) => [m.messageId, m]));
  const replies = new Map<string, (typeof snapshot.messages)[number]>();
  const spoken = new Map<string, (typeof snapshot.messages)[number]>();
  for (const m of snapshot.messages) {
    if (!(m.displayText ?? m.text).trim()) continue;
    if (m.role === 'assistant' && m.originRunId) replies.set(m.originRunId, m);
    if (m.sourceRef?.startsWith('speak:' + m.conversationId + ':')) spoken.set(m.sourceRef, m);
  }
  const turns = snapshot.turns.map((turn): Turn => {
    const input = inputs.get(turn.messageId);
    const row: Turn = {
      turnId: turn.turnId,
      conversationId: turn.conversationId,
      state: turn.state,
      updatedAt: turn.updatedAt,
      ...(turn.runId !== undefined && { runId: turn.runId }),
      seq: input?.seq ?? 0,
    };
    const reply = turn.runId ? replies.get(turn.runId) : undefined;
    if (reply) row.replySeq = reply.seq;
    const detail = turn.runId ? runs.get(turn.runId) : undefined;
    if (!detail) return row;
    const { run } = detail;
    if (turn.state === 'awaiting_approval') {
      const pending = new Map<string, string>();
      for (const event of detail.events) {
        if (event.type === 'approval_required') pending.set(event.approvalRef, event.request.id);
        if (event.type === 'approval_resolved') pending.delete(event.approvalRef);
      }
      row.approvals = [...pending.values()];
    }
    if (
      turn.state === 'failed' &&
      (run.trigger.kind === 'human' || run.status === 'unknown_outcome')
    )
      row.reportFailure = true;
    if (turn.state !== 'succeeded' || run.status !== 'succeeded') return row;
    const speech = spoken.get('speak:' + turn.conversationId + ':' + run.runId);
    if (run.trigger.kind === 'human') {
      const reply = replies.get(run.runId) ?? speech;
      const answer = reply
        ? (reply.displayText ?? reply.text)
        : run.messages
            .filter((m) => m.role === 'assistant' && m.phase !== 'commentary')
            .flatMap((m) => m.content.filter((c) => c.type === 'text').map((c) => c.text))
            .join('\n');
      if (answer.trim())
        row.result = {
          key: 'result:' + run.runId,
          messageId: reply?.messageId ?? 'assistant-' + run.runId,
          summary: answer.slice(0, 240),
          humanBanner:
            Date.parse(run.endedAt!) - Date.parse(input?.createdAt ?? run.startedAt) >= 30_000,
        };
    } else if (speech) {
      const view = views.get(turn.conversationId);
      const source =
        run.trigger.kind === 'session' ? views.get(run.trigger.conversationId) : undefined;
      const sourceRunId = run.trigger.kind === 'session' ? run.trigger.runId : undefined;
      const report =
        !view?.goalId &&
        view?.purpose !== 'history' &&
        source?.goalId &&
        sourceRunId &&
        input?.sourceRef ===
          'goal:' + source.goalId + ':' + source.conversationId + ':' + sourceRunId;
      row.result = {
        key: 'result:' + (report ? sourceRunId : run.runId),
        messageId: speech.messageId,
        summary: (speech.displayText ?? speech.text).slice(0, 240),
        ...(report ? { sourceConversationId: source!.conversationId } : {}),
      };
    }
    return row;
  });
  return { cursor: snapshot.cursor, conversations, turns };
}

const recentResultLimit = 20;
const byRecent = (a: AttentionItem, b: AttentionItem) =>
  b.createdAt.localeCompare(a.createdAt) || a.key.localeCompare(b.key);

export function updateAttention(input: AttentionInput, previous?: AttentionCheckpoint) {
  const delta = summarize(input);
  if (!previous) return { ...renderAttention(delta), lostTurnOrder: false };
  const views = new Map(previous.conversations.map((v) => [v.conversationId, v]));
  const turns = new Map(previous.turns.map((t) => [t.turnId, t]));
  for (const v of delta.conversations) views.set(v.conversationId, v);
  // A new turn may share an input with an older turn that was pruned from the checkpoint.
  // Keep the baseline tie-order check scoped to the sequences introduced by this delta.
  const addedSequences = new Map<string, Set<number>>();
  for (const t of delta.turns) {
    if (!turns.has(t.turnId)) {
      let sequences = addedSequences.get(t.conversationId);
      if (!sequences) addedSequences.set(t.conversationId, (sequences = new Set()));
      sequences.add(t.seq);
    }
    turns.set(t.turnId, t);
  }
  const lostTurnOrder =
    addedSequences.size > 0 &&
    previous.turns.some((t) => addedSequences.get(t.conversationId)?.has(t.seq));
  return {
    ...renderAttention({
      cursor: delta.cursor,
      conversations: [...views.values()],
      turns: [...turns.values()],
    }),
    lostTurnOrder,
  };
}

export function renderAttention(state: AttentionCheckpoint) {
  const views = new Map(state.conversations.map((v) => [v.conversationId, v]));
  const turns = state.turns;
  const latest = new Map<string, Turn>();
  for (const t of turns)
    if (t.seq >= (latest.get(t.conversationId)?.seq ?? -1)) latest.set(t.conversationId, t);
  const items = new Map<string, AttentionItem>();
  const activeWork: AttentionSnapshot['activeWork'] = [];
  let runningCount = 0;
  let queuedCount = 0;
  for (const t of turns) {
    const running = ['starting', 'running', 'cancelling'].includes(t.state);
    if (running) runningCount++;
    if (t.state === 'queued') queuedCount++;
    const view = views.get(t.conversationId);
    if (!view) continue;
    if (running)
      activeWork.push({
        id: t.turnId,
        title: view.goalId ? view.title : '主聊',
        ...(view.goalId ? { goalId: view.goalId } : {}),
      });
    const side = view.purpose === 'history';
    const base = {
      conversationId: view.conversationId,
      ...(side ? { conversationPurpose: 'history' as const } : {}),
      sourceLabel: side ? '旁聊：' + view.title : view.goalId ? 'Goal：' + view.title : '主聊',
      ...(view.goalId ? { goalId: view.goalId } : {}),
      createdAt: t.updatedAt,
      ...(t.runId ? { runId: t.runId } : {}),
    };
    const origin = {
      source: side ? ('side' as const) : view.goalId ? ('goal' as const) : ('main' as const),
      ...(view.title && (side || view.goalId) ? { conversationTitle: view.title } : {}),
    };
    for (const approvalId of t.approvals ?? []) {
      const key = 'approval:' + t.runId + ':' + approvalId;
      items.set(key, {
        ...base,
        key,
        kind: 'approval',
        presentation: { ...origin, variant: 'approval' },
        approvalId,
        title: '需要你确认',
        summary: (view.title || '当前会话') + '正在等待审批，查看请求后决定是否允许。',
        requiresAction: true,
        systemNotification: true,
      });
    }
    if (t.reportFailure && latest.get(t.conversationId) === t) {
      const key = 'failed:' + (t.runId ?? t.turnId);
      items.set(key, {
        ...base,
        key,
        kind: 'failed',
        presentation: { ...origin, variant: 'failed' },
        title: '这次处理没有完成',
        summary: (view.title || '当前会话') + '遇到了问题，打开会话查看原因。',
        requiresAction: true,
        systemNotification: true,
      });
    }
    const result = t.result;
    if (!result) continue;
    const existing = items.get(result.key);
    if (result.humanBanner !== undefined && existing) {
      existing.systemNotification = result.humanBanner;
      continue;
    }
    const source = result.sourceConversationId ? views.get(result.sourceConversationId) : undefined;
    items.set(result.key, {
      ...base,
      key: result.key,
      kind: 'result',
      presentation: {
        ...(source ? { source: 'goal' as const, conversationTitle: source.title } : origin),
        variant: result.humanBanner !== undefined ? 'reply' : source ? 'goal-update' : 'message',
      },
      messageId: result.messageId,
      title:
        result.humanBanner !== undefined ? '回复已准备好' : source ? '目标有新进展' : '有新消息',
      ...(source ? { sourceLabel: 'Goal：' + source.title } : {}),
      summary: result.summary,
      requiresAction: false,
      systemNotification: result.humanBanner ?? existing?.systemNotification ?? false,
    });
  }
  const sorted = [...items.values()].sort(byRecent);
  const results = sorted.filter((item) => !item.requiresAction).slice(0, recentResultLimit);
  const snapshot: AttentionSnapshot = {
    cursor: state.cursor,
    runningCount,
    queuedCount,
    activeWork,
    items: [...sorted.filter((item) => item.requiresAction), ...results],
  };
  const visible = new Set(results.map((item) => item.key));
  const kept = turns.filter(
    (t) =>
      latest.get(t.conversationId) === t ||
      !['succeeded', 'failed', 'cancelled'].includes(t.state) ||
      (t.result && visible.has(t.result.key)),
  );
  const checkpoint: AttentionCheckpoint = {
    cursor: state.cursor,
    conversations: state.conversations,
    turns: kept,
  };
  return { checkpoint, snapshot };
}

export function needsOlderResults(before: AttentionSnapshot, after: AttentionSnapshot) {
  const previous = before.items.filter((item) => !item.requiresAction);
  if (previous.length < recentResultLimit) return false;
  const current = after.items.filter((item) => !item.requiresAction);
  return current.length < recentResultLimit || byRecent(current.at(-1)!, previous.at(-1)!) > 0;
}

export function projectAttention(snapshot: ConversationSnapshot): AttentionSnapshot {
  return updateAttention(snapshot).snapshot;
}
