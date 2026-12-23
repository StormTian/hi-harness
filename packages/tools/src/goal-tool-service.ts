import {
  creationEffects,
  changeWarnings,
  createGoalTaskService,
  type GoalTaskService,
} from '@hi-harness/goals';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';
import {
  ApplicationError,
  resolveProgressEmoji,
  type Goal,
  type JsonValue,
  type ProgressKind,
  type ProgressMetaV1,
  type RequestContext,
  type Task,
  type TaskOwner,
} from '@hi-harness/contracts';
import type {
  ToolInvocation,
  ToolResult,
  ToolService,
  GoalToolServiceOptions,
  ProgressAttachmentInput,
  ProgressCoverInput,
} from './api.js';
import type { GoalToolStorage } from './ports.js';
import {
  goalToolDefinitions,
  goalToolInputs,
  type GoalToolInput,
  type GoalToolName,
} from './goal-definitions.js';

/** 存储的非成功状态原样作为工具错误，例如 not_found、conflict、invalid_transition。 */
type Outcome = { ok: true; output: unknown } | { ok: false; error: string; message?: string };
const ok = (output: unknown): Outcome => ({ ok: true, output });
const fail = (error: string, message?: string): Outcome => ({
  ok: false,
  error,
  ...(message === undefined ? {} : { message }),
});

const humanTaskConsentNote =
  'This change was saved. Verify that the user explicitly agreed to this specific change to their task. An unambiguous statement in chat counts. If consent was missing, restore the prior state where possible without overwriting later changes; tell the user about anything that could not be restored.';

const humanTaskDescriptionNote =
  'The description was saved. Wording, structure, and formatting edits that preserve meaning need no user confirmation. If this edit changed the task requirements, verify the user explicitly agreed. If consent was missing, restore the prior description without overwriting later changes; tell the user about anything that could not be restored.';

function goalEditReceipt(before: Goal, after: Goal) {
  const fields = ['title', 'description', 'domain', 'rules', 'doneWhen', 'state'] as const;
  const changedFields = fields.filter((field) => !isDeepStrictEqual(before[field], after[field]));
  return {
    goalId: after.goalId,
    revision: after.revision,
    changedFields,
    ...(changedFields.includes('rules') && { rules: after.rules }),
    ...(changedFields.includes('doneWhen') && { doneWhen: after.doneWhen }),
    ...(changedFields.includes('state') && { state: after.state }),
  };
}

function taskEditReceipt(before: Task, after: Task, owner: TaskOwner) {
  const fields = [
    'title',
    'description',
    'worker',
    'state',
    'checkAt',
    'dueAt',
    'doneWhen',
    'dependsOn',
    'blockedBy',
    'confirmation',
  ] as const;
  const changedFields = fields.filter((field) => !isDeepStrictEqual(before[field], after[field]));
  const effectiveValues = Object.fromEntries(
    changedFields
      .filter(
        (field) =>
          field !== 'title' &&
          field !== 'description' &&
          field !== 'dependsOn' &&
          field !== 'confirmation',
      )
      .map((field) => [field, after[field]]),
  );
  return {
    taskId: after.taskId,
    ...owner,
    revision: after.revision,
    changedFields,
    ...effectiveValues,
    ...(changedFields.includes('confirmation') && {
      confirmation: after.confirmation
        ? {
            confirmationId: after.confirmation.confirmationId,
            createdAt: after.confirmation.createdAt,
          }
        : null,
    }),
  };
}

/** Follow-on registration cannot turn a committed mutation into an instruction to retry it. */
async function afterChange<T extends object>(
  output: T,
  notify: ((context: RequestContext, id: string) => Promise<void>) | undefined,
  context: RequestContext,
  id: string,
  warnings?: readonly string[],
): Promise<Outcome> {
  const combined = await changeWarnings(notify, context, id, warnings);
  return ok(combined.length ? { ...output, warnings: combined } : output);
}

