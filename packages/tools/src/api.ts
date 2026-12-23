import type { GoalMutationHooks } from '@hi-harness/goals';
import type {
  JsonValue,
  ProgressAttachmentMeta,
  ProgressCoverMeta,
  ProgressMetaV1,
  RequestContext,
  TaskOwner,
  ToolOrigin,
} from '@hi-harness/contracts';
import type { GoalToolName } from './goal-definitions.js';

export type ProgressAttachmentInput = { artifactId: string } | { path: string; title?: string };

export type ProgressCoverInput =
  | { artifactId: string; alt?: string }
  | { path: string; alt?: string };

export interface GoalToolServiceOptions extends GoalMutationHooks {
  onProgressCreated?(context: RequestContext, progressId: string): Promise<void>;
  enabled?(): boolean;
  /**
   * 解析可信调用来源对应的 Task 归属：Goal 会话归该 Goal，其他会话归该会话。
   * 未装配时 Task 工具要求调用方在 invocation.taskOwner 中显式给出（桌面目标页等可信入口）。
   */
  taskOwner?(context: RequestContext, origin: ToolOrigin): Promise<TaskOwner>;
  /** Whether this Goal run can publish with the issued evidence keys; required by dedupeEvidence. */
  issuedEvidence?(
    context: RequestContext,
    goalId: string,
    runId: string,
    keys: readonly string[],
  ): Promise<boolean>;
  /** Recheck persisted local artifacts before the agent completes a goal. */
  verifyProgressMedia?(context: RequestContext, meta: ProgressMetaV1): Promise<void>;
  /** Resolve and authorize progress attachments / cover bound strictly to the trusted run origin. */
  resolveProgressMedia?(
    context: RequestContext,
    origin: ToolOrigin,
    callId: string,
    input: {
      attachments?: readonly ProgressAttachmentInput[];
      cover?: ProgressCoverInput;
    },
  ): Promise<{
    attachments?: readonly ProgressAttachmentMeta[];
    cover?: ProgressCoverMeta;
    /** Hidden conversation-artifact records committed atomically inside the progress write transaction. */
    pendingArtifacts?: readonly { id: string; record: JsonValue }[];
  }>;
  names?: readonly GoalToolName[];
  advance?(
    context: RequestContext,
    input: { goalId: string; instruction: string; wake: 'now' | 'next' },
    call: { origin: ToolOrigin; callId: string },
  ): Promise<unknown>;
  notify?(
    context: RequestContext,
    input: { summary: string; wake: 'now' | 'next' },
    call: { origin: ToolOrigin; callId: string },
  ): Promise<unknown>;
}

export type { ToolInvocation, ToolResult, ToolService } from '@hi-harness/contracts';

export interface ConversationHistoryToolServiceOptions {
  history(
    context: RequestContext,
    input: import('@hi-harness/contracts').ConversationHistoryQuery,
  ): Promise<JsonValue>;
}

export interface WorkspaceReadToolServiceOptions {
  read(context: RequestContext, path: string): Promise<string>;
}

export interface RuntimeEnvironmentToolServiceOptions {
  read(context: RequestContext, origin?: ToolOrigin): Promise<JsonValue>;
}
