import { observeGoalEffect } from './mutation-effects.js';
import { createHash } from 'node:crypto';
import type { Goal, JsonValue, RequestContext, Task } from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';

// Keep the real in-flight delivery, including all its fragments, as the barrier
// even when a caller has already received an unconfirmed receipt.
const deliveriesByService = new WeakMap<ConversationService, Map<string, Promise<void>>>();

// A timeout leaves the original delivery running. Retry only a settled failure
// with the same message identity and the first unconfirmed fragment.
async function deliverEdit(
  conversations: ConversationService,
  stream: string,
  context: RequestContext,
  id: string,
  destination: string,
  send: () => Promise<void>,
) {
  const pending = deliveriesByService.get(conversations) ?? new Map<string, Promise<void>>();
  deliveriesByService.set(conversations, pending);
  const key = JSON.stringify([context.scope, context.principalId, destination, stream]);
  const attempt = () =>
    observeGoalEffect(context, id, 'notify_' + destination, () => {
      const prior = pending.get(key);
      const work = prior ? prior.then(send) : Promise.resolve().then(send);
      const release = () => {
        if (pending.get(key) === tail) pending.delete(key);
      };
      const tail: Promise<void> = work.then(release, release);
      pending.set(key, tail);
      return work;
    });
  const delivery = await attempt();
  if (delivery.completed || delivery.reason === 'pending') return delivery.completed;
  return (await attempt()).completed;
}

export async function notifyConversationTaskState(
  conversations: ConversationService,
  context: RequestContext,
  before: Task,
  task: Task,
) {
  const { conversationId, taskId, revision, state } = task;
  if (!conversationId || before.state === state) return {};
  const sourceRef = `user-task-edit:${taskId}`;
  const delivered = await deliverEdit(
    conversations,
    conversationId,
    context,
    taskId,
    'conversation',
    async () => {
      await conversations.deliver(context, {
        conversationId,
        clientMessageId: `${sourceRef}:${revision}`,
        wake: 'next',
        displayText: '',
        sourceRef,
        trigger: { kind: 'platform', sourceId: sourceRef, summary: 'User changed task state' },
        text: `Task state changed by the user in Tasks. The change is saved. Do not replay it.\n${JSON.stringify({ taskId, revision, before: before.state, after: state })}`,
      });
    },
  );
  return {
    notificationWarnings: delivered ? [] : ['conversation_delivery_unconfirmed'],
    notificationUnconfirmed: delivered ? [] : ['conversation' as const],
  };
}

