import { z } from 'zod';
import {
  ApplicationError,
  ScheduleFieldsSchema,
  SchedulePatchSchema,
  ScheduleStateSchema,
  type JsonValue,
  type RequestContext,
  type ScheduleSource,
  type ToolDefinition,
  type ToolOrigin,
} from '@hi-harness/contracts';
import type { SchedulerService } from '@hi-harness/scheduler';
import type { ToolService } from './api.js';

const id = z.string().min(1);
const mutation = { scheduleId: id, expectedVersion: z.int().min(1).max(Number.MAX_SAFE_INTEGER) };
export const scheduleToolInputs = {
  schedules_create: ScheduleFieldsSchema,
  schedules_list: z.strictObject({
    state: z.enum([...ScheduleStateSchema.options, 'all']).default('active'),
    goalId: id.optional(),
    limit: z.int().min(1).max(100).default(20),
    cursor: id.optional(),
  }),
  schedules_get: z.strictObject({ scheduleId: id }),
  schedules_update: z.strictObject({ ...mutation, patch: SchedulePatchSchema }),
  schedules_cancel: z.strictObject(mutation),
  schedules_delete: z.strictObject(mutation),
};
type Name = keyof typeof scheduleToolInputs;
const descriptions: Record<Name, string> = {
  schedules_create:
    'Create a durable timed instruction. Omitted or null target binds the original initiating conversation; sessionPolicy defaults to reuse. Use target={type:"decision"} to delegate to Event/Decision routing: precise delivery is not guaranteed and Decision processing must be enabled. Explicit main_session or goal_session targets receive work directly, without Decision. main_session.id is a hi harness conversationId; goal_session.id is a goalSessionId, not a goalId. For conversation targets, fresh keeps the workspace and tools with clean native history; startWindowSeconds limits execution start, not duration. Omit sessionPolicy and startWindowSeconds for decision routing. once requires a future timestamp with offset; interval starts one period from now; cron uses timezone. Supply self-contained instructions and relevant references. This does not automatically create or complete Tasks. Missed recurring periods coalesce by default; skip discards backlog when at least two occurrences are due.',
  schedules_list:
    'List your schedules. Defaults to active; state=all includes paused, cancelled and completed. goalId filters the creating Goal, not an exclusive delivery target.',
  schedules_get:
    'Read the current schedule, version, target, session policy and next/last planned times. completed means the final occurrence was accepted or skipped, not that an Agent finished the work.',
  schedules_update:
    'Change a schedule using its current version. target=null restores the original initiating conversation; target={type:"decision"} switches to Event/Decision routing without precise delivery guarantees and clears conversation-only sessionPolicy/startWindowSeconds. Omit those fields for decision routing. state=paused pauses future occurrences; state=active resumes from now. Cancelled/completed plans cannot be edited. Timing edits recalculate the next trigger. Already frozen deliveries retain their original target, policy and instruction.',
  schedules_cancel:
    'Stop future triggers, retaining the plan for inspection. Frozen or accepted deliveries are not retracted. Read the current version first.',
  schedules_delete:
    'Remove a plan from normal queries and stop future triggers. Frozen deliveries and existing events remain. Read the current version first.',
};
export const scheduleToolDefinitions: readonly ToolDefinition[] = Object.entries(
  scheduleToolInputs,
).map(([name, schema]) => ({
  name,
  description: descriptions[name as Name],
  inputSchema: z.toJSONSchema(schema, { target: 'draft-7', io: 'input' }) as Record<
    string,
    JsonValue
  >,
}));

export function createScheduleToolService(
  scheduler: SchedulerService,
  resolveSource: (context: RequestContext, origin: ToolOrigin) => Promise<ScheduleSource>,
): ToolService {
  return {
    async list() {
      return scheduleToolDefinitions;
    },
    async invoke(context, call) {
      const result = (output: unknown, isError = false) => ({
        callId: call.callId,
        isError,
        output: output as JsonValue,
      });
      if (!Object.hasOwn(scheduleToolInputs, call.name))
        return result({ error: 'unknown_tool' }, true);
      const parsed = scheduleToolInputs[call.name as Name].safeParse(call.input);
      if (!parsed.success)
        return result(
          { error: 'invalid_input', issues: parsed.error.issues.map(({ message }) => message) },
          true,
        );
      const data = parsed.data;
      try {
        switch (call.name) {
          case 'schedules_create': {
            if (!call.origin) return result({ error: 'managed_run_required' }, true);
            return result(
              await scheduler.create(context, {
                ...(data as z.output<typeof scheduleToolInputs.schedules_create>),
                operationId: JSON.stringify([call.origin.runId, call.callId, call.name]),
                source: await resolveSource(context, call.origin),
              }),
            );
          }
          case 'schedules_list': {
            const { cursor, goalId, ...query } = data as z.output<
              typeof scheduleToolInputs.schedules_list
            >;
            return result(
              await scheduler.list(context, {
                ...query,
                ...(cursor ? { cursor } : {}),
                ...(goalId ? { goalId } : {}),
              }),
            );
          }
          case 'schedules_get':
            return result(
              await scheduler.get(context, (data as { scheduleId: string }).scheduleId),
            );
          case 'schedules_update': {
            const input = data as z.output<typeof scheduleToolInputs.schedules_update>;
            return result(
              await scheduler.update(context, input.scheduleId, input.expectedVersion, input.patch),
            );
          }
          case 'schedules_cancel': {
            const input = data as z.output<typeof scheduleToolInputs.schedules_cancel>;
            return result(await scheduler.cancel(context, input.scheduleId, input.expectedVersion));
          }
          default: {
            const input = data as z.output<typeof scheduleToolInputs.schedules_delete>;
            await scheduler.delete(context, input.scheduleId, input.expectedVersion);
            return result({ scheduleId: input.scheduleId, status: 'deleted' });
          }
        }
      } catch (error) {
        if (!(error instanceof ApplicationError)) throw error;
        return result({ error: error.code, message: error.message }, true);
      }
    },
  };
}
