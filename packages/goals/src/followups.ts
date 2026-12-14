import type { GoalTaskService } from './operations.js';
import { createHash } from 'node:crypto';
import {
  ApplicationError,
  type Goal,
  type RequestContext,
  type ToolOrigin,
} from '@hi-harness/contracts';
import type {
  GoalFollowupDraft,
  PrepareFollowup,
  IdeaMaterial,
  IdeaLocale,
} from '@hi-harness/contracts';
import { followupCopy } from './followup-copy.js';
import type { SqliteStorageHandle } from '@hi-harness/storage';
import type { ConversationService } from '@hi-harness/conversations';

type DraftRecord<Source> = Omit<GoalFollowupDraft<Source>, 'revision'> & {
  owner: string;
  sourceKey?: readonly string[];
  startMessage?: string;
  preparedRunId?: string;
  preparedAfterSeq?: number;
  registerDefaults?: true;
};
const collection = 'goal-followups';
const key = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const view = <Source>(row: {
  revision: number;
  value: DraftRecord<Source>;
}): GoalFollowupDraft<Source> => {
  const {
    owner: _owner,
    sourceKey: _key,
    startMessage: _message,
    preparedRunId: _run,
    preparedAfterSeq: _seq,
    registerDefaults: _defaults,
    ...value
  } = row.value;
  return { ...value, revision: row.revision };
};
export interface FollowupPorts<Source> {
  goalTasks: GoalTaskService;
  storage: SqliteStorageHandle;
  conversations: Pick<ConversationService, 'main' | 'get' | 'send' | 'snapshot'>;
  activate(context: RequestContext, goal: Goal, draft: GoalFollowupDraft<Source>): Promise<void>;
  onGoalCreated?(context: RequestContext, goalId: string): Promise<void>;
}
export async function activeGoalFollowups<Source>(
  storage: SqliteStorageHandle,
  context: RequestContext,
  conversationId: string,
) {
  return storage.transaction(context, async (tx) => {
    const rows = await tx.activeFollowups<DraftRecord<Source>>(context.principalId, conversationId);
    return rows
      .filter(
        ({ value }) =>
          value.owner === context.principalId &&
          value.conversationId === conversationId &&
          ['preparing', 'ready', 'confirming'].includes(value.state),
      )
      .map(view);
  });
}
export async function ownedGoalFollowup<Source>(
  storage: SqliteStorageHandle,
  context: RequestContext,
  id: string,
) {
  const row = await storage.transaction(context, (tx) =>
    tx.get<DraftRecord<Source>>(collection, id),
  );
  if (!row || row.value.owner !== context.principalId)
    throw new ApplicationError('not_found', 'Follow-up not found');
  return view(row);
}
export function createGoalFollowups<Source>(
  deps: FollowupPorts<Source> & {
    pluginId: string;
    ideaId: string;
    /** Set only for the pre-existing provider whose record IDs predate namespacing. */
    legacyIds?: true;
    goalContext(draft: GoalFollowupDraft<Source>): { description: string; rules: string[] };
  },
) {
  const goals = deps.goalTasks;
  const idFor = (principal: string, parts: readonly string[]) =>
    key(deps.legacyIds ? [principal, ...parts] : [principal, [deps.pluginId, deps.ideaId], parts]);
  function owned(row: DraftRecord<Source>, principal: string) {
    return (
      row.owner === principal &&
      ((row.pluginId === deps.pluginId && row.ideaId === deps.ideaId) ||
        (deps.legacyIds && row.pluginId === undefined && row.ideaId === undefined))
    );
  }
  async function get(context: RequestContext, id: string) {
    return deps.storage.transaction(context, async (tx) => {
      const row = await tx.get<DraftRecord<Source>>(collection, id);
      if (!row || !owned(row.value, context.principalId))
        throw new ApplicationError('not_found', 'Follow-up not found');
      return view(row);
    });
  }
  const service = {
    get,
    async status(context: RequestContext, sourceKeys: readonly (readonly string[])[]) {
      const ids = sourceKeys.map((parts) => idFor(context.principalId, parts));
      const rows = await deps.storage.transaction(context, (tx) =>
        tx.followupStatus(context.principalId, ids, deps.pluginId, deps.ideaId, !!deps.legacyIds),
      );
      const byId = new Map(rows.map((row) => [row.id, row]));
      return ids.map((id) => byId.get(id) ?? null);
    },
    async start(
      context: RequestContext,
      requestId: string,
      selected: readonly IdeaMaterial<Source>[],
      locale: IdeaLocale = 'zh-CN',
    ) {
      const main = await deps.conversations.main(context);
      const result: GoalFollowupDraft<Source>[] = [];
      for (const item of selected) {
        const draftId = idFor(context.principalId, item.sourceKey);
        const row = await deps.storage.transaction(context, async (tx) => {
          const old = await tx.get<DraftRecord<Source>>(collection, draftId);
          if (old) {
            if (!owned(old.value, context.principalId))
              throw new ApplicationError('conflict', 'Source binding changed');
            return old;
          }
          return tx.put<DraftRecord<Source>>(collection, {
            id: draftId,
            expectedRevision: null,
            value: {
              draftId,
              locale,
              owner: context.principalId,
              pluginId: deps.pluginId,
              ideaId: deps.ideaId,
              conversationId: main.conversationId,
              title: item.title,
              state: 'preparing',
              source: item.source,
              sourceKey: item.sourceKey,
              startMessage: item.message,
              ...(item.constraints && { constraints: item.constraints }),
            },
          });
        });
        const draft = view(row);
        if (draft.state === 'preparing' || draft.state === 'ready') {
          await deps.conversations.send(context, {
            conversationId: main.conversationId,
            clientMessageId: `followup:${key([draftId, requestId])}`,
            text: row.value.startMessage ?? item.message,
          });
        }
        result.push(draft);
      }
      return { conversationId: main.conversationId, items: result };
    },
    async prepare(context: RequestContext, input: PrepareFollowup, origin: ToolOrigin) {
      const conversation = await deps.conversations.get(context, origin.conversationId);
      if (conversation.purpose === 'goal')
        throw new ApplicationError('forbidden', 'Prepare in the main conversation');
      const { draftId, expectedRevision, ...plan } = input;
      const snapshot = await deps.conversations.snapshot(context, origin.conversationId);
      const preparedAfterSeq = snapshot.messages.reduce(
        (seq, message) => Math.max(seq, message.seq),
        0,
      );
      const state =
        plan.tracking.sources.length > 0 && plan.tracking.blockers.length === 0
          ? ('ready' as const)
          : ('preparing' as const);
      return deps.storage.transaction(context, async (tx) => {
        const row = await tx.get<DraftRecord<Source>>(collection, draftId);
        if (
          !row ||
          !owned(row.value, context.principalId) ||
          row.value.conversationId !== origin.conversationId
        )
          throw new ApplicationError('not_found', 'Follow-up not found');
        if (row.value.state === state && JSON.stringify(row.value.plan) === JSON.stringify(plan))
          return view(row);
        if (row.revision !== expectedRevision || !['preparing', 'ready'].includes(row.value.state))
          throw new ApplicationError('conflict', 'Follow-up changed');
        return view(
          await tx.put(collection, {
            id: draftId,
            expectedRevision,
            value: {
              ...row.value,
              state,
              plan,
              preparedRunId: origin.runId,
              preparedAfterSeq,
            },
          }),
        );
      });
    },
    async confirmFromChat(
      context: RequestContext,
      input: { draftId: string; expectedRevision: number },
      origin: ToolOrigin,
    ) {
      const row = await deps.storage.transaction(context, (tx) =>
        tx.get<DraftRecord<Source>>(collection, input.draftId),
      );
      if (
        !row ||
        !owned(row.value, context.principalId) ||
        row.value.conversationId !== origin.conversationId
      )
        throw new ApplicationError('not_found', 'Follow-up not found');
      const snapshot = await deps.conversations.snapshot(context, origin.conversationId);
      const turn = snapshot.turns.find((entry) => entry.runId === origin.runId);
      const message = snapshot.messages.find((entry) => entry.messageId === turn?.messageId);
      // Native questions resume the preparation run. Require an acknowledged,
      // non-skipped answer to a question asked after this exact plan was saved.
      const answeredQuestion = snapshot.messages.some((answer) => {
        const reply = answer.userInputReply;
        if (
          !reply ||
          reply.runId !== origin.runId ||
          reply.receipt.status !== 'accepted' ||
          answer.role !== 'user' ||
          answer.origin ||
          !Object.values(reply.answers).some((value) => value.answers.length > 0) ||
          row.value.preparedAfterSeq === undefined
        )
          return false;
        return snapshot.messages.some(
          (question) =>
            question.userInputRequest?.runId === origin.runId &&
            question.userInputRequest.requestId === reply.requestId &&
            question.seq > row.value.preparedAfterSeq! &&
            answer.seq > question.seq,
        );
      });
      if (
        !answeredQuestion &&
        (!message ||
          message.role !== 'user' ||
          message.origin ||
          (row.value.preparedAfterSeq === undefined
            ? !['confirming', 'confirmed'].includes(row.value.state)
            : message.seq <= row.value.preparedAfterSeq) ||
          origin.runId === row.value.preparedRunId)
      )
        throw new ApplicationError(
          'forbidden',
          'Wait for the user to agree in a subsequent chat turn',
        );
      return service.confirm(context, input.draftId, input.expectedRevision);
    },
    async confirm(context: RequestContext, id: string, expectedRevision: number) {
      const confirmation = await deps.storage.transaction(context, async (tx) => {
        const row = await tx.get<DraftRecord<Source>>(collection, id);
        if (!row || !owned(row.value, context.principalId))
          throw new ApplicationError('not_found', 'Follow-up not found');
        if (row.value.state === 'confirmed' || row.value.state === 'confirming') {
          if (row.value.confirmationRevision !== expectedRevision)
            throw new ApplicationError('conflict', 'Follow-up changed');
          return { draft: view(row), registerDefaults: row.value.registerDefaults };
        }
        const copy = followupCopy(row.value.locale);
        if (row.revision !== expectedRevision || row.value.state !== 'ready')
          throw new ApplicationError('conflict', copy.planChanged);
        const tracking = row.value.plan?.tracking;
        if (!tracking?.sources.length || tracking.blockers.length)
          throw new ApplicationError('conflict', copy.missingSources);
        const saved = await tx.put<DraftRecord<Source>>(collection, {
          id,
          expectedRevision,
          value: {
            ...row.value,
            state: 'confirming',
            confirmationRevision: expectedRevision,
            ...(deps.onGoalCreated ? { registerDefaults: true } : {}),
          },
        });
        return { draft: view(saved), registerDefaults: saved.value.registerDefaults };
      });
      const { draft, registerDefaults } = confirmation;
      if (draft.state === 'confirmed') return draft;
      const constraints = deps.goalContext(draft);
      const copy = followupCopy(draft.locale);
      const goal = await goals.createGoal(context, {
        operationId: `followup:${id}`,
        title: copy.title(draft.title),
        kind: 'ongoing',
        homeConversationId: draft.conversationId,
        description: constraints.description,
        rules: [
          // A legacy confirming record may already have created its Goal before an activation failure.
          ...(draft.plan!.tracking
            ? [draft.plan!.tracking.method, ...draft.plan!.tracking.sources.map(copy.source)]
            : []),
          ...draft.plan!.rules,
          ...draft.plan!.evidenceRefs.map(copy.reference),
          ...constraints.rules,
        ],
      });
      let registrationFailed = false;
      if (registerDefaults && deps.onGoalCreated) {
        try {
          await deps.onGoalCreated(context, goal.goalId);
        } catch {
          // The Goal is committed. Never turn installation failure into a create retry.
          registrationFailed = true;
        }
      }
      await deps.activate(context, goal, draft);
      const confirmed = await deps.storage.transaction(context, async (tx) => {
        const row = (await tx.get<DraftRecord<Source>>(collection, id))!;
        if (row.value.state === 'confirmed') return view(row);
        return view(
          await tx.put(collection, {
            id,
            expectedRevision: row.revision,
            value: { ...row.value, state: 'confirmed' as const, goalId: goal.goalId },
          }),
        );
      });
      return registrationFailed
        ? { ...confirmed, warnings: ['trigger_registration_failed'] }
        : confirmed;
    },
  };
  return service;
}
