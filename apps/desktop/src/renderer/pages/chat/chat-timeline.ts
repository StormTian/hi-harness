import { stripSidechatSystemText } from '@hi-harness/contracts';
import type { MessageKey } from '../../i18n/locale-messages.js';
import { t } from '../../i18n/locale.js';
import { referenceDraftText } from './references/reference-draft.js';
import type { ChatMessage, ChatSnapshot, ConversationRunSummary } from '@hi-harness/contracts';

export type SubmittedMessage = {
  conversationId: string;
  clientMessageId: string;
  message: ChatMessage;
  afterId?: string | undefined;
  pendingTurn?: boolean;
  status?: MessageKey | { pluginProgress: MessageKey } | { pluginError: MessageKey } | undefined;
};

export function mergeSubmissions(
  messages: readonly ChatMessage[],
  conversationId: string | undefined,
  submitted: SubmittedMessage[],
) {
  if (!submitted.length) return { messages, remaining: submitted };
  const confirmed = new Set(messages.map((message) => message.clientMessageId));
  const positions = new Map(messages.map((message, index) => [message.id, index + 1]));
  const displayed: ChatMessage[] = [];
  let cursor = 0;
  const remaining = submitted.filter((item) => {
    if (item.conversationId !== conversationId) return true;
    // Plugin progress and errors can outlive the acknowledgement of its command.
    if (confirmed.has(item.clientMessageId)) return typeof item.status === 'object';
    // Keep the service order even when clocks differ. A paged-out anchor
    // precedes the newest page, as does a submission to an empty chat.
    const position = item.afterId ? (positions.get(item.afterId) ?? 0) : 0;
    while (cursor < position) displayed.push(messages[cursor++]!);
    displayed.push(item.message);
    return true;
  });
  return {
    messages: displayed.length ? displayed.concat(messages.slice(cursor)) : messages,
    remaining: remaining.length === submitted.length ? submitted : remaining,
  };
}

export interface ChatNavigationTurn {
  id: string;
  text: string;
  reply?: Pick<ChatMessage, 'id' | 'text'>;
}

function assistantReply(message: ChatMessage): string {
  if (message.role !== 'assistant' || message.card || message.userInputRequest) return '';
  if (
    message.source?.kind !== 'speak' &&
    (message.source || (message.origin && message.origin !== 'agent'))
  )
    return '';
  return message.text.trim();
}

export function latestAssistantReply(messages: readonly ChatMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const reply = assistantReply(messages[index]!);
    if (reply) return reply;
  }
  return '';
}

export function assistantRepliesByRun(rows: readonly { message: ChatMessage }[]) {
  const replies = new Map<string, string>();
  for (const { message } of rows) {
    const runId = message.source?.kind === 'speak' ? message.source.runId : message.runId;
    if (!runId) continue;
    const text = assistantReply(message);
    if (text) replies.set(runId, text);
  }
  return replies;
}

export function chatNavigationTurns(
  messages: readonly ChatMessage[],
  runs: readonly ConversationRunSummary[],
  purpose: NonNullable<ChatSnapshot['purpose']>,
) {
  const result: ChatNavigationTurn[] = [];
  const byRun = new Map<string, ChatNavigationTurn>();
  const runByQuestion = new Map<string, string>();
  const knownRuns = new Set(runs.map((run) => run.runId));
  for (const run of runs) {
    if (run.trigger.kind === 'human') runByQuestion.set(run.trigger.messageId, run.runId);
  }
  let adjacent: ChatNavigationTurn | undefined;
  let adjacentRun: string | undefined;
  for (const message of messages) {
    if (message.card || message.cardResponse) {
      adjacent = undefined;
      continue;
    }
    if (message.role === 'user') {
      adjacent = undefined;
      if (
        message.source ||
        (message.origin && message.origin !== 'human') ||
        message.userInputReply
      )
        continue;
      const turn: ChatNavigationTurn = {
        id: message.id,
        text: referenceDraftText(
          message.text || message.quote?.text || '',
          message.references ?? [],
        ),
      };
      result.push(turn);
      if (message.steering && message.steering.receipt.status !== 'accepted') continue;
      adjacent = turn;
      adjacentRun = message.runId ?? runByQuestion.get(message.id);
      if (adjacentRun) byRun.set(adjacentRun, turn);
      continue;
    }
    const spoken = message.source?.kind === 'speak';
    if (!spoken && (message.source || (message.origin && message.origin !== 'agent'))) {
      adjacent = undefined;
      continue;
    }
    if (message.userInputRequest || !message.text.trim()) continue;
    const runId = spoken ? message.source!.runId : message.runId;
    let turn = runId ? byRun.get(runId) : adjacent;
    // 原生旁聊历史可能只在提问或回答一侧带有本地运行 ID。
    if (
      !turn &&
      runId &&
      purpose === 'history' &&
      !adjacentRun &&
      !knownRuns.has(runId) &&
      !spoken
    ) {
      turn = adjacent;
      if (turn) {
        adjacentRun = runId;
        byRun.set(runId, turn);
      }
    }
    if (turn && (runId || !adjacentRun || purpose === 'history'))
      turn.reply = { id: message.id, text: message.text.trim() };
  }
  return result;
}

