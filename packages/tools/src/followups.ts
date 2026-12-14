import { z } from 'zod';
import {
  ApplicationError,
  type JsonValue,
  type RequestContext,
  type ToolOrigin,
} from '@hi-harness/contracts';
import type { ToolService } from '@hi-harness/contracts';
import { PrepareFollowupSchema } from '@hi-harness/contracts';
const ConfirmFollowupToolSchema = z.strictObject({
  draftId: z.string().trim().min(1).max(200),
  expectedRevision: z.int().min(1),
});

const schemas = {
  goals_prepare_followup: PrepareFollowupSchema,
  goals_confirm_followup: ConfirmFollowupToolSchema,
};
export function createFollowupToolService(deps: {
  confirm(
    context: RequestContext,
    input: z.infer<typeof ConfirmFollowupToolSchema>,
    origin: ToolOrigin,
  ): Promise<unknown>;
  prepare(
    context: RequestContext,
    input: z.infer<typeof PrepareFollowupSchema>,
    origin: ToolOrigin,
  ): Promise<unknown>;
}): ToolService {
  return {
    async list() {
      return Object.entries(schemas).map(([name, schema]) => ({
        name,
        description:
          name === 'goals_prepare_followup'
            ? 'Save the follow-up assessment after actual source reads. tracking.sources records successful reads, findings and a usable retrieval path; tracking.method explains feasible tracking and its trigger; tracking.blockers keeps unresolved data, access or criteria gaps. Empty sources or any blocker keeps the draft preparing: ask a concrete question with request_user_input when available, otherwise in chat, and continue collecting evidence, do not claim tracking has started. Does not create a Goal or render a form. Explain findings and the proposal naturally with request_output; keep internal instructions hidden. draftId and revision come from current main-chat context.'
            : 'Create a ready follow-up with usable sources and no unresolved blockers only after the user explicitly agrees to the presented tracking method in a later human chat message or an answered native request_user_input question asked after the plan was saved. New data or adjustments are not agreement; update the plan and explain it first. A native answer can resume the preparation turn; never confirm without a new explicit user answer after preparation or a plan change. Use the latest revision. The host checks conversation, message order, preparation run and readiness; you must interpret actual consent in context. Report only the scope and triggers actually established.',
        inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }) as Record<string, JsonValue>,
      }));
    },
    async invoke(context, call) {
      const result = (output: unknown, isError = false) => ({
        callId: call.callId,
        isError,
        output: output as JsonValue,
      });
      if (!Object.hasOwn(schemas, call.name)) return result({ error: 'unknown_tool' }, true);
      if (!call.origin) return result({ error: 'managed_run_required' }, true);
      try {
        if (call.name === 'goals_confirm_followup') {
          const parsed = ConfirmFollowupToolSchema.safeParse(call.input);
          if (!parsed.success)
            return result({ error: 'invalid_input', issues: parsed.error.issues }, true);
          return result(await deps.confirm(context, parsed.data, call.origin));
        }
        const parsed = PrepareFollowupSchema.safeParse(call.input);
        if (!parsed.success)
          return result({ error: 'invalid_input', issues: parsed.error.issues }, true);
        return result(await deps.prepare(context, parsed.data, call.origin));
      } catch (error) {
        if (!(error instanceof ApplicationError)) throw error;
        return result({ error: error.code, message: error.message }, true);
      }
    },
  };
}