/** 每个目标每 3 小时（北京时间对齐的固定窗口）最多发布 2 次汇报。 */
const publishLimit = 2;
const windowMs = 3 * 60 * 60 * 1000;
const beijingOffsetMs = 8 * 60 * 60 * 1000;
const dayMs = 24 * 60 * 60 * 1000;
function publishWindow(now: Date) {
  const startMs =
    Math.floor((now.getTime() + beijingOffsetMs) / windowMs) * windowMs - beijingOffsetMs;
  return { start: new Date(startMs).toISOString(), startMs, endMs: startMs + windowMs };
}
function beijingDayStart(now: Date): string {
  const startMs = Math.floor((now.getTime() + beijingOffsetMs) / dayMs) * dayMs - beijingOffsetMs;
  return new Date(startMs).toISOString();
}
function todayPublishedHint(count: number) {
  return {
    count,
    timezone: 'Asia/Shanghai' as const,
    softHint: true as const,
  };
}
function projectProgressForTool(
  progress: import('@hi-harness/contracts').GoalProgress,
  meta?: ProgressMetaV1,
) {
  const trimmedBody = progress.content.trim();
  const dedupedContent = trimmedBody === progress.summary.trim() ? '' : progress.content;
  const kind = meta?.kind ?? progress.kind ?? 'update';
  const emoji = meta?.emoji ?? progress.emoji;
  const taskId = meta?.taskId ?? progress.taskId;
  const attachments = (meta?.attachments ?? []).map((att) => ({
    ref: att.ref,
    name: att.name,
    ...(att.mediaType ? { mediaType: att.mediaType } : {}),
    ...(att.sizeBytes !== undefined ? { sizeBytes: att.sizeBytes } : {}),
  }));
  return {
    ...progress,
    content: dedupedContent,
    kind,
    ...(emoji ? { emoji } : {}),
    ...(taskId ? { taskId } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(meta?.cover ? { hasCover: true } : {}),
  };
}
function quotaHint(window: ReturnType<typeof publishWindow>, now: Date, used: number) {
  const clock = (ms: number) => new Date(ms + beijingOffsetMs).toISOString().slice(11, 16);
  const elapsed = Math.floor(((now.getTime() - window.startMs) / windowMs) * 100);
  const remaining = Math.max(0, publishLimit - used);
  const range = `当前窗口 ${clock(window.startMs)}–${clock(window.endMs)}（北京时间，已过 ${elapsed}%）`;
  return remaining
    ? `${range}，本窗口最多还可汇报 ${remaining} 次。`
    : `${range}，本窗口不可再汇报；新结论留在工作笔记，下个窗口 ${clock(window.endMs)} 开始。`;
}

/**
 * Goal / Task / 进展工具的执行入口。身份与 scope 只取自可信 context，不取自模型参数；
 * 入参按 goalToolInputs 校验并补默认值。不处理 Session 绑定与 goalId 补齐，那是外层桥接的职责。
 */
export function createGoalToolService(
  storage: GoalToolStorage,
  options: GoalToolServiceOptions = {},
  operations = createGoalTaskService(storage),
): ToolService {
  const definitions = goalToolDefinitions.filter(
    (tool) =>
      (!options.names || options.names.includes(tool.name as GoalToolName)) &&
      (tool.name !== 'goals_advance' || options.advance) &&
      (tool.name !== 'goals_notify' || options.notify),
  );
  const allowed = new Set(definitions.map((tool) => tool.name));
  const authorize = (context: RequestContext) => {
    if (
      !context.scope.tenantId ||
      !context.scope.accountId ||
      !context.scope.agentId ||
      !context.principalId
    )
      throw new Error('goal_scope_forbidden');
  };
  return {
    async list(context) {
      authorize(context);
      return options.enabled?.() === false ? [] : definitions;
    },
    async invoke(context, invocation) {
      authorize(context);
      const result = (output: JsonValue, isError: boolean): ToolResult => ({
        callId: invocation.callId,
        isError,
        output,
      });
      if (options.enabled?.() === false || !allowed.has(invocation.name))
        return result({ error: 'unknown_tool' }, true);
      const name = invocation.name as GoalToolName;
      let parsed = goalToolInputs[name].safeParse(invocation.input);
      if (!parsed.success && name === 'goals_publish_progress') {
        // Allow older long entries through deduplication before enforcing the new limit.
        const historical = historicalPublishProgressInput.safeParse(invocation.input);
        if (historical.success) parsed = historical;
      }
      if (!parsed.success)
        return result(
          {
            error: 'invalid_input',
            issues: parsed.error.issues.map(({ path, message }) => ({
              path: path.map(String),
              message,
            })),
          },
          true,
        );
      let outcome: Outcome;
      try {
        outcome = await run(operations, storage, options, context, invocation, name, parsed.data);
      } catch (error) {
        if (!(error instanceof ApplicationError)) throw error;
        return result({ error: error.code, message: error.message }, true);
      }
      // 存储返回的记录都是可 JSON 序列化的普通对象。
      return outcome.ok
        ? result(outcome.output as JsonValue, false)
        : result(
            {
              error: outcome.error,
              ...(outcome.message === undefined ? {} : { message: outcome.message }),
            },
            true,
          );
    },
  };
}

const PROGRESS_SUMMARY_MAX_BYTES = 800;
const PROGRESS_INPUT_MAX_BYTES = 32 * 1024;
const PROGRESS_CONTENT_MAX_CHARS = 800;
const PROGRESS_CONTENT_TOO_LONG_MESSAGE =
  'content exceeds 800 characters; distill the core takeaway in content and attach full long-form material as a Markdown or static HTML file via attachments instead of silently truncating or splitting into multiple updates.';
const historicalPublishProgressInput = goalToolInputs.goals_publish_progress.extend({
  content: z.string().max(4000).optional(),
});

function normalizeMediaInputForDigest(
  attachments?: readonly ProgressAttachmentInput[],
  cover?: ProgressCoverInput,
) {
  return {
    attachments:
      attachments?.map((item) =>
        'artifactId' in item
          ? { artifactId: item.artifactId }
          : { path: item.path, ...(item.title ? { title: item.title } : {}) },
      ) ?? [],
    cover: cover
      ? 'artifactId' in cover
        ? { artifactId: cover.artifactId, ...(cover.alt ? { alt: cover.alt } : {}) }
        : { path: cover.path, ...(cover.alt ? { alt: cover.alt } : {}) }
      : null,
  };
}

function appliedAssociationsOf(meta: ProgressMetaV1 | null | undefined) {
  return {
    ...(meta?.taskId ? { taskId: meta.taskId } : {}),
    attachments: (meta?.attachments ?? []).map((a) => ({ ref: a.ref, name: a.name })),
    hasCover: Boolean(meta?.cover),
  };
}

function associationsDifferFromMeta(
  existingMeta: ProgressMetaV1 | null | undefined,
  requested: {
    taskId?: string | undefined;
    mediaDigest: string;
    hasMediaInput: boolean;
  },
): boolean {
  if ((requested.taskId ?? undefined) !== (existingMeta?.taskId ?? undefined)) return true;
  if (existingMeta?.mediaDigest) {
    return existingMeta.mediaDigest !== requested.mediaDigest;
  }
  const existingHasMedia = Boolean(existingMeta?.attachments?.length || existingMeta?.cover);
  return requested.hasMediaInput || existingHasMedia;
}

async function run(
  operations: GoalTaskService,
  storage: GoalToolStorage,
  options: GoalToolServiceOptions,
  context: RequestContext,
  invocation: ToolInvocation,
  name: GoalToolName,
  data: unknown,
): Promise<Outcome> {
  if (name === 'goals_advance' || name === 'goals_notify') {
    if (!invocation.origin) return fail('managed_run_required');
    const call = { origin: invocation.origin, callId: invocation.callId };
    return ok(
      name === 'goals_advance'
        ? await options.advance!(context, data as GoalToolInput<'goals_advance'>, call)
        : await options.notify!(context, data as GoalToolInput<'goals_notify'>, call),
    );
  }
  const scope = context.scope;
  const taskOwner = async (): Promise<TaskOwner | null> =>
    invocation.taskOwner ??
    (invocation.origin && options.taskOwner
      ? await options.taskOwner(context, invocation.origin)
      : null);
  switch (name) {
    case 'goals_create': {
      const input = data as GoalToolInput<'goals_create'>;
      const definition = withoutUndefined(input);
      const { goal: created, goalCount } = invocation.origin
        ? await operations.createGoalWithCount(context, definition)
        : { goal: await operations.createGoal(context, definition), goalCount: undefined };
      const effects = await creationEffects(options, context, created.goalId);
      return ok({
        ...(goalCount === undefined
          ? created
          : {
              message: `Goal created successfully. Total Goals for this Agent: ${goalCount}.`,
              title: created.title,
              goalId: created.goalId,
              goalSessionId: created.goalSessionId,
              goalCount,
              revision: created.revision,
              note: 'If you skipped reviewing existing Goals or reading the relevant Skill before creation, do so now. If Goals duplicate each other, report the overlap and proposed merge to the user. Merge only after the user approves, and preserve outstanding work. State known requirements explicitly in the Goal description. Use verified names and identifiers when needed for routing.',
            }),
        ...effects,
      });
    }
    case 'goals_list': {
      const { filter, ...page } = data as GoalToolInput<'goals_list'>;
      return ok(await operations.listGoals(context, { ...withoutUndefined(page), filter }));
    }
    case 'goals_get': {
      const goal = await operations.getGoal(context, (data as GoalToolInput<'goals_get'>).goalId);
      return goal ? ok(goal) : fail('not_found');
    }
    case 'goals_edit': {
      const { patch, ...input } = data as GoalToolInput<'goals_edit'>;
      let checkedReport: string | null | undefined;
      if (patch.state === 'achieved') {
        const goal = await operations.getGoal(context, input.goalId);
        if (!goal) return fail('not_found');
        if (goal.revision !== input.expectedRevision) return fail('conflict');
        if (goal.state === 'active') {
          const [latest] = (
            await storage.goalProgress.list(scope, { type: 'goal', id: goal.goalId }, { limit: 1 })
          ).items;
          checkedReport = latest?.progressId ?? null;
          if (latest) {
            const entry = await storage.goalProgress.getById(
              scope,
              context.principalId,
              latest.progressId,
            );
            if (!entry || entry.progress.subject.id !== goal.goalId || !entry.meta)
              return fail(
                'invalid_transition',
                'Publish an update with verifiable metadata before completion.',
              );
            if (entry.meta.attachments?.length || entry.meta.cover) {
              if (!options.verifyProgressMedia)
                return fail('invalid_transition', 'Artifact verification is unavailable.');
              await options.verifyProgressMedia(context, entry.meta);
            }
          }
        }
      }
      const edited = await operations.updateGoal(context, {
        ...(checkedReport !== undefined && { checkedReport }),
        ...input,
        ...(patch.state === 'achieved' && { requireCompletionEvidence: true }),
        patch: withoutUndefined(patch),
      });
      if (edited.status === 'invalid_transition' && edited.reason) {
        const guidance = {
          unfinished_tasks:
            'Review tasks_list and resolve outstanding work before completing the goal. Keep waiting tasks open.',
          update_required:
            'Check the outcome against doneWhen. Publish a final update for this goal after the last task or goal change before marking it achieved.',
          definition_changed:
            'Save changes to the goal separately and verify the revised outcome before marking it achieved.',
        };
        return fail(edited.status, guidance[edited.reason]);
      }
      if (edited.status !== 'updated') return fail(edited.status);
      const receipt = invocation.origin ? goalEditReceipt(edited.before, edited.goal) : edited.goal;
      return afterChange(receipt, options.onGoalChanged, context, edited.goal.goalId);
    }
    case 'goals_publish_progress': {
      const rawInput = data as GoalToolInput<'goals_publish_progress'>;
      const {
        goalId,
        force,
        dedupeEvidence,
        kind: rawKind,
        emoji: rawEmoji,
        taskId,
        attachments,
        cover,
        content: rawContent,
        ...restInput
      } = rawInput;
      if (Buffer.byteLength(rawInput.summary, 'utf8') > PROGRESS_SUMMARY_MAX_BYTES) {
        return fail('invalid_input', 'summary exceeds 800 UTF-8 bytes');
      }
      if (Buffer.byteLength(JSON.stringify(rawInput), 'utf8') > PROGRESS_INPUT_MAX_BYTES) {
        return fail('invalid_input', 'progress publish input exceeds 32 KiB');
      }
      const goal = await operations.getGoal(context, goalId);
      if (!goal) return fail('not_found');

      // Check the originating goal before registering media on either path.
      let originOwner: TaskOwner | null = null;
      if (invocation.origin && options.taskOwner) {
        originOwner = await options.taskOwner(context, invocation.origin);
        if ('goalId' in originOwner && originOwner.goalId !== goalId) {
          return fail('not_found');
        }
      }

      const kind: ProgressKind = rawKind ?? 'update';
      const emoji = resolveProgressEmoji(kind, rawEmoji);
      // Older clients expect a body. New clients suppress repeated summaries.
      const content = rawContent && rawContent.trim().length > 0 ? rawContent : restInput.summary;
      const subject = { type: 'goal', id: goalId } as const;
      let operationId = `${invocation.runId}:${invocation.callId}`;
      if (dedupeEvidence) {
        if (!invocation.origin || !originOwner) return fail('managed_run_required');
        if (!('goalId' in originOwner) || originOwner.goalId !== goalId) return fail('not_found');
        if (goal.state !== 'active') return fail('invalid_transition');
        if (force || !restInput.evidenceRefs?.length) return fail('invalid_input');
        // Keys from one search in this run, at their recalled revisions, share a fingerprint.
        if (!(await options.issuedEvidence?.(context, goalId, invocation.runId, dedupeEvidence)))
          return fail('evidence_not_issued');
        const digest = createHash('sha256')
          .update(JSON.stringify([goalId, [...dedupeEvidence].sort()]))
          .digest('hex');
        operationId = `memory-insight:${digest}`;
      }

      const normalizedMedia = normalizeMediaInputForDigest(
        attachments as readonly ProgressAttachmentInput[] | undefined,
        cover as ProgressCoverInput | undefined,
      );
      const mediaDigest = createHash('sha256')
        .update(JSON.stringify(normalizedMedia))
        .digest('hex');
      const hasMediaInput = Boolean((attachments && attachments.length > 0) || cover);

      const requestDigest = createHash('sha256')
        .update(
          JSON.stringify({
            goalId,
            kind,
            emoji,
            taskId: taskId ?? null,
            summary: restInput.summary,
            content,
            evidenceRefs: restInput.evidenceRefs ?? [],
            card: restInput.card ?? null,
            media: normalizedMedia,
          }),
        )
        .digest('hex');

      const now = new Date();
      const window = publishWindow(now);

      // Check for duplicates before resolving media or charging quota.
      const existing = await storage.goalProgress.getByOperation(scope, operationId);
      if (existing) {
        const [used, todayCount] = await Promise.all([
          storage.goalProgress.countSince(scope, subject, window.start),
          storage.goalProgress.countSince(scope, subject, beijingDayStart(now)),
        ]);
        if (dedupeEvidence) {
          const changed = associationsDifferFromMeta(existing.meta, {
            taskId,
            mediaDigest,
            hasMediaInput,
          });
          return ok({
            status: 'duplicate',
            progress: existing.progress,
            used,
            quota: quotaHint(window, now, used),
            todayPublished: todayPublishedHint(todayCount),
            appliedAssociations: appliedAssociationsOf(existing.meta),
            ...(changed
              ? {
                  associationsUnchanged: true,
                  note: 'Matched existing progress for this evidence; original progress returned and new task/attachment/cover associations were not applied.',
                }
              : {}),
          });
        }
        if (
          existing.progress.subject.type !== subject.type ||
          existing.progress.subject.id !== subject.id
        ) {
          return fail('conflict', 'Operation ID already used for a different Goal.');
        }
        const existingHasMedia = Boolean(
          existing.meta?.attachments?.length || existing.meta?.cover,
        );
        const samePayload = existing.meta?.requestDigest
          ? existing.meta.requestDigest === requestDigest
          : existing.progress.summary === restInput.summary &&
            existing.progress.content === content &&
            JSON.stringify(existing.progress.evidenceRefs) ===
              JSON.stringify(restInput.evidenceRefs ?? []) &&
            JSON.stringify(existing.progress.card ?? null) ===
              JSON.stringify(restInput.card ?? null) &&
            (existing.meta?.kind ?? 'update') === kind &&
            (existing.meta?.emoji ?? '📌') === emoji &&
            (existing.meta?.taskId ?? undefined) === taskId &&
            existingHasMedia === hasMediaInput;
        if (!samePayload) {
          return fail('conflict', 'Operation ID already used with different progress payload.');
        }
        return ok({
          status: 'duplicate',
          progress: existing.progress,
          used,
          quota: quotaHint(window, now, used),
          todayPublished: todayPublishedHint(todayCount),
          appliedAssociations: appliedAssociationsOf(existing.meta),
        });
      }

      if (rawContent !== undefined && rawContent.length > PROGRESS_CONTENT_MAX_CHARS) {
        return fail('invalid_input', PROGRESS_CONTENT_TOO_LONG_MESSAGE);
      }

      // Recheck task ownership under the storage lock before committing.
      if (taskId) {
        const task = await storage.tasks.get(scope, taskId);
        if (!task || task.goalId !== goalId) {
          return fail('not_found', 'Associated task not found in this Goal.');
        }
      }

      // The planner checks retries before quota under the same lock. Media is only staged here.
      let resolvedMedia:
        | {
            attachments?: readonly import('@hi-harness/contracts').ProgressAttachmentMeta[];
            cover?: import('@hi-harness/contracts').ProgressCoverMeta;
            pendingArtifacts?: readonly { id: string; record: JsonValue }[];
          }
        | undefined;
      if (hasMediaInput) {
        if (!invocation.origin || !options.resolveProgressMedia) {
          return fail(
            'managed_run_required',
            'Publishing attachments or cover requires a trusted managed run origin.',
          );
        }
        resolvedMedia = await options.resolveProgressMedia(
          context,
          invocation.origin,
          invocation.callId,
          {
            ...(attachments
              ? { attachments: attachments as readonly ProgressAttachmentInput[] }
              : {}),
            ...(cover ? { cover: cover as ProgressCoverInput } : {}),
          },
        );
      }

      const meta: ProgressMetaV1 = {
        version: 1,
        kind,
        emoji,
        goalSessionId: goal.goalSessionId,
        requestDigest,
        mediaDigest,
        ...(taskId ? { taskId } : {}),
        ...(resolvedMedia?.cover ? { cover: resolvedMedia.cover } : {}),
        ...(resolvedMedia?.attachments?.length ? { attachments: resolvedMedia.attachments } : {}),
        ...(invocation.origin
          ? {
              sourceConversationId: invocation.origin.conversationId,
              ...(invocation.origin.artifactRoot
                ? { sourceArtifactRoot: invocation.origin.artifactRoot }
                : {}),
            }
          : {}),
      };

      // Commit progress, metadata and hidden artifacts atomically. Overrides still count.
      const published = await storage.goalProgress.append(
        scope,
        {
          ...withoutUndefined(restInput),
          content,
          subject,
          operationId,
          actor: { type: 'agent', id: context.principalId },
          runId: invocation.runId,
          meta,
          ...(resolvedMedia?.pendingArtifacts?.length
            ? { pendingArtifacts: resolvedMedia.pendingArtifacts }
            : {}),
          ...(dedupeEvidence ? { allowChangedPayloadOnDuplicate: true } : {}),
        },
        { since: window.start, limit: force ? Infinity : publishLimit },
      );
      if (published.status === 'not_found') return fail('not_found');
      if (published.status === 'task_not_found')
        return fail('not_found', 'Associated task not found in this Goal.');
      if (published.status === 'conflict')
        return fail('conflict', 'Operation ID already used with different progress payload.');
      if (published.status === 'quota_exceeded')
        return fail('publish_quota_exceeded', quotaHint(window, now, published.used));
      if (published.status === 'created')
        await options.onProgressCreated?.(context, published.progress.progressId);
      const todayCount = await storage.goalProgress.countSince(
        scope,
        subject,
        beijingDayStart(now),
      );
      const effectiveMeta = published.status === 'created' ? meta : published.meta;
      if (published.status === 'duplicate' && dedupeEvidence) {
        const changed = associationsDifferFromMeta(published.meta, {
          taskId,
          mediaDigest,
          hasMediaInput,
        });
        return ok({
          status: published.status,
          progress: published.progress,
          used: published.used,
          quota: quotaHint(window, now, published.used),
          todayPublished: todayPublishedHint(todayCount),
          appliedAssociations: appliedAssociationsOf(effectiveMeta),
          ...(changed
            ? {
                associationsUnchanged: true,
                note: 'Matched existing progress for this evidence; original progress returned and new task/attachment/cover associations were not applied.',
              }
            : {}),
        });
      }
      return ok({
        status: published.status,
        progress: published.progress,
        used: published.used,
        quota: quotaHint(window, now, published.used),
        todayPublished: todayPublishedHint(todayCount),
        appliedAssociations: appliedAssociationsOf(effectiveMeta),
      });
    }
    case 'goals_list_progress': {
      const { goalId, progressId, ...page } = data as GoalToolInput<'goals_list_progress'>;
      if (!(await operations.getGoal(context, goalId))) return fail('not_found');
      if (progressId) {
        const entry = await storage.goalProgress.getById(scope, context.principalId, progressId);
        if (
          !entry ||
          entry.progress.subject.type !== 'goal' ||
          entry.progress.subject.id !== goalId
        ) {
          return fail('not_found');
        }
        return ok({ item: projectProgressForTool(entry.progress, entry.meta ?? undefined) });
      }
      const query = withoutUndefined(page);
      const subject = { type: 'goal' as const, id: goalId };
      // 迁移前的旧进展只读保留在目标时间线，不进入动态或上下文。
      const timeline = await storage.goalProgress.timeline(scope, subject, query);
      const nonLegacyIds = timeline.items
        .filter((item) => !item.legacy)
        .map((item) => item.progressId);
      const metaById =
        nonLegacyIds.length > 0 && storage.goalProgress.getMetaByIds
          ? await storage.goalProgress.getMetaByIds(scope, nonLegacyIds)
          : new Map();
      const enriched = timeline.items.map((item) =>
        projectProgressForTool(item, item.legacy ? undefined : metaById.get(item.progressId)),
      );
      return ok({
        items: enriched,
        ...(timeline.nextCursor ? { nextCursor: timeline.nextCursor } : {}),
      });
    }
    case 'tasks_create': {
      const owner = await taskOwner();
      if (!owner) return fail('task_owner_required');
      const input = data as GoalToolInput<'tasks_create'>;
      const created = await operations.createTask(context, {
        ...withoutUndefined(input),
        owner,
        ...(!invocation.userTaskAction && {
          operationId: JSON.stringify([
            invocation.origin?.runId ?? invocation.runId,
            invocation.callId,
          ]),
        }),
      });
      if (created.status !== 'created') return fail(created.status);
      const task = created.task;
      const receipt = invocation.origin
        ? {
            taskId: task.taskId,
            title: task.title,
            ...owner,
            revision: task.revision,
            ...(task.checkAt && { checkAt: task.checkAt }),
            ...(task.dueAt && { dueAt: task.dueAt }),
            ...(task.blockedBy.length > 0 && { blockedBy: task.blockedBy }),
          }
        : task;
      const summary = await operations.taskSummary(context, task, owner, true);
      return afterChange(
        {
          ...receipt,
          ...summary,
          ...(task.worker === 'human' && !invocation.userTaskAction
            ? { note: humanTaskConsentNote }
            : {}),
        },
        created.replayed ? undefined : options.onTaskChanged,
        context,
        task.taskId,
        summary.warnings,
      );
    }
    case 'tasks_get': {
      const task = await operations.getTask(context, (data as GoalToolInput<'tasks_get'>).taskId);
      return task ? ok(task) : fail('not_found');
    }
    case 'tasks_list': {
      const { scope: range, ...page } = data as GoalToolInput<'tasks_list'>;
      const owner = range === 'current' ? await taskOwner() : null;
      if (range === 'current' && !owner) return fail('task_owner_required');
      const result = await operations.listTasks(context, withoutUndefined(page), owner);
      return result ? ok(result) : fail('not_found');
    }
    case 'tasks_edit':
    case 'tasks_delete': {
      const input = data as GoalToolInput<'tasks_edit'> | GoalToolInput<'tasks_delete'>;
      const owner = await taskOwner();
      if (name === 'tasks_delete') {
        const deleted = await operations.deleteTask(context, input, owner);
        if (deleted.status !== 'deleted') return fail(deleted.status);
        const task = deleted.before;
        return afterChange(
          {
            status: 'deleted',
            taskId: task.taskId,
            goalId: task.goalId,
            ...(task.worker === 'human' && !invocation.userTaskAction
              ? { note: humanTaskConsentNote }
              : {}),
          },
          options.onTaskChanged,
          context,
          task.taskId,
        );
      }
      const { patch: changes, ...rest } = input as GoalToolInput<'tasks_edit'>;
      const descriptionOnly =
        changes.description !== undefined && Object.keys(withoutUndefined(changes)).length === 1;
      const edited = await operations.updateTask(
        context,
        { ...rest, patch: withoutUndefined(changes) },
        owner,
      );
      if (edited.status !== 'updated') return fail(edited.status);
      const task = edited.before;
      const consentReminder =
        (task.worker === 'human' || changes.worker === 'human') && !invocation.userTaskAction
          ? { note: humanTaskConsentNote }
          : {};
      const summary = await operations.taskSummary(context, edited.task, owner!, false);
      return afterChange(
        {
          ...(invocation.origin ? taskEditReceipt(task, edited.task, owner!) : edited.task),
          ...(descriptionOnly && consentReminder.note
            ? { note: humanTaskDescriptionNote }
            : consentReminder),
          ...summary,
        },
        options.onTaskChanged &&
          ((ctx, id) =>
            options.onTaskChanged!(
              ctx,
              id,
              invocation.origin
                ? { before: edited.before, task: edited.task, origin: invocation.origin }
                : undefined,
            )),
        context,
        edited.task.taskId,
        summary.warnings,
      );
    }
  }
}

/** Zod 输出含 undefined 的可选键；存储类型开启 exactOptionalPropertyTypes，需去掉这些键。 */
function withoutUndefined<T extends object>(
  value: T,
): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}
