import type {
  ChatSnapshot,
  ConversationRun,
  ConversationRunSummary,
  MessageContent,
  RecordedMessage,
  RuntimeEvent,
} from '@hi-harness/contracts';

/** Persisted per Run; the snapshot only carries summaries. */
export interface RunRecord {
  principalId: string;
  run: ConversationRun;
  /** Native text item → recorded message id, so replace/append updates one message. */
  items: Record<string, string>;
  /** 尚未结束的审批不随其他审批答复一起清除。 */
  pendingApprovalIds?: string[];
}

export function summarize(run: ConversationRun): ConversationRunSummary {
  const calls = run.messages.flatMap((m) => m.content);
  return {
    runId: run.runId,
    sessionId: run.sessionId,
    trigger: run.trigger,
    status: run.status,
    startedAt: run.startedAt,
    ...(run.endedAt ? { endedAt: run.endedAt } : {}),
    ...(run.tokenUsage ? { tokenUsage: structuredClone(run.tokenUsage) } : {}),
    toolCalls: calls.filter((c) => c.type === 'tool_call').length,
    failedToolCalls: calls.filter((c) => c.type === 'tool_result' && c.isError).length,
  };
}

const text = (message: RecordedMessage) =>
  message.content.map((c) => (c.type === 'text' ? c.text : '')).join('');

/**
 * Fold one Runtime event into the Run record and the display snapshot.
 * Human Runs show the assistant text; event / session Runs show only their trigger marker
 * (Speak output will be added as its own display message).
 */
export function applyEvent(
  snapshot: ChatSnapshot,
  record: RunRecord,
  event: RuntimeEvent,
  nextSeq: () => number,
  now: string,
): void {
  const run = record.run;
  const terminal = ['succeeded', 'failed', 'cancelled'].includes(run.status);
  const push = (
    role: RecordedMessage['role'],
    content: MessageContent[],
    kind: 'agent' | 'tool',
  ) => {
    const message: RecordedMessage = {
      id: `${run.runId}:${run.messages.length + 1}`,
      seq: nextSeq(),
      createdAt: now,
      role,
      origin: { kind, id: kind === 'agent' ? 'hh' : (content[0] as { name: string }).name },
      content,
    };
    run.messages.push(message);
    return message;
  };
  if (event.type === 'token_usage') run.tokenUsage = structuredClone(event.usage);
  else if (event.type === 'text') {
    let message = run.messages.find((m) => m.id === record.items[event.itemId]);
    if (!message) {
      message = push('assistant', [{ type: 'text', text: '' }], 'agent');
      record.items[event.itemId] = message.id;
    }
    const part = message.content[0] as { type: 'text'; text: string };
    part.text = event.mode === 'append' ? part.text + event.text : event.text;
    if (run.trigger.kind === 'human') {
      const id = 'assistant-' + run.runId;
      let display = snapshot.messages.find((m) => m.id === id);
      if (!display) {
        display = { id, role: 'assistant', text: '', runId: run.runId, createdAt: now };
        snapshot.messages.push(display);
      }
      display.text = run.messages
        .filter((m) => m.role === 'assistant')
        .map(text)
        .filter(Boolean)
        .join('\n');
    }
  } else if (event.type === 'started' && !terminal) {
    run.status = record.pendingApprovalIds?.length ? 'awaiting_approval' : 'running';
    run.startedAt = now;
  } else if (event.type === 'tool_started')
    push(
      'assistant',
      [
        {
          type: 'tool_call',
          callId: event.callId,
          name: event.name,
          ...(event.input === undefined ? {} : { arguments: event.input }),
        },
      ],
      'agent',
    );
  else if (event.type === 'tool_completed')
    push(
      'tool',
      [
        {
          type: 'tool_result',
          callId: event.callId,
          name: event.name,
          isError: event.failed,
          ...(event.output === undefined ? {} : { content: event.output }),
          ...(event.result === undefined ? {} : { result: event.result }),
        },
      ],
      'tool',
    );
  else if (event.type === 'approval_required' && !terminal) {
    record.pendingApprovalIds = [
      ...new Set([...(record.pendingApprovalIds ?? []), event.approvalRef]),
    ];
    run.status = 'awaiting_approval';
  } else if (event.type === 'approval_resolved' && !terminal) {
    record.pendingApprovalIds = (record.pendingApprovalIds ?? []).filter(
      (id) => id !== event.approvalRef,
    );
    run.status = record.pendingApprovalIds.length ? 'awaiting_approval' : 'running';
  } else if (event.type === 'terminal' && !terminal) {
    run.status = event.state;
    if (event.failureReason) run.failureReason = event.failureReason;
    else delete run.failureReason;
    run.endedAt = now;
    const texts = run.messages.filter(
      (m) => m.role === 'assistant' && m.content.some((part) => part.type === 'text'),
    );
    for (const m of texts) m.phase = 'commentary';
    if (event.state === 'succeeded' && texts.length) texts.at(-1)!.phase = 'final_answer';
  }
  const summary = summarize(run);
  const runs = (snapshot.runs ??= []);
  const index = runs.findIndex((r) => r.runId === run.runId);
  if (index < 0) runs.push(summary);
  else runs[index] = summary;
}