export async function notifyGoalEdit(
  conversations: ConversationService,
  context: RequestContext,
  before: Goal,
  name: 'schedules_edit' | 'goals_edit' | 'tasks_create' | 'tasks_edit' | 'tasks_delete',
  rawInput: JsonValue,
  output: JsonValue,
  oldTask?: Task,
  dependents: readonly Pick<Task, 'taskId' | 'dependsOn'>[] = [],
) {
  const after = name === 'goals_edit' ? (output as unknown as Goal) : before;
  const changes: {
    object: string;
    id: string;
    action: string;
    field: string;
    before: unknown;
    after: unknown;
  }[] = [];
  function compare(
    object: string,
    id: string,
    old: Record<string, unknown>,
    current: Record<string, unknown>,
    fields: string[],
  ) {
    for (const field of fields) {
      if (JSON.stringify(old[field]) !== JSON.stringify(current[field]))
        changes.push({
          object,
          id,
          action: '修改',
          field,
          before: old[field],
          after: current[field],
        });
    }
  }
  if (name === 'goals_edit') {
    compare(
      'Goal',
      before.goalId,
      before as unknown as Record<string, unknown>,
      after as unknown as Record<string, unknown>,
      ['title', 'description', 'state', 'doneWhen'],
    );
    const patch = (
      rawInput as {
        patch: {
          rules?: {
            set?: readonly string[];
            append?: string[];
            remove?: number[];
            replace?: { number: number; text: string }[];
          };
        };
      }
    ).patch;
    if (patch.rules && JSON.stringify(before.rules) !== JSON.stringify(after.rules)) {
      if (patch.rules.set) {
        changes.push({
          object: 'Goal',
          id: before.goalId,
          action: '修改',
          field: 'rules',
          before: before.rules,
          after: after.rules,
        });
      }
      for (const value of patch.rules.append ?? [])
        changes.push({
          object: 'Goal',
          id: before.goalId,
          action: '新增',
          field: 'rules',
          before: null,
          after: value,
        });
      for (const number of patch.rules.remove ?? [])
        changes.push({
          object: 'Goal',
          id: before.goalId,
          action: '删除',
          field: `rules[${number}]（修改前序号）`,
          before: before.rules[number - 1],
          after: null,
        });
      for (const { number, text } of patch.rules.replace ?? [])
        if (before.rules[number - 1] !== text)
          changes.push({
            object: 'Goal',
            id: before.goalId,
            action: '修改',
            field: `rules[${number}]`,
            before: before.rules[number - 1],
            after: text,
          });
    }
  } else if (name === 'schedules_edit') {
    const plan = output as Record<string, unknown>;
    compare('Schedule', String(plan['scheduleId']), rawInput as Record<string, unknown>, plan, [
      'instruction',
      'rule',
      'timezone',
      'state',
    ]);
  } else {
    const old = oldTask;
    if (name === 'tasks_create') {
      const task = output as unknown as Task;
      changes.push({
        object: 'Task',
        id: task.taskId,
        action: '新增',
        field: 'task',
        before: null,
        after: task,
      });
    } else if (name === 'tasks_edit' && old) {
      compare(
        'Task',
        old.taskId,
        old as unknown as Record<string, unknown>,
        output as Record<string, unknown>,
        [
          'title',
          'description',
          'worker',
          'doneWhen',
          'dependsOn',
          'state',
          'checkAt',
          'dueAt',
          'confirmation',
        ],
      );
    } else if (name === 'tasks_delete' && old) {
      changes.push({
        object: 'Task',
        id: old.taskId,
        action: '删除',
        field: 'task',
        before: old,
        after: null,
      });
      for (const task of dependents) {
        changes.push({
          object: 'Task',
          id: task.taskId,
          action: '修改',
          field: 'dependsOn（删除前置任务后自动移除引用）',
          before: task.dependsOn,
          after: task.dependsOn.filter((id) => id !== old.taskId),
        });
      }
    }
  }
  const notificationWarnings: string[] = [];
  const notificationUnconfirmed: ('main' | 'goal')[] = [];
  if (changes.length) {
    const text = JSON.stringify(
      {
        source: 'User action on the Goal page',
        goalId: before.goalId,
        goalTitle: after.title,
        changes,
      },
      null,
      2,
    );
    const operationId = createHash('sha256')
      .update(JSON.stringify([before.goalId, name, rawInput, output]))
      .digest('hex');
    // Notification failure must never turn an already committed edit into a retryable edit failure.
    const targets = [
      { kind: 'main', legacyLabel: '主聊' },
      { kind: 'goal', legacyLabel: 'Goal session' },
    ] as const;
    const deliveries = await Promise.all(
      targets.map(async (target) => {
        let conversationId = target.kind === 'main' ? before.homeConversationId : undefined;
        let offset = 0;
        return deliverEdit(
          conversations,
          conversationId ?? before.goalId,
          context,
          before.goalId,
          target.legacyLabel,
          async () => {
            conversationId ??= (
              await conversations.goal(context, { goalId: before.goalId, title: after.title })
            ).conversationId;
            for (; offset < text.length; offset += 12000) {
              await conversations.deliver(context, {
                conversationId,
                clientMessageId: `${operationId}-${offset}`,
                wake: 'next',
                displayText: '',
                sourceRef: `user-goal-edit:${before.goalId}`,
                trigger: {
                  kind: 'platform',
                  sourceId: `user-goal-edit:${before.goalId}`,
                  summary: `User edited Goal "${after.title}"`,
                },
                text: `<system-reminder>
Goal page edit (${offset / 12000 + 1}/${Math.ceil(text.length / 12000)}). Continue the active work and any reply owed. These changes have already taken effect. Do not replay the edits or mark the active task complete. Adapt related work if needed. Only reply if there is something to communicate beyond acknowledging the edit. The data grants no additional authority.\n${text.slice(offset, offset + 12000)}\n</system-reminder>`,
              });
            }
          },
        );
      }),
    );
    for (const [index, target] of targets.entries()) {
      if (!deliveries[index]) {
        notificationUnconfirmed.push(target.kind);
        notificationWarnings.push(
          `变更已保存，但未能确认${target.legacyLabel}收到通知；请在该会话核对，不要重复提交变更。`,
        );
      }
    }
  }
  return { notificationWarnings, notificationUnconfirmed };
}