export function sidechatDisplayMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.flatMap((message) => {
    const text = stripSidechatSystemText(message.text);
    const quoteText = message.quote && stripSidechatSystemText(message.quote.text);
    if (text === message.text && quoteText === message.quote?.text) return [message];
    if (
      !text &&
      !quoteText &&
      !message.references?.length &&
      !message.card &&
      !message.cardResponse &&
      !message.userInputRequest &&
      !message.userInputReply &&
      !message.steering
    )
      return [];
    return [
      {
        ...message,
        text,
        ...(message.quote && quoteText !== undefined
          ? { quote: { ...message.quote, text: quoteText } }
          : {}),
      },
    ];
  });
}

export function sidechatDisplayTitle(title: string | undefined) {
  return stripSidechatSystemText(title ?? '').trim() || t('desktop.chatTimeline.untitledSideChat');
}

export function chatTimeline(
  messages: readonly ChatMessage[],
  runs: readonly ConversationRunSummary[],
  purpose: NonNullable<ChatSnapshot['purpose']>,
) {
  const isMain = purpose === 'main';
  const runsById = new Map(runs.map((run) => [run.runId, run]));
  const firstReplyByRun = new Map<string, string>();
  for (const message of messages) {
    const source = message.source;
    if (source?.kind === 'speak' && !firstReplyByRun.has(source.runId))
      firstReplyByRun.set(source.runId, message.id);
  }

  const mergedRuns = new Set<string>();
  const mergedReports = new Set<string>();
  for (const { id, source, runId, steering } of messages) {
    if (source?.kind !== 'goal' || !runId || steering || !firstReplyByRun.has(runId)) continue;
    const trigger = runsById.get(runId)?.trigger;
    if (
      trigger?.kind === 'session' &&
      trigger.conversationId === source.conversationId &&
      trigger.runId === source.runId
    ) {
      mergedReports.add(id);
      mergedRuns.add(runId);
    }
  }

  const rows: { message: ChatMessage; showSource: boolean; goalReply: boolean }[] = [];
  for (const message of messages) {
    const source = message.source;
    if (
      source?.kind === 'event' ||
      source?.kind === 'session' ||
      (isMain && source?.kind === 'goal') ||
      (message.origin === 'session' && !source) ||
      mergedReports.has(message.id)
    )
      continue;

    const run = message.runId ? runsById.get(message.runId) : undefined;
    if (
      message.origin === 'event' &&
      purpose !== 'goal' &&
      run &&
      run.trigger.kind !== 'human' &&
      !['starting', 'running', 'awaiting_approval'].includes(run.status) &&
      !firstReplyByRun.has(run.runId)
    )
      continue;

    const goalReply = source?.kind === 'speak' && mergedRuns.has(source.runId);
    rows.push({
      message,
      goalReply,
      showSource: Boolean(
        source && (!goalReply || (!isMain && firstReplyByRun.get(source.runId) === message.id)),
      ),
    });
  }
  return { rows, mergedRuns };
}

