import type {
  MessageView,
  OutputMessage,
  OutputMessageQuery,
  RequestContext,
} from '@hi-harness/contracts';
import { dataScopeKey } from '@hi-harness/contracts';
import type { ConversationRows } from './conversation-rows.js';

function visible(m: MessageView, query: OutputMessageQuery) {
  return (
    m.messageId !== query.excludeMessageId &&
    m.displayText !== '' &&
    (m.role === 'assistant' ||
      (m.role === 'user' && !m.origin) ||
      !!m.cardResponse ||
      !!m.sourceRef?.startsWith('speak:') ||
      !!m.sourceRef?.startsWith('goal:') ||
      !!m.sourceRef?.startsWith('output-digest:'))
  );
}
function runId(m: MessageView) {
  const prefix = 'speak:' + m.conversationId + ':';
  return (
    m.originRunId ??
    (m.sourceRef?.startsWith(prefix) ? m.sourceRef.slice(prefix.length) : undefined)
  );
}
function compact(rows: MessageView[], refs: readonly string[]): OutputMessage[] {
  return rows
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.seq - b.seq)
    .map((m, i) => ({
      conversationId: m.conversationId,
      messageId: m.messageId,
      role: m.role,
      createdAt: m.createdAt,
      text: (m.displayText ?? m.text).slice(
        0,
        refs.includes(m.messageId) ? 1600 : i >= rows.length - 6 ? 480 : 96,
      ),
    }));
}
function allowed(owner: RequestContext, ctx: RequestContext) {
  return (
    owner.principalId === ctx.principalId &&
    owner.delegationRef === ctx.delegationRef &&
    dataScopeKey(owner.scope) === dataScopeKey(ctx.scope)
  );
}
export async function rowOutputMessages(
  state: ConversationRows,
  context: RequestContext,
  query: OutputMessageQuery,
) {
  const ids = new Set([query.conversationId]);
  const main = (await state.views({ main: true, limit: 1 }))[0];
  if (main) ids.add(main.conversationId);
  if (query.goalId) {
    const goal = (await state.views({ goalId: query.goalId, limit: 1 }))[0];
    if (goal) ids.add(goal.conversationId);
  }
  const rows: MessageView[] = [];
  const refs = query.refs.slice(0, 2);
  for (const conversationId of ids) {
    const recent = await state.messages({
      conversationId,
      latest: true,
      outputReview: true,
      limit: 13,
    });
    const selected = recent.filter((m) => visible(m, query)).slice(-12);
    for (const id of refs) {
      if (selected.some((m) => m.messageId === id)) continue;
      const original = await state.message(conversationId, id);
      if (original && visible(original, query)) selected.push(original);
    }
    rows.push(...selected);
  }
  if (!rows.length) return [];
  const messageIds = rows.map((m) => m.messageId);
  const deliveries = await state.deliveries({ messageIds });
  const work = await state.work({ messageIds, runIds: rows.flatMap((m) => runId(m) ?? []) });
  const denied = new Set(
    deliveries.filter((d) => !allowed(d.origin, context)).map((d) => d.messageId),
  );
  const deniedRuns = new Set<string>();
  for (const w of work)
    if (!allowed(w.origin, context)) {
      denied.add(w.view.messageId);
      if (w.view.runId) deniedRuns.add(w.view.runId);
    }
  return compact(
    rows.filter((m) => !denied.has(m.messageId) && !deniedRuns.has(runId(m) ?? '')),
    refs,
  );
}
