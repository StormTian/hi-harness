import {
  ApplicationError,
  type ConversationView,
  type GoalScheduleRun,
  type MessageView,
  type Page,
  type RequestContext,
  type Schedule,
} from '@hi-harness/contracts';
import type { SqliteStorageHandle } from '@hi-harness/storage';
import type { Work } from './conversation-rows.js';

// Legacy schedules have no explicit target. Decision routing has no fixed owner.
export async function resolveScheduleGoal(
  storage: SqliteStorageHandle,
  context: RequestContext,
  schedule: Schedule,
) {
  const target = schedule.target;
  const goal = target
    ? target.type === 'goal_session' && (await storage.goals.getBySession(context.scope, target.id))
    : schedule.source.goalId && (await storage.goals.get(context.scope, schedule.source.goalId));
  if (
    !goal ||
    goal.ownerPrincipalId !== context.principalId ||
    schedule.ownerPrincipalId !== context.principalId
  )
    throw new ApplicationError('not_found', 'No fixed goal target for this schedule');
  return goal;
}

/** The scheduler's immutable request ID joins the original input to a single background turn. */
export async function goalScheduleRuns(
  storage: SqliteStorageHandle,
  context: RequestContext,
  schedule: Schedule,
  cursor?: string,
): Promise<Page<GoalScheduleRun>> {
  const { goalId } = await resolveScheduleGoal(storage, context, schedule);
  const prefix = 'schedule:' + schedule.scheduleId + ':';
  const before = cursor?.slice(prefix.length);
  if (
    cursor !== undefined &&
    (!cursor.startsWith(prefix) ||
      !before ||
      !Number.isFinite(Date.parse(before)) ||
      new Date(before).toISOString() !== before)
  )
    throw new ApplicationError('invalid_request', 'Invalid schedule cursor');
  const limit = 10;
  return storage.transaction(context, async (tx) => {
    const [row] = await tx.conversationRows<ConversationView>({ kind: 'views', goalId, limit: 1 });
    if (!row) return { items: [] };
    if (row.value.purpose !== 'goal' || row.value.goalId !== goalId)
      throw new ApplicationError('not_found', 'Goal conversation not found');
    const conversationId = row.value.conversationId;
    const rows = (
      await tx.conversationRows<Work>({
        kind: 'work',
        conversationId,
        schedule: { id: schedule.scheduleId, ...(before ? { before } : {}) },
        limit: limit + 1,
        latest: true,
      })
    ).reverse();
    // A mismatched storage adapter must not mix ordinary turns into schedule history.
    if (
      rows.some(
        ({ value: w }) =>
          w.view.conversationId !== conversationId ||
          !w.background ||
          w.trigger?.kind !== 'platform' ||
          w.trigger.sourceId !== w.clientMessageId ||
          !w.clientMessageId.startsWith(prefix) ||
          (before && w.clientMessageId >= prefix + before),
      )
    ) {
      throw new ApplicationError('unavailable', 'Invalid scheduled turn');
    }
    const page = rows.slice(0, limit).map((row) => row.value);
    if (page.some((w) => w.origin.principalId !== context.principalId))
      throw new ApplicationError('not_found', 'Schedule not found');
    const ids = page.flatMap((w) => (w.view.runId ? [w.view.runId] : []));
    const runs = new Map(
      (ids.length ? await tx.getConversationRuns(ids) : []).map((row) => [row.id, row.value]),
    );
    const messages = new Map(
      (page.length
        ? await tx.conversationRows<MessageView>({
            kind: 'messages',
            conversationId,
            messageIds: page.map((w) => w.view.messageId),
          })
        : []
      ).map((row) => [row.value.messageId, row.value]),
    );
    const items = page.map((work): GoalScheduleRun => {
      const plannedAt = work.clientMessageId.slice(prefix.length);
      const msg = messages.get(work.view.messageId);
      const item: GoalScheduleRun = {
        plannedAt,
        conversationId,
        state: 'unconfirmed',
        ...(msg?.origin === 'platform' ? { input: msg.text } : {}),
      };
      if (work.outcomeUnconfirmed || work.view.outcomeUnconfirmed) return item;
      const run = work.view.runId && runs.get(work.view.runId);
      if (
        run &&
        run.conversationId === conversationId &&
        run.trigger.kind === 'platform' &&
        run.trigger.sourceId === work.clientMessageId
      ) {
        const state = run.status;
        return {
          ...item,
          runId: run.runId,
          startedAt: run.startedAt,
          ...(run.endedAt ? { endedAt: run.endedAt } : {}),
          state:
            state === 'unknown_outcome' ? 'unconfirmed' : state === 'starting' ? 'running' : state,
          ...(run.failureReason ? { failureReason: run.failureReason } : {}),
        };
      }
      if (work.phase === 'queued') item.state = 'queued';
      if (work.view.state === 'failed' || work.view.state === 'cancelled')
        item.state = work.view.state;
      return item;
    });
    return { items, ...(rows.length > limit ? { nextCursor: page.at(-1)!.clientMessageId } : {}) };
  });
}
