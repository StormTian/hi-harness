import {
  ApplicationError,
  type GoalFollowupDraft,
  type JsonValue,
  type RequestContext,
  type IdeaMaterial,
  type PrepareFollowup,
  type ToolOrigin,
} from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import type { SchedulerService } from '@hi-harness/scheduler';
import type { SqliteStorageHandle } from '@hi-harness/storage';
import { createGoalFollowups, activeGoalFollowups, ownedGoalFollowup } from './followups.js';
import { followupCopy } from './followup-copy.js';
import { createPromptService } from '@hi-harness/prompts';
import type { GoalTaskService } from './operations.js';
type FollowupDraft = GoalFollowupDraft<JsonValue>;
export interface LegacyFollowupSource {
  pluginId: string;
  ideaId: string;
  constraints(draft: FollowupDraft): NonNullable<IdeaMaterial['constraints']>;
}
export function createIdeaGuidance(ports: {
  goalTasks: GoalTaskService;
  storage: SqliteStorageHandle;
  conversations(): ConversationService;
  scheduler(): SchedulerService | undefined;
  extensionEnabled(context: RequestContext, pluginId: string): Promise<boolean>;
  legacy?: LegacyFollowupSource;
  onGoalCreated?(context: RequestContext, goalId: string): Promise<unknown>;
  onGoalChanged?(context: RequestContext, goalId: string): Promise<void>;
}) {
  const prompts = createPromptService();
  function bindings(pluginId: string, ideaId: string) {
    const legacy =
      ports.legacy?.pluginId === pluginId && ports.legacy.ideaId === ideaId
        ? ports.legacy
        : undefined;
    const constraints = (draft: FollowupDraft) => draft.constraints ?? legacy?.constraints(draft);
    return createGoalFollowups<JsonValue>({
      pluginId,
      ideaId,
      ...(legacy && { legacyIds: true }),
      goalContext(draft) {
        const value = constraints(draft);
        return {
          description: [draft.plan!.description, value?.descriptionSuffix]
            .filter(Boolean)
            .join('\n\n'),
          rules: value?.rules ?? [],
        };
      },
      storage: ports.storage,
      goalTasks: ports.goalTasks,
      conversations: {
        snapshot: (...args) => ports.conversations().snapshot(...args),
        main: (...args) => ports.conversations().main(...args),
        get: (...args) => ports.conversations().get(...args),
        send: (...args) => ports.conversations().send(...args),
      },
      ...(ports.onGoalCreated
        ? {
            onGoalCreated: async (request, id) => {
              await ports.onGoalCreated!(request, id);
            },
          }
        : {}),
      async activate(request, goal, draft) {
        const copy = followupCopy(draft.locale);
        const conversations = ports.conversations();
        const conversation = await conversations.goal(request, {
          goalId: goal.goalId,
          title: goal.title,
        });
        const main = await conversations.get(request, goal.homeConversationId);
        if (main.runtimeProfileId && !conversation.runtimeProfileId)
          await ports
            .conversations()
            .selectProfile(request, conversation.conversationId, main.runtimeProfileId);
        if (draft.plan!.schedule) {
          const scheduler = ports.scheduler();
          if (!scheduler) throw new ApplicationError('unavailable', copy.scheduleUnavailable);
          const schedule = draft.plan!.schedule;
          await scheduler.create(request, {
            operationId: `followup:${draft.draftId}`,
            source: { conversationId: conversation.conversationId, goalId: goal.goalId },
            rule: schedule.rule,
            timezone: schedule.timezone,
            missedFirePolicy: 'once',
            instruction: copy.schedule(goal.title, constraints(draft)?.scheduleSuffix ?? ''),
          });
        }
        await conversations.send(request, {
          conversationId: conversation.conversationId,
          clientMessageId: `followup:${draft.draftId}:confirmed`,
          text: `${copy.confirmed}\n${draft.plan!.summary}`,
          trigger: {
            kind: 'session',
            conversationId: main.conversationId,
            summary: copy.trigger,
          },
        });
      },
    });
  }
  function provider(draft: FollowupDraft) {
    if (draft.pluginId && draft.ideaId) return { pluginId: draft.pluginId, ideaId: draft.ideaId };
    return ports.legacy;
  }
  async function forDraft(context: RequestContext, id: string) {
    const source = provider(await ownedGoalFollowup<JsonValue>(ports.storage, context, id));
    if (!source || !(await ports.extensionEnabled(context, source.pluginId)))
      throw new ApplicationError('not_found', 'Follow-up unavailable');
    return bindings(source.pluginId, source.ideaId);
  }
  async function notifyConfirmedGoal(request: RequestContext, result: FollowupDraft) {
    if (result.goalId && ports.onGoalChanged) {
      try {
        await ports.onGoalChanged(request, result.goalId);
      } catch (error) {
        // Confirmation is already committed; targeted registration retries belong to the adapter.
        console.warn('Confirmed Goal trigger registration failed:', error);
        return {
          ...result,
          warnings: [
            ...('warnings' in result && Array.isArray(result.warnings) ? result.warnings : []),
            'trigger_registration_failed',
          ],
        };
      }
    }
    return result;
  }
  return {
    bindings,
    async prepare(context: RequestContext, input: PrepareFollowup, origin: ToolOrigin) {
      return (await forDraft(context, input.draftId)).prepare(context, input, origin);
    },
    async confirm(
      context: RequestContext,
      input: { draftId: string; expectedRevision: number },
      origin: ToolOrigin,
    ) {
      return notifyConfirmedGoal(
        context,
        await (await forDraft(context, input.draftId)).confirmFromChat(context, input, origin),
      );
    },
    async promptDrafts(
      request: RequestContext,
      conversationId: string,
      requestOutputAvailable = true,
    ) {
      const rows = await activeGoalFollowups<JsonValue>(ports.storage, request, conversationId);
      const enabled = new Set<string>();
      const ids = new Set(
        rows.flatMap((draft) => {
          const source = provider(draft);
          return source ? [source.pluginId] : [];
        }),
      );
      await Promise.all(
        [...ids].map(async (id) => {
          if (await ports.extensionEnabled(request, id)) enabled.add(id);
        }),
      );
      const drafts = rows.filter((draft) => enabled.has(provider(draft)?.pluginId ?? ''));
      return Promise.all(
        drafts.map(async (draft) => ({
          draftId: draft.draftId,
          text: (
            await prompts.render({
              id: 'goal.followup',
              requestOutputAvailable,
              version: '1.8.0',
              variables: { drafts: JSON.stringify([draft]) },
            })
          ).text,
        })),
      );
    },
  };
}
