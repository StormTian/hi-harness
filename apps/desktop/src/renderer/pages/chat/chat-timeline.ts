import { t } from '../../i18n/locale.js';
import { referenceDraftText } from './references/reference-draft.js';
import type { ChatMessage, ChatSnapshot, ConversationRunSummary } from '@hi-harness/contracts';

export interface ChatNavigationTurn {
  id: string;
  text: string;
  reply?: Pick<ChatMessage, 'id' | 'text'>;
}

export function latestAssistantReply(messages: readonly ChatMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role !== 'assistant' || message.card || message.userInputRequest) continue;
    const spoken = message.source?.kind === 'speak';
    if (!spoken && (message.source || (message.origin && message.origin !== 'agent'))) continue;
    if (message.text.trim()) return message.text.trim();
  }
  return '';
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

export function stripSidechatSystemText(text: string) {
  const visible = text
    .replace(
      /^# AGENTS\.md instructions for [^\r\n]+\r?\n\s*<INSTRUCTIONS>[\s\S]*?<\/INSTRUCTIONS>/gm,
      '',
    )
    .replace(/<!--\s*serverRequestId\s*=[\s\S]*?(?:-->|$)/g, '')
    .replace(/<system-reminder\s*\/>/g, '')
    .replace(/<system-reminder\s*>[\s\S]*?(?:<\/system-reminder\s*>|$)/g, '')
    .replace(
      /<(environment_context|resource_context|guardian_tool_descriptions|in-app-browser-context|external_browser_tabs|external_codex_apps_open_page|external_codex_apps_selected_page_part_\d+_of_\d+)\s*>[\s\S]*?<\/\1\s*>/g,
      '',
    );
  return visible === text ? text : visible.trim();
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
  return { rows, firstReplyByRun, mergedRuns };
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