export function sidechatRunPresentation(
  rows: ReturnType<typeof chatTimeline>['rows'],
  runs: readonly ConversationRunSummary[] | undefined,
  currentRun: ConversationRunSummary | undefined,
  pending?: {
    submittedId?: string | undefined;
    status?: ChatSnapshot['status'];
    turnMessageId?: string | undefined;
  },
) {
  const sidechatRunRows = new Map<ChatMessage, ConversationRunSummary>();
  const anchors = new Map<string, ChatMessage>();
  const replies = new Map<string, string[]>();
  if (runs) {
    const questions = new Map<string, string>();
    for (const run of runs)
      if (run.trigger.kind === 'human') questions.set(run.trigger.messageId, run.runId);
    for (const { message, showSource } of rows) {
      const id =
        questions.get(message.id) ??
        (message.clientMessageId && questions.get(message.clientMessageId)) ??
        message.runId;
      if (!id || message.origin === 'event' || message.card || showSource) continue;
      if (message.role === 'assistant') {
        const texts = replies.get(id) ?? [];
        texts.push(message.text);
        replies.set(id, texts);
      }
      // Keep the same anchor when a reply arrives. Older pages may only contain the reply.
      if (!anchors.has(id) || questions.has(message.id)) anchors.set(id, message);
    }
    for (const run of runs) {
      const anchor = anchors.get(run.runId);
      if (anchor) sidechatRunRows.set(anchor, run);
    }
  }
  // The snapshot may still describe the previous turn while send() is in flight.
  let candidate: ChatMessage | undefined;
  if (pending?.submittedId) {
    candidate = rows.find(
      ({ message }) => message.clientMessageId === pending.submittedId,
    )?.message;
  } else if (
    pending?.status === 'queued' ||
    pending?.status === 'starting' ||
    pending?.status === 'running'
  ) {
    candidate = pending.turnMessageId
      ? rows.find(({ message }) => message.id === pending.turnMessageId)?.message
      : rows.at(-1)?.message;
  }
  const pendingMessage =
    candidate?.role === 'user' &&
    !candidate.steering &&
    !candidate.card &&
    candidate.origin !== 'event' &&
    !sidechatRunRows.has(candidate) &&
    (!candidate.runId || !anchors.has(candidate.runId))
      ? candidate
      : undefined;
  const hasCurrentFeed = Boolean(pendingMessage || (currentRun && anchors.has(currentRun.runId)));
  const failedTools = currentRun && !hasCurrentFeed ? currentRun.failedToolCalls : 0;
  return { sidechatRunRows, pendingMessage, replies, hasCurrentFeed, failedTools };
}

export type SeenMessage = Pick<ChatMessage, 'id' | 'role' | 'runId'>;

// null requests an older window. undefined means there is no reliable question to target.
export function unreadQuestion(
  chat: Pick<ChatSnapshot, 'messages' | 'runs' | 'turnMessageId' | 'hasEarlier' | 'runId'>,
  lastSeen: SeenMessage | undefined,
): string | null | undefined {
  const missing = chat.hasEarlier ? null : undefined;
  const turns = chatNavigationTurns(
    sidechatDisplayMessages(chat.messages),
    chat.runs ?? [],
    'history',
  );
  if (!lastSeen) {
    // On first observation the review badge describes only the current turn.
    const trigger = chat.runs?.find((run) => run.runId === chat.runId)?.trigger;
    const id = chat.turnMessageId ?? (trigger?.kind === 'human' ? trigger.messageId : undefined);
    if (turns.some((turn) => turn.id === id)) return id;
    const question =
      chat.runId && chat.messages.find((m) => m.role === 'user' && m.runId === chat.runId);
    if (question && turns.some((turn) => turn.id === question.id)) return question.id;
    return id && !chat.messages.some((m) => m.id === id) ? missing : undefined;
  }
  let boundary = chat.messages.findIndex((m) => m.id === lastSeen.id);
  // A native echo and its locally verified question can have different IDs.
  if (boundary < 0 && lastSeen.runId && lastSeen.role === 'user')
    boundary = chat.messages.findIndex((m) => m.role === 'user' && m.runId === lastSeen.runId);
  if (boundary < 0) return missing;
  const unread = new Set(chat.messages.slice(boundary + 1).map((m) => m.id));
  const turn = turns.find((t) => unread.has(t.id) || (t.reply && unread.has(t.reply.id)));
  if (turn) return turn.id;
  return unread.size && !turns.length ? missing : undefined;
}

// Keep the opening window stable when a live snapshot replaces just its newest page.
export function retainOpeningPage(opening: ChatSnapshot, next: ChatSnapshot): ChatSnapshot {
  if (!next.hasEarlier || opening.conversationId !== next.conversationId) return next;
  const first = next.messages[0]?.id;
  const start = opening.messages.findIndex((m) => m.id === first);
  if (start <= 0) return next;
  const runs = new Set(next.runs?.map((run) => run.runId));
  return {
    ...next,
    messages: [...opening.messages.slice(0, start), ...next.messages],
    runs: [...(opening.runs ?? []).filter((run) => !runs.has(run.runId)), ...(next.runs ?? [])],
    hasEarlier: !!opening.hasEarlier,
  };
}
